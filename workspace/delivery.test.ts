import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs, { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { fingerprint } from "../workflows/artifacts.ts";
import { release } from "./allocation.ts";
import { checkpoint, compareCandidate } from "./checkpoint.ts";
import { evidence, fixture, temporaryRoot } from "./delivery-fixture.ts";
import { deliveryPlan } from "./delivery-plan.ts";
import { createDeliveryRunner, integrate } from "./delivery.ts";
import { git } from "./git-root.ts";

vi.mock(
  import("node:fs/promises"),
  /** Track asynchronous file writes while preserving the other filesystem operations. */
  async function trackFileWrites(load) {
    const fs = await load();

    return {
      ...fs,
      writeFile: vi.fn(fs.writeFile),
    };
  },
);

let root: string;
let context: Awaited<ReturnType<typeof fixture>>;

beforeEach(
  /** Prepare a fresh delivery fixture in a temporary directory before each test. */
  async function prepareDeliveryFixture() {
    root = temporaryRoot();

    context = await fixture(root);
  },
);

afterEach(
  /** Reset file write mocks, restore environment variables, and remove the temporary repository. */
  function cleanDeliveryFixture() {
    vi.mocked(writeFile).mockReset();

    vi.unstubAllEnvs();

    rmSync(root, {
      force: true,
      recursive: true,
    });
  },
);

/** Attempt delivery of the fixture request, by default with its checked work and approval grant. */
function deliver(verified = context.verified, grant = context.grant) {
  const { project, request } = context;

  return integrate(
    project,
    request,
    /** Return the chosen grant for every authorization request. */
    function supplyFixtureGrant() {
      return Effect.succeed(grant);
    },
    verified,
  );
}

/** Run Git in the temporary repository and trim its output. */
function read(...args: string[]) {
  return Effect.promise(
    /** Return Git output without leading or trailing whitespace. */
    async function trimmedGitOutput() {
      return (await git(root, ...args)).trim();
    },
  );
}

/**
 * Check which commit a Git reference resolves to.
 * @param observed - Revision read from Git.
 * @param expected - Commit required by the delivery outcome.
 * @returns Nothing; a mismatch fails the test.
 */
function expectRefRevision(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check the contents of a file stored in Git.
 * @param observed - Text read from the index or a commit.
 * @param expected - Contents required at that revision.
 * @returns Nothing; a mismatch fails the test.
 */
function expectBlobContents(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check that delivery preserved a working file.
 * @param observed - Text read from the worktree.
 * @param expected - Contents left by the author.
 * @returns Nothing; a mismatch fails the test.
 */
function expectWorkingFile(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check the outcome of an unconfirmed update.
 * @param observed - Status reported by the delivery attempt.
 * @param expected - Required outcome for the observed branch state.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDeliveryStatus(
  observed: Effect.Success<ReturnType<typeof deliver>>["status"],
  expected: Effect.Success<ReturnType<typeof deliver>>["status"],
) {
  expect(observed).toBe(expected);
}

/** Verify delivery preserves the current commit, staged changes, local edits, and untracked notes. */
const intact = Effect.gen(function* () {
  expectRefRevision(yield* read("rev-parse", "HEAD"), context.other);

  expectBlobContents(yield* read("show", ":source"), "staged");

  expectWorkingFile(readFileSync(join(root, "source"), "utf8"), "unstaged");

  expectWorkingFile(readFileSync(join(root, "notes"), "utf8"), "untracked");
});

/** Run Git in the leased checkout where the work was checked. */
function leased(...args: string[]) {
  return read("-C", context.verified.lease.path, ...args);
}

/** Read a file of the leased checkout. */
function readLeased(name: string) {
  return readFileSync(join(context.verified.lease.path, name), "utf8");
}

/** Replace a file of the leased checkout, as an editor or an undo of the host does. */
function writeLeased(name: string, text: string) {
  writeFileSync(join(context.verified.lease.path, name), text);
}

/** Move the leased checkout to a commit and archive it, as a new check of that work does. */
function checkLeasedCommit(commit: string) {
  return Effect.gen(
    /** Return the checked work of the fixture's lease with a checkpoint of the commit. */
    function* archiveLeasedCommit() {
      const { project, verified } = context;

      yield* leased("switch", "-q", "--detach", commit);

      const checkpointId = yield* checkpoint(project, verified.lease, {
        nextStage: "delivery",
        approved: [],
        artifacts: verified.artifacts,
      });

      return {
        ...verified,
        checkpointId,
      };
    },
  );
}

// Disturb the real transaction after the adapter's last read, or drop its response.

/** Install a Git wrapper that intercepts reference transactions and optionally reflog reads. */
function interceptUpdate(script: string, reflog = ":") {
  const bin = join(root, "bin");

  mkdirSync(bin);

  const shim = `#!/bin/sh
PATH=\${PATH#*:}
case " $* " in
  *" update-ref --stdin "*) ${script} ;;
  *" reflog show "*) ${reflog} ;;
esac
exec git "$@"
`;

  writeFileSync(join(bin, "git"), shim, {
    mode: 0o700,
  });

  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

it.effect(
  "advances only the approved branch with the exact code and specification",
  /** Delivery advances only the approved branch with the verified code and specification. */
  function advanceApprovedBranch() {
    return Effect.gen(
      /** Verify the integration receipt, delivered files, parent commit, and preserved local changes. */
      function* verifyApprovedDelivery() {
        const { project, revision, base, grant, verified } = context;

        const receipt = yield* deliver();

        expectIntegratedDelivery(receipt, {
          status: "integrated",
          operationId: grant.decision.operationId,
          revision,
          observed: revision,
        });

        expectBlobContents(yield* read("show", "delivery:source"), "verified");

        expectBlobContents(yield* read("show", "delivery:specs/req.json"), '{"title":"Verified"}');

        expectRefRevision(yield* read("rev-parse", "delivery^"), base);

        // The comparison needs the current lease, so it also shows that delivery kept it.
        expectLeasedCheckoutKept(
          yield* compareCandidate(
            project,
            verified.lease,
            verified.checkpointId,
            verified.artifacts,
          ),
          {
            matches: true,
            changed: [],
          },
        );

        yield* intact;
      },
    );
  },
);

/** The leased checkout still has its writer and the checked content. */
function expectLeasedCheckoutKept(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check the revision and other required fields of an integration receipt.
 * @param observed - Receipt returned by delivery or recovery.
 * @param expected - Integration fields that must match the approved operation.
 * @returns Nothing; a mismatch fails the test.
 */
function expectIntegratedDelivery(
  observed: Effect.Success<ReturnType<typeof deliver>>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

for (const branch of ["delivery", "proposed"]) {
  it.effect(
    `a ${branch} update during dispatch defeats the Git transaction`,
    /** Prepare a dispatch race involving either the delivery or proposed branch. */
    function prepareBranchRace() {
      return Effect.gen(
        /** Move one branch during dispatch and verify blocking persists after restoration. */
        function* raceBranchUpdate() {
          const { base, revision, other } = context;

          const previous = branch === "delivery" ? base : revision;

          interceptUpdate(`git update-ref refs/heads/${branch} ${other} ${previous} || exit 2`);

          const refused = yield* deliver();

          expectDeliveryStatus(refused.status, "blocked");

          vi.unstubAllEnvs();

          expectRefRevision(
            yield* read("rev-parse", "delivery"),
            branch === "delivery" ? other : base,
          );

          expectRefRevision(
            yield* read("rev-parse", "proposed"),
            branch === "proposed" ? other : revision,
          );

          expectBlobContents(yield* read("show", `${revision}:source`), "verified");

          yield* intact;

          // Even if someone resets the branch, this operation cannot attempt a second write.
          yield* read("update-ref", `refs/heads/${branch}`, previous, other);

          expectDeliveryStatus((yield* deliver()).status, "blocked");

          expectRefRevision(yield* read("rev-parse", "delivery"), base);
        },
      );
    },
  );
}

it.effect(
  "never replaces a symbolic target introduced at the same revision",
  /** Delivery preserves a newly symbolic target even when its revision stays unchanged. */
  function preserveSymbolicTarget() {
    return Effect.gen(
      /** Redirect the target to an alias at the original base during dispatch. */
      function* substituteSymbolicTarget() {
        yield* read("branch", "alias", context.base);

        interceptUpdate("git symbolic-ref refs/heads/delivery refs/heads/alias || exit 2");

        expectBlockedDelivery(yield* deliver(), {
          status: "blocked",
          reason: "Target",
        });

        vi.unstubAllEnvs();

        expectDeliveryAliasPreserved(
          yield* read("symbolic-ref", "refs/heads/delivery"),
          "refs/heads/alias",
        );

        expectRefRevision(yield* read("rev-parse", "alias"), context.base);

        yield* intact;
      },
    );
  },
);

/**
 * Check why the target cannot be updated.
 * @param observed - Delivery result.
 * @param expected - Required rejection fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectBlockedDelivery(
  observed: Effect.Success<ReturnType<typeof deliver>>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

/** The delivery branch still points symbolically to the alias branch. */
function expectDeliveryAliasPreserved(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "a checked-out target appearing at prepare keeps its original base and edits",
  /** Delivery preserves the base and edits when preparation encounters a new checkout. */
  function protectLateCheckout() {
    return Effect.gen(
      /** Check out the target during preparation and verify the new worktree's edit survives. */
      function* introduceLateCheckout() {
        interceptUpdate("git worktree add -q late delivery && echo local >late/source || exit 2");

        expectBlockedDelivery(yield* deliver(), {
          status: "blocked",
          reason: "Occupied",
        });

        vi.unstubAllEnvs();

        expectRefRevision(yield* read("rev-parse", "delivery"), context.base);

        expectWorkingFile(readFileSync(join(root, "late/source"), "utf8"), "local\n");

        yield* intact;
      },
    );
  },
);

/** Run delivery with a callback between partial and complete receipt writes. */
function deliverDuringPartialWrite(interleave: () => Promise<void>) {
  const { project, request, grant, verified } = context;

  return integrate(
    project,
    request,
    /** Supply the grant and arrange one partial receipt write at dispatch. */
    function schedulePartialReceiptWrite(_, phase) {
      if (phase === "dispatch") {
        vi.mocked(writeFile).mockImplementationOnce(
          /** Write a partial receipt, then complete it only if the callback succeeds. */
          async function pauseReceiptWrite(path, data, options) {
            await fs.writeFile(path, "{", options);

            await interleave();

            await fs.writeFile(path, data);
          },
        );
      }

      return Effect.succeed(grant);
    },
    verified,
  );
}

it.effect(
  "recovers an interrupted receipt write without another Git update",
  /** A retry recovers an interrupted receipt without updating Git again. */
  function recoverInterruptedReceipt() {
    return Effect.gen(
      /** Interrupt receipt publication, retry delivery, and verify a single branch update. */
      function* retryInterruptedReceipt() {
        const { base, revision } = context;

        const initial = deliverDuringPartialWrite(
          /** Fail the callback to simulate an interrupted receipt write. */
          function interruptReceiptWrite() {
            return Promise.reject(Error("Interrupted write"));
          },
        );

        expectDeliveryFailure((yield* Effect.flip(initial))._tag, "DeliveryUnavailable");

        expectRefRevision(yield* read("rev-parse", "delivery"), revision);

        const recovered = yield* deliver();

        expectIntegratedDelivery(recovered, {
          status: "integrated",
          revision,
        });

        expectDeliveryReflog(
          yield* read("reflog", "show", "--format=%H", "delivery"),
          `${revision}\n${base}`,
        );

        yield* intact;
      },
    );
  },
);

/**
 * Check the failure reported by a rejected delivery.
 * @param observed - Error tag from the attempted operation.
 * @param expected - Required delivery error tag.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDeliveryFailure(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Check the sequence of commits recorded for the target branch.
 * @param observed - Reflog output in newest-first order.
 * @param expected - Complete sequence including any pre-existing history.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDeliveryReflog(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "reconciles an in-flight receipt before the original writer publishes",
  /** A concurrent retry recovers the same receipt before the original writer finishes. */
  async function reconcileConcurrentReceipt() {
    const { revision, base } = context;
    let replay: unknown;

    const original = deliverDuringPartialWrite(
      /** Retry delivery and save its receipt before the original write resumes. */
      async function captureConcurrentReceipt() {
        replay = await Effect.runPromise(deliver());
      },
    );

    const receipt = await Effect.runPromise(original);

    expectConcurrentReceipts(
      receipt,
      replay,
      {
        status: "integrated",
        revision,
      },
      receipt,
    );

    expectDeliveryReflog(
      await git(root, "reflog", "show", "--format=%H", "delivery"),
      `${revision}\n${base}\n`,
    );

    /** Concurrent writers must observe the original integrated receipt. */
    function expectConcurrentReceipts(
      observedReceipt: typeof receipt,
      observedReplay: typeof replay,
      expectedReceipt: object,
      expectedReplay: unknown,
    ) {
      expect(observedReceipt).toMatchObject(expectedReceipt);
      expect(observedReplay).toEqual(expectedReplay);
    }
  },
);

it.effect(
  "persists a lost response recovered on the next invocation",
  /** A retry recovers the lost receipt and retains it across later target changes. */
  function persistRecoveredReply() {
    return Effect.gen(
      /** Hide Git's response and reflog, then verify recovery survives a later target change. */
      function* recoverDelayedReceipt() {
        const { other, revision } = context;

        interceptUpdate('git "$@"; exit 1', "exit 1");

        const failure = yield* Effect.flip(deliver());

        expectDeliveryFailure(failure._tag, "DeliveryUnavailable");

        vi.unstubAllEnvs();

        const recovered = yield* deliver();

        expectIntegratedDelivery(recovered, {
          status: "integrated",
          revision,
        });

        yield* read("update-ref", "refs/heads/delivery", other, revision);

        expectDeliveryReceipt(yield* deliver(), {
          ...recovered,
          observed: other,
        });

        yield* intact;
      },
    );
  },
);

/**
 * Check that recovery preserves the complete delivery receipt.
 * @param observed - Delivery result after recovery.
 * @param expected - Required receipt.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDeliveryReceipt(
  observed: Effect.Success<ReturnType<typeof deliver>>,
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

it.effect(
  "requires a new acceptance, approval and operation after divergence",
  /** Target divergence requires fresh acceptance, approval, and a new operation. */
  function renewDivergedDelivery() {
    return Effect.gen(
      /** Build a replacement candidate on the diverged target and compare old and renewed grants. */
      function* resolveTargetDivergence() {
        const { project, request, grant, revision, other } = context;

        yield* read("update-ref", "refs/heads/delivery", other);

        expectBlockedDelivery(yield* deliver(), {
          status: "blocked",
          reason: "Target",
        });

        const tree = yield* read("rev-parse", `${revision}^{tree}`);

        const resolved = yield* read("commit-tree", tree, "-p", other, "-m", "resolved");

        yield* read("update-ref", "refs/heads/proposed", resolved, revision);

        const rechecked = yield* checkLeasedCommit(resolved);

        const refreshed = {
          ...request,
          approvalId: "APPROVAL-renewed",
          engineering: evidence(other, resolved),
        };

        const { scope } = deliveryPlan(project, refreshed);

        /** Attempt the refreshed delivery using the supplied authorization proof. */
        const attempt = (proof: unknown) =>
          integrate(
            project,
            refreshed,
            /** Return the supplied proof for the refreshed delivery request. */
            function supplyRenewalProof() {
              return Effect.succeed(proof);
            },
            rechecked,
          );

        expectDeliveryFailure((yield* Effect.flip(attempt(grant)))._tag, "DeliveryDenied");

        expectDeliveryFailure(
          (yield* Effect.flip(
            attempt({
              ...grant,
              scope,
            }),
          ))._tag,
          "DeliveryMismatch",
        );

        expectRefRevision(yield* read("rev-parse", "delivery"), other);

        const renewed = {
          scope,
          decision: {
            result: "valid",
            operationId: "OP-renewed",
          },
        };

        expectIntegratedDelivery(yield* attempt(renewed), {
          status: "integrated",
          revision: resolved,
        });

        expectRefRevision(yield* read("rev-parse", "delivery^"), other);

        yield* intact;
      },
    );
  },
);

/**
 * Put the parent header after the other metadata to test malformed ancestry.
 * @param commit - The original commit object as text.
 * @param base - The parent revision to move.
 * @returns The rewritten commit body without its final line ending.
 */
function moveParentHeader(commit: string, base: string) {
  return commit.replace(`parent ${base}\n`, "").replace("\n\n", `\nparent ${base}\n\n`);
}

/** Propose a root commit with a misplaced parent header and return its revision. */
function misplacedParent() {
  /** Relocate the parent header after commit metadata and update the proposed branch. */
  return Effect.gen(function* () {
    const { base, revision } = context;

    const commit = yield* read("cat-file", "commit", revision);

    const text = moveParentHeader(commit, base);

    writeFileSync(join(root, "misplaced"), text + "\n");

    const candidate = yield* read("hash-object", "-t", "commit", "-w", "misplaced");

    yield* read("update-ref", "refs/heads/proposed", candidate, revision);

    return candidate;
  });
}

it.effect(
  "rejects a root commit with a misplaced parent header",
  /** Delivery rejects a root commit despite its misplaced parent header. */
  function rejectMisplacedParent() {
    return Effect.gen(
      /** Confirm Git recognizes a root commit and verify rejection preserves both branches. */
      function* verifyMalformedAncestry() {
        const { project, request, base, grant, verified } = context;

        const candidate = yield* misplacedParent();

        expectParentlessCandidate(yield* read("rev-list", "--parents", "-1", candidate), candidate);

        const input = {
          ...request,
          engineering: evidence(base, candidate),
        };

        const { scope } = deliveryPlan(project, input);

        const result = yield* integrate(
          project,
          input,
          /** Return the grant with the proposed root commit's delivery scope. */
          function supplyRootCandidateGrant() {
            return Effect.succeed({
              ...grant,
              scope,
            });
          },
          verified,
        );

        expectBlockedDelivery(result, {
          status: "blocked",
          reason: "Conflict",
        });

        expectRefRevision(yield* read("rev-parse", "delivery"), base);

        expectRefRevision(yield* read("rev-parse", "proposed"), candidate);

        yield* intact;
      },
    );
  },
);

/** Git lists the candidate alone without any parent commits. */
function expectParentlessCandidate(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "keeps conflicting edits on both sides until a new candidate is checked",
  /** Delivery blocks the conflicting candidate without changing either branch's source. */
  function preserveConflictingEdits() {
    return Effect.gen(
      /** Change the declared base without rebuilding the candidate and verify both edits survive. */
      function* submitConflictingCandidate() {
        const { project, request, grant, revision, other, verified } = context;

        yield* read("update-ref", "refs/heads/delivery", other);

        const rebasedPlan = {
          ...request,
          engineering: evidence(other, revision),
        };

        const { scope } = deliveryPlan(project, rebasedPlan);

        const result = yield* integrate(
          project,
          rebasedPlan,
          /** Return the grant scoped to the revised base and original candidate. */
          function supplyRebasedPlanGrant() {
            return Effect.succeed({
              ...grant,
              scope,
            });
          },
          verified,
        );

        expectBlockedDelivery(result, {
          status: "blocked",
          reason: "Conflict",
          observed: other,
        });

        expectBlobContents(yield* read("show", "delivery:source"), "competing");

        expectBlobContents(yield* read("show", "proposed:source"), "verified");

        yield* intact;
      },
    );
  },
);

/** Build a delivery reflog larger than 1 MiB and return its revision history. */
function largeHistory() {
  /** Return reflog revisions after moving delivery away from base and back nine times. */
  return Effect.gen(function* () {
    const { other, base } = context;

    const message = "x".repeat(64 * 1024);

    // Keep individual arguments small while taking the reflog over 1 MiB.
    for (let i = 0; i < 9; i++) {
      yield* read("update-ref", "-m", message, "refs/heads/delivery", other, base);

      yield* read("update-ref", "-m", message, "refs/heads/delivery", base, other);
    }

    return yield* read("reflog", "show", "--format=%H", "delivery");
  });
}

it.effect(
  "recovers a lost reply once with more than 1 MiB of reflog history",
  /** Delivery recovers a lost reply once with over 1 MiB of reflog history. */
  function recoverLargeReflogReply() {
    return Effect.gen(
      /** Build a large reflog, suppress Git's response, and verify replay adds no updates. */
      function* dropReplyWithLargeReflog() {
        const { revision } = context;

        const history = yield* largeHistory();

        interceptUpdate('git "$@"; exit 1');

        const recovered = yield* deliver();

        vi.unstubAllEnvs();

        expectIntegratedDelivery(recovered, {
          status: "integrated",
          revision,
        });

        expectDeliveryReceipt(yield* deliver(), recovered);

        expectDeliveryReflog(
          yield* read("reflog", "show", "--format=%H", "delivery"),
          `${revision}\n${history}`,
        );

        yield* intact;
      },
    );
  },
);

it.effect(
  "recovers a lost Git reply and never replays over a later target",
  /** Delivery recovers a lost Git reply without overwriting a later target on replay. */
  function protectLaterTarget() {
    return Effect.gen(
      /** Hide Git's commit confirmation, move the target, and verify replay preserves it. */
      function* suppressCommitAcknowledgment() {
        const { revision, other } = context;

        interceptUpdate(
          'git "$@" | while read -r line; do [ "$line" = "commit: ok" ] || echo "$line"; done; exit 1',
        );

        const first = yield* deliver();

        vi.unstubAllEnvs();

        expectIntegratedDelivery(first, {
          status: "integrated",
          revision,
        });

        yield* read("update-ref", "refs/heads/delivery", other, revision);

        const replay = yield* deliver();

        expectUpdatedObservation(replay, {
          ...first,
          observed: other,
        });

        expectRefRevision(yield* read("rev-parse", "delivery"), other);

        expectDeliveryReflog(
          yield* read("reflog", "show", "--format=%H", "delivery"),
          [other, revision, context.base].join("\n"),
        );

        yield* intact;
      },
    );
  },
);

/** Replay changes only the original receipt's observed revision to the later target. */
function expectUpdatedObservation(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.effect(
  "a matching target alone never proves this operation ran",
  /** A matching target alone leaves the operation's outcome uncertain. */
  function distinguishExternalTargetUpdate() {
    return Effect.gen(
      /** Move the target independently to the candidate, then reset it before retrying. */
      function* simulateExternalMatch() {
        const { base, revision } = context;

        interceptUpdate(`git update-ref refs/heads/delivery ${revision} ${base}; exit 1`);

        expectDeliveryStatus((yield* deliver()).status, "uncertain");

        vi.unstubAllEnvs();

        yield* read("update-ref", "refs/heads/delivery", base, revision);

        expectDeliveryStatus((yield* deliver()).status, "uncertain");

        expectRefRevision(yield* read("rev-parse", "delivery"), base);
      },
    );
  },
);

it.effect(
  "a changed candidate or missing test report cannot reuse prior acceptance",
  /** A changed candidate or missing test report invalidates prior acceptance. */
  function rejectStaleAcceptance() {
    return Effect.gen(
      /** Replace the candidate or remove a test report in separate delivery attempts. */
      function* varyAcceptanceEvidence() {
        const { project, request, grant, other, base, verified } = context;
        const { engineering } = request;

        const current = {
          ...engineering.current,
          revision: other,
        };

        for (const change of [
          {
            current,
          },
          {
            verified: engineering.verified.slice(1),
          },
        ]) {
          const input = {
            ...request,
            engineering: {
              ...engineering,
              ...change,
            },
          };

          const failure = yield* Effect.flip(
            integrate(
              project,
              input,
              /** Supply the original grant despite changes to the engineering evidence. */
              function reuseGrantForChangedEvidence() {
                return Effect.succeed(grant);
              },
              verified,
            ),
          );

          expectDeliveryFailure(failure._tag, "InvalidDelivery");
        }

        expectRefRevision(yield* read("rev-parse", "delivery"), base);
      },
    );
  },
);

it.effect(
  "binds approval to repository, branch, evidence, candidate and declared delta",
  /** Approval covers repository identity, branches, candidate, review evidence, and declared specification changes. */
  function bindDeliveryApproval() {
    return Effect.gen(
      /** Vary branches, approval identifier, candidate, reviewer, specification, and repository identity independently. */
      function* varyApprovalScope() {
        const { project, request, grant, other, base, revision, verified } = context;

        const changes = [
          {
            target: "author",
          },
          {
            source: "author",
          },
          {
            approvalId: "APPROVAL-another",
          },
          {
            engineering: evidence(base, other),
          },
          {
            engineering: evidence(base, revision, "another-reviewer"),
          },
          {
            specification: {
              ...request.specification,
              after: request.specification.before,
            },
          },
        ];

        /** Return the same original approval even when the proposed scope changes. */
        function supplyOriginalScopeGrant() {
          return Effect.succeed(grant);
        }

        const propose = createDeliveryRunner(project, supplyOriginalScopeGrant, verified);

        for (const change of changes) {
          const failure = yield* Effect.flip(
            propose({
              ...request,
              ...change,
            }),
          );

          expectDeliveryFailure(failure._tag, "DeliveryDenied");
        }

        expectRepositoryScopeChange(
          deliveryPlan(
            {
              ...project,
              inode: project.inode + 1n,
            },
            request,
          ).scope,
          grant.scope,
        );

        expectNoDeliveryIntent(deliveryIntents(), []);
      },
    );
  },
);

/** Changing the inode of the common Git directory changes the delivery approval scope. */
function expectRepositoryScopeChange(observed: unknown, expected: unknown) {
  expect(observed).not.toEqual(expected);
}

/** Recognize the reservation or receipt that delivery writes for an operation. */
function isDeliveryIntent(entry: string) {
  return basename(entry).startsWith("integration-");
}

/** List the delivery intents and receipts below the project's private directory. */
function deliveryIntents() {
  const entries = readdirSync(join(root, ".tessera"), {
    encoding: "utf8",
    recursive: true,
  });

  return entries.filter(isDeliveryIntent);
}

/** Denied requests reserve no delivery intent under the private directory. */
function expectNoDeliveryIntent(observed: string[], expected: string[]) {
  expect(observed).toEqual(expected);
}

it.effect(
  "compares the approved specification trees with the actual commits",
  /** Delivery compares approved specification trees against the actual commits. */
  function rejectSpecificationMismatch() {
    return Effect.gen(
      /** Declare an unchanged specification despite the candidate's actual change and attempt delivery. */
      function* claimUnchangedSpecification() {
        const { project, request, grant, base, verified } = context;
        const { specification } = request;

        const forged = {
          ...request,
          specification: {
            ...specification,
            after: specification.before,
          },
        };

        const { scope } = deliveryPlan(project, forged);

        const result = yield* integrate(
          project,
          forged,
          /** Return a grant covering the claim that the specification stayed unchanged. */
          function supplyUnchangedSpecificationGrant() {
            return Effect.succeed({
              ...grant,
              scope,
            });
          },
          verified,
        );

        expectBlockedDelivery(result, {
          status: "blocked",
          reason: "Specification",
        });

        expectRefRevision(yield* read("rev-parse", "delivery"), base);
      },
    );
  },
);

it.effect(
  "refuses changes under the private project root",
  /** Delivery blocks candidates that modify the project's private directory. */
  function rejectPrivateProjectChanges() {
    return Effect.gen(
      /** Amend the candidate with a private file and attempt delivery with updated evidence. */
      function* addPrivateProjectFile() {
        const { project, request, grant, base, verified } = context;

        const source = join(root, "preview");

        yield* read("worktree", "add", "-q", source, request.source);

        const local = ".tessera/local";

        mkdirSync(join(source, local), {
          recursive: true,
        });

        writeFileSync(join(source, local, "placeholder"), "");

        yield* read("-C", source, "add", "-f", "--", local);

        yield* read("-C", source, "commit", "-q", "--amend", "--no-edit");

        const revision = yield* read("rev-parse", request.source);

        const input = {
          ...request,
          engineering: evidence(base, revision),
        };

        const { scope } = deliveryPlan(project, input);

        const result = yield* integrate(
          project,
          input,
          /** Return a grant scoped to the candidate containing the private file. */
          function supplyPrivateChangeGrant() {
            return Effect.succeed({
              ...grant,
              scope,
            });
          },
          verified,
        );

        expectBlockedDelivery(result, {
          status: "blocked",
          reason: "Private",
        });

        expectRefRevision(yield* read("rev-parse", "delivery"), base);

        yield* intact;
      },
    );
  },
);

it.effect(
  "requires current access before dispatch and fences a denied operation",
  /** Revocation at dispatch denies delivery and prevents later retries from moving the target. */
  function preventRevokedOperationReuse() {
    return Effect.gen(
      /** Revoke access at dispatch, then retry with denied and restored access. */
      function* retryRevokedDelivery() {
        const { project, request, grant, base, verified } = context;

        const denied = {
          ...grant,
          decision: {
            result: "denied",
            reason: "revoked",
          },
        };

        const command = integrate(
          project,
          request,
          /** Deny access only at dispatch and grant it during every other phase. */
          function denyAccessAtDispatch(_, phase) {
            return Effect.succeed(phase === "dispatch" ? denied : grant);
          },
          verified,
        );

        expectDeliveryFailure((yield* Effect.flip(command))._tag, "DeliveryDenied");

        expectRefRevision(yield* read("rev-parse", "delivery"), base);

        const replay = integrate(
          project,
          request,
          /** Return the revoked access decision for every replay authorization request. */
          function supplyRevokedDecision() {
            return Effect.succeed(denied);
          },
          verified,
        );

        expectDeliveryFailure((yield* Effect.flip(replay))._tag, "DeliveryDenied");

        expectDeliveryStatus((yield* deliver()).status, "uncertain");

        expectRefRevision(yield* read("rev-parse", "delivery"), base);
      },
    );
  },
);

it.effect(
  "blocks checked-out targets even with a valid approval",
  /** Delivery blocks a checked-out target despite valid approval. */
  function blockCheckedOutTarget() {
    return Effect.gen(
      /** Edit the target in another worktree and verify delivery preserves it. */
      function* verifyWorktreePreservation() {
        const path = join(root, ".tessera-other");

        yield* read("worktree", "add", "-q", path, "delivery");

        writeFileSync(join(path, "source"), "author edit");

        expectBlockedDelivery(yield* deliver(), {
          status: "blocked",
          reason: "Occupied",
        });

        expectRefRevision(yield* read("rev-parse", "delivery"), context.base);

        expectWorkingFile(readFileSync(join(path, "source"), "utf8"), "author edit");
      },
    );
  },
);

/** Leave the leased checkout as it was checked. */
function keepCheckedWork() {
  return Effect.succeed(context.verified);
}

/** Write the source of the leased checkout several times without moving its HEAD. */
function rewriteSource(...texts: string[]) {
  /** Apply the writes in order and keep the earlier check of the work. */
  function applySourceWrites() {
    for (const text of texts) {
      writeLeased("source", text);
    }

    return context.verified;
  }

  return Effect.sync(applySourceWrites);
}

/** Change the index alone: stage another content and put the checked bytes back. */
function stageOtherContent() {
  return Effect.gen(
    /** Stage a different source and restore the file before delivery. */
    function* divergeIndex() {
      writeLeased("source", "staged only");

      yield* leased("add", "source");

      writeLeased("source", "verified");

      return context.verified;
    },
  );
}

/** Commit in the leased checkout without changing any of its files. */
function moveLeasedHead() {
  return Effect.gen(
    /** Add an empty commit and keep the earlier check of the work. */
    function* commitWithoutChanges() {
      yield* leased("commit", "-q", "--allow-empty", "-m", "moved");

      return context.verified;
    },
  );
}

/** Check the competing commit, which is not the candidate offered for delivery. */
function checkAnotherCommit() {
  return checkLeasedCommit(context.other);
}

/** Name evidence that the checkpoint was not taken with. */
function nameOtherEvidence() {
  return Effect.succeed({
    ...context.verified,
    artifacts: [fingerprint("other evidence")],
  });
}

/** Read what a delivery could have changed in the leased checkout: HEAD, index and files. */
function leasedState() {
  return Effect.all({
    head: leased("rev-parse", "HEAD"),
    index: leased("ls-files", "--stage"),
    status: leased("status", "--porcelain", "--untracked-files=all"),
  });
}

/** Delivery leaves HEAD, index and working files of the leased checkout as it found them. */
function expectLeasedState(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check the outcome of delivering checked or changed work.
 * @param observed - Delivery result.
 * @param expected - Required status and, for a refusal, its reason.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDeliveryOutcome(
  observed: Effect.Success<ReturnType<typeof deliver>>,
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

const integratedWork = {
  status: "integrated",
};

const changedWork = {
  status: "blocked",
  reason: "Changed",
};

const workCases = [
  {
    title: "integrates again after an undo and a redo of the checked content",
    prepare:
      /** Undo to the base content and write the checked content again. */
      function undoAndRedo() {
        return rewriteSource("base", "verified");
      },
    source: "verified",
    outcome: integratedWork,
    target: "revision",
  },
  {
    title: "integrates the untouched checkout",
    prepare: keepCheckedWork,
    source: "verified",
    outcome: integratedWork,
    target: "revision",
  },
  {
    title: "refuses an edit at the same HEAD and keeps it",
    prepare:
      /** Edit the source after its check. */
      function editSource() {
        return rewriteSource("edited");
      },
    source: "edited",
    outcome: changedWork,
    target: "base",
  },
  {
    title: "refuses an undo at the same HEAD and keeps the old content",
    prepare:
      /** Write the content of the base, as an undo of the host does. */
      function undoSource() {
        return rewriteSource("base");
      },
    source: "base",
    outcome: changedWork,
    target: "base",
  },
  {
    title: "refuses a change of the index alone",
    prepare: stageOtherContent,
    source: "verified",
    outcome: changedWork,
    target: "base",
  },
  {
    title: "refuses a moved HEAD with the same files",
    prepare: moveLeasedHead,
    source: "verified",
    outcome: changedWork,
    target: "base",
  },
  {
    title: "refuses a matching checkpoint of another commit",
    prepare: checkAnotherCommit,
    source: "competing",
    outcome: changedWork,
    target: "base",
  },
  {
    title: "refuses other evidence than the checkpoint holds",
    prepare: nameOtherEvidence,
    source: "verified",
    outcome: changedWork,
    target: "base",
  },
] as const;

describe(
  "changed work",
  /** A delivery compares the leased checkout with the checked content before it moves the target. */
  function compareCheckedWork() {
    for (const work of workCases) {
      it.effect(
        work.title,
        /** Prepare the leased checkout, deliver and inspect the target and the checkout. */
        function deliverPreparedWork() {
          return Effect.gen(
            /** Verify the outcome and that delivery changed nothing in the leased checkout. */
            function* inspectPreparedDelivery() {
              const verified = yield* work.prepare();

              const before = yield* leasedState();

              const receipt = yield* deliver(verified);

              expectDeliveryOutcome(receipt, work.outcome);

              expectRefRevision(yield* read("rev-parse", "delivery"), context[work.target]);

              expectLeasedState(yield* leasedState(), before);

              expectWorkingFile(readLeased("source"), work.source);

              yield* intact;
            },
          );
        },
      );
    }

    it.effect(
      "refuses a new file that nobody approved and keeps it",
      /** A checkpoint cannot hold the file, so the checkout is no longer what was checked. */
      function refuseUnapprovedFile() {
        return Effect.gen(
          /** Add an untracked file, deliver, remove it and replay the same operation. */
          function* deliverBesideNewFile() {
            const { base } = context;

            writeLeased("added", "unapproved");

            expectDeliveryOutcome(yield* deliver(), changedWork);

            expectRefRevision(yield* read("rev-parse", "delivery"), base);

            expectWorkingFile(readLeased("added"), "unapproved");

            expectWorkingFile(readLeased("source"), "verified");

            rmSync(join(context.verified.lease.path, "added"));

            expectDeliveryOutcome(yield* deliver(), changedWork);

            expectRefRevision(yield* read("rev-parse", "delivery"), base);

            yield* intact;
          },
        );
      },
    );

    it.effect(
      "keeps a refused operation blocked and integrates under a new one",
      /** A refusal spends its approval, even after the checked content returns. */
      function spendRefusedApproval() {
        return Effect.gen(
          /** Refuse an edit, restore the content, replay and then deliver a new operation. */
          function* replayAfterRestore() {
            const { base, revision, grant, verified } = context;

            writeLeased("source", "edited");

            expectDeliveryOutcome(yield* deliver(), changedWork);

            expectWorkingFile(readLeased("source"), "edited");

            writeLeased("source", "verified");

            expectDeliveryOutcome(yield* deliver(), changedWork);

            expectRefRevision(yield* read("rev-parse", "delivery"), base);

            const renewed = {
              ...grant,
              decision: {
                ...grant.decision,
                operationId: "OP-second",
              },
            };

            expectDeliveryOutcome(yield* deliver(verified, renewed), {
              status: "integrated",
              operationId: "OP-second",
              revision,
            });

            expectRefRevision(yield* read("rev-parse", "delivery"), revision);

            expectWorkingFile(readLeased("source"), "verified");

            yield* intact;
          },
        );
      },
    );

    it.effect(
      "refuses an edit made while the dispatch approval is pending",
      /** The comparison follows the last authorization answer. */
      function compareAfterLastApproval() {
        return Effect.gen(
          /** Edit the source inside the dispatch answer and verify the refusal. */
          function* editDuringApproval() {
            const { project, request, grant, base, verified } = context;

            const command = integrate(
              project,
              request,
              /** Grant both phases, editing the checkout while answering the second. */
              function answerWithLateEdit(_, phase) {
                return Effect.sync(
                  /** Edit at dispatch and return the grant. */
                  function editBeforeAnswering() {
                    if (phase === "dispatch") {
                      writeLeased("source", "edited");
                    }

                    return grant;
                  },
                );
              },
              verified,
            );

            const receipt = yield* command;

            expectDeliveryOutcome(receipt, changedWork);

            expectRefRevision(yield* read("rev-parse", "delivery"), base);

            expectWorkingFile(readLeased("source"), "edited");

            yield* intact;
          },
        );
      },
    );

    it.effect(
      "never integrates the work of a released lease",
      /** Without its writer the checkout cannot be held for the comparison. */
      function refuseReleasedLease() {
        return Effect.gen(
          /** Release the lease, deliver and verify the target and the retained files. */
          function* deliverAfterRelease() {
            const { project, base, verified } = context;

            yield* release(project, verified.lease);

            const failure = yield* Effect.flip(deliver());

            expectDeliveryFailure(failure._tag, "DeliveryUnavailable");

            expectRefRevision(yield* read("rev-parse", "delivery"), base);

            expectWorkingFile(readLeased("source"), "verified");

            yield* intact;
          },
        );
      },
    );
  },
);
