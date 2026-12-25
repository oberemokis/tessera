import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, describe, expect, test } from "vitest";
import type { Found, Reply, Shown } from "../core/decision.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import {
  claimReply,
  observeDecisions,
  readDecisions,
  settleDecision,
  withdrawReply,
} from "./postgres-decisions.ts";
import { holdRestore } from "./restore-hold.ts";

/** The run, its grant and its plan under which requests are observed. */
type DecisionRun = Parameters<typeof observeDecisions>[0];

/** One native request as the store takes it. */
type ObservedRequest = Parameters<typeof observeDecisions>[1][number];

/** Name one stored decision. */
type DecisionKey = Parameters<typeof claimReply>[0];

/** What a client sends to claim a reply, with the current plan and grant. */
type Claim = Parameters<typeof claimReply>[1];

/** One decision as the store returns it. */
type Decision = Effect.Success<ReturnType<typeof readDecisions>>[number];

/** The answer of the store to a claim. */
type Claimed = Effect.Success<ReturnType<typeof claimReply>>;

const windowSeconds = 600;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const firstRun: DecisionRun = {
  projectId: "PROJECT-a",
  runId: "RUN-a",
  executionId: "EXEC-a",
  grantId: "GRANT-a",
  planDigest: "a".repeat(64),
};

const secondRun: DecisionRun = {
  ...firstRun,
  runId: "RUN-b",
  executionId: "EXEC-b",
};

const foreignRun: DecisionRun = {
  ...firstRun,
  projectId: "PROJECT-b",
};

const question: Shown = {
  kind: "question",
  title: "QUESTION-title",
  fields: [
    {
      key: "note",
      label: "QUESTION-label",
      choices: ["QUESTION-choice"],
      freeText: true,
      many: false,
    },
  ],
};

const permission: Shown = {
  kind: "permission",
  action: "bash",
  resources: ["git push"],
  input: '{"command":"git push"}',
};

const firstRequest: ObservedRequest = {
  source: "opencode",
  instance: "INSTANCE-1",
  session: "SESSION-1",
  request: "NATIVE-1",
  shown: question,
};

const secondRequest: ObservedRequest = {
  ...firstRequest,
  request: "NATIVE-2",
};

const orcaRequest: ObservedRequest = {
  ...firstRequest,
  source: "orca",
};

/** Answer the question with one text. */
function answerWith(note: string): Reply {
  return {
    kind: "answer",
    values: {
      note,
    },
  };
}

const answer = answerWith("ANSWER-text");

const once: Reply = {
  kind: "permission",
  decision: "once",
};

const dismiss: Reply = {
  kind: "dismiss",
};

/** Name the row of one decision. */
function keyOf({ projectId, decisionId }: Decision): DecisionKey {
  return {
    projectId,
    decisionId,
  };
}

/** Claim the reply to a decision as its owner, with some parts replaced. */
function claimOf(decision: Decision, changes: Partial<Claim> = {}): Claim {
  return {
    actorId: "ACTOR-owner",
    requestId: "REQUEST-1",
    seen: decision.shownDigest,
    planDigest: firstRun.planDigest,
    grantId: firstRun.grantId,
    reply: answer,
    ...changes,
  };
}

/** The decision that a new request of a run becomes. */
function pendingDecision(run: DecisionRun, request: ObservedRequest) {
  return {
    ...run,
    ...request,
    decisionId: expect.any(String),
    shownDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    deadline: expect.any(Number),
    state: "pending",
    actorId: null,
    requestId: null,
    reply: null,
    retry: null,
    claimedAt: null,
    createdAt: expect.any(Number),
    settledAt: null,
  };
}

/** The decision after its reply was claimed. */
function intendedDecision(decision: Decision, claim: Claim) {
  return {
    ...decision,
    state: "intended",
    actorId: claim.actorId,
    requestId: claim.requestId,
    reply: claim.reply,
    retry: expect.stringMatching(uuid),
    claimedAt: expect.any(Number),
  };
}

/** The stored row of a new request of the first run. */
function pendingRow(request: ObservedRequest) {
  return {
    project_id: firstRun.projectId,
    decision_id: expect.any(String),
    run_id: firstRun.runId,
    execution_id: firstRun.executionId,
    grant_id: firstRun.grantId,
    source: request.source,
    instance: request.instance,
    session: request.session,
    request: request.request,
    shown: request.shown,
    shown_digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    plan_digest: firstRun.planDigest,
    deadline: expect.any(Date),
    state: "pending",
    actor_id: null,
    request_id: null,
    reply: null,
    retry: null,
    claimed_at: null,
    created_at: expect.any(Date),
    settled_at: null,
  };
}

/** The refusal of a claim for one reason. */
function refusal(reason: string) {
  return {
    _tag: "refused",
    reason,
  };
}

/** Read the tag of a claim or of a failure. */
function tagOf({
  _tag,
}: {
  /** Name the kind of the answer. */
  readonly _tag: string;
}) {
  return _tag;
}

/** Store the runs and executions that decisions belong to. */
function* insertRuns() {
  const sql = yield* SqlClient.SqlClient;

  for (const { projectId, runId, executionId } of [firstRun, secondRun, foreignRun]) {
    yield* sql`insert into tessera_runs(project_id,run_id,version)
      values(${projectId},${runId},1)`;

    yield* sql`insert into tessera_executions(project_id,run_id,execution_id,status)
      values(${projectId},${runId},${executionId},'running')`;
  }
}

/** Read every column of every decision. */
function* selectRows() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select * from tessera_decisions order by created_at,decision_id`;
}

/** Read every audit entry without its number and time. */
function* selectAudit() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id,request_id,approval_id,actor_id,action,target,policy,
      event,result,reason,operation_id
    from tessera_audit order by id`;
}

/** Read the database clock in milliseconds since the Unix epoch. */
function* selectClock() {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* sql<{
    /** Receive the database time in milliseconds, with a fraction. */
    at: number;
  }>`select (extract(epoch from clock_timestamp())*1000)::float8 as at`;

  if (!clock) {
    return yield* Effect.die(Error("Missing database clock"));
  }

  return Math.floor(clock.at);
}

/** Set every deadline into the past. */
function* passDeadlines() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_decisions set deadline=clock_timestamp()-interval '1 second'`;
}

/** The store holds or returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The time lies between both database times, shifted by the offset. */
function expectBetween(observed: number, earliest: number, latest: number, offset = 0) {
  expect(observed).toBeGreaterThanOrEqual(earliest + offset);

  expect(observed).toBeLessThanOrEqual(latest + offset + 1);
}

postgresSuite(
  "pending decision store",
  /** One request has one decision, one reply wins and only a native proof ends it. */
  function verifyDecisionStore({ database, reconnect }) {
    beforeEach(
      /** Install the schema and the runs in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);

        await database().runPromise(Effect.gen(insertRuns));
      },
    );

    /** Store the requests of one run. */
    function observe(
      requests: readonly ObservedRequest[],
      run = firstRun,
      seconds = windowSeconds,
    ) {
      return database().runPromise(observeDecisions(run, requests, seconds));
    }

    /** Store one request and return its decision. */
    async function observeOne(request = firstRequest, run = firstRun) {
      const [decision] = await observe([request], run);

      if (!decision) {
        throw Error("Missing decision");
      }

      return decision;
    }

    /** Claim the reply to one decision. */
    function claim(decision: Decision, changes: Partial<Claim> = {}) {
      return database().runPromise(claimReply(keyOf(decision), claimOf(decision, changes)));
    }

    /** Settle one decision with a native report. */
    function settle(decision: Decision, found: Found, sameInstance = true) {
      return database().runPromise(
        settleDecision(keyOf(decision), {
          found,
          sameInstance,
        }),
      );
    }

    /** Claim a reply and return the retry ID that the claim saved. */
    async function retryOfClaim(decision: Decision, changes: Partial<Claim> = {}) {
      const claimed = await claim(decision, changes);

      if (claimed._tag === "refused") {
        throw Error("The claim was refused");
      }

      if (claimed.decision.retry === null) {
        throw Error("Missing retry ID");
      }

      return claimed.decision.retry;
    }

    /** Withdraw the claim that saved this retry ID. */
    function withdraw(decision: Decision, retry: string) {
      return database().runPromise(withdrawReply(keyOf(decision), retry));
    }

    /** Read the decisions of one run. */
    function read(run = firstRun) {
      return database().runPromise(readDecisions(run));
    }

    /** Read every stored row. */
    function rows() {
      return database().runPromise(Effect.gen(selectRows));
    }

    /** Read every audit entry. */
    function audit() {
      return database().runPromise(Effect.gen(selectAudit));
    }

    /** Read the database clock. */
    function clock() {
      return database().runPromise(Effect.gen(selectClock));
    }

    /** Let the time to reply end for every decision. */
    function passDeadline() {
      return database().runPromise(Effect.gen(passDeadlines));
    }

    test(
      "store a new request as one pending row with a deadline of the database",
      /** The deadline is now plus the window by the clock of the database. */
      async function storeNewRequest() {
        const earliest = await clock();

        const decision = await observeOne();

        const latest = await clock();

        expectValue(decision, pendingDecision(firstRun, firstRequest));

        expectValue(await read(), [decision]);

        expectValue(await rows(), [pendingRow(firstRequest)]);

        expectBetween(decision.deadline, earliest, latest, windowSeconds * 1000);

        expectBetween(decision.createdAt, earliest, latest);
      },
    );

    test(
      "keep the ID, the text and the deadline of a request that is seen again",
      /** Neither a new text nor a longer window changes the stored row. */
      async function keepKnownRequest() {
        const first = await observeOne();

        const before = await rows();

        const changed: ObservedRequest = {
          ...firstRequest,
          shown: permission,
        };

        const again = await observe([changed], firstRun, windowSeconds * 2);

        expectValue(again, [first]);

        expectValue(await rows(), before);
      },
    );

    test.each([
      {
        name: "instance",
        run: firstRun,
        request: {
          ...firstRequest,
          instance: "INSTANCE-2",
        },
      },
      {
        name: "session",
        run: firstRun,
        request: {
          ...firstRequest,
          session: "SESSION-2",
        },
      },
      {
        name: "request",
        run: firstRun,
        request: secondRequest,
      },
      {
        name: "source",
        run: firstRun,
        request: orcaRequest,
      },
      {
        name: "run",
        run: secondRun,
        request: firstRequest,
      },
      {
        name: "project",
        run: foreignRun,
        request: firstRequest,
      },
    ])(
      "store a request of another $name as a row of its own",
      /** The first row stays, and the other one gets its own ID. */
      async function separateRequests({ run, request }) {
        const first = await observeOne();

        const other = await observeOne(request, run);

        expectValue(other, pendingDecision(run, request));

        expect(other.decisionId).not.toBe(first.decisionId);

        expectValue((await rows()).length, 2);
      },
    );

    test(
      "claim the first valid reply and replay it under the same request ID",
      /** The replay returns the same row. The same ID of another actor is no replay. */
      async function claimAndReplay() {
        const decision = await observeOne();

        const first = await claim(decision);

        const stored = await rows();

        const again = await claim(decision);

        const stranger = await claim(decision, {
          actorId: "ACTOR-lead",
        });

        const intended = intendedDecision(decision, claimOf(decision));

        expectValue(first, {
          _tag: "claimed",
          decision: intended,
        });

        expectValue(again, {
          ...first,
          _tag: "replayed",
        });

        expectValue(stranger, refusal("settled"));

        expectValue(await rows(), stored);

        expectValue(stored, [
          {
            ...pendingRow(firstRequest),
            state: "intended",
            actor_id: "ACTOR-owner",
            request_id: "REQUEST-1",
            reply: answer,
            retry: expect.stringMatching(uuid),
            claimed_at: expect.any(Date),
          },
        ]);
      },
    );

    test(
      "let one of ten replies of two actors win",
      /** A dismissal takes part. The row holds exactly the reply of the winner. */
      async function raceReplies() {
        const decision = await observeOne();

        /** Build the reply of one racer. The first one dismisses the question. */
        function racer(_: unknown, index: number): Claim {
          return claimOf(decision, {
            actorId: index % 2 === 0 ? "ACTOR-owner" : "ACTOR-lead",
            requestId: `REQUEST-${index}`,
            reply: index === 0 ? dismiss : answerWith(`ANSWER-${index}`),
          });
        }

        /** Send the claim of one racer. */
        function send(racing: Claim) {
          return claim(decision, racing);
        }

        const claims = Array.from(
          {
            length: 10,
          },
          racer,
        );

        const results = await Promise.all(claims.map(send));

        /** The claim at this place won. */
        function won(_: Claim, index: number) {
          return results[index]?._tag === "claimed";
        }

        /** The claim was refused. */
        function isRefusal(result: Claimed) {
          return result._tag === "refused";
        }

        const winners = claims.filter(won);

        expectValue(winners.length, 1);

        expectValue(results.filter(isRefusal), Array(9).fill(refusal("settled")));

        expectValue(await read(), winners.map(intendedFrom));

        /** The decision as the winner left it. */
        function intendedFrom(winner: Claim) {
          return intendedDecision(decision, winner);
        }
      },
    );

    test(
      "refuse another reply under a used request ID before anything else",
      /** The answer stays the same also after the row is settled and its deadline has passed. */
      async function refuseOtherReply() {
        const decision = await observeOne();

        await claim(decision);

        await settle(decision, "same");

        await passDeadline();

        const before = await rows();

        const other = await claim(decision, {
          reply: dismiss,
        });

        const same = await claim(decision);

        expectValue(other, refusal("otherReply"));

        expectValue(tagOf(same), "replayed");

        expectValue(await rows(), before);
      },
    );

    test(
      "refuse a new request ID on a claimed row as settled, also after the deadline",
      /** The state is judged before the deadline, so a claimed row never expires. */
      async function refuseSettled() {
        const decision = await observeOne();

        await claim(decision);

        await passDeadline();

        const before = await rows();

        const late = await claim(decision, {
          requestId: "REQUEST-2",
        });

        expectValue(late, refusal("settled"));

        expectValue(await rows(), before);
      },
    );

    test(
      "expire a row whose deadline has passed and keep it expired",
      /** The deadline is judged before the digest. No native report changes the row afterwards. */
      async function expireLateClaim() {
        const decision = await observeOne();

        const sound = await observeOne(secondRequest);

        const claimedInTime = await claim(sound, {
          requestId: "REQUEST-sound",
        });

        await passDeadline();

        const late = await claim(decision, {
          seen: "f".repeat(64),
        });

        const expired = await rows();

        const next = await claim(decision);

        const settled = await settle(decision, "other");

        expectValue(tagOf(claimedInTime), "claimed");

        expectValue(late, refusal("expired"));

        expectValue(next, refusal("settled"));

        expectValue(settled, {
          ...decision,
          deadline: expect.any(Number),
          state: "expired",
          settledAt: expect.any(Number),
        });

        expectValue(await rows(), expired);
      },
    );

    test.each<{
      /** Name what differs from the current facts. */
      readonly name: string;

      /** Replace one part of the claim. */
      readonly changes: Partial<Claim>;
    }>([
      {
        name: "another shown text",
        changes: {
          seen: "f".repeat(64),
        },
      },
      {
        name: "another plan",
        changes: {
          planDigest: "b".repeat(64),
        },
      },
      {
        name: "another grant",
        changes: {
          grantId: "GRANT-b",
        },
      },
      {
        name: "another shown text and an invalid reply",
        changes: {
          seen: "f".repeat(64),
          reply: once,
        },
      },
    ])(
      "refuse a claim as stale for $name",
      /** The row stays pending, and the current claim succeeds. */
      async function refuseStale({ changes }) {
        const decision = await observeOne();

        const stale = await claim(decision, changes);

        const left = await rows();

        const sound = await claim(decision);

        expectValue(stale, refusal("stale"));

        expectValue(left, [pendingRow(firstRequest)]);

        expectValue(tagOf(sound), "claimed");
      },
    );

    test.each<{
      /** Name the reply that the question does not take. */
      readonly name: string;

      /** The refused reply. */
      readonly reply: Reply;
    }>([
      {
        name: "a permission decision",
        reply: once,
      },
      {
        name: "a blank text",
        reply: answerWith(" "),
      },
    ])(
      "refuse $name as invalid and keep nothing of it",
      /** The row has no actor, request ID or reply, and the same request ID stays usable. */
      async function refuseInvalid({ reply }) {
        const decision = await observeOne();

        const invalid = await claim(decision, {
          reply,
        });

        const left = await rows();

        const sound = await claim(decision);

        expectValue(invalid, refusal("invalid"));

        expectValue(left, [pendingRow(firstRequest)]);

        expectValue(tagOf(sound), "claimed");
      },
    );

    test(
      "let one request ID of one actor answer only one decision",
      /** Another request ID of the actor and the same ID of another actor both succeed. */
      async function bindRequestIds() {
        const first = await observeOne();

        const second = await observeOne(secondRequest);

        const third = await observeOne({
          ...firstRequest,
          request: "NATIVE-3",
        });

        await claim(first);

        const reused = await claim(second);

        const untouched = await read();

        const sound = await claim(second, {
          requestId: "REQUEST-2",
        });

        const otherActor = await claim(third, {
          actorId: "ACTOR-lead",
        });

        expectValue(reused, refusal("otherReply"));

        expect(untouched).toContainEqual(second);

        expectValue([sound, otherActor].map(tagOf), ["claimed", "claimed"]);
      },
    );

    /** The state from which a native report starts. */
    type Start =
      /** Nobody has claimed a reply. */
      | "pending"
      /** One reply is claimed. */
      | "intended"
      /** The claimed reply has no proven outcome. */
      | "uncertain";

    /** Bring a new decision into the start state through the steps of the store. */
    async function decisionIn(start: Start) {
      const decision = await observeOne();

      if (start !== "pending") {
        await claim(decision);
      }

      if (start === "uncertain") {
        await settle(decision, "gone");
      }

      const [stored] = await read();

      if (!stored) {
        throw Error("Missing decision");
      }

      return stored;
    }

    /** One row of the state table of the design. */
    type Settlement = {
      /** The state before the report. */
      readonly start: Start;

      /** What the native side reports. */
      readonly found: Found;

      /** The report comes from the instance that opened the request. */
      readonly sameInstance: boolean;
    };

    test.each<
      Settlement & {
        /** The final state that the report leads to. */
        readonly end: "applied" | "superseded" | "cancelled" | "lost";
      }
    >([
      {
        start: "pending",
        found: "same",
        sameInstance: true,
        end: "superseded",
      },
      {
        start: "pending",
        found: "other",
        sameInstance: false,
        end: "superseded",
      },
      {
        start: "pending",
        found: "cancelled",
        sameInstance: false,
        end: "cancelled",
      },
      {
        start: "pending",
        found: "gone",
        sameInstance: true,
        end: "lost",
      },
      {
        start: "pending",
        found: "open",
        sameInstance: false,
        end: "lost",
      },
      {
        start: "pending",
        found: "unknown",
        sameInstance: false,
        end: "lost",
      },
      {
        start: "intended",
        found: "same",
        sameInstance: false,
        end: "applied",
      },
      {
        start: "intended",
        found: "other",
        sameInstance: true,
        end: "superseded",
      },
      {
        start: "intended",
        found: "cancelled",
        sameInstance: true,
        end: "cancelled",
      },
      {
        start: "uncertain",
        found: "same",
        sameInstance: true,
        end: "applied",
      },
      {
        start: "uncertain",
        found: "other",
        sameInstance: false,
        end: "superseded",
      },
      {
        start: "uncertain",
        found: "cancelled",
        sameInstance: true,
        end: "cancelled",
      },
    ])(
      "settle $start with $found, same instance $sameInstance, as $end for good",
      /** A later report changes neither the state nor the time of the final row. */
      async function settleFinally({ start, found, sameInstance, end }) {
        const before = await decisionIn(start);

        const earliest = await clock();

        const settled = await settle(before, found, sameInstance);

        const latest = await clock();

        const stored = await rows();

        const later = await settle(before, end === "applied" ? "other" : "same");

        expectValue(settled, {
          ...before,
          state: end,
          settledAt: expect.any(Number),
        });

        expectBetween(settled.settledAt ?? 0, earliest, latest);

        expectValue(later, settled);

        expectValue(await rows(), stored);
      },
    );

    test.each<
      Settlement & {
        /** The state that stays open after the report. */
        readonly end: Start;
      }
    >([
      {
        start: "pending",
        found: "open",
        sameInstance: true,
        end: "pending",
      },
      {
        start: "pending",
        found: "unknown",
        sameInstance: true,
        end: "pending",
      },
      {
        start: "intended",
        found: "open",
        sameInstance: true,
        end: "intended",
      },
      {
        start: "intended",
        found: "open",
        sameInstance: false,
        end: "uncertain",
      },
      {
        start: "intended",
        found: "gone",
        sameInstance: true,
        end: "uncertain",
      },
      {
        start: "intended",
        found: "unknown",
        sameInstance: true,
        end: "uncertain",
      },
      {
        start: "uncertain",
        found: "open",
        sameInstance: true,
        end: "uncertain",
      },
      {
        start: "uncertain",
        found: "gone",
        sameInstance: true,
        end: "uncertain",
      },
      {
        start: "uncertain",
        found: "unknown",
        sameInstance: false,
        end: "uncertain",
      },
    ])(
      "leave $start open as $end after $found, same instance $sameInstance",
      /** Nothing but the state changes, and a later native proof still settles the row. */
      async function keepOpen({ start, found, sameInstance, end }) {
        const before = await decisionIn(start);

        const reported = await settle(before, found, sameInstance);

        const stored = await read();

        const proven = await settle(before, "cancelled");

        const expected = {
          ...before,
          state: end,
        };

        expectValue(reported, expected);

        expectValue(stored, [expected]);

        expectValue(proven.state, "cancelled");
      },
    );

    describe(
      "withdrawReply",
      /** Only the claim with this retry ID goes back, and only while nothing is recorded. */
      function describeWithdrawal() {
        test(
          "restore the row as it was before the claim and keep the audit row of the claim",
          /** The whole row is equal again, and the withdrawal adds no audit row. */
          async function restoreRow() {
            const decision = await observeOne();

            const before = await rows();

            const retry = await retryOfClaim(decision);

            const audited = await audit();

            const withdrawn = await withdraw(decision, retry);

            expectValue(withdrawn, decision);

            expectValue(await rows(), before);

            expectValue(audited.length, 1);

            expectValue(await audit(), audited);
          },
        );

        test.each<{
          /** Name who claims after the withdrawal. */
          readonly name: string;

          /** Replace one part of the claim. */
          readonly changes: Partial<Claim>;
        }>([
          {
            name: "another actor",
            changes: {
              actorId: "ACTOR-lead",
              requestId: "REQUEST-2",
            },
          },
          {
            name: "the first actor with the same request ID",
            changes: {},
          },
        ])(
          "let $name claim the decision after a withdrawal",
          /** The new claim is no replay and no conflict. */
          async function claimAgain({ changes }) {
            const decision = await observeOne();

            const retry = await retryOfClaim(decision);

            await withdraw(decision, retry);

            const next = await claim(decision, changes);

            expectValue(next, {
              _tag: "claimed",
              decision: intendedDecision(decision, claimOf(decision, changes)),
            });
          },
        );

        test(
          "keep a claim that is withdrawn with another retry ID",
          /** Nothing changes, and the retry ID of the claim withdraws it. */
          async function keepOtherRetry() {
            const decision = await observeOne();

            const retry = await retryOfClaim(decision);

            const before = await rows();

            const kept = await withdraw(decision, "00000000-0000-0000-0000-000000000000");

            const left = await rows();

            const withdrawn = await withdraw(decision, retry);

            expectValue(kept, intendedDecision(decision, claimOf(decision)));

            expectValue(left, before);

            expectValue(withdrawn, decision);
          },
        );

        test.each<{
          /** What the native side reported before the withdrawal. */
          readonly found: Found;

          /** The state that the report led to. */
          readonly end: "applied" | "uncertain";
        }>([
          {
            found: "same",
            end: "applied",
          },
          {
            found: "gone",
            end: "uncertain",
          },
        ])(
          "keep a row that was settled as $end before a late withdrawal",
          /** The reply stays, while a claim without a report is withdrawn beside it. */
          async function keepSettled({ found, end }) {
            const decision = await observeOne();

            const sound = await observeOne(secondRequest);

            const retry = await retryOfClaim(decision);

            const soundRetry = await retryOfClaim(sound, {
              requestId: "REQUEST-sound",
            });

            const settled = await settle(decision, found);

            const before = await rows();

            const late = await withdraw(decision, retry);

            const left = await rows();

            const withdrawn = await withdraw(sound, soundRetry);

            expectValue(settled.state, end);

            expectValue(late, settled);

            expectValue(left, before);

            expectValue(withdrawn, sound);
          },
        );

        test(
          "keep the claim of another actor on a second withdrawal with the old retry ID",
          /** The new claim has its own retry ID, which alone withdraws it. */
          async function keepNextClaim() {
            const decision = await observeOne();

            const first = await retryOfClaim(decision);

            await withdraw(decision, first);

            const changes = {
              actorId: "ACTOR-lead",
              requestId: "REQUEST-2",
            };

            const second = await retryOfClaim(decision, changes);

            const before = await rows();

            const repeated = await withdraw(decision, first);

            const left = await rows();

            const withdrawn = await withdraw(decision, second);

            expectValue(repeated, {
              ...intendedDecision(decision, claimOf(decision, changes)),
              retry: second,
            });

            expectValue(left, before);

            expectValue(withdrawn, decision);
          },
        );
      },
    );

    test(
      "audit one entry for each claim without any text of the question or the answer",
      /** A replay and a refused claim add nothing. */
      async function auditClaims() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const decision = await observeOne();

        await claim(decision, {
          reply: once,
        });

        await claim(decision);

        await claim(decision);

        const dump = await database().runPromise(
          sql`select jsonb_agg(to_jsonb(audit))::text as text from tessera_audit audit`,
        );

        expectValue(await audit(), [
          {
            project_id: "PROJECT-a",
            request_id: "REQUEST-1",
            approval_id: null,
            actor_id: "ACTOR-owner",
            action: "write.answer",
            target: decision.decisionId,
            policy: "client-v1",
            event: "answer",
            result: "allowed",
            reason: "allow",
            operation_id: null,
          },
        ]);

        expect(JSON.stringify(dump)).not.toMatch(/QUESTION|ANSWER/u);
      },
    );

    /** Catch the failure of one store step. */
    function failureOf<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
      return database().runPromise(Effect.flip(step));
    }

    /** Call a store step while the caller holds a transaction. */
    async function failureInside<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(Effect.flip(sql.withTransaction(step)));
    }

    /** Prepare one pending and one intended row and name the three writing steps on them. */
    async function writingSteps() {
      const pending = await observeOne();

      const intended = await observeOne(secondRequest);

      await claim(intended, {
        requestId: "REQUEST-intended",
      });

      return {
        observing: observeDecisions(
          firstRun,
          [
            {
              ...firstRequest,
              request: "NATIVE-3",
            },
          ],
          windowSeconds,
        ),
        claiming: claimReply(keyOf(pending), claimOf(pending)),
        settling: settleDecision(keyOf(intended), {
          found: "same",
          sameInstance: true,
        }),
      };
    }

    test(
      "block every writing step inside a transaction of the caller",
      /** Nothing is written, and the same steps succeed outside of the transaction. */
      async function blockInsideTransaction() {
        const { observing, claiming, settling } = await writingSteps();

        const claimedToWithdraw = await observeOne({
          ...firstRequest,
          request: "NATIVE-4",
        });

        const retry = await retryOfClaim(claimedToWithdraw, {
          requestId: "REQUEST-withdrawn",
        });

        const withdrawing = withdrawReply(keyOf(claimedToWithdraw), retry);

        const before = {
          rows: await rows(),
          audit: await audit(),
        };

        const failures = [
          await failureInside(observing),
          await failureInside(claiming),
          await failureInside(settling),
          await failureInside(withdrawing),
        ];

        const after = {
          rows: await rows(),
          audit: await audit(),
        };

        const observed = await database().runPromise(observing);

        const claimed = await database().runPromise(claiming);

        const settled = await database().runPromise(settling);

        const withdrawn = await database().runPromise(withdrawing);

        expectValue(failures.map(tagOf), Array(4).fill("GuidedBlocked"));

        expectValue(after, before);

        expectValue([observed.length, claimed._tag, settled.state], [1, "claimed", "applied"]);

        expectValue(withdrawn, claimedToWithdraw);
      },
    );

    test(
      "block every writing step on a held restore",
      /** Nothing is written, and the same steps succeed once the mark is gone. */
      async function blockRestoredCopy() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const { observing, claiming, settling } = await writingSteps();

        const claimedToWithdraw = await observeOne({
          ...firstRequest,
          request: "NATIVE-4",
        });

        const retry = await retryOfClaim(claimedToWithdraw, {
          requestId: "REQUEST-withdrawn",
        });

        const withdrawing = withdrawReply(keyOf(claimedToWithdraw), retry);

        const before = {
          rows: await rows(),
          audit: await audit(),
        };

        await database().runPromise(holdRestore);

        const failures = [
          await failureOf(observing),
          await failureOf(claiming),
          await failureOf(settling),
          await failureOf(withdrawing),
        ];

        const after = {
          rows: await rows(),
          audit: await audit(),
        };

        await database().runPromise(sql`drop table public.tessera_restore_hold`);

        const observed = await database().runPromise(observing);

        const claimed = await database().runPromise(claiming);

        const settled = await database().runPromise(settling);

        const withdrawn = await database().runPromise(withdrawing);

        expectValue(failures.map(tagOf), Array(4).fill("GuidedBlocked"));

        expectValue(after, before);

        expectValue([observed.length, claimed._tag, settled.state], [1, "claimed", "applied"]);

        expectValue(withdrawn, claimedToWithdraw);
      },
    );

    test(
      "keep an intended row with its reply and retry ID across a reconnect",
      /** A new connection reads the same row. */
      async function keepIntent() {
        const decision = await observeOne();

        await claim(decision);

        const before = await read();

        await reconnect();

        expectValue(await read(), before);

        expectValue(before, [intendedDecision(decision, claimOf(decision))]);
      },
    );
  },
);
