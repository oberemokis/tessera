import { Effect, Redacted, Result, type Scope, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { describe, expect, test } from "vitest";
import type { NativeRequest, Reply, Shown } from "./core/decision.ts";
import { jsonDigest } from "./digest.ts";
import { actGuided, readGuided } from "./guided.ts";
import { changeDuringInsert, initial, listen, sessionGrant } from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import { answerPending, listPending } from "./local-decisions.ts";
import { createRegistry } from "./runtime/adapters.ts";
import type { SentReply } from "./runtime/decisions.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { readDecisions } from "./state/postgres-decisions.ts";
import {
  answerAudit,
  askColour,
  askPush,
  blue,
  colourQuestion,
  dismiss,
  driveToSession,
  key,
  once,
  openLaunch,
  openWorld,
  pendingOf,
  pushPermission,
  receiptOf,
  red,
  replyTo,
  type Seen,
  storedStates,
  type World,
} from "./local-decisions-fixture.ts";

/** Register one scenario that runs in a fresh world. */
type Scenario = (
  title: string,
  body: (world: World) => Effect.Effect<void, unknown, SqlClient.SqlClient | Scope.Scope>,
) => void;

/** Read the retry ID that a stored decision holds. */
function retryOf({ retry }: Effect.Success<ReturnType<typeof readDecisions>>[number]) {
  return retry;
}

/** Read the retry IDs that the claims saved, with null for a row without a claim. */
const savedRetries = Effect.gen(
  /** Read the rows in the order of their creation. */
  function* readRetries() {
    const decisions = yield* readDecisions(key);

    return decisions.map(retryOf);
  },
);

/** Read the retry ID under which a reply was sent. */
function sentRetry({ retry }: Pick<SentReply, "retry">) {
  return retry;
}

/** Describe the one native send of a reply. */
function sendOf(request: NativeRequest, reply: Reply) {
  return {
    request,
    reply,
    retry: expect.any(String),
  };
}

/** Describe a request whose operation went on this often. */
function continuedTimes(request: NativeRequest, times: number) {
  return {
    request,
    times,
  };
}

/** Describe the refusal of a claim with its reason. */
function conflict(reason: string) {
  return {
    _tag: "Conflict",
    reason,
  };
}

/** Describe a question that waits and that the reading client may answer. */
function waitingDecision(shown: Shown, source: string, consequence: string) {
  return {
    decisionId: expect.stringMatching(/^DECISION-/u),
    source,
    kind: shown.kind,
    consequence,
    shown,
    seen: jsonDigest(shown),
    deadline: expect.any(Number),
    state: "pending",
    canAnswer: true,
  };
}

/** Check what two clients of one execution see of each other. */
function sharedViewCases(scenario: Scenario) {
  scenario(
    "shows two clients the same requests with choices, digest, deadline and consequence",
    Effect.fn(
      /** Both lists are equal, also in the ID and the deadline that the first list fixed. */
      function* listsSameRequests(world: World) {
        askColour(world);

        askPush(world);

        world.controlled.ask({
          source: "orca",
          session: "native-session",
          request: "worker-1",
          shown: colourQuestion,
        });

        const first = yield* listPending(world.first, key);

        const second = yield* listPending(world.second, key);

        expect(second).toStrictEqual(first);

        expect(first).toStrictEqual({
          decisions: [
            waitingDecision(colourQuestion, "opencode", "The session continues with this answer."),
            waitingDecision(
              pushPermission,
              "opencode",
              "The tool runs once. This is no Tessera approval.",
            ),
            waitingDecision(colourQuestion, "orca", "The worker continues with this answer."),
          ],
          route: "tessera",
          missing: [],
        });

        expect(world.controlled.sent()).toStrictEqual([]);
      },
    ),
  );

  scenario(
    "gives both clients the outcome of one answer with one send, receipt and audit entry",
    Effect.fn(
      /** The claiming client alone gets the receipt. The other one reads the same state. */
      function* sharesOneOutcome(world: World) {
        const request = askColour(world);

        const mine = yield* pendingOf(world.first);

        const theirs = yield* pendingOf(world.second);

        const receipt = yield* answerPending(world.second, replyTo(theirs, "REQUEST-a", red));

        const claimed = yield* pendingOf(world.second);

        const other = yield* pendingOf(world.first);

        expect(receipt).toStrictEqual(receiptOf(mine.decisionId, "REQUEST-a", red));

        expect(claimed.receipt).toStrictEqual(receipt);

        expect(other).not.toHaveProperty("receipt");

        expect(other).toStrictEqual(Struct.omit(claimed, ["receipt"]));

        expect(other).toMatchObject({
          state: "applied",
          canAnswer: false,
        });

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);

        expect(yield* answerAudit).toStrictEqual([
          {
            actorId: initial.approverId,
            requestId: "REQUEST-a",
            target: mine.decisionId,
            event: "answer",
            result: "allowed",
          },
        ]);
      },
    ),
  );

  scenario(
    "returns the same receipt for the same request ID and reply and sends nothing again",
    Effect.fn(
      /** A repeat reads the saved claim. */
      function* repeatsOneReceipt(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const input = replyTo(decision, "REQUEST-a", red);

        const receipt = yield* answerPending(world.first, input);

        const repeated = yield* answerPending(world.first, input);

        const changed = yield* Effect.flip(
          answerPending(world.first, replyTo(decision, "REQUEST-a", blue)),
        );

        expect(repeated).toStrictEqual(receipt);

        expect(changed).toStrictEqual(conflict("otherReply"));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);

        expect(yield* answerAudit).toHaveLength(1);
      },
    ),
  );
}

/** Run two calls at once and keep both outcomes. */
function atOnce<A, E, R, B, F, Q>(one: Effect.Effect<A, E, R>, other: Effect.Effect<B, F, Q>) {
  return Effect.all([Effect.result(one), Effect.result(other)], {
    concurrency: 2,
  });
}

/** Race the answer of one client against another reply, and check what both clients then read. */
const raceReplies = Effect.fn(function* (world: World, rival: Reply) {
  const request = askColour(world);

  const mine = yield* pendingOf(world.first);

  const theirs = yield* pendingOf(world.second);

  const [first, second] = yield* atOnce(
    answerPending(world.first, replyTo(mine, "REQUEST-a", red)),
    answerPending(world.second, replyTo(theirs, "REQUEST-b", rival)),
  );

  const isFirst = Result.isSuccess(first);

  const winner = isFirst ? red : rival;

  const requestId = isFirst ? "REQUEST-a" : "REQUEST-b";

  expect(isFirst ? first : second).toStrictEqual(
    Result.succeed(receiptOf(mine.decisionId, requestId, winner)),
  );

  expect(isFirst ? second : first).toStrictEqual(Result.fail(conflict("settled")));

  const seenByFirst = yield* pendingOf(world.first);

  const seenBySecond = yield* pendingOf(world.second);

  expect(Struct.omit(seenByFirst, ["receipt"])).toStrictEqual(
    Struct.omit(seenBySecond, ["receipt"]),
  );

  expect(seenByFirst.state).toBe("applied");

  expect(world.controlled.sent()).toStrictEqual([sendOf(request, winner)]);

  expect(world.controlled.continued()).toStrictEqual([
    continuedTimes(request, winner.kind === "dismiss" ? 0 : 1),
  ]);
});

/** Cancel the run of a world, as its operator does. */
function cancelRun({ host, ticket }: World) {
  return actGuided(host, ticket, "cancel");
}

/** Check that only one of two competing effects on a request ever takes place. */
function oneWinnerCases(scenario: Scenario) {
  scenario(
    "lets one of two replies at once take effect",
    Effect.fn(
      /** The slower client learns that the decision is settled. */
      function* racesTwoReplies(world: World) {
        yield* raceReplies(world, blue);
      },
    ),
  );

  scenario(
    "lets either a reply or a dismissal take effect",
    Effect.fn(
      /** A dismissal competes like any other reply. */
      function* racesDismissal(world: World) {
        yield* raceReplies(world, dismiss);
      },
    ),
  );

  scenario(
    "sends at most the one claimed reply while the run is cancelled",
    Effect.fn(
      /** The cancellation succeeds in every order, and both clients read one stored state. */
      function* racesCancellation(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const [, cancelled] = yield* atOnce(
          answerPending(world.first, replyTo(decision, "REQUEST-a", red)),
          cancelRun(world),
        );

        expect(Result.isSuccess(cancelled)).toBe(true);

        expect([[], [sendOf(request, red)]]).toContainEqual(world.controlled.sent());

        expect(world.controlled.continued()).toStrictEqual([
          continuedTimes(request, world.controlled.sent().length),
        ]);

        const mine = yield* pendingOf(world.first);

        const theirs = yield* pendingOf(world.second);

        expect(Struct.omit(theirs, ["receipt"])).toStrictEqual(Struct.omit(mine, ["receipt"]));
      },
    ),
  );

  scenario(
    "sends nothing after a saved cancellation",
    Effect.fn(
      /** The request stays open natively, so a native reply still wins. */
      function* repliesAfterCancellation(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        yield* cancelRun(world);

        const refusal = yield* Effect.flip(
          answerPending(world.first, replyTo(decision, "REQUEST-a", red)),
        );

        expect(refusal).toStrictEqual(conflict("stale"));

        expect(yield* storedStates).toStrictEqual(["pending"]);

        expect(yield* savedRetries).toStrictEqual([null]);

        expect(yield* answerAudit).toStrictEqual([]);

        expect(world.controlled.sent()).toStrictEqual([]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 0)]);

        expect(world.controlled.answerNatively(request, blue)).toBe(true);
      },
    ),
  );

  scenario(
    "reports a native answer that wins between the claim and the send",
    Effect.fn(
      /** Both clients read the native outcome, and the claimed reply has no effect. */
      function* losesToNativeAnswer(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        let natively = false;

        world.controlled.beforeNextSend(
          Effect.sync(
            /** Answer in the native prompt before the reply arrives. */
            function answerFirst() {
              natively = world.controlled.answerNatively(request, blue);
            },
          ),
        );

        const receipt = yield* answerPending(world.first, replyTo(decision, "REQUEST-a", red));

        const other = yield* pendingOf(world.second);

        expect(natively).toBe(true);

        expect(receipt).toStrictEqual(
          receiptOf(decision.decisionId, "REQUEST-a", red, "superseded"),
        );

        expect(other).toMatchObject({
          state: "superseded",
          canAnswer: false,
        });

        expect(world.controlled.sent()).toStrictEqual([]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);
      },
    ),
  );

  scenario(
    "leaves a native answer without effect after the reply of a client",
    Effect.fn(
      /** The native prompt is too late. */
      function* winsOverNativeAnswer(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const receipt = yield* answerPending(world.first, replyTo(decision, "REQUEST-a", red));

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", red));

        expect(world.controlled.answerNatively(request, blue)).toBe(false);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);
      },
    ),
  );
}

/** Answer as the second client, who has not replied to anything yet. */
function answerAsSecond(
  { second }: World,
  decision: Pick<Seen, "decisionId" | "seen">,
  requestId: string,
) {
  return answerPending(second, replyTo(decision, requestId, red));
}

/** Read the plan digest under which a request was stored. */
const storedPlan = Effect.fn(function* (decisionId: string) {
  const decisions = yield* readDecisions(key);

  /** The row of the wanted decision. */
  function isWanted(row: (typeof decisions)[number]) {
    return row.decisionId === decisionId;
  }

  const found = decisions.find(isWanted);

  if (found === undefined) {
    return yield* Effect.die(Error("The decision is not stored."));
  }

  return found.planDigest;
});

/** Pretend that a request was stored under this plan, as after a change of the plan. */
const storePlan = Effect.fn(function* (decisionId: string, planDigest: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_decisions set plan_digest=${planDigest}
    where decision_id=${decisionId}`;
});

/** Grant everything except the answer to a question. */
function allowWithoutQuestions({ operation }: Parameters<ClientSession["allow"]>[0]) {
  return operation !== "answerQuestion";
}

/** Check that an outdated or unauthorized reply is refused and sends nothing. */
function staleCases(scenario: Scenario) {
  scenario(
    "refuses a reply to another text than the stored one",
    Effect.fn(
      /** The same call with the seen digest succeeds. */
      function* refusesOtherText(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const refusal = yield* Effect.flip(
          answerAsSecond(
            world,
            {
              ...decision,
              seen: jsonDigest(pushPermission),
            },
            "REQUEST-a",
          ),
        );

        expect(refusal).toStrictEqual(conflict("stale"));

        expect(world.controlled.sent()).toStrictEqual([]);

        const receipt = yield* answerAsSecond(world, decision, "REQUEST-b");

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-b", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );

  scenario(
    "refuses a reply after the plan of the run changed",
    Effect.fn(
      /** The same call succeeds under the plan of the request. */
      function* refusesOtherPlan(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const present = yield* storedPlan(decision.decisionId);

        yield* storePlan(decision.decisionId, jsonDigest("another plan"));

        const refusal = yield* Effect.flip(answerAsSecond(world, decision, "REQUEST-a"));

        expect(refusal).toStrictEqual(conflict("stale"));

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* storePlan(decision.decisionId, present);

        const receipt = yield* answerAsSecond(world, decision, "REQUEST-b");

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-b", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );

  scenario(
    "does not find another decision ID",
    Effect.fn(
      /** The same call with the listed ID succeeds. */
      function* refusesOtherDecision(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const refusal = yield* Effect.flip(
          answerAsSecond(
            world,
            {
              ...decision,
              decisionId: "DECISION-00000000-0000-0000-0000-000000000000",
            },
            "REQUEST-a",
          ),
        );

        expect(refusal).toStrictEqual({
          _tag: "Missing",
        });

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* answerAsSecond(world, decision, "REQUEST-b");

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );

  scenario(
    "refuses a reply after the deadline and leaves the request open",
    Effect.fn(
      /** A decision within its window succeeds beside the late one. */
      function* refusesLateReply(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const sql = yield* SqlClient.SqlClient;

        yield* sql`update tessera_decisions set deadline=clock_timestamp()-interval '1 second'
          where decision_id=${decision.decisionId}`;

        const refusal = yield* Effect.flip(answerAsSecond(world, decision, "REQUEST-a"));

        expect(refusal).toStrictEqual(conflict("expired"));

        expect(world.controlled.sent()).toStrictEqual([]);

        const next = askColour(world, "question-2");

        const view = yield* listPending(world.second, key);

        const [, open] = view.decisions;

        if (open === undefined) {
          return yield* Effect.die(Error("The second question is not listed."));
        }

        yield* answerAsSecond(world, open, "REQUEST-b");

        expect(world.controlled.sent()).toStrictEqual([sendOf(next, red)]);

        expect(world.controlled.answerNatively(request, blue)).toBe(true);
      },
    ),
  );

  scenario(
    "refuses an actor without the grant for a question",
    Effect.fn(
      /** The actor with the grant sends the same reply. */
      function* refusesWithoutGrant(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const limited: ClientSession = {
          ...world.second,
          allow: allowWithoutQuestions,
        };

        const listed = yield* pendingOf(limited);

        const refusal = yield* Effect.flip(
          answerPending(limited, replyTo(decision, "REQUEST-a", red)),
        );

        expect(listed).toStrictEqual({
          ...decision,
          canAnswer: false,
        });

        expect(refusal).toStrictEqual({
          _tag: "Denied",
        });

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* answerPending(world.first, replyTo(decision, "REQUEST-a", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );
}

/** Grant everything except the decision about a permission. */
function allowWithoutPermissions({ operation }: Parameters<ClientSession["allow"]>[0]) {
  return operation !== "answerPermission";
}

/** Check that the grant of one kind of reply is separate from the grant of the other kind. */
function permissionGrantCases(scenario: Scenario) {
  scenario(
    "refuses an actor without the grant for a permission",
    Effect.fn(
      /** The actor with the grant decides the same request. */
      function* refusesWithoutPermissionGrant(world: World) {
        const request = askPush(world);

        const decision = yield* pendingOf(world.first, pushPermission);

        const limited: ClientSession = {
          ...world.second,
          allow: allowWithoutPermissions,
        };

        const refusal = yield* Effect.flip(
          answerPending(limited, replyTo(decision, "REQUEST-a", once)),
        );

        expect(refusal).toStrictEqual({
          _tag: "Denied",
        });

        expect(world.controlled.sent()).toStrictEqual([]);

        const receipt = yield* answerPending(world.first, replyTo(decision, "REQUEST-a", once));

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", once));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, once)]);
      },
    ),
  );
}

/** Let the process end after the claim and before the send. */
function endBeforeSend({ controlled }: World) {
  controlled.beforeNextSend(Effect.die(Error("The process ends before the send.")));
}

/** Claim a reply in a call that never returns an outcome. */
const interrupted = Effect.fn(function* (world: World, prepare: (world: World) => void) {
  const request = askColour(world);

  const decision = yield* pendingOf(world.first);

  const input = replyTo(decision, "REQUEST-a", red);

  prepare(world);

  const ended = yield* Effect.exit(answerPending(world.first, input));

  expect(ended._tag).toBe("Failure");

  expect(yield* storedStates).toStrictEqual(["intended"]);

  return {
    request,
    decision,
    input,
  };
});

/** Arm the process to end after the native side took the reply. */
function endAfterSend({ endProcessAfterNextSend }: World) {
  endProcessAfterNextSend();
}

/** Check that an interrupted reply never takes effect twice. */
function interruptedCases(scenario: Scenario) {
  scenario(
    "sends the saved reply once on the next call after a process ended before the send",
    Effect.fn(
      /** The repeat of the same actor finds the request open on the same instance. */
      function* resendsSavedReply(world: World) {
        const { request, decision, input } = yield* interrupted(world, endBeforeSend);

        expect(world.controlled.sent()).toStrictEqual([]);

        const saved = yield* savedRetries;

        const receipt = yield* answerPending(world.first, input);

        const repeated = yield* answerPending(world.first, input);

        expect(world.controlled.sent().map(sentRetry)).toStrictEqual(saved);

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", red));

        expect(repeated).toStrictEqual(receipt);

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);

        expect(yield* answerAudit).toHaveLength(1);
      },
    ),
  );

  scenario(
    "keeps the saved reply unsent when the run is cancelled before the repeat",
    Effect.fn(
      /** The first scenario of this group sends the same repeat of a run that goes on. */
      function* refusesResendAfterCancel(world: World) {
        const { input } = yield* interrupted(world, endBeforeSend);

        yield* actGuided(world.host, world.ticket, "cancel");

        const refusal = yield* Effect.flip(answerPending(world.first, input));

        expect(refusal).toStrictEqual(conflict("stale"));

        expect(world.controlled.sent()).toStrictEqual([]);

        expect(yield* storedStates).toStrictEqual(["intended"]);
      },
    ),
  );

  scenario(
    "gives applied and sends nothing after the answer of the native side was lost",
    Effect.fn(
      /** The next call only looks the outcome up. */
      function* readsLostReport(world: World) {
        const { request, decision, input } = yield* interrupted(world, endAfterSend);

        const receipt = yield* answerPending(world.first, input);

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);
      },
    ),
  );

  scenario(
    "settles a lost report when the native side fails the send",
    Effect.fn(
      /** A failed send is no outcome, so the lookup decides within the same call. */
      function* looksUpFailedSend(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        world.controlled.loseNextReply();

        const receipt = yield* answerPending(world.first, replyTo(decision, "REQUEST-a", red));

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );

  scenario(
    "reports uncertain and sends nothing after a restart that followed a claim",
    Effect.fn(
      /** Another instance cannot prove that the reply had no effect. */
      function* restartsAfterClaim(world: World) {
        const { decision, input } = yield* interrupted(world, endBeforeSend);

        world.controlled.restart();

        const receipt = yield* answerPending(world.first, input);

        const other = yield* pendingOf(world.second);

        expect(receipt).toStrictEqual(
          receiptOf(decision.decisionId, "REQUEST-a", red, "uncertain"),
        );

        expect(other).toMatchObject({
          state: "uncertain",
          canAnswer: false,
        });

        expect(world.controlled.sent()).toStrictEqual([]);
      },
    ),
  );

  scenario(
    "reports lost after a restart before any claim",
    Effect.fn(
      /** The wait ended with its instance, so no client can claim a reply. */
      function* restartsBeforeClaim(world: World) {
        askColour(world);

        const decision = yield* pendingOf(world.first);

        world.controlled.restart();

        const other = yield* pendingOf(world.second);

        const refusal = yield* Effect.flip(answerAsSecond(world, decision, "REQUEST-a"));

        expect(other).toMatchObject({
          decisionId: decision.decisionId,
          state: "lost",
          canAnswer: false,
        });

        expect(refusal).toStrictEqual(conflict("settled"));

        expect(world.controlled.sent()).toStrictEqual([]);
      },
    ),
  );
}

/** Check that the request of a world still waits and that nothing was sent for it. */
function expectStillOpen({ controlled }: World, request: NativeRequest, native: Reply) {
  expect(controlled.sent()).toStrictEqual([]);

  expect(controlled.continued()).toStrictEqual([continuedTimes(request, 0)]);

  expect(controlled.answerNatively(request, native)).toBe(true);
}

/** Refuse a reply without content, then accept the same call with a value. */
const refusesValue = Effect.fn(function* (world: World, value: string | undefined) {
  const request = askColour(world);

  const decision = yield* pendingOf(world.first);

  const values: Record<string, string> =
    value === undefined
      ? {}
      : {
          colour: value,
        };

  const refusal = yield* Effect.flip(
    answerPending(
      world.first,
      replyTo(decision, "REQUEST-a", {
        kind: "answer",
        values,
      }),
    ),
  );

  expect(refusal).toStrictEqual(conflict("invalid"));

  expect(world.controlled.sent()).toStrictEqual([]);

  expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 0)]);

  yield* answerPending(world.first, replyTo(decision, "REQUEST-b", red));

  expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
});

/** Check that nothing answers a request unless an actor does. */
function noDefaultCases(scenario: Scenario) {
  scenario(
    "sends nothing when a client only lists",
    Effect.fn(
      /** Reading is never an answer. */
      function* onlyLists(world: World) {
        const request = askColour(world);

        yield* listPending(world.first, key);

        yield* listPending(world.second, key);

        expectStillOpen(world, request, blue);
      },
    ),
  );

  scenario(
    "sends nothing when a deadline passes",
    Effect.fn(
      /** A late list leaves the native wait as it is. */
      function* letsDeadlinePass(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const sql = yield* SqlClient.SqlClient;

        yield* sql`update tessera_decisions set deadline=clock_timestamp()-interval '1 second'
          where decision_id=${decision.decisionId}`;

        yield* listPending(world.second, key);

        expectStillOpen(world, request, blue);
      },
    ),
  );

  scenario(
    "refuses an answer without any value",
    Effect.fn(
      /** A missing field gets no default. */
      function* refusesNoValue(world: World) {
        yield* refusesValue(world, undefined);
      },
    ),
  );

  scenario(
    "refuses a blank text",
    Effect.fn(
      /** White space is no answer. */
      function* refusesBlank(world: World) {
        yield* refusesValue(world, "   ");
      },
    ),
  );

  scenario(
    "refuses an answer to a permission request",
    Effect.fn(
      /** No text passes for a permission. */
      function* refusesAnswerAsPermission(world: World) {
        const request = askPush(world);

        const decision = yield* pendingOf(world.first, pushPermission);

        const refusal = yield* Effect.flip(
          answerPending(world.first, replyTo(decision, "REQUEST-a", red)),
        );

        expect(refusal).toStrictEqual(conflict("invalid"));

        expect(world.controlled.sent()).toStrictEqual([]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 0)]);

        yield* answerPending(world.first, replyTo(decision, "REQUEST-b", once));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, once)]);
      },
    ),
  );
}

/** Receive the listener of one client. */
type Listener = Effect.Success<ReturnType<typeof listen>>;

/** The path under which the decisions of an execution are listed. */
function listPath(executionId: string = key.executionId) {
  return `/v1/projects/${key.projectId}/runs/${key.runId}/executions/${executionId}/decisions`;
}

/** The path under which a reply is sent. */
const answerPath = "/v1/decisions/answer";

/** The path of a command whose malformed body shows the plain refusal of the API. */
const startPath = "/v1/start";

/** Send one HTTP request and keep everything of the answer that can tell something. */
function exchange({ server }: Listener, path: string, body?: unknown) {
  /** Post a body if there is one, and otherwise read the path. */
  async function send() {
    const response = await fetch(server.origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${Redacted.value(server.token)}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });

    const headers = new Headers(response.headers);

    // The time of the answer is the one header that differs between equal answers.
    headers.delete("date");

    return {
      status: response.status,
      headers: Object.fromEntries(headers),
      body: await response.text(),
    };
  }

  return Effect.promise(send);
}

/** Receive what one HTTP request gave. */
type Exchange = Effect.Success<ReturnType<typeof exchange>>;

/** Read a value as a client receives it over JSON. */
function overJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** Read the JSON body of an answer. */
function bodyOf({ body }: Exchange): unknown {
  return JSON.parse(body);
}

/** Require a refusal that equals the one for something absent and that names no content. */
function expectHidden(observed: Exchange, absent: Exchange) {
  expect(observed).toStrictEqual(absent);

  expect(observed.status).toBe(404);

  for (const secret of ["Which colour", "red", "blue", "DECISION-", "REQUEST-"]) {
    expect(observed.body).not.toContain(secret);
  }
}

/**
 * Listen for the first client under a grant that can end, beside one listed question. Keep the
 * answers for an execution and for a decision that do not exist, read while the grant still holds.
 */
const openRevocable = Effect.fn(function* (world: World) {
  const request = askColour(world);

  const decision = yield* pendingOf(world.first);

  const grant = sessionGrant();

  const api = yield* listen({
    ...world.first,
    allow: grant.allow,
  });

  const input = replyTo(decision, "REQUEST-a", red);

  const absentList = yield* exchange(api, listPath("EXEC-unknown"));

  const absentAnswer = yield* exchange(api, answerPath, {
    ...input,
    decisionId: "DECISION-00000000-0000-0000-0000-000000000000",
    requestId: "REQUEST-absent",
  });

  return {
    request,
    decision,
    grant,
    api,
    input,
    absentList,
    absentAnswer,
  };
});

/** Let another authorized client answer the request that a revoked one could not. */
const resolveAsSecond = Effect.fn(function* (
  world: World,
  request: NativeRequest,
  decision: Pick<Seen, "decisionId" | "seen">,
) {
  const receipt = yield* answerAsSecond(world, decision, "REQUEST-second");

  expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-second", red));

  expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
});

/** Check that a client without access any more learns nothing and changes nothing. */
function revokedCases(scenario: Scenario) {
  scenario(
    "hides list and reply after the grant ended",
    Effect.fn(
      /** The grant ends before the calls. */
      function* revokedBefore(world: World) {
        const open = yield* openRevocable(world);

        const listed = yield* exchange(open.api, listPath());

        expect(listed.status).toBe(200);

        open.grant.revoke();

        expectHidden(yield* exchange(open.api, listPath()), open.absentList);

        expectHidden(yield* exchange(open.api, answerPath, open.input), open.absentAnswer);

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* resolveAsSecond(world, open.request, open.decision);
      },
    ),
  );

  scenario(
    "hides the list when the grant ends during the load",
    Effect.fn(
      /** The grant ends while the native side is listed. */
      function* revokedDuringLoad(world: World) {
        const open = yield* openRevocable(world);

        world.native.duringNextList(open.grant.revoke);

        expectHidden(yield* exchange(open.api, listPath()), open.absentList);

        yield* resolveAsSecond(world, open.request, open.decision);
      },
    ),
  );

  scenario(
    "sends nothing when the grant ends between the claim and the send",
    Effect.fn(
      /** The call sent nothing and withdraws its claim, so another client can answer. */
      function* revokedBeforeSend(world: World) {
        const open = yield* openRevocable(world);

        const refused = yield* changeDuringInsert(
          exchange(open.api, answerPath, open.input),
          Effect.sync(open.grant.revoke),
          "tessera_audit",
        );

        expectHidden(refused, open.absentAnswer);

        expect(yield* storedStates).toStrictEqual(["pending"]);

        // The claim was committed before its withdrawal. The denial names no decision.
        expect(yield* answerAudit).toMatchObject([
          {
            target: open.input.decisionId,
            result: "allowed",
          },
          {
            target: "redacted",
            result: "denied",
          },
        ]);

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* resolveAsSecond(world, open.request, open.decision);
      },
    ),
  );

  scenario(
    "hides the receipt when the grant ends before it",
    Effect.fn(
      /** The reply took effect, and the other client reads its outcome. */
      function* revokedBeforeReceipt(world: World) {
        const open = yield* openRevocable(world);

        // The send follows the last check of access, so the reply still takes effect.
        world.controlled.beforeNextSend(Effect.sync(open.grant.revoke));

        expectHidden(yield* exchange(open.api, answerPath, open.input), open.absentAnswer);

        const other = yield* pendingOf(world.second);

        expect(other).not.toHaveProperty("receipt");

        expect(other).toMatchObject({
          decisionId: open.decision.decisionId,
          state: "applied",
        });

        expect(world.controlled.sent()).toStrictEqual([sendOf(open.request, red)]);
      },
    ),
  );

  scenario(
    "hides the receipt of a replay after the grant ended",
    Effect.fn(
      /** The same call gave the receipt before. */
      function* revokedBeforeReplay(world: World) {
        const open = yield* openRevocable(world);

        const accepted = yield* exchange(open.api, answerPath, open.input);

        expect(accepted.status).toBe(200);

        open.grant.revoke();

        expectHidden(yield* exchange(open.api, answerPath, open.input), open.absentAnswer);

        expect(world.controlled.sent()).toStrictEqual([sendOf(open.request, red)]);
      },
    ),
  );
}

/** Check that a missing capability leaves the request waiting and says what is missing. */
function capabilityCases(scenario: Scenario) {
  scenario(
    "names the missing capability while the host is away and keeps the wait",
    Effect.fn(
      /** The host returns with the same row and sends no second prompt. */
      function* hostAway(world: World) {
        const request = askColour(world);

        const before = yield* listPending(world.first, key);

        const run = yield* readGuided(world.host, world.ticket);

        const away: ClientSession = {
          ...world.first,
          guided: {
            ...world.host,
            executors: Result.getOrThrow(createRegistry([world.runtime.executor()])),
          },
        };

        const during = yield* listPending(away, key);

        const decision = yield* pendingOf(away);

        const refusal = yield* Effect.flip(
          answerPending(away, replyTo(decision, "REQUEST-a", red)),
        );

        const unchanged = yield* readGuided(world.host, world.ticket);

        const after = yield* listPending(world.first, key);

        expect(during).toStrictEqual({
          decisions: before.decisions.map(unanswerable),
          route: "host-only",
          missing: ["decisions"],
        });

        expect(refusal).toStrictEqual(conflict("unsupported"));

        expect(unchanged).toStrictEqual(run);

        expect(after).toStrictEqual(before);

        expect(world.runtime.prompts()).toBe(1);

        expectStillOpen(world, request, blue);
      },
    ),
  );

  scenario(
    "keeps the saved decision while its host cannot be asked",
    Effect.fn(
      /** The adapter is bound, but no question to its host gets an answer. */
      function* hostUnasked(world: World) {
        const request = askColour(world);

        const before = yield* listPending(world.first, key);

        const run = yield* readGuided(world.host, world.ticket);

        world.controlled.loseHost("UnknownOutcome");

        const during = yield* listPending(world.first, key);

        const unchanged = yield* readGuided(world.host, world.ticket);

        world.controlled.restoreHost();

        const after = yield* listPending(world.first, key);

        expect(during).toStrictEqual({
          decisions: before.decisions.map(unanswerable),
          route: "host-only",
          missing: ["decisions"],
        });

        expect(unchanged).toStrictEqual(run);

        expect(after).toStrictEqual(before);

        expectStillOpen(world, request, blue);
      },
    ),
  );

  scenario(
    "claims nothing for a host that cannot be asked",
    Effect.fn(
      /** The refused client leaves no claim, so another client answers after the host returns. */
      function* claimsNothing(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        world.controlled.loseHost("UnknownOutcome");

        const refusal = yield* Effect.flip(
          answerPending(world.first, replyTo(decision, "REQUEST-a", red)),
        );

        const states = yield* storedStates;

        const audit = yield* answerAudit;

        const unsent = world.controlled.sent();

        world.controlled.restoreHost();

        const receipt = yield* answerAsSecond(world, decision, "REQUEST-b");

        expect(refusal).toStrictEqual(conflict("unsupported"));

        expect(states).toStrictEqual(["pending"]);

        expect(audit).toStrictEqual([]);

        expect(unsent).toStrictEqual([]);

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-b", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);

        expect(world.controlled.continued()).toStrictEqual([continuedTimes(request, 1)]);
      },
    ),
  );

  scenario(
    "does not show saved decisions as a missing capability when the host denies access",
    Effect.fn(
      /** A refusal of access is a failure, not an absent host. */
      function* hostDenies(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        world.controlled.loseHost("Denied");

        const listed = yield* Effect.flip(listPending(world.first, key));

        const answered = yield* Effect.flip(
          answerPending(world.first, replyTo(decision, "REQUEST-a", red)),
        );

        expect(listed).toStrictEqual({
          _tag: "Unavailable",
        });

        expect(answered).toStrictEqual({
          _tag: "Unavailable",
        });

        expect(yield* storedStates).toStrictEqual(["pending"]);

        expectStillOpen(world, request, blue);
      },
    ),
  );

  scenario(
    "points to the host for a request that Tessera cannot show",
    Effect.fn(
      /** The shown request stays listed and answerable. */
      function* hidesRequest(world: World) {
        askColour(world);

        const complete = yield* listPending(world.first, key);

        world.controlled.hideRequests(1);

        const partial = yield* listPending(world.first, key);

        expect(complete.route).toBe("tessera");

        expect(partial).toStrictEqual({
          decisions: complete.decisions,
          route: "host-only",
          missing: [],
        });
      },
    ),
  );

  scenario(
    "leaves a request pending while the adapter cannot send its reply",
    Effect.fn(
      /** The same reply is applied once the adapter can send it. */
      function* lacksChoice(world: World) {
        const request = askColour(world);

        const complete = yield* listPending(world.first, key);

        const decision = yield* pendingOf(world.first);

        const input = replyTo(decision, "REQUEST-a", red);

        world.controlled.limitReplies(["permission", "dismiss"]);

        const limited = yield* listPending(world.first, key);

        const refusal = yield* Effect.flip(answerPending(world.first, input));

        const states = yield* storedStates;

        world.controlled.limitReplies(["answer", "permission", "dismiss"]);

        const receipt = yield* answerPending(world.first, input);

        expect(limited).toStrictEqual({
          decisions: complete.decisions.map(unanswerable),
          route: "tessera",
          missing: ["answer"],
        });

        expect(refusal).toStrictEqual(conflict("unsupported"));

        expect(states).toStrictEqual(["pending"]);

        expect(receipt).toStrictEqual(receiptOf(decision.decisionId, "REQUEST-a", red));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );
}

/** Describe a listed decision that the reading client cannot answer. */
function unanswerable(decision: Seen) {
  return {
    ...decision,
    canAnswer: false,
  };
}

/** Read every approval and every intent as they are stored. */
const approvalRows = Effect.gen(
  /** Read both tables in a stable order. */
  function* readApprovalRows() {
    const sql = yield* SqlClient.SqlClient;

    return {
      approvals: yield* sql`select to_jsonb(entry)::text as entry
        from tessera_approvals entry order by 1`,
      intents: yield* sql`select to_jsonb(entry)::text as entry
        from tessera_intents entry order by 1`,
    };
  },
);

/** Check that a reply to a native request is never an approval of Tessera. */
function approvalCases(scenario: Scenario) {
  scenario(
    "consumes no approval with an answer or a permission",
    Effect.fn(
      /** Both kinds are applied beside the consumed approval of the run. */
      function* keepsApprovals(world: World) {
        askColour(world);

        askPush(world);

        const question = yield* pendingOf(world.first);

        const permission = yield* pendingOf(world.first, pushPermission);

        const before = yield* approvalRows;

        yield* answerPending(world.first, replyTo(question, "REQUEST-a", red));

        yield* answerPending(world.first, replyTo(permission, "REQUEST-b", once));

        expect(yield* approvalRows).toStrictEqual(before);

        expect(world.controlled.sent()).toHaveLength(2);

        expect(world.runtime.prompts()).toBe(1);
      },
    ),
  );
}

/** Check that a plan without its approval stays as it is, whatever a client sends. */
const answersBeforeApproval = Effect.gen(
  /** Send both kinds while the plan waits, then approve the run and list the same requests. */
  function* answerWaitingPlan() {
    const world = yield* openLaunch;

    askColour(world);

    askPush(world);

    const before = yield* approvalRows;

    const run = yield* readGuided(world.host, world.started.ticket);

    const listed = yield* listPending(world.first, key);

    const unlisted = {
      decisionId: "DECISION-00000000-0000-0000-0000-000000000000",
      seen: jsonDigest(colourQuestion),
    };

    const answered = yield* Effect.flip(
      answerPending(world.first, replyTo(unlisted, "REQUEST-a", red)),
    );

    const permitted = yield* Effect.flip(
      answerPending(world.first, replyTo(unlisted, "REQUEST-b", once)),
    );

    expect(listed).toStrictEqual({
      decisions: [],
      route: "tessera",
      missing: [],
    });

    expect([answered, permitted]).toStrictEqual([
      {
        _tag: "Missing",
      },
      {
        _tag: "Missing",
      },
    ]);

    expect(yield* approvalRows).toStrictEqual(before);

    expect(yield* readGuided(world.host, world.started.ticket)).toStrictEqual(run);

    expect([world.runtime.sessions(), world.runtime.prompts()]).toStrictEqual([0, 0]);

    expect(world.controlled.sent()).toStrictEqual([]);

    yield* driveToSession(world.host, world.approving, world.started);

    const approved = yield* listPending(world.first, key);

    expect(approved.decisions).toHaveLength(2);
  },
);

/** Give a client another time to reply. */
function withWindow(client: ClientSession, windowSeconds: number): ClientSession {
  return {
    ...client,
    decisions: {
      windowSeconds,
    },
  };
}

/** Check that both operations are refused under this time to reply. */
const refusesWindow = Effect.fn(function* (world: World, windowSeconds: number) {
  const client = withWindow(world.first, windowSeconds);

  const unlisted = {
    decisionId: "DECISION-00000000-0000-0000-0000-000000000000",
    seen: jsonDigest(colourQuestion),
  };

  const listed = yield* Effect.flip(listPending(client, key));

  const answered = yield* Effect.flip(answerPending(client, replyTo(unlisted, "REQUEST-a", red)));

  expect([listed, answered]).toStrictEqual([
    {
      _tag: "Unavailable",
    },
    {
      _tag: "Unavailable",
    },
  ]);
});

/** List under this time to reply and answer the decision at this position. */
const acceptsWindow = Effect.fn(function* (world: World, windowSeconds: number, position: number) {
  const client = withWindow(world.first, windowSeconds);

  const view = yield* listPending(client, key);

  const decision = view.decisions[position];

  if (decision === undefined) {
    return yield* Effect.die(Error("No decision is listed at this position."));
  }

  const requestId = `REQUEST-${position}`;

  const receipt = yield* answerPending(client, replyTo(decision, requestId, red));

  expect(receipt).toStrictEqual(receiptOf(decision.decisionId, requestId, red));
});

/** Check that a session offers decisions only if it is set up for them. */
function offByDefaultCases(scenario: Scenario) {
  scenario(
    "takes a time to reply from one minute to one day in whole seconds",
    Effect.fn(
      /** A refused setting stores nothing, and both ends of the range work. */
      function* boundsWindow(world: World) {
        const first = askColour(world);

        const second = askColour(world, "question-2");

        for (const windowSeconds of [59, 86_401, 60.5]) {
          yield* refusesWindow(world, windowSeconds);
        }

        expect(yield* storedStates).toStrictEqual([]);

        yield* acceptsWindow(world, 60, 0);

        yield* acceptsWindow(world, 86_400, 1);

        expect(world.controlled.sent()).toStrictEqual([sendOf(first, red), sendOf(second, red)]);
      },
    ),
  );

  scenario(
    "knows neither operation without the decisions setting",
    Effect.fn(
      /** The same calls succeed with the setting. */
      function* withoutSetting(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const bare: ClientSession = Struct.omit(world.first, ["decisions"]);

        const input = replyTo(decision, "REQUEST-a", red);

        const listed = yield* Effect.flip(listPending(bare, key));

        const answered = yield* Effect.flip(answerPending(bare, input));

        expect([listed, answered]).toStrictEqual([
          {
            _tag: "Missing",
          },
          {
            _tag: "Missing",
          },
        ]);

        expect(world.controlled.sent()).toStrictEqual([]);

        yield* answerPending(world.first, input);

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );
}

/** Check that HTTP gives the values of the functions and refuses a malformed body. */
function httpCases(scenario: Scenario) {
  scenario(
    "lists and answers over HTTP with the values of the functions",
    Effect.fn(
      /** The repeat through the function reads the receipt of the HTTP call. */
      function* matchesFunctions(world: World) {
        const request = askColour(world);

        const view = yield* listPending(world.first, key);

        const decision = yield* pendingOf(world.first);

        const api = yield* listen(world.first);

        const input = replyTo(decision, "REQUEST-a", red);

        const listed = yield* exchange(api, listPath());

        const accepted = yield* exchange(api, answerPath, input);

        const repeated = yield* answerPending(world.first, input);

        expect([listed.status, accepted.status]).toStrictEqual([200, 200]);

        expect(bodyOf(listed)).toStrictEqual(overJson(view));

        expect(bodyOf(accepted)).toStrictEqual(overJson(repeated));

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );

  scenario(
    "rejects a reply with U+0000 or an unknown kind as malformed",
    Effect.fn(
      /** The sound body of the same request is accepted. */
      function* rejectsMalformed(world: World) {
        const request = askColour(world);

        const decision = yield* pendingOf(world.first);

        const api = yield* listen(world.first);

        const input = replyTo(decision, "REQUEST-a", red);

        const zero = yield* exchange(api, answerPath, {
          ...input,
          reply: {
            kind: "answer",
            values: {
              colour: "red\u0000",
            },
          },
        });

        const unknown = yield* exchange(api, answerPath, {
          ...input,
          reply: {
            kind: "always",
          },
        });

        const malformed = yield* exchange(api, startPath, {});

        expect(malformed.status).toBe(400);

        expect([zero, unknown]).toStrictEqual([malformed, malformed]);

        expect(yield* storedStates).toStrictEqual(["pending"]);

        expect(world.controlled.sent()).toStrictEqual([]);

        const accepted = yield* exchange(api, answerPath, input);

        expect(accepted.status).toBe(200);

        expect(world.controlled.sent()).toStrictEqual([sendOf(request, red)]);
      },
    ),
  );
}

postgresSuite(
  "local pending decisions",
  /** Run each group of scenarios against a fresh database and world. */
  function describeLocalDecisions({ database }) {
    /** Register a scenario and close everything that its world opened. */
    function scenario(title: string, body: Parameters<Scenario>[1]) {
      test(
        title,
        /** Open a world and run the scenario in it. */
        async function runScenario() {
          await database().runPromise(Effect.scoped(Effect.flatMap(openWorld, body)));
        },
        60000,
      );
    }

    describe(
      "two clients",
      /** Register the shared view of one execution. */
      function describeSharedView() {
        sharedViewCases(scenario);
      },
    );

    describe(
      "one winner",
      /** Register the competing effects on one request. */
      function describeOneWinner() {
        oneWinnerCases(scenario);
      },
    );

    describe(
      "stale and unauthorized replies",
      /** Register the refusals that send nothing. */
      function describeStaleReplies() {
        staleCases(scenario);
      },
    );

    describe(
      "interrupted replies",
      /** Register the recovery that never takes effect twice. */
      function describeInterruptedReplies() {
        interruptedCases(scenario);
      },
    );

    describe(
      "no default",
      /** Register the calls that answer nothing. */
      function describeNoDefault() {
        noDefaultCases(scenario);
      },
    );

    describe(
      "grant of a kind",
      /** Register the separate grant for a permission. */
      function describePermissionGrant() {
        permissionGrantCases(scenario);
      },
    );

    describe(
      "revoked access",
      /** Register the calls of a client whose grant ended. */
      function describeRevoked() {
        revokedCases(scenario);
      },
    );

    describe(
      "missing capability",
      /** Register the routes back to the host. */
      function describeCapabilities() {
        capabilityCases(scenario);
      },
    );

    describe(
      "no approval",
      /** Register the replies that approve nothing. */
      function describeApprovals() {
        approvalCases(scenario);

        test(
          "starts nothing while the plan waits for its approval",
          /** This case needs a run that was not approved, so it opens its own world. */
          async function runBeforeApproval() {
            await database().runPromise(Effect.scoped(answersBeforeApproval));
          },
          60000,
        );
      },
    );

    describe(
      "off by default",
      /** Register the session without decisions. */
      function describeOffByDefault() {
        offByDefaultCases(scenario);
      },
    );

    describe(
      "HTTP",
      /** Register the two routes of the local API. */
      function describeHttp() {
        httpCases(scenario);
      },
    );
  },
);
