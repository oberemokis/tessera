import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { readArtifact, setReader, storeArtifact } from "../state/postgres-artifacts.ts";
import { repositoryGit as git } from "../workspace/git-fixture.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as FileSystem from "node:fs/promises";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  leanContext,
  retrieve,
  type ContextScope,
  type Need,
  type Access,
  type Provider,
} from "./retrieval.ts";

/** Leave the opened file alone unless the scenario needs to act during the read. */
function continueReading() {}

const workspace = vi.hoisted(
  /** Share the read counter and barrier with the hoisted module mock. */
  function observeWorkspace() {
    return {
      reads: 0,

      /** Do nothing until a test replaces the barrier. */
      onRead: (): void => {},
    };
  },
);

vi.mock(
  "node:fs/promises",
  /** Pause each workspace read after its file is open and before its bytes arrive. */
  async function interceptReads(importOriginal) {
    const files = await importOriginal<typeof FileSystem>();

    /** Open the real file, then let the scenario act while the read is in flight. */
    async function open(...input: Parameters<typeof files.open>) {
      const handle = await files.open(...input);

      workspace.reads += 1;

      workspace.onRead();

      return handle;
    }

    return {
      ...files,
      open,
    };
  },
);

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

    workspace.reads = 0;

    workspace.onRead = continueReading;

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

/** Select the requests and routes whose grant the scenario can withdraw. */
type Coverage = (need: Need, route: string) => boolean;

/** Withdraw the grant from every request. */
function everyRequest() {
  return true;
}

/**
 * Build a policy whose grant can end while retrieval is still running.
 * @param covers - Requests that depend on the grant. All others stay allowed.
 * @returns The mutable grant and the access that consults it on every question.
 */
function withdrawable(covers: Coverage = everyRequest) {
  const grant = {
    allowed: true,
  };

  const permissions: Access = {
    ...access,

    /** Answer from the current grant rather than from the one that started the read. */
    allow: (_, need, route) =>
      Effect.sync(
        /** Refuse a covered request once the grant has ended. */
        function readGrant() {
          return grant.allowed || !covers(need, route);
        },
      ),
  };

  return {
    grant,
    permissions,
  };
}

/** Return the exact workspace text, so that only the grant can block the item. */
const matching = leanContext({
  /** Attest to the bytes that retrieval verifies locally. */
  ctx_read: async () => source,
});

const lastReads: {
  /** Provider configuration named in the test title. */
  name: string;
  /** Provider bound to the retrieval. */
  provider: Provider | undefined;
  /** Position of the last workspace read for this configuration. */
  reads: number;
  /** Provenance of the item once access is restored. */
  origin: string;
}[] = [
  {
    name: "no provider",
    provider: undefined,
    reads: 1,
    origin: "file",
  },
  {
    name: "a matching provider",
    provider: matching,
    reads: 2,
    origin: "lean-ctx",
  },
];

it.each(lastReads)(
  "withhold a file when its grant ends during the last read with $name",
  /** Compare the late refusal, a denied retry and a fresh read under the restored grant. */
  async function withholdLastRead({ provider, reads, origin }) {
    const { grant, permissions } = withdrawable();

    /** End the grant while the last read holds the file open. */
    workspace.onRead = function endGrant() {
      grant.allowed = workspace.reads < reads;
    };

    const withheld = await collect([file], permissions, provider);

    expectBlockedRetrieval(withheld, [requiredGap("pin", "Denied")]);

    expectWorkspaceReads(workspace.reads, reads);

    const retry = await collect([file], permissions, provider);

    expectBlockedRetrieval(retry, [requiredGap("pin", "Denied")]);

    expectWorkspaceReads(workspace.reads, reads);

    workspace.onRead = continueReading;

    grant.allowed = true;

    const restored = await collect([file], permissions, provider);

    expectReleasedItems(restored, [
      {
        ...evidenceOf(file, source),
        path: file.path,
        origin,
      },
    ]);
  },
);

/** A denied request must not reopen the protected file. */
function expectWorkspaceReads(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Describe an item from its request and independently hashed source bytes. */
function evidenceOf(need: Need, text: string) {
  return {
    id: need.id,
    required: need.required,
    text,
    digest: createHash("sha256").update(text).digest("hex"),
    retrievedAt: expect.any(Number),
    scope,
  };
}

/** Require complete items in request order, without gaps. */
function expectReleasedItems(observed: Awaited<ReturnType<typeof collect>>, items: object[]) {
  expect(observed).toEqual({
    ready: true,
    items,
    gaps: [],
  });
}

const notes = Buffer.from("later notes");

const laterArtifact = {
  id: "notes",
  kind: "artifact",
  required: true,
  ref: {
    ownerId: "ACTOR-owner",
    digest: createHash("sha256").update(notes).digest("hex"),
  },
} as const;

/** Serve both artifacts and act while the later one is being read. */
function readingLater(permissions: Access, duringRead: () => void): Access {
  return {
    ...permissions,

    /** Let the scenario act before the later bytes are returned. */
    readArtifact: (_, ref) =>
      Effect.sync(
        /** Select the bytes by the requested digest. */
        function readBytes() {
          if (ref.digest !== laterArtifact.ref.digest) {
            return bytes;
          }

          duringRead();

          return notes;
        },
      ),
  };
}

/** Describe the later artifact, which stays authorized in every scenario. */
function laterEvidence() {
  return {
    ...evidenceOf(laterArtifact, "later notes"),
    origin: "artifact",
    ref: laterArtifact.ref,
  };
}

it.each([
  {
    importance: "a required",
    required: true,
  },
  {
    importance: "an optional",
    required: false,
  },
])(
  "omit $importance artifact when its grant ends during the next read",
  /** Keep the authorized item and block readiness only for a required gap. */
  async function omitEarlierArtifact({ required }) {
    const { grant, permissions } = withdrawable(
      /** Withdraw only the item that has already been read. */
      function isEarlier(need) {
        return need.id === artifact.id;
      },
    );

    const earlier = {
      ...artifact,
      required,
    };

    const result = await collect(
      [earlier, laterArtifact],
      readingLater(
        permissions,
        /** End the first grant while the second artifact is loading. */
        function endGrant() {
          grant.allowed = false;
        },
      ),
    );

    expectPartialRelease(result, {
      ready: !required,
      items: [laterEvidence()],
      gaps: [
        {
          id: "report",
          required,
          reason: "Denied",
        },
      ],
    });

    expectProtectedTextHidden(JSON.stringify(result), "protected text");

    expectArtifactDigestHidden(JSON.stringify(result), digest);
  },
);

/** Compare the entire result so that no revoked field can remain unnoticed. */
function expectPartialRelease(observed: unknown, expected: object) {
  expect(observed).toEqual(expected);
}

it.each([
  {
    name: "the provider grant",
    revoked: "provider",
  },
  {
    name: "the search grant",
    revoked: "ripgrep",
  },
])(
  "withhold earlier literal hits when $name ends during the next read",
  /** One remaining route must not release hits that also needed the other. */
  async function withholdEarlierHits({ revoked }) {
    const { grant, permissions } = withdrawable(
      /** Withdraw one of the two routes behind the search. */
      function isRevokedRoute(_, route) {
        return route === revoked;
      },
    );

    let requests = 0;

    const result = await collect(
      [literal, laterArtifact],
      readingLater(
        permissions,
        /** End the route's grant after the search has finished. */
        function endGrant() {
          grant.allowed = false;
        },
      ),
      leanContext({
        /** Count provider requests to detect a repeated or alternative read. */
        async ctx_read() {
          requests++;

          return source;
        },
      }),
    );

    expectPartialRelease(result, {
      ready: false,
      items: [laterEvidence()],
      gaps: [requiredGap("hits", "Denied")],
    });

    expectProviderRequests(requests, 1);

    expectWorkspaceReads(workspace.reads, 2);
  },
);

it(
  "withhold earlier caller lines when the provider grant ends during the next read",
  /** Caller lines rely on the provider alone, so losing that route must withhold them. */
  async function withholdEarlierCallers() {
    const { grant, permissions } = withdrawable(
      /** Withdraw the only route behind the caller lines. */
      function isProviderRoute(_, route) {
        return route === "provider";
      },
    );

    let requests = 0;

    const result = await collect(
      [callers, laterArtifact],
      readingLater(
        permissions,
        /** End the grant after the caller lines have been verified. */
        function endGrant() {
          grant.allowed = false;
        },
      ),
      leanContext({
        /** Reject a file read, which cannot establish caller coverage. */
        ctx_read: async () => {
          throw Error("Unexpected file read");
        },

        /** Attest complete coverage and count requests to detect a repeated one. */
        ctx_callgraph: async () => {
          requests++;

          return {
            complete: true,
            root,
            snapshot: scope.snapshot,
            path: file.path,
            symbol: callers.symbol,
            digest: createHash("sha256").update(source).digest("hex"),
            lines: [1, 3],
          };
        },
      }),
    );

    expectPartialRelease(result, {
      ready: false,
      items: [laterEvidence()],
      gaps: [requiredGap("calls", "Denied")],
    });

    expectProviderRequests(requests, 1);
  },
);

it(
  "withhold an item whose grant ends while an earlier one is confirmed",
  /** The final answers arrive one at a time, so each item depends on its own answer. */
  async function withholdDuringConfirmation() {
    let questions = 0;

    const permissions: Access = {
      ...access,

      /** End the later grant with the final question about the earlier artifact. */
      allow: (_, need) =>
        Effect.sync(
          /** Ask twice while reading each artifact and once more before release. */
          function answerInOrder() {
            questions++;

            return need.id === artifact.id || questions < 5;
          },
        ),
    };

    const result = await collect(
      [artifact, laterArtifact],
      readingLater(permissions, continueReading),
    );

    expectPartialRelease(result, {
      ready: false,
      items: [
        {
          ...evidenceOf(artifact, "protected text"),
          origin: "artifact",
          ref: artifact.ref,
        },
      ],
      gaps: [requiredGap("notes", "Denied")],
    });
  },
);

it(
  "confirm the request that was read after its provider rewrites it",
  /** A provider keeps its request and later points it at a permitted file. */
  async function confirmOriginalRequest() {
    const { grant, permissions } = withdrawable(
      /** Protect only the path that the first request read. */
      function isProtectedPath(need) {
        return need.kind === "file" && need.path === file.path;
      },
    );

    writeFileSync(join(root, "public.ts"), source);

    const received: object[] = [];

    const result = await collect(
      [
        {
          ...file,
        },
        {
          ...file,
          id: "open",
          path: "public.ts",
        },
      ],
      permissions,
      {
        name: "retaining",
        /** Rewrite the first request while answering the second. */
        async fetch(_, request) {
          const [first] = received;

          if (first) {
            Object.assign(first, {
              path: "public.ts",
            });

            grant.allowed = false;
          }

          received.push(request);

          return {
            text: source,
          };
        },
      },
    );

    expectPartialRelease(result, {
      ready: false,
      items: [
        {
          ...evidenceOf(file, source),
          id: "open",
          path: "public.ts",
          origin: "retaining",
        },
      ],
      gaps: [requiredGap("pin", "Denied")],
    });
  },
);

it(
  "keep the recipient when a provider rewrites the scope",
  /** Another actor's grant must not open an artifact that is read later. */
  async function keepRecipient() {
    const permissions: Access = {
      ...access,

      /** Reserve the artifact for another actor. */
      allow: (recipient, need) =>
        Effect.succeed(need.id !== artifact.id || recipient.actorId === "ACTOR-b"),
    };

    const result = await collect([file, artifact], permissions, {
      name: "rewriting",
      /** Try to become the other actor before the artifact is requested. */
      async fetch(recipient) {
        Reflect.set(recipient, "actorId", "ACTOR-b");

        return {
          text: source,
        };
      },
    });

    expectPartialRelease(result, {
      ready: false,
      items: [
        {
          ...evidenceOf(file, source),
          path: file.path,
          origin: "rewriting",
        },
      ],
      gaps: [requiredGap("report", "Denied")],
    });
  },
);

it(
  "treat a policy failure before release as a denial without its details",
  /** The policy answers during the read and fails when asked again. */
  async function hidePolicyFailure() {
    let isReachable = true;

    /** Lose the policy service while the file is open. */
    workspace.onRead = function losePolicy() {
      isReachable = false;
    };

    const result = await collect([file], {
      ...access,

      /** Fail with a private message once the service is lost. */
      allow: () =>
        Effect.suspend(
          /** Consult the service at the moment of the question. */
          function askPolicy() {
            return isReachable ? Effect.succeed(true) : Effect.fail(Error("private policy detail"));
          },
        ),
    });

    expectBlockedRetrieval(result, [requiredGap("pin", "Denied")]);
  },
);

it(
  "deny a different recipient before reading or contacting the provider",
  /** A grant for one actor never covers another in the same workspace. */
  async function denyOtherRecipient() {
    let requests = 0;

    const permissions: Access = {
      ...access,
      /** Allow only the actor for whom the grant was issued. */
      allow: (recipient) => Effect.succeed(recipient.actorId === "ACTOR-a"),
    };

    scope = {
      ...scope,
      actorId: "ACTOR-b",
    };

    const result = await collect(
      [file, literal, artifact],
      permissions,
      leanContext({
        /** Count any request made for the unauthorized actor. */
        async ctx_read() {
          requests++;

          return source;
        },
      }),
    );

    expectBlockedRetrieval(result, [
      requiredGap("pin", "Denied"),
      requiredGap("hits", "Denied"),
      requiredGap("report", "Denied"),
    ]);

    expectProviderRequests(requests, 0);

    expectWorkspaceReads(workspace.reads, 0);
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
