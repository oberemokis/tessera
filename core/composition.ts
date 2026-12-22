import type { Attempt, HarnessRun, Leaf, Output, Stage, Verdict } from "./harness.ts";

/** A stage reports its progress or final outcome. */
type Status =
  /** The stage can start work or already has work underway. */
  | "active"
  /** The stage waits for earlier work to finish. */
  | "waiting"
  /** The stage still has an unfinished attempt after a stop request. */
  | "stopping"
  /** The stage completed successfully and produced output. */
  | "succeeded"
  /** The stage reports failure and supplies no output. */
  | "failed"
  /** Selection rules exclude this stage or its enclosing sequence. */
  | "skipped"
  /** An earlier stage's status prevents this stage from running. */
  | "blocked"
  /** Cancellation ended the stage without producing output. */
  | "cancelled"
  /** The stage stopped because a time limit expired. */
  | "timeout";

/** Callers receive the stage's status, any output, and its attempt count. */
type Outcome = {
  /** The status indicates whether work continues or how it ended. */
  status: Status;
  /** The outcome carries stage output or null when none exists. */
  output:
    /** The output identifies its producer, revision, operation, and verdict reference. */
    | Output
    /** The stage supplies no output to later stages. */
    | null;
  /** The count totals attempts by this stage and its descendants. */
  spent: number;
};

/** Each node combines a stage outcome with identifiers, reservation details, and settlement status. */
type Node = Outcome & {
  /** The node uses the stage identifier from the plan. */
  id: Stage["id"];

  /** The node preserves the stage's parent reference from the plan. */
  parent: Stage["parent"];

  /** The child run identifier combines the ticket digest and stage identifier. */
  childId: string;

  /** The reservation identifies this stage's share of the frozen plan. */
  reservation: string;

  /** The node reports the stage's planned unit count. */
  units: number;

  /** Stages count as settled unless active, waiting, or stopping. */
  settled: boolean;
};

/** The binding supplies the next leaf, attempt number, and any input or feedback. */
type Binding = {
  /** The next attempt targets this leaf stage. */
  stage: Leaf;

  /** The leaf receives an earlier output or null as input. */
  input:
    /** The next attempt takes another stage's output as input. */
    | Output
    /** The next attempt receives no input from another stage. */
    | null;

  /** The attempt number equals this leaf's prior attempt count plus one. */
  number: number;

  /** Feedback carries the preceding attempt's verdict reference or null. */
  feedback:
    /** The run's latest attempt targeted this leaf and supplied a verdict reference. */
    | string
    /** The leaf has no verdict reference from the immediately preceding attempt. */
    | null;
};

/** Return the supplied status without output, defaulting the attempt count to zero. */
function empty(status: Status, spent = 0): Outcome {
  return {
    status,
    output: null,
    spent,
  };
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

/** A finished attempt carries its verdict, if any, and the reason a stop ended it. */
type SettledAttempt = Extract<
  Attempt,
  {
    /** Select finished work rather than a pending phase. */
    _tag: "done";
  }
>;

/** Include only attempts charged to this leaf, preserving retry order. */
function leafHistory(attempts: readonly Attempt[], id: Leaf["id"]) {
  /** A sibling cannot consume this leaf's local allowance. */
  function belongsToLeaf(attempt: Attempt) {
    return attempt.stageId === id;
  }

  return attempts.filter(belongsToLeaf);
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

/** Only an output-bearing stage may pass its result to a later stage. */
function succeeded(spent: number, output: Output): Outcome {
  return {
    status: "succeeded",
    spent,
    output,
  };
}

/** Bind a passing verdict to the exact operation, stage and objective revision. */
function leafOutput(
  revision: Output["revision"],
  producer: Output["producer"],
  operationId: Output["operationId"],
  reference: Output["reference"],
): Output {
  return {
    schemaVersion: 1,
    revision,
    producer,
    operationId,
    reference,
  };
}

/** True if a local limit, repeated reference or exhausted global budget blocks a requested retry. */
function stopsRetries(
  run: HarnessRun,
  stage: Leaf,
  history: readonly Attempt[],
  verdict: Verdict,
  retries: number,
) {
  return (
    history.length >= Math.min(stage.units, stage.maxAttempts) ||
    repeatsVerdict(history, verdict) ||
    // A synthetic budget getter that throws must not mask a local limit or repeated reference.
    retries >= run.plan.bounds.retries
  );
}

/** Derive a leaf's status, output and spent attempts from its history, a stop and the retry limits. */
function inspectLeaf(run: HarnessRun, stage: Leaf, retries: number) {
  const { attempts, stop } = run.progress;

  const history = leafHistory(attempts, stage.id);

  const spent = history.length;

  const last = history.at(-1);

  if (!last) {
    return empty("active");
  }

  if (last._tag !== "done") {
    return empty(stop ? "stopping" : "active", spent);
  }

  return settledLeaf(run, stage, last, history, retries);
}

/** Resolve a settled attempt from its recorded result and the local and global retry budgets. */
function settledLeaf(
  run: HarnessRun,
  stage: Leaf,
  last: SettledAttempt,
  history: readonly Attempt[],
  retries: number,
) {
  const spent = history.length;

  const { verdict, operationId } = last;

  // A later cancellation must not rewrite a prior inconclusive optional check.
  if (!verdict) {
    return empty(last.stopped ?? "failed", spent);
  }

  if (verdict.status === "passed") {
    const { revision } = run.plan.objective;

    return succeeded(spent, leafOutput(revision, stage.id, operationId, verdict.reference));
  }

  if (verdict.status === "failed") {
    return empty("failed", spent);
  }

  if (stopsRetries(run, stage, history, verdict, retries)) {
    return empty("failed", spent);
  }

  return empty("active", spent);
}

/** A skipped or tolerated failure cannot override the status of an earlier child. */
function keepsSequenceStatus(status: Status, child: Stage, outcome: Outcome) {
  return (
    status !== "succeeded" ||
    outcome.status === "skipped" ||
    (outcome.status === "failed" && child.failure === "continue")
  );
}

/** A visitor takes a stage, input or null, and mode, then returns an outcome. */
type Visit = (
  stage: Stage,
  input:
    /** The caller supplies existing output as the stage's input. */
    | Output
    /** The caller provides no input for the stage. */
    | null,
  mode: Status,
) => Outcome;

/** List only the immediate children of a sequence, in plan order. */
function directChildren(plan: HarnessRun["plan"], parent: Stage["id"]) {
  /** Deeper descendants name their own sequence as the parent. */
  function isDirectChild(candidate: Stage) {
    return candidate.parent === parent;
  }

  return plan.stages.filter(isDirectChild);
}

/** Visit children in order, total their attempts, and require the designated output for success. */
function sequence(
  run: HarnessRun,
  stage: Extract<
    Stage,
    {
      /** The caller supplies a sequence stage rather than a leaf. */
      _tag: "sequence";
    }
  >,
  input:
    /** Children without explicit input references inherit the sequence's input. */
    | Output
    /** Children without explicit input references receive no inherited input. */
    | null,
  mode: Status,
  visit: Visit,
): Outcome {
  const outputs = new Map<Stage["id"], Output>();

  let status: Status = mode === "active" ? "succeeded" : mode;

  let spent = 0;

  /** Only a successful sequence may expose its designated child's output. */
  function finishSequence() {
    if (status !== "succeeded") {
      return empty(status, spent);
    }

    const output = outputs.get(stage.result);

    return output ? succeeded(spent, output) : empty("failed", spent);
  }

  for (const child of directChildren(run.plan, stage.id)) {
    const binding = child.input ? (outputs.get(child.input) ?? null) : input;

    const outcome = visit(child, binding, childMode(status));

    spent += outcome.spent;

    if (outcome.output) {
      outputs.set(child.id, outcome.output);
    }

    if (!keepsSequenceStatus(status, child, outcome)) {
      status = outcome.status;
    }
  }

  return finishSequence();
}

/** Use the parent's status to determine whether children run, wait, skip, or remain blocked. */
function childMode(parent: Status): Status {
  if (parent === "succeeded") {
    return "active";
  }

  if (isUnfinished(parent)) {
    return "waiting";
  }

  if (parent === "skipped") {
    return "skipped";
  }

  return "blocked";
}

/** An active or waiting parent has not yet decided whether its later children may run. */
function isUnfinished(parent: Status) {
  return parent === "active" || parent === "waiting";
}

/** The stage requires explicit selection, but the objective omits its identifier. */
function isUnselected(plan: HarnessRun["plan"], stage: Stage) {
  return stage.when === "selected" && !plan.objective.selected.includes(stage.id);
}

/** The first attempt of a leaf spends no global retry budget. */
function isRetry(attempt: Attempt) {
  return attempt.number > 1;
}

/** Count what the whole tree has spent of its global retry budget. */
function countRetries(attempts: readonly Attempt[]) {
  return attempts.filter(isRetry).length;
}

/** Allow a new attempt only when no other attempt is still pending. */
function leavesSlotFree(
  latest:
    /** The run's most recent attempt, finished or pending. */
    | Attempt
    /** The run has no recorded attempts. */
    | undefined,
): latest is SettledAttempt | undefined {
  return !latest || latest._tag === "done";
}

/** Only the leaf that ran last may read its own verdict reference as feedback. */
function feedbackFor(
  stage: Leaf,
  previous:
    /** The finished attempt that ran immediately before. */
    | SettledAttempt
    /** No attempt has run before. */
    | undefined,
) {
  return previous?.stageId === stage.id ? (previous.verdict?.reference ?? null) : null;
}

/** Replay the same ordered tree for standalone and nested work. Only one leaf owns the slot. */
export function projectHarness(run: HarnessRun) {
  // This initial plan read is for traversal, not the global retry budget.
  const { plan, progress } = run;

  const retries = countRetries(progress.attempts);

  const nodes: Node[] = [];

  let next:
    /** The run identifies the next leaf attempt and its inputs. */
    | Binding
    /** The run has no leaf attempt ready to start. */
    | undefined;

  /** Inspect the leaf, honor stop requests, and prepare the next eligible attempt. */
  function leaf(
    stage: Leaf,
    input:
      /** The leaf carries the supplied output into its next attempt. */
      | Output
      /** The leaf receives no input from a prior stage. */
      | null,
  ): Outcome {
    const outcome = inspectLeaf(run, stage, retries);

    if (outcome.status !== "active") {
      return outcome;
    }

    if (progress.stop) {
      return empty(progress.stop, outcome.spent);
    }

    const previous = progress.attempts.at(-1);

    if (leavesSlotFree(previous)) {
      next = {
        stage,
        input,
        number: outcome.spent + 1,
        feedback: feedbackFor(stage, previous),
      };
    }

    return outcome;
  }

  /** Apply selection rules, evaluate the stage, record its node, and return its outcome. */
  function visit(
    stage: Stage,
    input:
      /** The visitor passes supplied output to a sequence or active leaf. */
      | Output
      /** The visitor evaluates the stage without incoming output. */
      | null,
    mode: Status,
  ): Outcome {
    const outcome = visitAs(stage, input, isUnselected(plan, stage) ? "skipped" : mode);

    nodes.push(node(run, stage, outcome));

    return outcome;
  }

  /** Descend into a sequence; a leaf is inspected only when its turn has come. */
  function visitAs(
    stage: Stage,
    input:
      /** The stage receives output from an earlier stage. */
      | Output
      /** The stage starts without incoming output. */
      | null,
    mode: Status,
  ) {
    if (stage._tag === "sequence") {
      return sequence(run, stage, input, mode, visit);
    }

    return mode === "active" ? leaf(stage, input) : empty(mode);
  }

  const root = visit(plan.stages[0], null, "active");

  const latest = progress.attempts.at(-1);

  const pending = latest?._tag === "done" ? undefined : latest;

  return {
    ...root,
    nodes,
    retries,
    pending,
    next,
  };
}
