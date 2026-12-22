import { Schema as S } from "effect";
import { HarnessKey, Output } from "../core/harness.ts";
import { Evaluation } from "../evaluation/evidence.ts";
import { fingerprint, includesReference, stageProducer, staleOutput } from "./artifacts.ts";

/** Supply nonblank text without surrounding whitespace, up to 4,096 characters. */
export const text = S.String.check(S.isTrimmed(), S.isPattern(/\S/u), S.isMaxLength(4096));

export const { verified } = Evaluation.fields;

export const evidence = verified.value;

const { projectId, runId } = HarnessKey.fields;

/** Protocol versions identify study revisions independently of the wire format. */
export const Study = S.Struct({
  /** Use schema version 1 for the study's data format. */
  schemaVersion: S.Literal(1),

  /** Supply a positive integer identifying the protocol revision independently of schema version. */
  protocolVersion: S.Int.check(S.isGreaterThan(0)),

  /** Supply the project identifier for the study. */
  projectId,

  /** Provide the identifier of the study's harness run. */
  runId,

  /** Specify the revision that checked study outputs must match. */
  revision: Output.fields.revision,

  /** State the study question in trimmed, nonblank text. */
  question: text,
});

/** Bind each checked operation to the entire protocol and preceding receipt. */
export function request(
  protocol: typeof Study.Type,
  stage:
    /** Choose research to request findings about the study question. */
    | "research"
    /** Choose a trial to request one experimental observation. */
    | "trial",
  input:
    /** Supply the preceding output receipt to link consecutive study operations. */
    | Output
    /** Indicate that this operation has no preceding output receipt. */
    | null,
) {
  const { projectId, runId, revision } = protocol;

  const producer = stageProducer([stage, protocol, input]);

  return {
    status: "ready",
    stage,
    producer,
    projectId,
    runId,
    revision,
    input,
  } as const;
}

/**
 * Verify the receipt independently of whether a measurement succeeded.
 * @param expected - Producer and revision requested for the study step.
 * @param output - The harness receipt under replay.
 * @param artifact - The recorded study result.
 * @returns Nothing on success. A stale producer or revision fails before a changed artifact.
 */
export function checkOutput(
  expected: ReturnType<typeof request>,
  output: Output,
  artifact: unknown,
) {
  if (staleOutput(output, expected)) {
    throw Error("Stale study receipt");
  }

  if (output.reference !== fingerprint(artifact)) {
    throw Error("Changed study artifact");
  }
}

/** A study requires a report with the exact verified owner and digest. */
export function available(refs: typeof verified.Type, ref: typeof evidence.Type) {
  return includesReference(refs, ref);
}

export const blocked = {
  status: "blocked",
  reason: "Evidence",
} as const;
