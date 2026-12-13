import { Effect, Schema as S } from "effect";
import { storeArtifact } from "../state/postgres-artifacts.ts";

const text = S.String.check(S.isPattern(/\S/u));
const Finding = S.Struct({ source: text, revision: text, finding: text });
type Owner = { projectId: string; actorId: string };

/** Publish only an independently approved, redacted finding with its own retention minimum. */
export const remember = Effect.fn(function* (
  owner: Owner,
  value: unknown,
  seconds: number,
  approve: (owner: Owner, finding: typeof Finding.Type) => boolean,
) {
  const finding = yield* S.decodeUnknownEffect(Finding, { onExcessProperty: "error" })(value);
  if (approve(owner, finding) !== true) return yield* Effect.fail("Denied" as const);

  const content = Buffer.from(JSON.stringify({ kind: "finding", schemaVersion: 1, ...finding }));

  return yield* storeArtifact(owner, content, seconds);
});
