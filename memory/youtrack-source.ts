import { Clock, Effect, Schema as S } from "effect";
import { jsonDigest } from "../digest.ts";
import { isDeepStrictEqual } from "node:util";

/** Supply 1-128 ASCII letters, digits, dots, underscores or hyphens, never starting with punctuation. */
const handle = S.String.check(S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u));

/** Supply the YouTrack origin, project key, account handle and revision handle. */
const Scope = S.Struct({
  /** Use the canonical HTTPS origin without a trailing slash or path. */
  origin: S.String,

  /** Supply 1-64 uppercase ASCII letters, digits or underscores, starting with a letter. */
  project: S.String.check(S.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u)),

  /** Supply the account handle for the YouTrack scope. */
  account: handle,

  /** Supply the revision handle for the YouTrack scope. */
  revision: handle,
});

/** Identify a YouTrack scope by origin, project, account and revision. */
type Scope = typeof Scope.Type;

/** Supply a scope, issue selector and integer comment page size. */
const Request = S.Struct({
  /** Supply the trusted YouTrack scope for this issue request. */
  scope: Scope,
  /** Supply an issue key or its full URL at the scoped origin. */
  issue: S.String,
  /** Supply the requested number of comments per page as an integer. */
  pageSize: S.Int,
});

/** Reject unsupported issue lookup fields before calling the source. */
const decode = S.decodeUnknownEffect(Request, {
  onExcessProperty: "error",
});

/** Bind this trusted scope to one authorized workspace, recipient and OpenCode profile. */
export type YouTrackRequest = typeof Request.Type;

/** Native selectors only. The reader owns tool names, transport and credentials. */
export type YouTrackQuery =
  /** Request a single YouTrack issue by its identifier. */
  | {
      /** Select an issue read rather than a comments page. */
      readonly kind: "issue";
      /** Identify the YouTrack issue the reader should retrieve. */
      readonly issueId: string;
    }
  /** Request a page of issue comments by issue identifier, offset and limit. */
  | {
      /** Select a comments page rather than the issue itself. */
      readonly kind: "comments";

      /** Identify the YouTrack issue whose comments to retrieve. */
      readonly issueId: string;

      /** Specify how many comments to skip before this page. */
      readonly offset: number;

      /** Specify the maximum number of comments to retrieve on this page. */
      readonly limit: number;
    };

/** Receive the scope, query, observation time, completeness flag, result and its hash. */
type Receipt = {
  /** Report the scope under which the source performed the read. */
  scope: Scope;

  /** Report the exact issue or comments query the source executed. */
  request: YouTrackQuery;

  /** Report the observation time in Unix milliseconds as a safe integer. */
  observedAt: number;

  /** Indicate whether the result covers the entire requested query. */
  complete: boolean;

  /** Supply the hexadecimal SHA-256 hash of the result's JSON in wire order. */
  hash: string;

  /** Provide the raw read result for verification. */
  result: unknown;
};

/** Supply fresh, verified OpenCode reads, never assertions from model text. */
export type YouTrackSource<R = never> = {
  /** Determine whether the supplied scope permits reading the specified issue. */
  authorize: (scope: Scope, issueId: string) => Effect.Effect<boolean, unknown, R>;

  /** Provide a fresh, verified OpenCode read receipt for the supplied scope and query. */
  read: (scope: Scope, query: YouTrackQuery) => Effect.Effect<Receipt, unknown, R>;
};

/**
 * Match a YouTrack response to its research receipt.
 * @param value JSON data received from the source.
 * @returns Lowercase SHA-256 hex of the UTF-8 JSON, preserving property order.
 */
export function digest(value: unknown) {
  return jsonDigest(value);
}

/**
 * Check that the configured server is exactly an HTTPS origin.
 * @param origin Candidate origin without path, query or fragment.
 * @returns True only when URL parsing preserves the complete origin.
 */
function canonical(origin: string) {
  const url = URL.parse(origin);

  return url?.protocol === "https:" && url.origin === origin;
}

/**
 * Validate the project prefix and unpadded positive issue number.
 * @param project Expected YouTrack project key.
 * @param key Complete issue key supplied by the source.
 * @returns True only for a matching key with a one- to sixteen-digit issue number.
 */
export function issueKey(project: string, key: string) {
  return key.startsWith(`${project}-`) && /^[1-9][0-9]{0,15}$/u.test(key.slice(project.length + 1));
}

/** Return the issue ID, URL, frozen scope and page size, or undefined if invalid. */
function target({ scope, issue, pageSize }: YouTrackRequest) {
  /** The origin isn't a canonical HTTPS origin or the page size falls outside 1-10. */
  function hasInvalidOriginOrLimit() {
    return !canonical(scope.origin) || pageSize < 1 || pageSize > 10;
  }

  if (hasInvalidOriginOrLimit()) {
    return undefined;
  }

  const prefix = `${scope.origin}/issue/`;

  const issueId = issue.startsWith(prefix) ? issue.slice(prefix.length) : issue;
  if (!issueKey(scope.project, issueId)) {
    return undefined;
  }

  return {
    scope: Object.freeze(scope),
    issueId,
    url: prefix + issueId,
    pageSize,
  };
}

const coverage = Effect.fail("Coverage" as const);

/** Copy, measure and hash results only when JSON preserves them within 1,048,576 bytes. */
function detach(result: unknown) {
  const text = JSON.stringify(result);

  const bytes = Buffer.byteLength(text);
  if (bytes > 1_048_576) {
    return undefined;
  }

  // A JSON round trip may drop fields or change values that the receipt purports to attest.
  const data: unknown = JSON.parse(text);
  if (!isDeepStrictEqual(result, data)) {
    return undefined;
  }

  return {
    data,
    bytes,
    hash: digest(data),
  };
}

/** Keep the mutable source value out of the verified result. */
function verifiedCopy(receipt: Receipt) {
  /** Treat failed copies and mismatched hashes as incomplete evidence. */
  return Effect.gen(function* () {
    /** Attempt a size-limited JSON copy of the receipt's result and compute its hash. */
    function copyResult() {
      return detach(receipt.result);
    }

    /** Convert exceptions during receipt copying into coverage failures. */
    function incompleteResult() {
      return "Coverage" as const;
    }

    const value = yield* Effect.try({
      try: copyResult,
      catch: incompleteResult,
    });

    if (!value) {
      return yield* coverage;
    }

    // Compare the detached copy, since the provider can still mutate its original object.
    if (value.hash !== receipt.hash) {
      return yield* coverage;
    }

    return value;
  });
}

/** Deny missing or wrong-scope receipts and classify other verification failures as coverage errors. */
function verify(scope: Scope, query: YouTrackQuery, receipt: Receipt, started: number) {
  /** Verify query, completeness, timing and hash before returning copied data and receipt metadata. */
  return Effect.gen(function* () {
    if (!receipt) {
      return yield* Effect.fail("Denied" as const);
    }

    if (!isDeepStrictEqual(receipt.scope, scope)) {
      return yield* Effect.fail("Denied" as const);
    }

    const { observedAt, complete, request } = receipt;

    /** The receipt doesn't confirm completeness or its request differs from the query. */
    function isIncompleteOrMismatchesQuery() {
      return complete !== true || !isDeepStrictEqual(request, query);
    }

    if (isIncompleteOrMismatchesQuery()) {
      return yield* coverage;
    }

    const finished = yield* Clock.currentTimeMillis;

    /** The observation timestamp isn't a safe integer or falls outside the read interval. */
    function hasInvalidObservationTime() {
      return !Number.isSafeInteger(observedAt) || observedAt < started || observedAt > finished;
    }

    if (hasInvalidObservationTime()) {
      return yield* coverage;
    }

    const value = yield* verifiedCopy(receipt);

    return {
      ...value,
      observedAt,
    };
  });
}

/** Prepare a reusable authorization check for one issue within the supplied scope. */
function accessCheck<R>(source: YouTrackSource<R>, scope: Scope, issueId: string) {
  /** Deny access if authorization fails or the source doesn't explicitly approve. */
  return Effect.gen(function* () {
    /** Treat every source authorization error as an access denial. */
    function denyOnAuthorizationError() {
      return "Denied" as const;
    }

    const allowed = yield* source
      .authorize(scope, issueId)
      .pipe(Effect.mapError(denyOnAuthorizationError));

    if (allowed !== true) {
      return yield* Effect.fail("Denied" as const);
    }
  });
}

/** Create a reader that authorizes each scoped query and verifies its receipt. */
function checkedRead<R>(
  source: YouTrackSource<R>,
  scope: Scope,
  authorize: ReturnType<typeof accessCheck<R>>,
) {
  /** Authorize access, submit the frozen query and verify the returned receipt. */
  return Effect.fn(function* (query: YouTrackQuery) {
    yield* authorize;

    const started = yield* Clock.currentTimeMillis;

    /** Report the source as unavailable when a read fails. */
    function markReadUnavailable() {
      return "Unavailable" as const;
    }

    const receipt = yield* source
      .read(scope, Object.freeze(query))
      .pipe(Effect.mapError(markReadUnavailable));

    const verified = yield* verify(scope, query, receipt, started);

    // Access can end during the read, and a caller may use this result without the brief's final check.
    yield* authorize;

    return verified;
  });
}

/** Read the issue header without pagination fields. */
function issueQuery(issueId: string): YouTrackQuery {
  return {
    kind: "issue",
    issueId,
  };
}

/** Request a single page from the selected issue's comment stream. */
function commentsQuery(issueId: string, offset: number, limit: number): YouTrackQuery {
  return {
    kind: "comments",
    issueId,
    offset,
    limit,
  };
}

/** Authorize each query before reading and expose a grant check for final disclosure. */
export function bind<R>(input: YouTrackRequest, source: YouTrackSource<R>) {
  /** Reject invalid selectors or prepare scoped authorization, issue reads and paginated comment reads. */
  return Effect.gen(function* () {
    /** Treat every request decoding failure as an invalid selector. */
    function reportInvalidSelector() {
      return "Selector" as const;
    }

    const request = yield* decode(input).pipe(Effect.mapError(reportInvalidSelector));

    const selected = target(request);
    if (!selected) {
      return yield* Effect.fail("Selector" as const);
    }

    const { scope, issueId, pageSize } = selected;

    const authorize = accessCheck(source, scope, issueId);

    const read = checkedRead(source, scope, authorize);

    const header = read(issueQuery(issueId));

    /** Request issue comments from the supplied offset using the configured page size. */
    function page(offset: number) {
      return read(commentsQuery(issueId, offset, pageSize));
    }

    return {
      ...selected,
      authorize,
      header,
      page,
    };
  });
}
