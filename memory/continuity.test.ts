import { remember } from "./finding.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { beforeEach, expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { collectArtifacts, readArtifact, storeArtifact } from "../state/postgres-artifacts.ts";
import {
  append,
  createHistoryReader,
  restore,
  migrateContinuity,
  type Authority,
} from "./continuity.ts";
import { recover } from "./recover.ts";

const owner = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
};

const target = {
  ...owner,
  runId: "RUN-one",
  execution: "EXEC-one",
};

const scope = {
  ...target,
  role: "developer",
  snapshot: "tree",
  stage: "build",
  root: "/fixture",
};

/** Allow every private history read and write in the tests. */
const allow: Authority = () => true;

const input = {
  kind: "input",
  instruction: "Use old route",
  decisions: ["Preserve names"],
  criteria: ["integration", "review"],
  work: ["resolve conflict"],
} as const;

const correction = {
  ...input,
  instruction: "Use corrected route",
};

const begin = {
  kind: "begin",
  operation: "OP-first",
  criterion: "integration",
} as const;

/** Budget the UTF-8 bytes that the model will receive. */
function measure(text: string) {
  return Buffer.byteLength(text);
}

const plan = {
  scope,
  model: "small",
  window: 4096,
  output: 256,
  tools: 128,

  measure,

  /** Return empty settings with no values or recorded origins. */
  settings: () => ({
    values: {},
    origins: {},
  }),
  skills: {
    catalog: new Map(),
    request: {
      harness: "audit",
      task: "change",
      paths: [],
      imports: [],
      tools: [],
      majors: new Map(),
      required: [],
      packs: [],
      manual: [],
      requested: [],
      budget: 1024,
    },
  },
};

const access = {
  /** Grant artifact access for every recovery request in the tests. */
  allow: () => Effect.succeed(true),
  readArtifact,
};

/** Decide separately about the private history and the artifacts it cites. */
type Grants = {
  /** Allow restoring the private history. */
  history: boolean;
  /** Allow reading and releasing stored artifacts. */
  artifact: boolean;
};

/** Start the owner's test execution with an expected version of zero. */
function start() {
  const command = {
    ...owner,
    runId: target.runId,
    executionId: target.execution,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  };

  return startExecution(
    command,

    /** Authorize the owner's task under policy version one. */
    function approveTaskStart() {
      return allowTestStart(command);
    },
    [],
  );
}

/** Start the tool with an isolated receipt path and keep its standard input open. */
function startTool(receipt: string) {
  return spawn(
    process.execPath,
    [
      "-e",
      `
        require("fs").writeFileSync(process.argv[1], "OP-first:passed");

        // Publish readiness only after the receipt survives interruption.
        process.stdout.write("running");
        process.stdin.resume();
      `,
      receipt,
    ],
    {
      env: {},
    },
  );
}

/** Require a readiness signal while the worker still owns its standard streams. */
async function runUntilCorrected(receipt: string, correct: () => Promise<unknown>) {
  const tool = startTool(receipt);

  // An early exit closes stdout without publishing the receipt.
  const closed = once(tool, "close");

  try {
    const [ready] = await Promise.race([once(tool.stdout, "data"), closed]);
    if (!Buffer.isBuffer(ready)) {
      throw Error("Tool stopped before publishing its receipt");
    }

    await correct();
  } finally {
    tool.kill();

    // A failed correction must not leave the tool writing into a deleted directory.
    await closed;
  }
}

/** Read the tool's receipt after interruption and release the directory even on startup failure. */
async function interruptTool(correct: () => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"));

  try {
    const receipt = join(dir, "receipt");

    await runUntilCorrected(receipt, correct);

    return readFileSync(receipt);
  } finally {
    rmSync(dir, {
      recursive: true,
      force: true,
    });
  }
}

postgresSuite(
  "durable context",
  /** Recovery preserves private execution context across interruptions, corrections, and database reconnections. */
  function recoverDurableContext({ database, reconnect }) {
    beforeEach(
      /** Apply both migrations, start the execution, and save its initial input. */
      async function seedExecutionHistory() {
        await database().runPromise(migrate);

        await database().runPromise(migrateContinuity);

        await database().runPromise(start());

        await save(0, input);
      },
    );

    /** Append a handoff event at the expected version and return the new version. */
    function save(version: number, event: unknown) {
      return database().runPromise(append(scope, version, event, allow));
    }

    /** Recover the test execution's context with history and artifact access. */
    function resume() {
      return database().runPromise(recover(plan, allow, access));
    }

    /**
     * Reject an unexpected failure without matching private event contents.
     * @param observed - The single pending journal operation.
     * @param expected - Failure tag required by this scenario.
     * @returns Nothing when the values agree; throws on a mismatch.
     */
    async function expectHandoffFailure(observed: Promise<unknown>, expected: string) {
      await expect(observed).rejects.toMatchObject({
        _tag: expected,
      });
    }

    /** A recovery result before checking whether a dispatch payload is available. */
    type Recovery = Awaited<ReturnType<typeof resume>>;

    /**
     * Expose the recovery payload only after confirming readiness.
     * @param observed - Recovery at the current journal version.
     * @param expected - The required ready state.
     * @returns Nothing when the values agree; throws on a mismatch.
     */
    function expectReadyPacket(
      observed: Recovery,
      expected: true,
    ): asserts observed is Extract<Recovery, Record<"ready", true>> {
      expect(observed.ready).toBe(expected);
    }

    test(
      "reconcile an interrupted operation after losing chat and never credit the old revision",
      /** Recovery requires reconciliation without crediting the corrected revision for an earlier pass. */
      async function reconcileInterruptedOperation() {
        await save(1, begin);

        const receipt = await interruptTool(
          /** Save the route correction against version two while the tool runs. */
          function saveRouteCorrection() {
            return save(2, correction);
          },
        );

        await reconnect();

        expectFirstOperationReconciliation(await resume(), {
          ready: false,
          version: 3,
          operation: "OP-first",
          reason: "Reconcile",
        });

        expectPassingReceipt(receipt.toString(), "OP-first:passed");

        const ref = await database().runPromise(storeArtifact(owner, receipt, 0));

        const settled = {
          kind: "settle",
          operation: "OP-first",
          outcome: "passed",
          ref,
        };

        await expectHandoffFailure(
          save(3, {
            ...settled,
            operation: "OP-other",
          }),
          "InvalidHandoff",
        );

        await save(3, settled);

        expectEvidenceRetained(await database().runPromise(collectArtifacts(owner)), []);

        await reconnect();

        const packet = await resume();

        expectReadyPacket(packet, true);

        const expectedReconciledPacket = {
          version: 4,
          correction: "Use corrected route",
          superseded: "Use old route",
          receipt: "OP-first:passed",
          conflict: "resolve conflict",
          decision: "Preserve names",
          outstanding: ["integration", "review"],
        };

        expectReconciledPacket(packet, expectedReconciledPacket);

        const history = await database().runPromise(restore(scope, allow));

        expectRevisionHistory(
          history,
          [
            {
              revision: 1,
              ref,
              outcome: "passed",
            },
          ],
          3,
        );

        await save(4, {
          ...begin,
          operation: "OP-second",
        });

        await expectHandoffFailure(
          save(5, {
            ...settled,
            operation: "OP-second",
          }),
          "InvalidHandoff",
        );

        /** Recovery retains outstanding work and corrections without crediting the superseded receipt. */
        function expectReconciledPacket(
          observed: Extract<typeof packet, Record<"ready", true>>,
          expected: typeof expectedReconciledPacket,
        ) {
          expect(observed.version).toBe(expected.version);
          expect(observed.payload).toContain(expected.correction);
          expect(observed.payload).not.toContain(expected.superseded);
          expect(observed.payload).not.toContain(expected.receipt);
          expect(observed.payload).toContain(expected.conflict);
          expect(observed.payload).toContain(expected.decision);
          expect(observed.outstanding).toEqual(expected.outstanding);
        }

        /** Earlier evidence stays attached to its original revision. */
        function expectRevisionHistory(
          observed: typeof history,
          expectedEvidence: object,
          expectedRevision: number,
        ) {
          expect(observed.evidence).toMatchObject(expectedEvidence);
          expect(observed.revision).toBe(expectedRevision);
        }
      },
    );

    /** Recovery pauses at version three for reconciliation of the first operation. */
    function expectFirstOperationReconciliation(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The interrupted tool's receipt reports that the first operation passed. */
    function expectPassingReceipt(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** Artifact collection leaves all the owner's artifacts intact after settlement. */
    function expectEvidenceRetained(observed: readonly string[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "a bound history reader rechecks its grant for the same execution",
      /** Revoke the original actor's grant without changing the execution or recreating the reader. */
      async function revokeHistoryGrant() {
        let granted = true;

        /** Return the current decision each time private history is requested. */
        function authorize() {
          return granted;
        }

        const read = createHistoryReader(authorize);

        const restored = await database().runPromise(read(scope));

        expectRestoredInput(restored.input, input);

        granted = false;

        await expectHandoffFailure(database().runPromise(read(scope)), "InvalidHandoff");

        /** The first successful restore must contain the complete private input. */
        function expectRestoredInput(observed: typeof restored.input, expected: typeof input) {
          expect(observed).toEqual(expected);
        }
      },
    );

    test(
      "rebuild after compaction with no transcript and revalidate current evidence",
      /** Recovery rebuilds context without chat and rechecks access to current evidence. */
      async function rebuildWithoutTranscript() {
        const chat = [input.instruction, correction.instruction];

        await save(1, correction);

        await save(2, begin);

        const ref = await database().runPromise(
          storeArtifact(owner, Buffer.from("verified current route"), 60),
        );

        await save(3, {
          kind: "settle",
          operation: begin.operation,
          outcome: "passed",
          ref,
        });

        chat.splice(0);

        await reconnect();

        let authorized = true;

        const policy = {
          ...access,
          /** Reevaluate the same grant on every evidence request. */
          allow: () => Effect.succeed(authorized),
        };

        const recovery = recover(plan, allow, policy);

        const packet = await database().runPromise(recovery);

        expectReadyPacket(packet, true);

        const expectedRestoredInstructions = {
          outstanding: ["review"],
          evidence: "verified current route",
          original: input.instruction,
          correction: correction.instruction,
        };

        expectRestoredInstructions(packet, expectedRestoredInstructions);

        authorized = false;

        const denied = await database().runPromise(recovery);

        expectBlockedRecovery(denied, false, "payload");

        expectRevokedEvidence(denied, {
          gaps: [
            {
              id: begin.operation,
              required: true,
              reason: "Denied",
            },
          ],
        });

        /** Evidence denied by the reused policy must explain the blocked packet. */
        function expectRevokedEvidence(observed: Recovery, expected: object) {
          expect(observed).toMatchObject(expected);
        }

        /** Rebuilding uses verified evidence and the corrected instruction. */
        function expectRestoredInstructions(
          observed: Extract<typeof packet, Record<"ready", true>>,
          expected: typeof expectedRestoredInstructions,
        ) {
          expect(observed.outstanding).toEqual(expected.outstanding);
          expect(observed.payload).toContain(expected.evidence);
          expect(observed.payload).not.toContain(expected.original);
          expect(observed.payload).toContain(expected.correction);
        }

        /** A blocked recovery cannot expose packet contents. */
        function expectBlockedRecovery(
          observed: typeof denied,
          expectedReady: boolean,
          expectedAbsent: string,
        ) {
          expect(observed.ready).toBe(expectedReady);
          expect(observed).not.toHaveProperty(expectedAbsent);
        }
      },
    );

    test(
      "fence competing corrections and reject unauthorized, malformed and stale writes",
      /** Only one competing correction succeeds, and the journal rejects unauthorized, malformed, or stale writes. */
      async function limitCompetingCorrections() {
        await expectHandoffFailure(
          database().runPromise(
            append(
              scope,
              1,
              correction,
              /** Deny permission to append the proposed correction. */
              function denyCorrectionWrite() {
                return false;
              },
            ),
          ),
          "InvalidHandoff",
        );

        await expectHandoffFailure(
          save(1, {
            ...correction,
            chat: "private",
          }),
          "InvalidHandoff",
        );

        await expectHandoffFailure(
          save(1, {
            ...correction,
            criteria: [],
          }),
          "InvalidHandoff",
        );

        /** Attempt the correction against version one and report success or failure. */
        function submitCompetingCorrections() {
          const corrections = [
            correction,
            {
              ...correction,
              instruction: "other",
            },
          ];

          /** Attempt the correction against version one and report success or failure. */
          function submitCompetingCorrection(event: NonNullable<typeof corrections>[number]) {
            return database().runPromise(Effect.result(append(scope, 1, event, allow)));
          }

          return corrections.map(submitCompetingCorrection);
        }

        const results = await Promise.all(submitCompetingCorrections());

        /** Retain only corrections that won the concurrent update. */
        function successfulCorrections() {
          return results.filter(Result.isSuccess);
        }

        expectSingleCorrection(successfulCorrections(), 1);

        await expectHandoffFailure(save(1, begin), "InvalidHandoff");

        await expectHandoffFailure(
          database().runPromise(
            restore(
              {
                ...scope,
                role: "guest",
              },
              /** Allow history restoration only for the developer role. */
              function allowDeveloperRestore(who) {
                return who.role === "developer";
              },
            ),
          ),
          "InvalidHandoff",
        );

        await expectHandoffFailure(
          database().runPromise(
            restore(
              {
                ...scope,
                execution: "EXEC-other",
              },
              allow,
            ),
          ),
          "InvalidHandoff",
        );
      },
    );

    /** Exactly one of the two competing corrections succeeds. */
    function expectSingleCorrection(
      observed: readonly Result.Success<unknown, unknown>[],
      expected: number,
    ) {
      expect(observed).toHaveLength(expected);
    }

    test(
      "keep a missing reference pending and distinguish failure from absence",
      /** Missing evidence keeps reconciliation pending, while recorded failure leaves integration outstanding. */
      async function distinguishMissingEvidenceFromFailure() {
        await save(1, begin);

        const settled = {
          kind: "settle",
          operation: begin.operation,
          outcome: "failed",
        };

        await expectHandoffFailure(
          save(2, {
            ...settled,
            ref: {
              ownerId: owner.actorId,
              digest: "0".repeat(64),
            },
          }),
          "EvidenceUnavailable",
        );

        expectReconciliationPending(await resume(), {
          reason: "Reconcile",
        });

        const ref = await database().runPromise(
          storeArtifact(owner, Buffer.from("failed verification"), 60),
        );

        await save(2, {
          ...settled,
          ref,
        });

        const packet = await resume();

        expectReadyPacket(packet, true);

        expectFailedVerification(packet, "integration", "failed verification");

        await expectHandoffFailure(save(3, begin), "InvalidHandoff");

        /** Failed evidence stays visible with the outstanding criterion. */
        function expectFailedVerification(
          observed: Extract<typeof packet, Record<"ready", true>>,
          expectedOutstanding: string,
          expectedEvidence: string,
        ) {
          expect(observed.outstanding).toContain(expectedOutstanding);
          expect(observed.payload).toContain(expectedEvidence);
        }
      },
    );

    /** Recovery still requires reconciliation after the missing artifact prevents settlement. */
    function expectReconciliationPending(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "discard a packet when another correction commits during artifact retrieval",
      /** Recovery discards the packet when a correction commits during artifact retrieval. */
      async function discardStalePacket() {
        await save(1, begin);

        const ref = await database().runPromise(
          storeArtifact(owner, Buffer.from("previous pass"), 60),
        );

        await save(2, {
          kind: "settle",
          operation: begin.operation,
          outcome: "passed",
          ref,
        });

        const race = {
          ...access,

          /** Simulate a concurrent correction during retrieval of the owner's earlier evidence. */
          readArtifact: () =>
            Effect.gen(
              /** Append the correction against version three, then read the owner's artifact. */
              function* correctThenReadEvidence() {
                yield* append(scope, 3, correction, allow);

                return yield* readArtifact(owner, ref);
              },
            ),
        };

        const result = await database().runPromise(recover(plan, allow, race));

        expectStaleRecovery(result, {
          ready: false,
          reason: "Stale",
        });

        const next = await resume();

        expectReadyPacket(next, true);

        expectReopenedWork(next, ["integration", "review"], "previous pass");

        /** A revision change reopens criteria and removes obsolete passes. */
        function expectReopenedWork(
          observed: Extract<typeof next, Record<"ready", true>>,
          expectedOutstanding: readonly string[],
          expectedObsolete: string,
        ) {
          expect(observed.outstanding).toEqual(expectedOutstanding);
          expect(observed.payload).not.toContain(expectedObsolete);
        }
      },
    );

    /** Recovery reports stale context instead of returning a ready packet. */
    function expectStaleRecovery(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Settle the first operation so that recovery has to quote one stored artifact. */
    async function settleWithEvidence(text: string) {
      await save(1, begin);

      const ref = await database().runPromise(storeArtifact(owner, Buffer.from(text), 60));

      await save(2, {
        kind: "settle",
        operation: begin.operation,
        outcome: "passed",
        ref,
      });
    }

    /**
     * Build policies whose grants can end between two steps of one recovery.
     * @param onHistory - Runs whenever recovery asks about the history, with the count so far.
     * @param onArtifact - Runs whenever recovery asks about an artifact, with the same count.
     * @returns Mutable grants, both policies and the number of artifact reads.
     */
    function endingGrants(
      onHistory: (grant: Grants, histories: number) => void,
      onArtifact: (grant: Grants, histories: number) => void,
    ) {
      const grant: Grants = {
        history: true,
        artifact: true,
      };

      const observed = {
        histories: 0,
        reads: 0,
      };

      /** Answer from the current grant, then let the scenario change the others. */
      function authority() {
        observed.histories++;

        const answer = grant.history;

        onHistory(grant, observed.histories);

        return answer;
      }

      const policy: typeof access = {
        /** Answer from the current grant, then let the scenario change the others. */
        allow: () =>
          Effect.sync(
            /** Read the grant before the scenario's change applies. */
            function readGrant() {
              const answer = grant.artifact;

              onArtifact(grant, observed.histories);

              return answer;
            },
          ),

        /** Count reads to show that a final check never loads the artifact again. */
        readArtifact: (who, ref) => {
          observed.reads++;

          return readArtifact(who, ref);
        },
      };

      return {
        grant,
        observed,
        authority,
        policy,
      };
    }

    /** Leave every grant as it is. */
    function keepGrants() {}

    test(
      "block recovery when an artifact grant ends during the last history read",
      /** The packet is already assembled, so only a later question can notice the lost grant. */
      async function blockLateArtifactRevocation() {
        await settleWithEvidence("verified route");

        let isEnding = true;

        const { grant, observed, authority, policy } = endingGrants(
          /** End the artifact grant when the second history read begins. */
          function endArtifactGrant(grants, histories) {
            /** The first read must succeed, and the recovery after the block keeps its grant. */
            function isLastRead() {
              return isEnding && histories === 2;
            }

            if (isLastRead()) {
              grants.artifact = false;
            }
          },
          keepGrants,
        );

        const recovery = recover(plan, authority, policy);

        const revoked = await database().runPromise(recovery);

        expectWithheldRecovery(revoked, {
          ready: false,
          gaps: [
            {
              id: begin.operation,
              required: true,
              reason: "Denied",
            },
          ],
        });

        expectArtifactReads(observed.reads, 1);

        isEnding = false;

        grant.artifact = true;

        const restored = await database().runPromise(recovery);

        expectReadyPacket(restored, true);

        expectRecoveredEvidence(restored, 3, [
          {
            id: begin.operation,
            text: "verified route",
          },
        ]);
      },
    );

    test(
      "fail recovery when the history grant ends during the last artifact check",
      /** The packet quotes private history, so its own grant decides last. */
      async function failLateHistoryRevocation() {
        await settleWithEvidence("verified route");

        const { authority, policy } = endingGrants(
          keepGrants,
          /** End the history grant once both history reads are over. */
          function endHistoryGrant(grants, histories) {
            if (histories === 2) {
              grants.history = false;
            }
          },
        );

        await expectHandoffFailure(
          database().runPromise(recover(plan, authority, policy)),
          "InvalidHandoff",
        );
      },
    );

    test(
      "fail recovery without naming gaps when both grants end together",
      /** A gap names an operation from the private history, so it needs the history grant too. */
      async function failWithoutPrivateGaps() {
        await settleWithEvidence("verified route");

        const { authority, policy } = endingGrants(
          /** End both grants when the second history read begins. */
          function endBothGrants(grants, histories) {
            if (histories === 2) {
              grants.history = false;

              grants.artifact = false;
            }
          },
          keepGrants,
        );

        await expectHandoffFailure(
          database().runPromise(recover(plan, authority, policy)),
          "InvalidHandoff",
        );
      },
    );

    test(
      "fail recovery without naming gaps when both grants end during assembly",
      /** An incomplete packet is reported early, and its gaps still name private work. */
      async function failWithoutAssemblyGaps() {
        await settleWithEvidence("verified route");

        const { authority, policy } = endingGrants(
          keepGrants,
          /** End both grants after the first answer about the artifact. */
          function endBothGrants(grants) {
            grants.history = false;

            grants.artifact = false;
          },
        );

        await expectHandoffFailure(
          database().runPromise(recover(plan, authority, policy)),
          "InvalidHandoff",
        );
      },
    );

    test(
      "fail recovery without naming unfinished work when access ends during the history read",
      /** The operation to reconcile comes from the private history as well. */
      async function failWithoutPendingOperation() {
        await save(1, begin);

        const { authority, policy } = endingGrants(
          /** End the history grant while the first history read is still running. */
          function endHistoryGrant(grants) {
            grants.history = false;
          },
          keepGrants,
        );

        await expectHandoffFailure(
          database().runPromise(recover(plan, authority, policy)),
          "InvalidHandoff",
        );
      },
    );

    /** Compare the whole result so that no part of the packet can remain unnoticed. */
    function expectWithheldRecovery(observed: unknown, expected: object) {
      expect(observed).toEqual(expected);
    }

    /** Confirming access must not load the artifact again. */
    function expectArtifactReads(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Compare the version and the evidence that the next session would receive. */
    function expectRecoveredEvidence(
      observed: Extract<Recovery, Record<"ready", true>>,
      version: number,
      evidence: object[],
    ) {
      expect(observed.version).toBe(version);
      expect(JSON.parse(observed.payload).evidence).toEqual(evidence);
    }

    test(
      "retain curated findings separately from private execution history",
      /** Approved findings follow separate retention rules and stay outside private execution context. */
      async function isolateCuratedFindings() {
        const finding = {
          source: "guide",
          revision: "v2",
          finding: "Run the isolated checks",
        };

        /** Publish the finding only with approval, using the specified retention period in seconds. */
        const publish = (seconds: number, approved: boolean) =>
          database().runPromise(
            remember(
              owner,
              finding,
              seconds,
              /** Return the supplied approval decision for this finding. */
              function findingApproval() {
                return approved;
              },
            ),
          );

        await expectUnapprovedFindingRejected(publish(60, false), "Denied");

        const ref = await publish(0, true);

        const bytes = await database().runPromise(readArtifact(owner, ref));

        expectVersionedFinding(JSON.parse(new TextDecoder().decode(bytes)), {
          ...finding,
          kind: "finding",
          schemaVersion: 1,
        });

        expectImmediateFindingCollection(await database().runPromise(collectArtifacts(owner)), [
          ref.digest,
        ]);

        await publish(60, true);

        await reconnect();

        expectRetainedFinding(await database().runPromise(collectArtifacts(owner)), []);

        const packet = await resume();

        expectReadyPacket(packet, true);

        expectIsolatedInstructions(packet, input.instruction, finding.finding);

        /** Private execution context must exclude curated findings. */
        function expectIsolatedInstructions(
          observed: Extract<typeof packet, Record<"ready", true>>,
          expectedInstruction: string,
          expectedFinding: string,
        ) {
          expect(observed.payload).toContain(expectedInstruction);
          expect(observed.payload).not.toContain(expectedFinding);
        }
      },
    );

    /** Publication rejects the finding without approval. */
    async function expectUnapprovedFindingRejected(observed: Promise<unknown>, expected: string) {
      await expect(observed).rejects.toBe(expected);
    }

    /** The artifact records a finding with schema version one, source, revision, and text. */
    function expectVersionedFinding(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Collection returns only the digest of the finding with zero seconds of retention. */
    function expectImmediateFindingCollection(
      observed: readonly string[],
      expected: readonly string[],
    ) {
      expect(observed).toEqual(expected);
    }

    /** Collection removes nothing after reconnection when the finding has 60-second retention. */
    function expectRetainedFinding(observed: readonly string[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }
  },
);
