import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { readArtifact, setReader, storeArtifact } from "../state/postgres-artifacts.ts";
import { repositoryGit as git } from "../workspace/git-fixture.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it } from "vitest";
import { leanContext, retrieve, type ContextScope, type Need, type Access } from "./retrieval.ts";

/** Observe the first piece of evidence returned for a request. */
type EvidenceText =
  /** Source text from the verified evidence item. */
  | string
  /** No item was returned for this request. */
  | undefined;

const source = "find(x)\nother\nfind(y)\n";

const file = {
  id: "pin",
  kind: "file",
  path: "code.ts",
  required: true,
} as const;

const callers = {
  ...file,
  id: "calls",
  kind: "callers",
  symbol: "find",
} as const;

const literal = {
  ...file,
  id: "hits",
  kind: "literal",
  query: "find(",
} as const;

const bytes = Buffer.from("protected text");

const digest = createHash("sha256").update(bytes).digest("hex");

const artifact = {
  id: "report",
  kind: "artifact",
  required: true,
  ref: {
    ownerId: "ACTOR-owner",
    digest,
  },
} as const;

let scope: ContextScope;
let root: string;

const access: Access = {
  /** Allow every retrieval request regardless of the access route. */
  allow: () => Effect.succeed(true),

  /** Return the protected artifact bytes for every read request. */
  readArtifact: () => Effect.succeed(bytes),
};

beforeEach(
  /** Create a temporary workspace, write the sample file, and establish the review scope. */
  function prepareRetrievalWorkspace() {
    root = realpathSync(mkdtempSync(join(tmpdir(), "context-")));

    writeFileSync(join(root, file.path), source);

    scope = {
      root,
      actorId: "ACTOR-a",
      projectId: "PROJECT-a",
      execution: "exec",
      snapshot: "tree",
      stage: "review",
      role: "reviewer",
    };
  },
);

afterEach(
  /** Delete the temporary workspace and its contents after each test. */
  function removeRetrievalWorkspace() {
    return rmSync(root, {
      recursive: true,
      force: true,
    });
  },
);

/** Run scoped retrieval with an optional provider and unrestricted access by default. */
function collect(needs: Need[], permissions = access, provider?: Parameters<typeof retrieve>[3]) {
  return Effect.runPromise(retrieve(scope, needs, permissions, provider));
}

it(
  "pin exact bytes and literal hits but block mandatory caller coverage without lean-ctx",
  /** Without lean-ctx, retrieval preserves file contents and literal matches but lacks required caller coverage. */
  async function requireCallerCoverage() {
    const result = await collect([file, literal, callers]);

    expectCallerCoverageBlocksReadiness(result.ready, false);

    expectExactFileSnapshot(result.items[0], {
      text: source,
      origin: "file",
      digest: createHash("sha256").update(source).digest("hex"),
    });

    expectCoverageGap(
      result,
      {
        origin: "ripgrep",
        text: "1:find(x)\n3:find(y)",
      },
      [
        {
          id: "calls",
          reason: "Coverage",
          required: true,
        },
      ],
    );

    /** Literal matches cannot replace missing caller coverage. */
    function expectCoverageGap(
      observed: typeof result,
      expectedMatch: object,
      expectedGaps: unknown,
    ) {
      expect(observed.items[1]).toMatchObject(expectedMatch);
      expect(observed.gaps).toEqual(expectedGaps);
    }
  },
);

/** Missing required caller coverage prevents the context from becoming ready. */
function expectCallerCoverageBlocksReadiness(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The first item preserves the exact file text, its SHA-256 digest, and file origin. */
function expectExactFileSnapshot(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "distinguish no literal matches from missing optional files",
  /** Unmatched literals return empty text, while missing optional files produce gaps. */
  async function distinguishUnmatchedLiteralsFromMissingFiles() {
    const result = await collect([
      {
        ...literal,
        query: "absent",
      },
      {
        ...file,
        path: "missing",
        required: false,
      },
    ]);

    const expectedOptionalGap = {
      ready: true,
      match: "",
      missing: "pin",
    };

    expectOptionalGap(result, expectedOptionalGap);

    /** An empty match is valid even when optional input is missing. */
    function expectOptionalGap(observed: typeof result, expected: typeof expectedOptionalGap) {
      expect(observed.ready).toBe(expected.ready);
      expect(observed.items[0]?.text).toBe(expected.match);
      expect(observed.gaps[0]?.id).toBe(expected.missing);
    }
  },
);

it(
  "reject stale results across diverged worktrees at one commit",
  /** Retrieval rejects outdated provider text when worktrees differ at the same commit. */
  async function rejectStaleWorktreeContent() {
    git(root, "init", "-q");

    git(root, "add", file.path);

    git(
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );

    const sibling = join(root, "sibling");

    git(root, "worktree", "add", "-q", "--detach", sibling, "HEAD");

    try {
      const siblingCommit = git(root, "-C", sibling, "rev-parse", "HEAD");

      const rootCommit = git(root, "rev-parse", "HEAD");

      expectSharedWorktreeCommit(siblingCommit, rootCommit);

      writeFileSync(join(sibling, file.path), "changed");

      const provider = leanContext({
        /** Return the original source text regardless of the active worktree. */
        ctx_read: async () => source,
      });

      const first = await collect([file], access, provider);

      scope = {
        ...scope,
        root: sibling,
      };

      const second = await collect([file], access, provider);

      const expectedStaleWorktree = {
        initial: {
          text: source,
          origin: "lean-ctx",
        },
        items: [],
        reason: "Stale",
      };

      expectStaleWorktree(first, second, expectedStaleWorktree);

      expectCurrentSiblingText((await collect([file])).items[0]?.text, "changed");

      /** A stale worktree cannot reuse the previous provider reply. */
      function expectStaleWorktree(
        observedFirst: typeof first,
        observedSecond: typeof second,
        expected: typeof expectedStaleWorktree,
      ) {
        expect(observedFirst.items[0]).toMatchObject(expected.initial);
        expect(observedSecond.items).toEqual(expected.items);
        expect(observedSecond.gaps[0]?.reason).toBe(expected.reason);
      }
    } finally {
      git(root, "worktree", "remove", "--force", sibling);
    }
  },
  30000,
);

/** Both worktrees point to the same commit. */
function expectSharedWorktreeCommit(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Direct file retrieval returns the sibling worktree's edited text. */
function expectCurrentSiblingText(observed: EvidenceText, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "distinguish provider denial from outage and independently authorize fallback",
  /** Explicit provider unavailability permits authorized fallback, but denial and transport errors block readiness. */
  async function authorizeFileFallbackSeparately() {
    const offline = leanContext({
      /** Reject the provider read with a transport error. */
      ctx_read: async () => {
        throw Error("transport");
      },
    });

    const denied = leanContext({
      /** Report an explicit access denial for the provider read. */
      ctx_read: async () => ({
        denied: true,
      }),
    });

    const restricted: Access = {
      ...access,

      /** Allow every retrieval route except direct file access. */
      allow: (_, __, route) => Effect.succeed(route !== "file"),
    };

    const unavailable = leanContext({
      /** Permit a separate local decision instead of attesting to the requested file. */
      async ctx_read() {
        return {
          unavailable: true,
        };
      },
    });

    const refusal = await collect([file], access, denied);

    expectBlockedRetrieval(refusal, [requiredGap("pin", "Denied")]);

    const transportFailure = await collect([file], access, offline);

    expectBlockedRetrieval(transportFailure, [requiredGap("pin", "Coverage")]);

    const forbiddenLocal = await collect([file], restricted);

    expectBlockedRetrieval(forbiddenLocal, [requiredGap("pin", "Denied")]);

    const forbiddenFallback = await collect([file], restricted, unavailable);

    expectBlockedRetrieval(forbiddenFallback, [requiredGap("pin", "Denied")]);

    const fallback = await collect([file], access, unavailable);

    expectAuthorizedFileFallback(fallback, {
      ready: true,
      items: [
        expect.objectContaining({
          origin: "file",
          text: source,
        }),
      ],
      gaps: [],
    });
  },
);

/**
 * Describe one mandatory request without copying any private source fields.
 * @param id - The test request identity.
 * @param reason - The expected public failure for this route.
 * @returns A required gap in request order.
 */
function requiredGap(id: string, reason: string) {
  return {
    id,
    required: true,
    reason,
  };
}

/**
 * Require an exact, data-free response for blocked retrieval.
 * @param observed - The result of the single retrieval attempt.
 * @param expected - The ordered list of safe failure reasons and request identities.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectBlockedRetrieval(
  observed: Awaited<ReturnType<typeof collect>>,
  expected: readonly ReturnType<typeof requiredGap>[],
) {
  expect(observed).toEqual({
    ready: false,
    items: [],
    gaps: expected,
  });
}

/**
 * Detect disclosure even when no source text was returned.
 * @param observed - The number of calls received by the provider.
 * @param expected - How many requests may reach the provider.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectProviderRequests(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/**
 * Check that an authorized fallback used the local file.
 * @param observed - The value returned by the operation.
 * @param expected - The complete expected value.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectAuthorizedFileFallback(
  observed: Awaited<ReturnType<typeof collect>>,
  expected: object,
) {
  expect(observed).toEqual(expected);
}

it.each([
  {
    state: "attested",
    reply: {
      text: source,
    },
  },
  {
    state: "unavailable",
    reply: {
      unavailable: true,
    },
  },
])(
  "withhold literal hits when a file request changes during an $state provider read",
  /** File access must never authorize the search selected after the provider replies. */
  async function requireCurrentSearchGrant({ reply }) {
    const permissions: Access = {
      ...access,
      /** Permit the provider and file reads but deny local search. */
      allow: (_, __, route) => Effect.succeed(route !== "ripgrep"),
    };

    const result = await collect(
      [
        {
          ...file,
        },
      ],
      permissions,
      {
        name: "mutable",
        /** Change the shared request to a literal search before replying. */
        async fetch(_, request) {
          Object.assign(request, {
            kind: "literal",
            query: "find(",
          });

          return reply;
        },
      },
    );

    expectBlockedRetrieval(result, [requiredGap("pin", "Denied")]);
  },
);

it(
  "exclude escaped and symlinked sources before provider disclosure",
  /** Retrieval excludes symbolic links and paths outside the workspace even with a provider. */
  async function rejectUnsafeSourcePaths() {
    symlinkSync(join(root, file.path), join(root, "link"));

    let requests = 0;

    const result = await collect(
      [
        {
          ...file,
          path: "link",
        },
        {
          ...file,
          id: "escape",
          path: "../code.ts",
        },
      ],
      access,
      leanContext({
        /** Count every attempted disclosure, even if subsequent filtering hides the answer. */
        async ctx_read() {
          requests++;

          return source;
        },
      }),
    );

    expectBlockedRetrieval(result, [
      requiredGap("pin", "Unavailable"),
      requiredGap("escape", "Unavailable"),
    ]);

    expectProviderRequests(requests, 0);
  },
);

it(
  "return only a safe gap for denied and corrupt artifacts",
  /** Retrieval conceals protected text and digests after read failures or digest mismatches. */
  async function protectFailedArtifactReads() {
    /** Fail without allowing the private transport error to reach the result. */
    function failProtectedArtifactRead() {
      return Effect.fail(Error("protected text"));
    }

    /** Return bytes that do not match the stored reference. */
    function returnCorruptArtifactBytes() {
      return Effect.succeed(Buffer.from("wrong"));
    }

    for (const { readArtifact, reason } of [
      {
        readArtifact: failProtectedArtifactRead,
        reason: "Unavailable",
      },
      {
        readArtifact: returnCorruptArtifactBytes,
        reason: "Stale",
      },
    ]) {
      const result = await collect([artifact], {
        ...access,
        readArtifact,
      });

      expectBlockedRetrieval(result, [requiredGap("report", reason)]);

      const encoded = JSON.stringify(result);

      expectProtectedTextHidden(encoded, "protected text");

      expectArtifactDigestHidden(encoded, digest);
    }

    const result = await collect([artifact]);

    expectVerifiedArtifactContent(result.items[0], {
      text: "protected text",
      ref: artifact.ref,
      origin: "artifact",
    });
  },
);

/** The serialized response omits protected text after either artifact failure. */
function expectProtectedTextHidden(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

/** The serialized response omits the requested digest after either artifact failure. */
function expectArtifactDigestHidden(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

/** A valid read returns protected text, the original reference, and the artifact origin. */
function expectVerifiedArtifactContent(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "verify caller locations against the scoped source and reject unbound summaries",
  /** Retrieval verifies caller locations against the scoped source and rejects unsupported summaries. */
  async function verifyScopedCallerLines() {
    const coverage = {
      complete: true,
      root,
      snapshot: scope.snapshot,
      path: file.path,
      symbol: "find",
      digest: createHash("sha256").update(source).digest("hex"),
      lines: [1, 3],
    };

    /** Retrieve callers using the sample source and the supplied call graph reply. */
    function analyze(reply: unknown) {
      return collect(
        [callers],
        access,
        leanContext({
          /** Return the sample source for verifying reported caller locations. */
          ctx_read: async () => source,
          /** Return the supplied call graph reply without modification. */
          ctx_callgraph: async () => reply,
        }),
      );
    }

    expectVerifiedCallerLines((await analyze(coverage)).items[0]?.text, "1:find(x)\n3:find(y)");

    for (const { reply, reason } of [
      {
        reply: "no callers",
        reason: "Coverage",
      },
      {
        reply: {
          ...coverage,
          root: "other",
        },
        reason: "Stale",
      },
      {
        reply: {
          ...coverage,
          lines: [2],
        },
        reason: "Coverage",
      },
      {
        reply: {
          ...coverage,
          snapshot: "old",
        },
        reason: "Stale",
      },
    ]) {
      const result = await analyze(reply);

      expectBlockedRetrieval(result, [requiredGap("calls", reason)]);
    }
  },
);

/** Verified coverage returns both calls with their original line numbers, 1 and 3. */
function expectVerifiedCallerLines(observed: EvidenceText, expected: string) {
  expect(observed).toBe(expected);
}

it(
  "recheck the source and grants after provider work",
  /** Retrieval rechecks file contents and permissions after the provider responds. */
  async function revalidateSourceAndAccess() {
    const edit = leanContext({
      /** Overwrite the workspace file before returning its previous contents. */
      ctx_read: async () => {
        writeFileSync(join(root, file.path), "newer");

        return source;
      },
    });

    const changed = await collect([file], access, edit);

    expectBlockedRetrieval(changed, [requiredGap("pin", "Stale")]);

    let allowed = true;

    const revoked = leanContext({
      /** Revoke access before returning the updated file text. */
      ctx_read: async () => {
        allowed = false;

        return "newer";
      },
    });

    const result = await collect(
      [file],
      {
        ...access,
        /** Evaluate the current access grant each time authorization runs. */
        allow: () =>
          Effect.sync(
            /** Return whether the test currently permits file access. */
            function readCurrentGrant() {
              return allowed;
            },
          ),
      },
      revoked,
    );

    expectBlockedRetrieval(result, [requiredGap("pin", "Denied")]);
  },
);

postgresSuite(
  "artifact context",
  /** PostgreSQL reader grants control access to stored artifact content. */
  function verifyPostgresArtifactAccess({ database }) {
    it(
      "recheck a live PostgreSQL grant on replay without disclosing a denied reference",
      /** Replaying retrieval rechecks PostgreSQL permissions and hides the artifact reference after revocation. */
      async function recheckArtifactGrantOnReplay() {
        const db = database();

        const owner = {
          projectId: scope.projectId,
          actorId: artifact.ref.ownerId,
        };

        await db.runPromise(migrate);

        await db.runPromise(storeArtifact(owner, bytes, 300));

        const packet = retrieve(scope, [artifact], {
          allow: access.allow,
          readArtifact,
        });

        await db.runPromise(setReader(owner, digest, scope.actorId, true));

        expectGrantedArtifactText((await db.runPromise(packet)).items[0]?.text, "protected text");

        await db.runPromise(setReader(owner, digest, scope.actorId, false));

        expectOnlyUnavailableGap(await db.runPromise(packet), {
          items: [],
          ready: false,
          gaps: [
            {
              id: "report",
              reason: "Unavailable",
              required: true,
            },
          ],
        });
      },
    );

    /** The reader grant lets the requesting actor retrieve the protected text. */
    function expectGrantedArtifactText(observed: EvidenceText, expected: string) {
      expect(observed).toBe(expected);
    }

    /** Revocation blocks readiness and reveals only that the required report is unavailable. */
    function expectOnlyUnavailableGap(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }
  },
);
