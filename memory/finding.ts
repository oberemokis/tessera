import { Effect, Schema as S } from "effect";
import { storeArtifact } from "../state/postgres-artifacts.ts";

/** Supply text containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply exactly three nonblank strings: source, revision, and finding. */
const Finding = S.Struct({
  /** Supply nonblank text identifying the source of the finding. */
  source: text,
  /** Supply nonblank text identifying the source revision. */
  revision: text,
  /** Supply the finding itself as nonblank text. */
  finding: text,
});

/** Supply the project and actor identifiers that establish ownership of the finding. */
type Owner = {
  /** Supply the string identifier for the project that owns the finding. */
  projectId: string;
  /** Supply the string identifier of the actor who owns the finding. */
  actorId: string;
};

/** Validate the finding and require explicit approval; callers own redaction and reviewer independence. */
export const remember = Effect.fn(function* (
  owner: Owner,
  value: unknown,
  seconds: number,
  approve: (owner: Owner, finding: typeof Finding.Type) => boolean,
) {
  const finding = yield* S.decodeUnknownEffect(Finding, {
    onExcessProperty: "error",
  })(value);
  if (approve(owner, finding) !== true) {
    return yield* Effect.fail("Denied" as const);
  }

  const content = Buffer.from(
    JSON.stringify({
      kind: "finding",
      schemaVersion: 1,
      ...finding,
    }),
  );

  return yield* storeArtifact(owner, content, seconds);
});
