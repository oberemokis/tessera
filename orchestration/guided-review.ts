import { createHash } from "node:crypto";
import { Schema as S } from "effect";
import { reviewed, type Run, type Work } from "../core/guided.ts";
import { evaluate } from "../evaluation/evidence.ts";
import type { Target } from "../runtime/runtime.ts";

const text = S.String.check(S.isPattern(/\S/u));
const sample = S.Struct({
  candidate: S.Struct({ project: text, revision: text, inputs: text }),
  criterion: text,
  tool: text,
  trial: text,
  observation: text,
  source: S.Literals(["fresh", "model", "cache"]),
  command: S.NonEmptyArray(text),
  operation: S.Literals(["completed", "failed"]),
  check: S.Literals(["passed", "failed", "skipped", "inconclusive"]),
  failures: S.Array(S.Struct({ path: S.NonEmptyArray(text), required: S.Boolean, code: text })),
});

const decode = S.decodeUnknownSync(S.Array(sample), { onExcessProperty: "error" });

type Verification = Extract<Work, { _tag: "verify" }>;

/** The trusted test harness receives only the frozen checks and this attempt's candidate. */
export function testPlan(run: Run, work: Verification, target: Target) {
  const candidate = { project: target.projectId, revision: work.revision, inputs: target.snapshot };

  return {
    candidate,
    trial: target.operationId,
    checks: [...run.definition.snapshot.values["evaluation.checks"]],
    directory: work.lease.path,
  };
}

function outcome(verdicts: ReturnType<typeof evaluate>["verdicts"]) {
  if (verdicts.every((entry) => entry.status === "passed")) return "passed";
  if (verdicts.every((entry) => entry.status === "passed" || entry.status === "failed"))
    return "failed";

  return "inconclusive";
}

/** Bind the review to the exact report bytes that the store must verify and pin. */
export function review(run: Run, work: Verification, target: Target, raw: unknown) {
  const { candidate, trial, checks } = testPlan(run, work, target);
  const entries = decode(raw);
  const bytes = Buffer.from(JSON.stringify({ candidate, trial, checks, entries }));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const report = { ownerId: run.definition.command.actorId, digest };

  const criteria = checks.map((id) => ({ id, tool: id, trials: [trial], metric: null }));
  const records = entries.map((entry) => ({ ...entry, report, measurement: null }));
  const result = evaluate({ candidate, criteria, records, verified: [report] });

  const limit = run.definition.snapshot.profile.orchestrator.maxAttempts;
  const progress = reviewed(work, limit, outcome(result.verdicts), digest);

  return { progress, bytes };
}
