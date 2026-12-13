import type { Profile } from "../core/settings.ts";

type Stage = (typeof Profile.Type)["stages"][number];
type Issue = { reason: string; stage: string };

/** Map stage IDs to qualified declarative component IDs, never executable code. */
export function binding(stage: Stage) {
  if ("harness" in stage) return `harness:${stage.harness}`;
  if ("tool" in stage) return `tool:${stage.tool}`;
  if ("agent" in stage) return `agent:${stage.agent}`;

  return `decision:${stage.decision}`;
}

function producerIndex(stages: readonly Stage[]) {
  const producers = new Map<string, Stage>();

  for (const stage of stages) {
    if (!stage.produces) continue;
    if (producers.has(stage.produces)) return { reason: "DuplicateProducer", stage: stage.id };

    producers.set(stage.produces, stage);
  }

  return producers;
}

function dependencies(stages: readonly Stage[], producers: Map<string, Stage>) {
  const edges = new Map<string, Set<string>>();

  for (const stage of stages) {
    if (stage.enabled === false) continue;

    const inputs = new Set<string>();
    for (const name of stage.requires ?? []) {
      const producer = producers.get(name);
      if (!producer) return { reason: "MissingProducer", stage: stage.id };
      if (producer.enabled === false) return { reason: "InactiveProducer", stage: stage.id };

      inputs.add(producer.id);
    }

    edges.set(stage.id, inputs);
  }

  return edges;
}

// Separate dependency cycles from a valid graph declared in the wrong order.
function cycle(edges: Map<string, Set<string>>) {
  const consumers = new Map<string, string[]>();
  const ready: string[] = [];

  for (const [id, inputs] of edges) {
    if (!inputs.size) ready.push(id);

    for (const input of inputs) {
      const users = consumers.get(input) ?? [];
      users.push(id);
      consumers.set(input, users);
    }
  }

  for (const id of ready) {
    edges.delete(id);

    for (const user of consumers.get(id) ?? []) {
      const inputs = edges.get(user);
      inputs?.delete(id);
      if (inputs?.size === 0) ready.push(user);
    }
  }

  return edges.keys().next().value;
}

/** Check active dependencies without reordering the developer's route. */
export function validateOrder(stages: readonly Stage[]): Issue | null {
  const producers = producerIndex(stages);
  if (!(producers instanceof Map)) return producers;

  const edges = dependencies(stages, producers);
  if (!(edges instanceof Map)) return edges;

  const seen = new Set<string>();
  let misplaced: string | undefined;

  for (const [id, inputs] of edges) {
    if ([...inputs].some((input) => !seen.has(input))) misplaced ??= id;

    seen.add(id);
  }

  if (!misplaced) return null;

  const blocked = cycle(edges);
  return blocked
    ? { reason: "Cycle", stage: blocked }
    : { reason: "InvalidOrder", stage: misplaced };
}
