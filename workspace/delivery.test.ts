import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fs, { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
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

/** Attempt delivery of the fixture request using its approval grant. */
function deliver() {
  const { project, request, grant } = context;

  return integrate(
    project,
    request,
    /** Return the fixture's grant for every authorization request. */
    function supplyFixtureGrant() {
      return Effect.succeed(grant);
    },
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
        const { revision, base, grant } = context;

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

        yield* intact;
      },
    );
  },
);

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
  const { project, request, grant } = context;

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
        const { project, request, base, grant } = context;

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
        const { project, request, grant, revision, other } = context;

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
        const { project, request, grant, other, base } = context;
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
        const { project, request, grant, other, base, revision } = context;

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

        const propose = createDeliveryRunner(project, supplyOriginalScopeGrant);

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

        expectNoPrivateDirectory(existsSync(join(root, ".tessera")), false);
      },
    );
  },
);

/** Changing the inode of the common Git directory changes the delivery approval scope. */
function expectRepositoryScopeChange(observed: unknown, expected: unknown) {
  expect(observed).not.toEqual(expected);
}

/** Denied requests create no private directory in the project root. */
function expectNoPrivateDirectory(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.effect(
  "compares the approved specification trees with the actual commits",
  /** Delivery compares approved specification trees against the actual commits. */
  function rejectSpecificationMismatch() {
    return Effect.gen(
      /** Declare an unchanged specification despite the candidate's actual change and attempt delivery. */
      function* claimUnchangedSpecification() {
        const { project, request, grant, base } = context;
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
        const { project, request, grant, base } = context;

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
        const { project, request, grant, base } = context;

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
