import { sha256 as hashSource } from "../digest.ts";
import { compileFunction } from "node:vm";
import { transformSync } from "amaro";
import { Result, Schema as S } from "effect";

/** SDK 1: a synchronous text transform supplied as a local binding named run. */
export type Extension = (
  input: Readonly<{
    /** Supply the read-only text the extension transforms synchronously. */
    text: string;
  }>,
) => string;

/** Supply only an extension identifier, origin, exact version, and integer SDK version. */
const Manifest = S.Struct({
  /** Identify the extension with a nonempty string. */
  id: S.NonEmptyString,

  /** Name the extension's origin with a nonempty string. */
  source: S.NonEmptyString,

  /** Supply three dot-separated nonnegative integers without leading zeros. */
  version: S.String.check(S.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)),

  /** Specify the extension's SDK version as an integer. */
  sdk: S.Int,
});

/** Return a failure for an extension manifest with undeclared properties. */
const decode = S.decodeUnknownResult(Manifest, {
  onExcessProperty: "error",
});

/** Supply an unvalidated manifest and the extension's source text. */
type Candidate = {
  /** Provide the raw manifest for validation before locking the extension. */
  readonly manifest: unknown;
  /** Supply the exact extension source text for hashing and execution. */
  readonly source: string;
};

/** Persist this identity with the run, independently of authorization. */
export type ExtensionLock = typeof Manifest.Type & {
  /** Receive the hexadecimal SHA-256 digest of the extension's UTF-8 source bytes. */
  readonly sha256: string;
};

/** Only a trusted policy adapter can supply a current actor-scoped decision. */
export type ExtensionGrant = {
  /** Grant explicit permission for the current actor to run the extension. */
  readonly allow: true;
  /** Specify the exact extension lock this approval covers. */
  readonly identity: ExtensionLock;
};

/** Identify a single UTF-8 source without compiling or executing it. */
export function lockExtension({ manifest, source }: Candidate) {
  const parsed = decode(manifest);

  if (!Result.isSuccess(parsed)) {
    return Result.fail("InvalidSource" as const);
  }

  if (!source.isWellFormed()) {
    return Result.fail("InvalidSource" as const);
  }

  const sha256 = hashSource(source);

  return Result.succeed(
    Object.freeze({
      ...parsed.success,
      sha256,
    }),
  );
}

/** Return whether both locks match on identifier, origin, version, SDK, and digest. */
function matches(a: ExtensionLock, b: ExtensionLock) {
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.version === b.version &&
    a.sdk === b.sdk &&
    a.sha256 === b.sha256
  );
}

/** Return null on success or the first source, SDK, lock, or authorization failure. */
function checkTrust(
  snapshot: ExtensionLock,
  candidate: Candidate,
  grant:
    /** Provide the current actor's approval for a specific extension identity. */
    | ExtensionGrant
    /** Supply no grant to indicate that no current approval accompanies the candidate. */
    | undefined,
) {
  const observed = lockExtension(candidate);
  if (Result.isFailure(observed)) {
    return observed.failure;
  }

  /** Either the locked or candidate SDK version differs from 1. */
  const hasUnsupportedSdk = () => snapshot.sdk !== 1 || observed.success.sdk !== 1;

  if (hasUnsupportedSdk()) {
    return "IncompatibleSdk";
  }

  if (!matches(snapshot, observed.success)) {
    return "LockMismatch";
  }

  /** The grant is absent, lacks explicit approval, or identifies a different lock. */
  function lacksMatchingApproval() {
    return grant?.allow !== true || !matches(snapshot, grant.identity);
  }

  if (lacksMatchingApproval()) {
    return "Untrusted";
  }

  return null;
}

/**
 * Blank out the types and leave every other character of the approved source in place.
 * @param source Exact text whose digest passed the trust check.
 * @returns JavaScript with the original positions, or a thrown error for syntax that needs a rewrite.
 */
function stripTypes(source: string) {
  // Bun's own transpiler rewrites the text and runs macros from files outside the lock.
  // This package is the stripper that Node.js bundles, so both runtimes run the same script.
  const { code } = transformSync(source, {
    mode: "strip-only",
  });

  return code;
}

/** Compile and run the source, returning undefined for invalid entry points or nonstring output. */
function execute(source: string, text: string) {
  // Compile the checked string, never reopen a path or reuse a module by name.
  const script = stripTypes(source);

  // Shadow any ambient run binding when the script omits its entry point.
  const initialize = compileFunction(
    '"use strict"; const run=undefined; {\n' + script + "\n;return run; }",
  );

  const run: unknown = initialize();

  if (typeof run !== "function") {
    return undefined;
  }

  const output: unknown = run(
    Object.freeze({
      text,
    }),
  );

  // An unsupported async implementation must not leak a rejected promise.

  /** Suppress the rejection from an unsupported asynchronous extension. */
  function discardAsyncRejection() {
    return undefined;
  }

  if (output instanceof Promise) {
    void output.catch(discardAsyncRejection);
  }

  return typeof output === "string" ? output : undefined;
}

/** Recheck before every invocation. Full process trust is required; this is not a sandbox. */
export function runExtension(
  snapshot: ExtensionLock,
  candidate: Candidate,
  grant:
    /** Supply a grant authorizing this actor to run the exact locked extension. */
    | ExtensionGrant
    /** The runner refuses to initialize the extension without a grant. */
    | undefined,
  text: string,
) {
  const captured = {
    manifest: candidate.manifest,
    source: candidate.source,
  };

  const reason = checkTrust(snapshot, captured, grant);
  if (reason) {
    return Result.fail({
      reason,
      snapshot,
    });
  }

  try {
    const output = execute(captured.source, text);
    if (output !== undefined) {
      return Result.succeed(output);
    }
  } catch {
    // Compiler diagnostics and extension errors may contain private source or input.
  }

  return Result.fail({
    reason: "InvalidExtension" as const,
    snapshot,
  });
}
