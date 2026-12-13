import { isDeepStrictEqual } from "node:util";
import { Schema as S } from "effect";

const Id = S.String.check(S.isPattern(/\S/u));
const Digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));
const Candidate = S.Struct({ project: Id, revision: Id, inputs: Digest });
const Artifact = S.Struct({ ownerId: Id, digest: Digest });
const Failure = S.Struct({ path: S.NonEmptyArray(Id), required: S.Boolean, code: Id });
const Measurement = S.Struct({ metric: Id, value: S.Finite });

/** Tool, trials and optional measurement required for one criterion. */
export const Criterion = S.Struct({
  id: Id,
  tool: Id,
  trials: S.NonEmptyArray(Id).check(S.isUnique()),
  metric: S.NullOr(Id),
});

const Observation = S.Struct({
  candidate: Candidate,
  criterion: Id,
  tool: Id,
  trial: Id,
  observation: Id,
  source: S.Literals(["fresh", "model", "cache"]),
  command: S.NonEmptyArray(S.String),
  operation: S.Literals(["completed", "failed"]),
  check: S.Literals(["passed", "failed", "skipped", "inconclusive"]),
  failures: S.Array(Failure),
  measurement: S.NullOr(Measurement),
  report: S.NullOr(Artifact),
});

/** Trusted plan, harness observations and current verified report identities. */
export const Evaluation = S.Struct({
  candidate: Candidate,
  criteria: S.NonEmptyArray(Criterion),
  verified: S.Array(Artifact),
  records: S.Array(Observation),
});
const decode = S.decodeUnknownSync(Evaluation, { onExcessProperty: "error" });

type RecordEntry = typeof Observation.Type;
type Plan = typeof Criterion.Type;
type Request = typeof Evaluation.Type;
type Status = RecordEntry["check"];

/** Sample IDs point to the retained observations, including their raw measurements. */
export type Verdict = {
  readonly criterion: string;
  readonly status: Status;
  readonly samples: readonly string[];
};

function replay(entries: Request["records"]) {
  const observations = new Map<string, RecordEntry>();

  for (const entry of entries) {
    const previous = observations.get(entry.observation);

    if (previous && !isDeepStrictEqual(previous, entry)) {
      throw new Error("Conflicting observation identity");
    }

    observations.set(entry.observation, entry);
  }

  return [...observations.values()];
}

function matches(entry: RecordEntry, plan: Plan, candidate: Request["candidate"]) {
  return (
    entry.source === "fresh" &&
    isDeepStrictEqual(entry.candidate, candidate) &&
    entry.criterion === plan.id &&
    entry.tool === plan.tool &&
    plan.trials.includes(entry.trial)
  );
}

function supported(entry: RecordEntry, plan: Plan, verified: Request["verified"]): Status {
  if (entry.operation !== "completed") return "inconclusive";
  if (entry.check === "skipped") return "skipped";

  const available = verified.some((ref) => isDeepStrictEqual(ref, entry.report));
  if (!available) return "inconclusive";

  // A failed assertion is still a failure even if another read was incomplete.
  if (entry.check === "failed") return "failed";
  if (entry.failures.some((f) => f.required)) return "inconclusive";
  if (plan.metric !== null && entry.measurement?.metric !== plan.metric) return "inconclusive";

  return entry.check;
}

function assess(plan: Plan, request: Request, records: readonly RecordEntry[]): Verdict {
  const samples = new Map<string, string>();
  const outcomes = new Set<Status>();

  for (const entry of records) {
    if (!matches(entry, plan, request.candidate)) continue;

    const status = supported(entry, plan, request.verified);
    outcomes.add(status);

    if (status === "passed" && !samples.has(entry.trial)) {
      samples.set(entry.trial, entry.observation);
    }
  }

  return {
    criterion: plan.id,
    status: combine(outcomes, samples.size === plan.trials.length),
    samples: [...samples.values()],
  };
}

function combine(outcomes: Set<Status>, complete: boolean): Status {
  if (outcomes.has("failed")) return "failed";
  if (complete) return "passed";
  if (outcomes.size === 1 && outcomes.has("skipped")) return "skipped";

  return "inconclusive";
}

function snapshot<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) snapshot(child);
  }

  return Object.freeze(value);
}

/** Decode trusted harness data, reject ambiguous histories and recompute each verdict. */
export function evaluate(input: unknown) {
  const request = decode(input);
  const ids = new Set(request.criteria.map((plan) => plan.id));

  if (ids.size !== request.criteria.length) throw new Error("Duplicate criterion");

  const records = replay(request.records);
  const verdicts = request.criteria.map((plan) => assess(plan, request, records));

  return snapshot({ candidate: request.candidate, records, verdicts });
}
