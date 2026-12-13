import { agentGrants, type HarnessPlan, type Stage } from "../core/harness.ts";

function guaranteed(stage: Stage) {
  return stage.when === "always" && stage.failure === "block";
}

function grantsAllowed(stage: Stage, parent: Stage | null) {
  if (parent && !stage.grants.every((name) => parent.grants.includes(name))) return false;

  switch (stage._tag) {
    case "check":
      return stage.grants.includes("check");
    case "agent":
      return agentGrants.every((name) => stage.grants.includes(name));
    case "sequence":
      return true;
  }
}

/** Validate the entire tree, even branches not selected for this objective. */
export function validRoute(plan: HarnessPlan) {
  const { bounds, stages, objective } = plan;
  const [root] = stages;
  if (root.parent || root.input || !guaranteed(root)) return false;
  if (stages.length - 1 > bounds.children) return false;

  const ids = new Set(stages.map((stage) => stage.id));
  if (ids.size !== stages.length) return false;
  if (objective.selected.some((id) => !stages.some((s) => s.id === id && s.when === "selected")))
    return false;

  let visited = 0;

  function visit(stage: Stage, parent: Stage | null, depth: number): boolean {
    if (depth > bounds.depth || !grantsAllowed(stage, parent)) return false;
    visited++;

    if (stage._tag !== "sequence") return true;

    const children = stages.filter((child) => child.parent === stage.id);
    const outputs = new Set<Stage["id"]>();
    let remaining = stage.units;

    for (const child of children) {
      // Sibling reservations never share a unit, including optional and inactive branches.
      remaining -= child.units;
      if (remaining < 0 || (child.input && !outputs.has(child.input))) return false;
      if (!visit(child, stage, depth + 1)) return false;

      if (guaranteed(child)) outputs.add(child.id);
    }

    return outputs.has(stage.result);
  }

  return visit(root, null, 0) && visited === stages.length;
}
