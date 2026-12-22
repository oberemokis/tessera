import { agentGrants, type HarnessPlan, type Stage } from "../core/harness.ts";

/** Return true when the stage always runs and blocks on failure. */
function guaranteed(stage: Stage) {
  return stage.when === "always" && stage.failure === "block";
}

/** Reject missing stage-specific grants and grants that an existing parent lacks. */
function grantsAllowed(
  stage: Stage,
  parent:
    /** Supply the parent whose grants limit the child's permissions. */
    | Stage
    /** Indicate that no parent limits the stage's grants. */
    | null,
) {
  /** Return whether the parent holds this requested grant. */
  function parentHasGrant(name: NonNullable<typeof stage.grants>[number]) {
    return parent?.grants.includes(name) === true;
  }

  /** The stage requests at least one grant its parent lacks. */
  function exceedsParentGrants() {
    return parent && !stage.grants.every(parentHasGrant);
  }

  if (exceedsParentGrants()) {
    return false;
  }

  switch (stage._tag) {
    case "check":
      return stage.grants.includes("check");
    case "agent":
      /** Return whether the agent stage holds this required grant. */
      function agentHasRequiredGrant(name: NonNullable<typeof agentGrants>[number]) {
        return stage.grants.includes(name);
      }

      return agentGrants.every(agentHasRequiredGrant);
    case "sequence":
      return true;
  }
}

/** Validate the entire tree, even branches not selected for this objective. */
export function validRoute(plan: HarnessPlan) {
  const { bounds, stages, objective } = plan;
  const [root] = stages;

  /** The root has a parent, takes input, runs conditionally, or allows nonblocking failure. */
  function hasDependentOrUnguaranteedRoot() {
    return root.parent || root.input || !guaranteed(root);
  }

  if (hasDependentOrUnguaranteedRoot()) {
    return false;
  }

  if (stages.length - 1 > bounds.children) {
    return false;
  }

  /** Extract the stage identifier to detect duplicates. */
  function stageId(stage: NonNullable<typeof stages>[number]) {
    return stage.id;
  }

  /** Collect the stage identifiers in configured order. */
  function stageIds() {
    return stages.map(stageId);
  }

  const ids = new Set(stageIds());
  if (ids.size !== stages.length) {
    return false;
  }

  /** Flag a selected ID when no matching stage runs on selection. */
  function lacksSelectableStage(id: NonNullable<typeof objective.selected>[number]) {
    /** Return whether this stage matches the requested ID and runs on selection. */
    function matchesSelectableStage(s: NonNullable<typeof stages>[number]) {
      return s.id === id && s.when === "selected";
    }

    return !stages.some(matchesSelectableStage);
  }

  /** Check for a selected stage outside the allowed set. */
  function includesUnavailableStage() {
    return objective.selected.some(lacksSelectableStage);
  }

  if (includesUnavailableStage()) {
    return false;
  }

  let visited = 0;

  /** Check sibling budgets and input availability in execution order, recursing before the next sibling. */
  function validSequence(
    stage: Extract<
      Stage,
      {
        /** Only a sequence consumes child reservations and declares a result. */
        _tag: "sequence";
      }
    >,
    depth: number,
  ): boolean {
    /** Return whether this stage names the current sequence as its parent. */
    function isDirectChild(child: NonNullable<typeof stages>[number]) {
      return child.parent === stage.id;
    }

    /** Collect the sequence's direct children in their original plan order. */
    function collectSequenceChildren() {
      return stages.filter(isDirectChild);
    }

    const children = collectSequenceChildren();

    const outputs = new Set<Stage["id"]>();

    let remaining = stage.units;

    for (const child of children) {
      // Sibling reservations never share a unit, including optional and inactive branches.
      remaining -= child.units;

      /** The child exceeds remaining units or requests an output no earlier sibling guarantees. */
      function exceedsBudgetOrMissesDependency() {
        return remaining < 0 || (child.input && !outputs.has(child.input));
      }

      if (exceedsBudgetOrMissesDependency()) {
        return false;
      }

      if (!visit(child, stage, depth + 1)) {
        return false;
      }

      if (guaranteed(child)) {
        outputs.add(child.id);
      }
    }

    return outputs.has(stage.result);
  }

  /** Count a stage only after validating depth and the parent's grant boundary. */
  function visit(
    stage: Stage,
    parent:
      /** Identify the parent sequence that constrains this stage's grants. */
      | Stage
      /** Indicate that traversal starts at the root without a parent. */
      | null,
    depth: number,
  ): boolean {
    /** The stage exceeds the depth limit or violates grant rules. */
    function exceedsDepthOrViolatesGrants() {
      return depth > bounds.depth || !grantsAllowed(stage, parent);
    }

    if (exceedsDepthOrViolatesGrants()) {
      return false;
    }

    visited++;

    if (stage._tag !== "sequence") {
      return true;
    }

    return validSequence(stage, depth);
  }

  return visit(root, null, 0) && visited === stages.length;
}
