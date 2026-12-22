import type { Attempt, HarnessRun, Leaf, Output, Stage, Verdict } from "./harness.ts";

type Status =
  | "active"
  | "waiting"
  | "stopping"
  | "succeeded"
  | "failed"
  | "skipped"
  | "blocked"
  | "cancelled"
  | "timeout";

type Outcome = { status: Status; output: Output | null; spent: number };
type Node = Outcome & {
  id: Stage["id"];
  parent: Stage["parent"];
  childId: string;
  reservation: string;
  units: number;
  settled: boolean;
};

type Binding = {
  stage: Leaf;
  input: Output | null;
  number: number;
  feedback: string | null;
};

function empty(status: Status, spent = 0): Outcome {
  return { status, output: null, spent };
}

/** A reservation is a partition of the frozen plan, not an allocation made by a worker. */
function node(run: HarnessRun, stage: Stage, outcome: Outcome): Node {
  const identity = `${run.ticket.digest}-${stage.id}`;
  const settled = !["active", "waiting", "stopping"].includes(outcome.status);

  return {
    ...outcome,
    id: stage.id,
    parent: stage.parent,
    childId: `RUN-${identity}`,
    reservation: `RES-${identity}`,
    units: stage.units,
    settled,
  };
}

/** Derive a leaf's status, output and spent attempts from its history and the retry limits. */
function inspectLeaf(run: HarnessRun, stage: Leaf, retries: number) {
  const { attempts, stop } = run.progress;
  const history = attempts.filter((item) => item.stageId === stage.id);
  const spent = history.length;
  const last = history.at(-1);

  if (!last) return empty("active");
  if (last._tag !== "done") return empty(stop ? "stopping" : "active", spent);

  const { verdict, operationId } = last;
  // A later cancellation must not rewrite a prior inconclusive optional check.
  if (!verdict) return empty(last.stopped ?? "failed", spent);
  if (verdict.status === "passed") {
    const output: Output = {
      schemaVersion: 1,
      revision: run.plan.objective.revision,
      producer: stage.id,
      operationId,
      reference: verdict.reference,
    };

    return { status: "succeeded", spent, output } satisfies Outcome;
  }

  if (verdict.status === "failed") {
    return empty("failed", spent);
  }

  return empty(
    stopsRetries(run, stage, history, verdict, spent, retries) ? "failed" : "active",
    spent,
  );
}

/** Detect whether an earlier completed attempt used the current verdict reference. */
function repeatsVerdict(history: readonly Attempt[], verdict: Verdict) {
  /** True stops retries: a completed attempt's optional verdict reference equals the current one. */
  function matchesReference(past: Attempt) {
    // Synthetic getters can change values or throw, unlike persisted plain data.
    // Read the past reference first, then re-read the current one for each comparison.
    return past._tag === "done" && past.verdict?.reference === verdict.reference;
  }

  return history.slice(0, -1).some(matchesReference);
}

/** True if a local limit, repeated reference or exhausted global budget blocks a requested retry. */
function stopsRetries(
  run: HarnessRun,
  stage: Leaf,
  history: readonly Attempt[],
  verdict: Verdict,
  spent: number,
  retries: number,
) {
  return (
    spent >= Math.min(stage.units, stage.maxAttempts) ||
    repeatsVerdict(history, verdict) ||
    // A synthetic budget getter that throws must not mask a local limit or repeated reference.
    retries >= run.plan.bounds.retries
  );
}

type Visit = (stage: Stage, input: Output | null, mode: Status) => Outcome;

function sequence(
  run: HarnessRun,
  stage: Extract<Stage, { _tag: "sequence" }>,
  input: Output | null,
  mode: Status,
  visit: Visit,
): Outcome {
  const outputs = new Map<Stage["id"], Output>();
  let status: Status = mode === "active" ? "succeeded" : mode;
  let spent = 0;

  for (const child of run.plan.stages.filter((s) => s.parent === stage.id)) {
    const binding = child.input ? (outputs.get(child.input) ?? null) : input;
    const outcome = visit(child, binding, childMode(status));
    spent += outcome.spent;

    if (outcome.output) outputs.set(child.id, outcome.output);
    if (status !== "succeeded" || outcome.status === "skipped") continue;
    if (outcome.status === "failed" && child.failure === "continue") continue;

    status = outcome.status;
  }

  if (status !== "succeeded") return empty(status, spent);

  const output = outputs.get(stage.result);

  return output ? { status, spent, output } : empty("failed", spent);
}

function childMode(parent: Status): Status {
  if (parent === "succeeded") return "active";
  if (parent === "active" || parent === "waiting") return "waiting";
  if (parent === "skipped") return "skipped";

  return "blocked";
}

/** Replay the same ordered tree for standalone and nested work. Only one leaf owns the slot. */
export function projectHarness(run: HarnessRun) {
  // This initial plan read is for traversal, not the global retry budget.
  const { plan, progress } = run;
  const retries = progress.attempts.filter((a) => a.number > 1).length;
  const nodes: Node[] = [];
  let next: Binding | undefined;

  function leaf(stage: Leaf, input: Output | null): Outcome {
    const outcome = inspectLeaf(run, stage, retries);
    if (outcome.status !== "active") return outcome;
    if (progress.stop) return empty(progress.stop, outcome.spent);

    const previous = progress.attempts.at(-1);
    if (!previous || previous._tag === "done") {
      const feedback =
        previous?.stageId === stage.id ? (previous.verdict?.reference ?? null) : null;

      next = { stage, input, number: outcome.spent + 1, feedback };
    }

    return outcome;
  }

  function visit(stage: Stage, input: Output | null, mode: Status): Outcome {
    if (stage.when === "selected" && !plan.objective.selected.includes(stage.id)) mode = "skipped";

    const outcome =
      stage._tag === "sequence"
        ? sequence(run, stage, input, mode, visit)
        : mode === "active"
          ? leaf(stage, input)
          : empty(mode);

    nodes.push(node(run, stage, outcome));

    return outcome;
  }

  const root = visit(plan.stages[0], null, "active");
  const latest = progress.attempts.at(-1);
  const pending = latest?._tag === "done" ? undefined : latest;

  return { ...root, nodes, retries, pending, next };
}
