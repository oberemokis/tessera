import { Clock, Effect, Schema as S } from "effect";
import { literal, material, source } from "./source.ts";

/** Trusted identity for one workspace lease and one authorized recipient. */
export type ContextScope = Readonly<{
  /** Supply the actor ID for the authorized context recipient. */
  actorId: string;

  /** Supply the project ID for the workspace lease. */
  projectId: string;

  /** Identify the execution associated with the workspace lease. */
  execution: string;

  /** Supply the workspace snapshot that caller reports must match. */
  snapshot: string;

  /** Supply the workspace root for source reads and caller verification. */
  root: string;

  /** Identify the stage that will receive the retrieved context. */
  stage: string;

  /** Specify the authorized recipient's role for this stage. */
  role: string;
}>;

/** Identify an artifact by its owner ID and expected digest. */
type Reference = {
  /** Supply the artifact owner's ID for the scoped lookup. */
  readonly ownerId: string;
  /** Supply the digest that the retrieved artifact must match. */
  readonly digest: string;
};

/** Request file contents, literal matches, or symbol callers at a repository path. */
type Repository = {
  /** Supply the source file path relative to the workspace root. */
  path: string;
} &
  /** Request the entire source file at the supplied path. */
  (
    | {
        /** Select a full file read without search filtering. */
        kind: "file";
      }
    /** Request literal text matches in the specified source file. */
    | {
        /** Select a literal search rather than a full file read. */
        kind: "literal";
        /** Supply the exact text to find in the source file. */
        query: string;
      }
    /** Request complete caller coverage for a symbol in the specified file. */
    | {
        /** Select a caller lookup that requires a complete provider report. */
        kind: "callers";
        /** Name the symbol whose callers the provider must report. */
        symbol: string;
      }
  );

/** IDs are safe diagnostic handles assigned by the harness. */
export type Need = Readonly<
  {
    /** Supply the harness-assigned diagnostic ID for this context request. */
    id: string;
    /** Specify whether missing this context blocks stage readiness. */
    required: boolean;
  } &
    /** Request repository context through file reading, literal search, or caller lookup. */
    (
      | Repository
      /** Request a stored artifact by owner ID and expected digest. */
      | {
          /** Select artifact retrieval from the authenticated store. */
          kind: "artifact";
          /** Supply the owner's ID and the artifact's expected digest. */
          ref: Reference;
        }
    )
>;

/** Identify which operation needs permission: provider lookup, file read, search, or artifact retrieval. */
type Route =
  /** Request permission to consult the provider and verify local source. */
  | "provider"
  /** Request permission to read an unfiltered local file. */
  | "file"
  /** Request separate permission to search local source for literal text. */
  | "ripgrep"
  /** Request permission to read or release a stored artifact. */
  | "artifact";

/** A gap reports unavailable data, denied access, stale evidence, or insufficient coverage. */
type Gap =
  /** Retrieval could not obtain or interpret the requested content. */
  | "Unavailable"
  /** Retrieval lacked an explicit grant or the provider denied access. */
  | "Denied"
  /** Retrieved evidence conflicts with the request or verified source. */
  | "Stale"
  /** Retrieval lacks a valid provider reply or complete caller evidence. */
  | "Coverage";

/** Bind artifact reads to the authenticated store; policy must cover source verification too. */
export type Access<R = never> = {
  /** Supply a policy that decides access by scope, request, and route. */
  allow: (scope: ContextScope, need: Need, route: Route) => Effect.Effect<boolean, unknown, R>;

  /** Supply a reader that returns artifact bytes for a scope and reference. */
  readArtifact: (scope: ContextScope, ref: Reference) => Effect.Effect<Uint8Array, unknown, R>;
};

/** Providers return unavailability, denial, file text, or complete caller evidence. */
const Answer = S.Union([
  /** Explicit unavailability permits separately authorized local file reads or literal searches. */
  S.Struct({
    /** Set the unavailability flag to true to signal provider unavailability. */
    unavailable: S.Literal(true),
  }),

  /** A provider denial blocks retrieval without local fallback. */
  S.Struct({
    /** Set the denial flag to true to refuse access. */
    denied: S.Literal(true),
  }),

  /** The provider returns file contents for comparison with local source. */
  S.Struct({
    /** Provider text must match the verified local file exactly. */
    text: S.String,
  }),

  /** The provider reports complete caller locations for a specific symbol and source revision. */
  S.Struct({
    /** Set the completeness flag to true to attest full caller coverage. */
    complete: S.Literal(true),

    /** Identify the workspace snapshot the provider inspected for callers. */
    snapshot: S.String,

    /** Supply the inspected workspace root, which must match the request. */
    root: S.String,

    /** Supply the inspected file path exactly as requested. */
    path: S.String,

    /** Name the exact symbol the provider examined for callers. */
    symbol: S.String,

    /** Supply the digest of the source bytes the provider inspected. */
    digest: S.String,

    /** Supply one-based integer line numbers for local lines containing the requested symbol. */
    lines: S.Array(S.Int),
  }),
]);

/** Reject responses outside the source answer contract. */
const decode = S.decodeUnknownEffect(Answer, {
  onExcessProperty: "error",
});

/** Only explicit unavailability permits fallback. Unknown transport failures fail closed. */
export type Provider = {
  /** Name the provider credited for file and caller evidence. */
  name: string;

  /** Supply a scoped repository lookup that accepts a cancellation signal. */
  fetch: (scope: ContextScope, request: Repository, signal: AbortSignal) => Promise<unknown>;
};

/** Supply a client supporting fresh raw file reads and optional caller lookups. */
type Lean = {
  /** Supply a cancellable operation for fresh, raw file reads. */
  ctx_read: (
    request: {
      /** Supply the file path including the workspace root. */
      path: string;
      /** Request raw file contents without additional formatting. */
      raw: true;
      /** Require a fresh read of the specified file. */
      fresh: true;
    },
    signal: AbortSignal,
  ) => Promise<unknown>;

  /** Optionally supply a cancellable caller lookup by file and symbol. */
  ctx_callgraph?: (
    request: {
      /** Select the call graph operation that finds a symbol's callers. */
      action: "callers";
      /** Supply the file path including the workspace root for caller lookup. */
      file: string;
      /** Identify the symbol whose callers the client should find. */
      symbol: string;
    },
    signal: AbortSignal,
  ) => Promise<unknown>;
};

/** Mark callers unavailable when the connected provider has no call graph. */
function missingCallGraph() {
  return {
    unavailable: true,
  };
}

/** Wrap a raw file reply without trimming or normalizing the provider's text. */
function rawReply(text: string) {
  return {
    text,
  };
}

/** Scope a caller query to one symbol in the resolved file. */
function callerRequest(file: string, symbol: string) {
  return {
    action: "callers",
    file,
    symbol,
  } as const;
}

/** Bypass cached or abbreviated representations of repository evidence. */
function fileRequest(path: string) {
  return {
    path,
    raw: true,
    fresh: true,
  } as const;
}

/** Bind an already scoped lean-ctx session. Caller coverage requires a structured attestation. */
export function leanContext(client: Lean): Provider {
  return {
    name: "lean-ctx",

    /** Read fresh raw files or query callers, reporting unsupported caller lookups as unavailable. */
    async fetch(scope, need, signal) {
      const path = scope.root + "/" + need.path;

      if (need.kind === "callers") {
        if (!client.ctx_callgraph) {
          return missingCallGraph();
        }

        return client.ctx_callgraph(callerRequest(path, need.symbol), signal);
      }

      const result = await client.ctx_read(fileRequest(path), signal);

      return typeof result === "string" ? rawReply(result) : result;
    },
  };
}

/** Require an explicit route grant and treat policy failures as denials. */
function authorize<R>(access: Access<R>, scope: ContextScope, need: Need, route: Route) {
  /** A transport failure cannot act as a grant. */
  function deny() {
    return "Denied" as const;
  }

  /** Accept only an explicit affirmative decision. */
  function requireGrant(allowed: boolean) {
    return allowed === true ? Effect.void : Effect.fail(deny());
  }

  return access.allow(scope, need, route).pipe(Effect.mapError(deny), Effect.flatMap(requireGrant));
}

/** Return verified artifact evidence or report unavailability or a digest mismatch. */
function artifact<R>(access: Access<R>, scope: ContextScope, ref: Reference) {
  /** Reject mismatched digests as stale and attach the reference to verified artifacts. */
  return Effect.gen(function* () {
    /** Report artifact read failures as unavailable without exposing error details. */
    function reportArtifactUnavailability() {
      return "Unavailable" as const;
    }

    const bytes = yield* access
      .readArtifact(scope, ref)
      .pipe(Effect.mapError(reportArtifactUnavailability));

    /** Derive the artifact text and digest from its bytes. */
    function decodeArtifact() {
      return material(bytes);
    }

    /** Report artifact conversion failures as unavailable content. */
    function unavailableArtifact() {
      return "Unavailable" as const;
    }

    const result = yield* Effect.try({
      try: decodeArtifact,
      catch: unavailableArtifact,
    });
    if (result.digest !== ref.digest) {
      return yield* Effect.fail("Stale" as const);
    }

    return {
      ...result,
      origin: "artifact",
      ref,
    };
  });
}

/** Decode one provider answer without accepting extra fields. */
function decodeAnswer(value: unknown) {
  return decode(value);
}

/** Fetch and validate provider replies, treating failures as coverage gaps. */
function answer(provider: Provider, scope: ContextScope, need: Repository) {
  /** Classify provider request failures and invalid replies as coverage gaps. */
  function reportCoverageGap() {
    return "Coverage" as const;
  }

  return Effect.tryPromise(
    /** Forward the scope, repository request, and cancellation signal to the provider. */
    function fetchRepositoryEvidence(signal) {
      return provider.fetch(scope, need, signal);
    },
  ).pipe(Effect.flatMap(decodeAnswer), Effect.mapError(reportCoverageGap));
}

/** An answer bound to a complete caller graph, never a partial text search. */
type Coverage = Extract<
  typeof Answer.Type,
  {
    /** Require the provider to attest that caller coverage is complete. */
    complete: true;
  }
>;

/** Match the exact symbol, checkout and bytes the provider was asked to inspect. */
function staleCoverage(
  scope: ContextScope,
  need: Extract<
    Repository,
    {
      /** Supply a caller request for source and symbol verification. */
      kind: "callers";
    }
  >,
  local: ReturnType<typeof material>,
  reply: Coverage,
) {
  return (
    reply.root !== scope.root ||
    reply.snapshot !== scope.snapshot ||
    reply.path !== need.path ||
    reply.symbol !== need.symbol ||
    reply.digest !== local.digest
  );
}

/** Accept only one-based references to lines containing the requested symbol. */
function invalidLine(
  line:
    /** Supply a local source line to test for the requested symbol. */
    | string
    /** An absent source line invalidates the reported caller location. */
    | undefined,
  symbol: string,
) {
  return line === undefined || !line.includes(symbol);
}

/** Render attested lines from the local source rather than provider-supplied snippets. */
function callerLines(
  scope: ContextScope,
  need: Extract<
    Repository,
    {
      /** Supply a caller request to render verified local source lines. */
      kind: "callers";
    }
  >,
  local: ReturnType<typeof material>,
  reply: typeof Answer.Type,
) {
  if (!("complete" in reply)) {
    return Effect.fail("Coverage" as const);
  }

  if (staleCoverage(scope, need, local, reply)) {
    return Effect.fail("Stale" as const);
  }

  const lines = local.text.split("\n");

  const output: string[] = [];

  for (const n of reply.lines) {
    const line = lines[n - 1];
    if (invalidLine(line, need.symbol)) {
      return Effect.fail("Coverage" as const);
    }

    output.push(`${n}:${line}`);
  }

  return Effect.succeed(output.join("\n"));
}

/** Local searches require a separate permission from unfiltered file reads. */
function localRoute(need: Repository) {
  return need.kind === "literal" ? "ripgrep" : "file";
}

/** Provider absence permits local reads, but never substitutes for caller coverage. */
function chooseRoute(
  need: Repository,
  reply:
    /** Use the provider reply to distinguish denial, unavailability, and available evidence. */
    | typeof Answer.Type
    /** An absent reply selects local reads or searches but leaves callers uncovered. */
    | undefined,
) {
  if (reply) {
    if ("denied" in reply) {
      return "denied";
    }

    if (!("unavailable" in reply)) {
      return "provider";
    }
  }

  if (need.kind === "callers") {
    return "uncovered";
  }

  return localRoute(need);
}

/** A file attestation cannot stand in for different source bytes. */
function disagrees(
  reply:
    /** A provider reply agrees only when its text matches local source exactly. */
    | typeof Answer.Type
    /** A missing provider reply always counts as a source mismatch. */
    | undefined,
  text: string,
) {
  return !reply || !("text" in reply) || reply.text !== text;
}

/** Preserve provenance for the exact bytes that passed validation. */
function fileEvidence(local: ReturnType<typeof material>, path: string, origin: string) {
  return {
    ...local,
    path,
    origin,
  };
}

/** Preserve the digest of the complete file even when returning only matching lines. */
function lineEvidence(origin: string, text: string, digest: string, path: string) {
  return {
    origin,
    text,
    digest,
    path,
  };
}

/** A request for complete caller coverage can never be served by local text search. */
function lacksCallerProvider(need: Repository, provider?: Provider) {
  return !provider && need.kind === "callers";
}

/**
 * Tie evidence to every grant it relied on, so that release can ask for them again.
 * @param item - Verified evidence that is not yet disclosed.
 * @param need - Request as it was read, which a provider can no longer change.
 * @param routes - Grants checked while reading, in the order they were checked.
 * @returns The evidence with the questions that decide its release.
 */
function hold<Item>(item: Item, need: Need, routes: readonly Route[]) {
  return {
    item,
    need,
    routes,
  };
}

/** Bind repository grants and transport once, never a previous request's authorization. */
function createRepositoryReader<R>(access: Access<R>, provider?: Provider) {
  /** A provider lookup can outlive a grant or an entire source revision. */
  const revalidate = Effect.fn(function* (
    scope: ContextScope,
    need: Need & Repository,
    digest: string,
  ) {
    yield* authorize(access, scope, need, "provider");

    const current = yield* source(scope.root, need.path);
    if (current.digest !== digest) {
      return yield* Effect.fail("Stale" as const);
    }
  });

  /** Authorize the requested source before reading it and revalidate it after a provider call. */
  const acquire = Effect.fn(function* (scope: ContextScope, request: Need & Repository) {
    const fallback = localRoute(request);

    if (lacksCallerProvider(request, provider)) {
      return yield* Effect.fail("Coverage" as const);
    }

    yield* authorize(access, scope, request, provider ? "provider" : fallback);

    // Reject invalid local paths before disclosing the request to a provider.
    const local = yield* source(scope.root, request.path);

    const reply = provider ? yield* answer(provider, scope, request) : undefined;

    // The provider may have changed the request and can still hold it. Bind every later check to a copy.
    const need = {
      ...request,
    };

    const route = chooseRoute(need, reply);
    if (route === "denied") {
      return yield* Effect.fail("Denied" as const);
    }

    // Check both the grant and the digest after the remote call, even on unavailability.
    if (provider) {
      yield* revalidate(scope, need, local.digest);
    }

    if (route === "uncovered") {
      return yield* Effect.fail("Coverage" as const);
    }

    return {
      need,
      local,
      reply,
      route,
      fallback,
    } as const;
  });

  /** File access and literal search take separate grants when the original route was a provider. */
  function* readLocal(
    scope: ContextScope,
    need: Exclude<
      Need & Repository,
      {
        /** A local search cannot attest caller coverage. */
        kind: "callers";
      }
    >,
    local: ReturnType<typeof material>,
  ) {
    const route = localRoute(need);

    // Even an attested file does not grant permission to search its contents.
    if (provider) {
      yield* authorize(access, scope, need, route);
    }

    const routes: readonly Route[] = provider ? ["provider", route] : [route];

    if (need.kind === "file") {
      return hold(fileEvidence(local, need.path, "file"), need, routes);
    }

    const text = yield* literal(local.text, need.query);

    return hold(lineEvidence("ripgrep", text, local.digest, need.path), need, routes);
  }

  /** Read under a live grant and accept only evidence about the verified source. */
  const read = Effect.fn(function* (scope: ContextScope, request: Need & Repository) {
    const { need, local, reply, route, fallback } = yield* acquire(scope, request);

    const origin = provider?.name ?? fallback;

    if (need.kind === "callers") {
      if (!reply) {
        return yield* Effect.fail("Coverage" as const);
      }

      const text = yield* callerLines(scope, need, local, reply);

      return hold(lineEvidence(origin, text, local.digest, need.path), need, ["provider"]);
    }

    if (route === "provider") {
      if (disagrees(reply, local.text)) {
        return yield* Effect.fail("Stale" as const);
      }

      if (need.kind === "file") {
        return hold(fileEvidence(local, need.path, origin), need, ["provider"]);
      }
    }

    return yield* readLocal(scope, need, local);
  });

  return {
    read,
  };
}

/** Evidence that was read successfully but is not yet disclosed. */
type HeldEvidence = ReturnType<
  typeof hold<
    /** Text of a complete file or a stored artifact. */
    | ReturnType<typeof fileEvidence>
    /** Selected lines of a verified file. */
    | ReturnType<typeof lineEvidence>
    /** Stored artifact together with its reference. */
    | Effect.Success<ReturnType<typeof artifact>>
  >
>;

/** Bind repository access and recheck artifact grants after reading the bytes. */
function createResolver<R>(access: Access<R>, provider?: Provider) {
  const repository = createRepositoryReader(access, provider);

  /** Never disclose an artifact whose grant was revoked while reading it. */
  const resolve = Effect.fn(function* (scope: ContextScope, need: Need) {
    if (need.kind !== "artifact") {
      return yield* repository.read(scope, need);
    }

    yield* authorize(access, scope, need, "artifact");

    const item = yield* artifact(access, scope, need.ref);

    // Access can be revoked while the artifact store is reading the bytes.
    yield* authorize(access, scope, need, "artifact");

    return hold(item, need, ["artifact"]);
  });

  /** One lost route withholds the item, even if another could still read the same source. */
  const release = Effect.fn(function* (scope: ContextScope, { item, need, routes }: HeldEvidence) {
    for (const route of routes) {
      yield* authorize(access, scope, need, route);
    }

    return item;
  });

  return {
    resolve,
    release,
  };
}

/** Keep only the diagnostic handle and category of a failed retrieval. */
function retrievalGap(id: string, required: boolean, reason: Gap) {
  return {
    id,
    required,
    reason,
  };
}

/** Request for one stored artifact, which needs no provider and only its own grant. */
type ArtifactNeed = Extract<
  Need,
  {
    /** Exclude repository requests, whose routes depend on the provider's reply. */
    kind: "artifact";
  }
>;

/**
 * Ask again about artifacts that are already in a packet, without reading them.
 * @param scope - Recipient the packet was built for.
 * @param needs - Artifact requests behind the packet.
 * @param access - Live policy, asked once per artifact in request order.
 * @returns A `Denied` gap for each artifact whose grant has ended. Empty when all may be released.
 */
export function revokedArtifacts<R>(
  scope: ContextScope,
  needs: readonly ArtifactNeed[],
  access: Access<R>,
) {
  /** Ask about every artifact, even after the first ended grant, so the caller can report them all. */
  return Effect.gen(function* () {
    const gaps: ReturnType<typeof retrievalGap>[] = [];

    for (const need of needs) {
      const grant = yield* Effect.result(authorize(access, scope, need, "artifact"));

      if (grant._tag === "Failure") {
        gaps.push(retrievalGap(need.id, need.required, grant.failure));
      }
    }

    return gaps;
  });
}

/** Preserve source provenance alongside the request identity captured before retrieval. */
function collectedEvidence(
  evidence: HeldEvidence["item"],
  id: string,
  required: boolean,
  retrievedAt: number,
  scope: ContextScope,
) {
  return {
    ...evidence,
    id,
    required,
    retrievedAt,
    scope,
  };
}

/** Build a fresh stage packet without provider history or raw failure details. */
export function retrieve<R>(
  scope: ContextScope,
  needs: readonly Need[],
  access: Access<R>,
  provider?: Provider,
) {
  /** Collect scoped items with millisecond timestamps; only required gaps block readiness. */
  return Effect.gen(function* () {
    const { resolve, release } = createResolver(access, provider);

    // The provider receives this object and must not be able to change who the context is for.
    const recipient = Object.freeze({
      ...scope,
    });

    /** Read one request without disclosing it, since a later read can outlast its grant. */
    const collect = Effect.fn(function* (need: Need) {
      // Keep the identity first, because a provider can rewrite the request.
      const { id, required } = need;

      const evidence = yield* Effect.result(resolve(recipient, need));

      const retrievedAt = yield* Clock.currentTimeMillis;

      return {
        id,
        required,
        evidence,
        retrievedAt,
      };
    });

    const collected = yield* Effect.forEach(needs, collect);

    const items = [];

    const gaps: ReturnType<typeof retrievalGap>[] = [];

    /** Ask the live policy again before the held item reaches its recipient. */
    function releaseHeld(held: HeldEvidence) {
      return release(recipient, held);
    }

    // All reads are finished. From here on only the policy can keep an item waiting.
    for (const { id, required, evidence, retrievedAt } of collected) {
      const released = yield* Effect.fromResult(evidence).pipe(
        Effect.flatMap(releaseHeld),
        Effect.result,
      );

      if (released._tag === "Failure") {
        gaps.push(retrievalGap(id, required, released.failure));

        continue;
      }

      items.push(collectedEvidence(released.success, id, required, retrievedAt, recipient));
    }

    /** Missing optional context does not block the stage. */
    function mandatory(gap: (typeof gaps)[number]) {
      return gap.required;
    }

    /** Refuse to start a stage when even one required input is missing. */
    function hasRequiredGap() {
      return gaps.some(mandatory);
    }

    return {
      items,
      gaps,
      ready: !hasRequiredGap(),
    };
  });
}
