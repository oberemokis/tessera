import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result, Schema as S, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { Start } from "./api/operations.ts";
import type { Reply, Shown } from "./core/decision.ts";
import { launch, repository } from "./guided-fixture.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "./guided.ts";
import { approverSession, initial, setup, start } from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import { listPending } from "./local-decisions.ts";
import type { Layer } from "./orchestration/settings.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { controlledRuntime } from "./runtime/controlled-fixture.ts";
import { controlledDecisions } from "./runtime/decision-controlled.ts";
import type { DecisionAdapter } from "./runtime/decisions.ts";
import { readDecisions } from "./state/postgres-decisions.ts";

/** Name the execution whose pending decisions every scenario reads and answers. */
export const key = Struct.pick(start, ["projectId", "runId", "executionId"]);

/** Decode the identifier under which a client sends a reply. */
const decodeRequestId = S.decodeUnknownSync(Start.fields.requestId);

/** Select the controlled runtime for the run instead of the default one. */
const controlledLayer: Layer = {
  kind: "run",
  file: "tessera.jsonc",
  config: {
    version: 1,
    runtime: {
      adapter: "controlled",
    },
  },
};

/** Ask for one of two colours. */
export const colourQuestion: Shown = {
  kind: "question",
  title: "Which colour?",
  fields: [
    {
      key: "colour",
      label: "Colour",
      choices: ["red", "blue"],
      freeText: false,
      many: false,
    },
  ],
};

/** Ask for the permission to run one tool call. */
export const pushPermission: Shown = {
  kind: "permission",
  action: "bash",
  resources: ["git push"],
  input: '{"command":"git push"}',
};

/** Answer the question with its first choice. */
export const red: Reply = {
  kind: "answer",
  values: {
    colour: "red",
  },
};

/** Answer the question with its second choice. */
export const blue: Reply = {
  kind: "answer",
  values: {
    colour: "blue",
  },
};

/** Let the tool run one time. */
export const once: Reply = {
  kind: "permission",
  decision: "once",
};

/** Close the question without an answer. */
export const dismiss: Reply = {
  kind: "dismiss",
};

/** Change nothing at a native read. */
function ignore() {}

/** Hold one action for the start of the next native list. */
function atNextRead() {
  let action: () => void = ignore;

  /** Choose what happens when the next read starts. */
  function arm(chosen: () => void) {
    action = chosen;
  }

  /** Take the action first, so that it runs only once. */
  function runOnce() {
    const chosen = action;

    action = ignore;

    chosen();
  }

  return {
    arm,
    run: Effect.sync(runOnce),
  };
}

/** Let the process end right after the native side took a reply, so that nothing is recorded. */
function endingAfterSend(inner: DecisionAdapter) {
  let ends = false;

  /** Die once if the scenario asked for it. */
  function endIfChosen() {
    if (!ends) {
      return Effect.void;
    }

    ends = false;

    return Effect.die(Error("The process ends after the send."));
  }

  /** Send the reply to the native side first. */
  function sendThenEnd(sent: Parameters<DecisionAdapter["reply"]>[0]) {
    return inner.reply(sent).pipe(Effect.andThen(Effect.suspend(endIfChosen)));
  }

  const listing = atNextRead();

  const adapter: DecisionAdapter = {
    /** Read the kinds that the controlled service offers now. */
    get replies() {
      return inner.replies;
    },

    list: listing.run.pipe(Effect.andThen(inner.list)),
    find: inner.find,
    reply: sendThenEnd,
  };

  /** Let the next accepted send be the last thing that the process does. */
  function endProcessAfterNextSend() {
    ends = true;
  }

  return {
    adapter,
    endProcessAfterNextSend,
    duringNextList: listing.arm,
  };
}

/** Create the commit that the run starts from in the repository of the session. */
function commitBase(host: GuidedHost) {
  const { root } = host.project;

  // The shared repository fixture adds this file, which only an OpenCode service would write.
  writeFileSync(join(root, "opencode.jsonc"), "{}");

  return repository(root, "approved");
}

/** Start a run whose plan waits for its approval. */
const startRun = Effect.fn(function* (host: GuidedHost) {
  const base = commitBase(host);

  return yield* startGuided(host, launch(base, 2, controlledLayer));
});

/** Approve the plan of a run and advance it until it observes its native session. */
export const driveToSession = Effect.fn(function* (
  host: GuidedHost,
  approving: GuidedHost,
  started: Effect.Success<ReturnType<typeof startRun>>,
) {
  const approved = yield* actGuided(approving, started.ticket, "approve");

  const open = yield* stepGuided(host, approved.ticket);

  const send = yield* stepGuided(host, open);

  const observing = yield* stepGuided(host, send);

  const run = yield* readGuided(host, observing);

  expect(run.progress._tag).toBe("observe");

  return observing;
});

/**
 * Open a run whose plan waits for its approval, with two clients of their own actors. Both reach
 * the same host, so both see the same execution.
 */
export const openLaunch = Effect.gen(
  /** Install the journals, bind the controlled runtime and start the run. */
  function* openStartedRun() {
    const session = yield* setup;

    const approver = yield* approverSession();

    const controlled = controlledDecisions();

    const native = endingAfterSend(controlled.adapter);

    const runtime = controlledRuntime();

    const executor = runtime.executor({
      decisions: native.adapter,
    });

    const host: GuidedHost = {
      ...session.guided,
      executors: Result.getOrThrow(createRegistry([executor])),
    };

    const approving: GuidedHost = {
      ...host,
      authority: approver.guided.authority,
    };

    const started = yield* startRun(host);

    const first: ClientSession = {
      ...session,
      guided: host,
      decisions: {
        windowSeconds: 600,
      },
    };

    const second: ClientSession = {
      ...first,
      actorId: initial.approverId,
    };

    return {
      controlled,
      native,
      runtime,
      endProcessAfterNextSend: native.endProcessAfterNextSend,
      host,
      approving,
      started,
      first,
      second,
    };
  },
);

/** Open a run that waits in its native session. */
export const openWorld = Effect.gen(
  /** Start the run, approve it and drive it to its session. */
  function* openDecisionWorld() {
    const world = yield* openLaunch;

    const ticket = yield* driveToSession(world.host, world.approving, world.started);

    return {
      ...world,
      ticket,
    };
  },
);

/** Receive everything that one scenario works with. */
export type World = Effect.Success<typeof openWorld>;

/** Receive the native side alone, which exists before the plan is approved. */
type NativeSide = Pick<World, "controlled">;

/** Open a native request for the colour. */
export function askColour({ controlled }: NativeSide, request = "question-1") {
  return controlled.ask({
    source: "opencode",
    session: "native-session",
    request,
    shown: colourQuestion,
  });
}

/** Open a native permission request. */
export function askPush({ controlled }: NativeSide) {
  return controlled.ask({
    source: "opencode",
    session: "native-session",
    request: "permission-1",
    shown: pushPermission,
  });
}

/** One decision as a client sees it. */
export type Seen = Effect.Success<ReturnType<typeof listPending>>["decisions"][number];

/** List the decisions of the execution and take the only one of this kind of request. */
export const pendingOf = Effect.fn(function* (
  client: ClientSession,
  shown: Shown = colourQuestion,
) {
  const view = yield* listPending(client, key);

  /** The decision belongs to a request of the wanted kind. */
  function hasKind({ kind }: Seen) {
    return kind === shown.kind;
  }

  const [decision, ...others] = view.decisions.filter(hasKind);

  expect(others).toStrictEqual([]);

  if (decision === undefined) {
    return yield* Effect.die(Error("No decision of this kind is listed."));
  }

  return decision;
});

/** Build the reply of a client to a decision that it has seen. */
export function replyTo(
  { decisionId, seen }: Pick<Seen, "decisionId" | "seen">,
  requestId: string,
  reply: Reply,
) {
  return {
    schemaVersion: 1,
    ...key,
    decisionId,
    requestId: decodeRequestId(requestId),
    seen,
    reply,
  } as const;
}

/** Read the state of one stored decision. */
function stateOf({ state }: Effect.Success<ReturnType<typeof readDecisions>>[number]) {
  return state;
}

/** Read the stored states of the run without asking the native side. */
export const storedStates = Effect.gen(
  /** Read the rows in the order of their creation. */
  function* readStates() {
    const decisions = yield* readDecisions(key);

    return decisions.map(stateOf);
  },
);

/** Read the audit entries of claimed replies. */
export const answerAudit = Effect.gen(
  /** Read the columns that name the actor, the command and the decision. */
  function* readAudit() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select actor_id as "actorId",request_id as "requestId",target,event,result
      from tessera_audit where action='write.answer' order by id`;
  },
);

/** Describe the receipt of a reply. */
export function receiptOf(decisionId: string, requestId: string, reply: Reply, state = "applied") {
  return {
    decisionId,
    requestId,
    state,
    reply,
    recordedAt: expect.anything(),
  };
}
