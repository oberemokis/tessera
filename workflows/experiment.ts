import { Schema as S } from "effect";
import { Output } from "../core/harness.ts";
import { fingerprint } from "./artifacts.ts";
import {
  available,
  blocked,
  checkOutput,
  evidence,
  request,
  Study,
  text,
  verified,
} from "./study.ts";

const seed = S.Int.check(S.isBetween({ minimum: 0, maximum: 0xffffffff }));
const metric = S.Struct({ name: text, unit: text, better: S.Literals(["lower", "higher"]) });

/** Version 1 tests strict improvement on every row of the ordered, finite seed plan. */
export const ExperimentProtocol = S.Struct({
  ...Study.fields,
  hypothesis: S.Literal("strict-improvement-per-seed"),
  inputs: text,
  control: text,
  candidate: text,
  metric,
  seeds: S.NonEmptyArray(seed).check(S.isUnique(), S.isMaxLength(128)),
  stop: S.Literals(["fixed", "first-counterexample"]),
}).check(S.makeFilter(({ control, candidate }) => control !== candidate));

const measured = S.TaggedStruct("measured", { control: S.Finite, candidate: S.Finite });
const failed = S.TaggedStruct("failed", { reason: text });

/** Retain diagnostic reports even when the tool could not produce a valid pair. */
export const Trial = S.Struct({
  schemaVersion: S.Literal(1),
  seed,
  report: evidence,
  outcome: S.Union([measured, failed]),
  uncertainty: text,
});
export type Trial = typeof Trial.Type;

/** The trusted caller supplies the task goal, ordered receipts and currently readable evidence. */
export const ExperimentSnapshot = S.Struct({
  protocol: ExperimentProtocol,
  goal: S.Literals(["investigate", "improve"]),
  history: S.Array(S.Struct({ output: Output, artifact: Trial })).check(S.isMaxLength(128)),
  verified,
});
export type ExperimentSnapshot = typeof ExperimentSnapshot.Type;

type Protocol = ExperimentSnapshot["protocol"];
type Sample = ExperimentSnapshot["history"][number];

const decode = S.decodeUnknownSync(ExperimentSnapshot, { onExcessProperty: "error" });

function counterexample({ metric }: Protocol, { artifact: { outcome } }: Sample) {
  if (outcome._tag === "failed") return false;

  const { control, candidate } = outcome;

  return metric.better === "lower" ? candidate >= control : candidate <= control;
}

function checkHistory({ protocol, history, verified }: ExperimentSnapshot) {
  const operations = new Set<string>();
  let previous: Output | null = null;

  for (const [index, { output, artifact }] of history.entries()) {
    if (artifact.seed !== protocol.seeds[index]) throw Error("Unexpected trial seed");
    if (operations.has(output.operationId)) throw Error("Repeated operation");

    checkOutput(request(protocol, "trial", previous), output, artifact);
    if (!available(verified, artifact.report)) return false;

    operations.add(output.operationId);
    previous = output;
  }

  return true;
}

function assessment(history: ExperimentSnapshot["history"], refuted: boolean) {
  // One measured counterexample disproves a universal claim, even with other missing pairs.
  if (refuted) return "refuted";
  if (history.some(({ artifact }) => artifact.outcome._tag === "failed")) return "inconclusive";

  return "supported";
}

function verdict(goal: ExperimentSnapshot["goal"], result: ReturnType<typeof assessment>) {
  if (result === "inconclusive") return "inconclusive";
  if (goal === "improve" && result === "refuted") return "rejected";

  return "accepted";
}

function finish({ goal, protocol, history }: ExperimentSnapshot, refuted: boolean) {
  const result = assessment(history, refuted);
  const artifact = {
    _tag: "experiment",
    schemaVersion: 1,
    protocol,
    history,
    assessment: result,
    goal,
  } as const;

  return { status: verdict(goal, result), artifact, reference: fingerprint(artifact) } as const;
}

/** Replay without dispatch. Reject stale, reordered or post-stop samples instead of trimming them. */
export function experimentRoute(input: unknown) {
  const snapshot = decode(input);
  if (!checkHistory(snapshot)) return blocked;

  const { history, protocol } = snapshot;
  const first = history.findIndex((sample) => counterexample(protocol, sample));

  if (protocol.stop === "first-counterexample" && first >= 0) {
    if (history.length !== first + 1) throw Error("Trial after stop");

    return finish(snapshot, true);
  }

  const seed = protocol.seeds[history.length];
  if (seed === undefined) return finish(snapshot, first >= 0);

  const previous = history.at(-1)?.output ?? null;

  return { ...request(protocol, "trial", previous), protocol, seed };
}
