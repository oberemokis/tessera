import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { compileFunction } from "node:vm";
import { Result, Schema as S } from "effect";

/** SDK 1: a synchronous text transform supplied as a local binding named run. */
export type Extension = (input: Readonly<{ text: string }>) => string;

const Manifest = S.Struct({
  id: S.NonEmptyString,
  source: S.NonEmptyString,
  version: S.String.check(S.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)),
  sdk: S.Int,
});

const decode = S.decodeUnknownResult(Manifest, { onExcessProperty: "error" });
type Candidate = { readonly manifest: unknown; readonly source: string };

/** Persist this identity with the run, independently of authorization. */
export type ExtensionLock = typeof Manifest.Type & { readonly sha256: string };

/** Only a trusted policy adapter can supply a current actor-scoped decision. */
export type ExtensionGrant = { readonly allow: true; readonly identity: ExtensionLock };

/** Identify a single UTF-8 source without compiling or executing it. */
export function lockExtension({ manifest, source }: Candidate) {
  const parsed = decode(manifest);
  if (Result.isFailure(parsed) || !source.isWellFormed())
    return Result.fail("InvalidSource" as const);

  const sha256 = createHash("sha256").update(source, "utf8").digest("hex");

  return Result.succeed(Object.freeze({ ...parsed.success, sha256 }));
}

function matches(a: ExtensionLock, b: ExtensionLock) {
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.version === b.version &&
    a.sdk === b.sdk &&
    a.sha256 === b.sha256
  );
}

function checkTrust(
  snapshot: ExtensionLock,
  candidate: Candidate,
  grant: ExtensionGrant | undefined,
) {
  const observed = lockExtension(candidate);
  if (Result.isFailure(observed)) return observed.failure;
  if (snapshot.sdk !== 1 || observed.success.sdk !== 1) return "IncompatibleSdk";
  if (!matches(snapshot, observed.success)) return "LockMismatch";
  if (grant?.allow !== true || !matches(snapshot, grant.identity)) return "Untrusted";

  return null;
}

function execute(source: string, text: string) {
  // Compile the checked string, never reopen a path or reuse a module by name.
  const script = stripTypeScriptTypes(source);
  // Shadow any ambient run binding when the script omits its entry point.
  const initialize = compileFunction(
    '"use strict"; const run=undefined; {\n' + script + "\n;return run; }",
  );
  const run: unknown = initialize();

  if (typeof run !== "function") return undefined;

  const output: unknown = run(Object.freeze({ text }));

  // An unsupported async implementation must not leak a rejected promise.
  if (output instanceof Promise) void output.catch(() => undefined);

  return typeof output === "string" ? output : undefined;
}

/** Recheck before every invocation. Full process trust is required; this is not a sandbox. */
export function runExtension(
  snapshot: ExtensionLock,
  candidate: Candidate,
  grant: ExtensionGrant | undefined,
  text: string,
) {
  const captured = { manifest: candidate.manifest, source: candidate.source };
  const reason = checkTrust(snapshot, captured, grant);
  if (reason) return Result.fail({ reason, snapshot });

  try {
    const output = execute(captured.source, text);
    if (output !== undefined) return Result.succeed(output);
  } catch {
    // Compiler diagnostics and extension errors may contain private source or input.
  }

  return Result.fail({ reason: "InvalidExtension" as const, snapshot });
}
