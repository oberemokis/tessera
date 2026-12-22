import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { OpenCode } from "@opencode/client";
import { commandTransport, expectCommandTraffic } from "../../runtime/command-transport-fixture.ts";
import {
  configureModel,
  expectPinnedVersion,
  serviceVersion,
  withLoopbackService,
} from "../../runtime/loopback-fixture.ts";

/** Check the installed SDK before creating a home or launching a real service. */
function checkClient() {
  const clientPackage = JSON.parse(
    readFileSync(new URL("../../node_modules/@opencode/client/package.json", import.meta.url)),
  );

  expectPinnedVersion(clientPackage.version, serviceVersion);
}

/** Keep the exact temporary path used by the standalone CLI probe. */
function probeHome(temporary) {
  return temporary;
}

/** Start the standalone service without the test fixture's stdio mode. */
function startService(directory, env) {
  return spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    cwd: directory,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Standalone mode ignores stdin; terminate it before removing its workspace. */
async function stopService(child, closed) {
  child.kill("SIGKILL");

  await closed;
}

/** Track whether the interrupted model connection closed in this probe only. */
function heldResponse() {
  let closed = false;

  /** Leave the response pending until OpenCode interrupts the original session. */
  function respond(request, response) {
    request.resume();

    response.on(
      "close",
      /** Record closure of this probe's model stream. */
      function markProviderResponseClosed() {
        closed = true;
      },
    );
  }

  /** Return the latest connection state rather than its value at dispatch. */
  function isClosed() {
    return closed;
  }

  return {
    respond,
    isClosed,
  };
}

/** Keep the original probe's 15-second deadline on every service request. */
function boundedFetch(input, init) {
  return fetch(input, {
    ...init,
    signal: AbortSignal.timeout(15000),
  });
}

/**
 * Compare a scalar observation with the contract supplied by this scenario.
 * @param observed - Service response field, counter or policy decision.
 * @param expected - Independent value required for this step.
 * @returns Nothing if equal; throws an assertion error otherwise.
 */
function expectObservation(observed, expected) {
  assert.equal(observed, expected);
}

/** A rejected prompt must correspond to a consumed successful HTTP acknowledgement. */
async function expectLostReply(submission, transport, expected) {
  await assert.rejects(submission);

  expectCommandTraffic(transport.promptTraffic(), expected);
}

/** Bind fresh clients to one service without sharing any service state between probe runs. */
function clients({ baseUrl, headers }) {
  const commands = commandTransport(boundedFetch);

  /** Replace the client while preserving the address, authentication and attempt counters. */
  function connect(transport) {
    return OpenCode.make({
      baseUrl,
      headers,
      fetch: transport,
    });
  }

  /** Connect without discarding acknowledgements. */
  function attach() {
    return connect(commands.transport);
  }

  /** Discard the prompt acknowledgement after acceptance by the real service. */
  function dispatch(sessionID, metadata) {
    return connect(commands.lossy).session.prompt({
      sessionID,
      text: "probe",
      metadata,
    });
  }

  return {
    attach,
    dispatch,
    promptTraffic: commands.promptTraffic,
  };
}

/** Return true only when every required capability explicitly equals true. */
function accepts(capabilities, required) {
  /** Return true only when the named capability has the boolean value true. */
  function isCapabilityEnabled(key) {
    return capabilities[key] === true;
  }

  return required.every(isCapabilityEnabled);
}

/** Reconnection must recover exactly one submission with the original correlation fields. */
function expectPromptHistory(messages, expectedCount, metadata) {
  assert.equal(messages.length, expectedCount);

  assert.deepEqual(messages[0].metadata, metadata);
}

/** Verify reattachment finds the same running session and one user message with matching metadata. */
async function verifyReattachment(next, sessionID, metadata) {
  const session = await next.session.get({
    sessionID,
  });

  expectObservation(session.id, sessionID);

  const active = await next.session.active();

  expectObservation(active[sessionID]?.type, "running");

  const history = await next.message.list({
    sessionID,
    type: "user",
  });

  expectPromptHistory(history.data, 1, metadata);
}

/** Verify history access alone satisfies loading requirements but not confirmed cancellation requirements. */
function verifyHistoryOnlyPolicy() {
  const historyOnly = {
    load: true,
  };

  expectObservation(accepts(historyOnly, ["load"]), true);

  expectObservation(accepts(historyOnly, ["load", "confirmedCancellation"]), false);
}

/** Request interruption and verify the provider response closes and the session becomes inactive. */
async function interrupt(next, sessionID, isClosed) {
  const result = await next.session.interrupt({
    sessionID,
  });

  expectObservation(result.interrupted, true);

  /** Before the 100-poll limit, the provider response remains open or the session remains active. */
  async function canWaitForInterruption(i) {
    return i < 100 && (!isClosed() || (await next.session.active())[sessionID]);
  }

  for (let i = 0; await canWaitForInterruption(i); i++) {
    await delay(100);
  }

  expectObservation(isClosed(), true);

  const active = await next.session.active();

  expectObservation(active[sessionID], undefined);
}

/** Start the history probe at the oldest message. */
function firstPage() {
  return {
    order: "asc",
  };
}

/** Let the opaque cursor carry the original page ordering. */
function subsequentPage(cursor) {
  return {
    cursor,
  };
}

/** Read up to 20 session messages in ascending order, one per page. */
async function readPages(next, sessionID) {
  const messages = [];

  let cursor;

  for (let page = 0; page < 20; page++) {
    const result = await next.message.list({
      sessionID,
      limit: 1,
      ...(cursor ? subsequentPage(cursor) : firstPage()),
    });

    if (!result.data.length) {
      break;
    }

    expectObservation(result.data.length, 1);

    messages.push(result.data[0]);

    cursor = result.cursor.next;

    if (!cursor) {
      break;
    }
  }

  return messages;
}

/** Pair each message's type with its outcome for logging. */
function messageTypeAndOutcome(m) {
  return [m.type, m.outcome];
}

/** Preserve the service's message order when logging the observations. */
function messageOutcomes(messages) {
  return messages.map(messageTypeAndOutcome);
}

/** Require distinct pages, one submission, an interrupted final idle marker and no duplicate call. */
function expectInterruptedHistory(messages, providerCalls, expected) {
  assert(messages.length > expected.users);

  /** Extract the message identifier to detect duplicates in session history. */
  function messageId(m) {
    return m.id;
  }

  /** Preserve message IDs in the order returned by the service. */
  function historyIds() {
    return messages.map(messageId);
  }

  assert.equal(new Set(historyIds()).size, messages.length);

  /** Return true when the message type identifies a user message. */
  function isUserMessage(m) {
    return m.type === "user";
  }

  /** Keep only user turns when counting submissions. */
  function userMessages() {
    return messages.filter(isUserMessage);
  }

  assert.equal(userMessages().length, expected.users);

  assert.equal(messages.at(-1).type, expected.finalType);

  assert.equal(messages.at(-1).outcome, expected.outcome);

  expectObservation(providerCalls, expected.calls);
}

/** Run recovery, interruption and history checks against one isolated OpenCode instance. */
function recoveryProbe(model) {
  /** Exercise a fresh service, reconnecting only after the provider received the first prompt. */
  async function probe(service) {
    const transport = clients(service);

    const client = transport.attach();

    const session = await client.session.create({
      title: "probe",
      model: {
        id: "fixture",
        providerID: "probe",
      },
    });

    const sessionID = session.id;

    const metadata = {
      execution: "exec-1",
      operation: "op-1",
      attempt: "attempt-1",
    };

    const submission = transport.dispatch(sessionID, metadata);

    const oneLostReply = {
      attempts: 1,
      responses: 1,
      lost: 1,
    };

    await expectLostReply(submission, transport, oneLostReply);

    await service.waitForRequest();

    const next = transport.attach();

    await verifyReattachment(next, sessionID, metadata);

    verifyHistoryOnlyPolicy();

    await interrupt(next, sessionID, model.isClosed);

    const history = await readPages(next, sessionID);

    console.log(messageOutcomes(history));

    expectInterruptedHistory(history, service.calls(), {
      users: 1,
      finalType: "idle",
      outcome: "interrupted",
      calls: 1,
    });

    expectCommandTraffic(transport.promptTraffic(), oneLostReply);
  }

  return probe;
}

/** Own each run's connection observer and delegate independent cleanup to the service owner. */
async function runProbe() {
  checkClient();

  const model = heldResponse();

  const driver = {
    homePath: probeHome,
    setup: configureModel,
    respond: model.respond,
    start: startService,
    stop: stopService,
  };

  await withLoopbackService(driver, recoveryProbe(model));
}

await runProbe();
