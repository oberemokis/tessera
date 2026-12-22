import type { Profile } from "../core/settings.ts";

/** Supply one stage definition from an orchestration profile. */
type Stage = (typeof Profile.Type)["stages"][number];

/** Receive a route issue with its reason and affected stage ID. */
type Issue = {
  /** Receive the reason the route failed validation. */
  reason: string;
  /** Receive the ID of the stage that validation flags. */
  stage: string;
};

/** Map stage IDs to qualified declarative component IDs, never executable code. */
export function binding(stage: Stage) {
  if ("harness" in stage) {
    return `harness:${stage.harness}`;
  }

  if ("tool" in stage) {
    return `tool:${stage.tool}`;
  }

  if ("agent" in stage) {
    return `agent:${stage.agent}`;
  }

  return `decision:${stage.decision}`;
}

/** Identify the stage competing for an already declared output. */
function duplicateProducer(stage: string): Issue {
  return {
    reason: "DuplicateProducer",
    stage,
  };
}

/** Map outputs to stages, including disabled ones, or flag the first duplicate producer. */
function producerIndex(stages: readonly Stage[]) {
  const producers = new Map<string, Stage>();

  for (const stage of stages) {
    if (!stage.produces) {
      continue;
    }

    if (producers.has(stage.produces)) {
      return duplicateProducer(stage.id);
    }

    producers.set(stage.produces, stage);
  }

  return producers;
}

/** Identify the consumer with no producer for a required input. */
function missingProducer(stage: string): Issue {
  return {
    reason: "MissingProducer",
    stage,
  };
}

/** Identify the consumer whose required producer can be skipped. */
function inactiveProducer(stage: string): Issue {
  return {
    reason: "InactiveProducer",
    stage,
  };
}

/** Resolve one consumer's required outputs in order, preserving the first failure. */
function requiredProducers(stage: Stage, producers: ReadonlyMap<string, Stage>) {
  const inputs = new Set<string>();

  for (const name of stage.requires ?? []) {
    const producer = producers.get(name);
    if (!producer) {
      return missingProducer(stage.id);
    }

    if (producer.enabled === false) {
      return inactiveProducer(stage.id);
    }

    inputs.add(producer.id);
  }

  return inputs;
}

/** Map active stages to required producer IDs or report missing or disabled producers. */
function dependencies(stages: readonly Stage[], producers: Map<string, Stage>) {
  const edges = new Map<string, Set<string>>();

  for (const stage of stages) {
    if (stage.enabled === false) {
      continue;
    }

    const inputs = requiredProducers(stage, producers);
    if (!(inputs instanceof Set)) {
      return inputs;
    }

    edges.set(stage.id, inputs);
  }

  return edges;
}

// Separate dependency cycles from a valid graph declared in the wrong order.

/** Index dependent stages and seed the queue with stages that need no input. */
function dependencyQueue(edges: Map<string, Set<string>>) {
  const consumers = new Map<string, string[]>();

  const ready: string[] = [];

  for (const [id, inputs] of edges) {
    if (!inputs.size) {
      ready.push(id);
    }

    for (const input of inputs) {
      const users = consumers.get(input) ?? [];

      users.push(id);

      consumers.set(input, users);
    }
  }

  return {
    consumers,
    ready,
  };
}

/** Remove resolvable stages and return the first blocked stage ID or undefined. */
function cycle(edges: Map<string, Set<string>>) {
  const { consumers, ready } = dependencyQueue(edges);

  // Iteration must visit stages released by earlier entries in this same queue.
  for (const id of ready) {
    edges.delete(id);

    for (const user of consumers.get(id) ?? []) {
      const inputs = edges.get(user);

      inputs?.delete(id);

      if (inputs?.size === 0) {
        ready.push(user);
      }
    }
  }

  return edges.keys().next().value;
}

/** Name the stage blocked by a dependency cycle. */
function cyclicRoute(stage: string): Issue {
  return {
    reason: "Cycle",
    stage,
  };
}

/** Identify the consumer scheduled before its producer. */
function misplacedStage(stage: string): Issue {
  return {
    reason: "InvalidOrder",
    stage,
  };
}

/** Find the first stage that requires an input not yet produced in declaration order. */
function firstMisplacedStage(edges: Map<string, Set<string>>) {
  const seen = new Set<string>();

  let misplaced:
    /** The ID marks the first stage with an unseen producer. */
    | string
    /** No stage has yet referenced an unseen producer. */
    | undefined;

  for (const [id, inputs] of edges) {
    /** Return true when no earlier stage has this producer ID. */
    function isUnseenProducer(input: string) {
      return !seen.has(input);
    }

    /** Detect inputs whose producer has not yet been seen. */
    function hasMissingProducer() {
      return [...inputs].some(isUnseenProducer);
    }

    if (hasMissingProducer()) {
      misplaced ??= id;
    }

    seen.add(id);
  }

  return misplaced;
}

/** Check active dependencies without reordering the developer's route. */
export function validateOrder(stages: readonly Stage[]):
  /** Receive a reason and stage ID for producer, cycle, or ordering failures. */
  | Issue
  /** Receive null when the declared route passes validation. */
  | null {
  const producers = producerIndex(stages);
  if (!(producers instanceof Map)) {
    return producers;
  }

  const edges = dependencies(stages, producers);
  if (!(edges instanceof Map)) {
    return edges;
  }

  const misplaced = firstMisplacedStage(edges);
  if (!misplaced) {
    return null;
  }

  const blocked = cycle(edges);

  return blocked ? cyclicRoute(blocked) : misplacedStage(misplaced);
}
