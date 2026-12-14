import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";
import { HarnessKey, Output } from "../core/harness.ts";
import { StageId } from "../core/vocabulary.ts";
import { Evaluation } from "../evaluation/evidence.ts";
import { fingerprint } from "./artifacts.ts";

export const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));
export const { verified } = Evaluation.fields;
export const evidence = verified.value;

const { projectId, runId } = HarnessKey.fields;

/** Protocol versions identify study revisions independently of the wire format. */
export const Study = S.Struct({
  schemaVersion: S.Literal(1),
  protocolVersion: S.Int.check(S.isGreaterThan(0)),
  projectId,
  runId,
  revision: Output.fields.revision,
  question: text,
});

const stageId = S.decodeUnknownSync(StageId);

/** Bind each checked operation to the entire protocol and preceding receipt. */
export function request(
  protocol: typeof Study.Type,
  stage: "research" | "trial",
  input: Output | null,
) {
  const { projectId, runId, revision } = protocol;
  const producer = stageId(`STAGE-${fingerprint([stage, protocol, input])}`);

  return { status: "ready", stage, producer, projectId, runId, revision, input } as const;
}

/** A trusted harness may report a failed measurement as a successfully captured observation. */
export function checkOutput(
  expected: ReturnType<typeof request>,
  output: Output,
  artifact: unknown,
) {
  if (output.producer !== expected.producer || output.revision !== expected.revision)
    throw Error("Stale study receipt");

  if (output.reference !== fingerprint(artifact)) throw Error("Changed study artifact");
}

/** Authorized reads must match both the owner and the retained bytes. */
export function available(refs: typeof verified.Type, ref: typeof evidence.Type) {
  return refs.some((entry) => isDeepStrictEqual(entry, ref));
}

export const blocked = { status: "blocked", reason: "Evidence" } as const;
