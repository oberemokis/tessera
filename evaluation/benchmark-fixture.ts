import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { benchmark, type BenchmarkProfile } from "./benchmark.ts";

/**
 * Identify the exact benchmark input used by the fixture.
 * @param value Serializable dataset or environment descriptor.
 * @returns Lowercase SHA-256 hex of the UTF-8 JSON, preserving property order.
 */
export function digest(value: unknown) {
  // Reusing the production digest would let serialization mistakes verify themselves.
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const dataset = ["a", "b", "c", "d", "e", "f", "g", "h"];

const hardware = `${process.arch} ${cpus()[0]?.model ?? "unknown CPU"}`;

/** Count linear search probes through the first match, returning null for misses. */
function linear(query: string) {
  let probes = 0;

  for (const value of dataset) {
    probes++;

    if (value === query) {
      return probes;
    }
  }

  return null;
}

/** Count binary search probes, returning null for misses and throwing on undefined midpoints. */
function binary(query: string) {
  let left = 0;

  let right = dataset.length - 1;

  let probes = 0;

  while (left <= right) {
    const middle = Math.floor((left + right) / 2);

    const value = dataset[middle];
    if (value === undefined) {
      throw Error("Invalid search window");
    }

    probes++;

    if (value === query) {
      return probes;
    }

    if (value < query) {
      left = middle + 1;
    } else {
      right = middle - 1;
    }
  }

  return null;
}

/** Pair an index-based trial ID with the query's SHA-256 digest. */
function trial(query: string, index: number) {
  return {
    id: `row-${index}`,
    input: digest(query),
  };
}

export const queries = ["a", "d", "h", "missing"];

/** List exclusions for absent-key trials, citing their role as negative controls. */
function exclusions(repetitions: BenchmarkProfile["repetitions"]) {
  const absent = digest("missing");

  /** Match the trial's input digest against the absent key's digest. */
  function matchesAbsentKeyDigest({ input }: NonNullable<typeof repetitions>[number]) {
    return input === absent;
  }

  /** Pair the trial ID with the absent-key negative control reason. */
  function absentKeyExclusion({ id }: BenchmarkProfile["repetitions"][number]) {
    return {
      id,
      reason: "Negative control: absent key",
    };
  }

  return repetitions.filter(matchesAbsentKeyDigest).map(absentKeyExclusion);
}

/** Plan a key-probe benchmark with one warm-up, ordered trials, and absent-key exclusions. */
export function plan(rows: string[]): BenchmarkProfile {
  /** Turn declared rows into ordered benchmark trials. */
  function benchmarkTrials() {
    return rows.map(trial);
  }

  const repetitions = benchmarkTrials();

  return {
    schemaVersion: 1,
    project: "search",
    workload: digest("count key probes for successful exact lookups"),
    dataset: digest(dataset),
    environment: {
      hardware,
      // Bun reports the Node.js version it imitates as `process.version`.
      runtime: `bun ${process.versions.bun}`,
      concurrency: 1,
    },
    metric: {
      name: "key probes",
      unit: "probes",
      scale: "ratio",
    },
    warmup: [trial("g", -1)],
    repetitions,
    exclusions: exclusions(repetitions),
  };
}

export const profile = {
  schemaVersion: 1,
  benchmark: plan(queries),
  baseline: {
    runId: "scan",
    build: digest(linear.toString()),
  },
  candidate: {
    runId: "bisect",
    build: digest(binary.toString()),
  },
  method: "paired-median",
  better: "lower",
  minimumGain: 1,
};

/** A missing key yields no usable measurement. */
function missingKey(): {
  /** Exclude this trial from measured results. */
  readonly _tag: "failed";
  /** The search did not return the requested key. */
  readonly reason: "Not found";
  /** A miss has no usable probe count. */
  readonly value?: never;
} {
  return {
    _tag: "failed",
    reason: "Not found",
  } as const;
}

/** Record the number of probes required to find this key. */
function probeCount(value: number): {
  /** Mark the trial as a successful measurement. */
  readonly _tag: "measured";
  /** Count the probes taken to find the key. */
  readonly value: number;
  /** A measured trial has no failure reason. */
  readonly reason?: never;
} {
  return {
    _tag: "measured",
    value,
  } as const;
}

/** Record probe counts for successful searches and mark missing keys as failures. */
function measure(search: typeof linear, query: string, index: number) {
  const value = search(query);

  const outcome = value === null ? missingKey() : probeCount(value);

  return {
    ...trial(query, index),
    outcome,
  };
}

/** Initialize the selected build's run with one measured warm-up and no repetitions. */
function start(
  side:
    /** Select the linear scan build as the comparison baseline. */
    | "baseline"
    /** Select the binary search build as the comparison candidate. */
    | "candidate",
  rows: string[],
  search: typeof linear,
) {
  const repetitions: ReturnType<typeof measure>[] = [];

  return {
    profile: plan(rows),
    variant: profile[side],
    warmup: [measure(search, "g", -1)],
    repetitions,
  };
}

/** Warm both builds and interleave key probes on one sorted dataset. */
export function searches(rows = queries, other = rows) {
  const baseline = start("baseline", rows, linear);

  const candidate = start("candidate", other, binary);

  const length = Math.max(rows.length, other.length);

  for (let index = 0; index < length; index++) {
    const left = rows[index];
    const right = other[index];

    if (left !== undefined) {
      baseline.repetitions.push(measure(linear, left, index));
    }

    if (right !== undefined) {
      candidate.repetitions.push(measure(binary, right, index));
    }
  }

  return {
    baseline,
    candidate,
  };
}

/** Collect the supplied benchmark artifact with the lab as its owner. */
export function collect(artifact: unknown) {
  return benchmark({
    ownerId: "lab",
    artifact,
  });
}

/** Recompute the lab's artifact reference after a JSON round trip. */
function readBack(result: ReturnType<typeof collect>["result"]) {
  const stored = JSON.parse(JSON.stringify(result.artifact));

  return {
    ownerId: "lab",
    digest: digest(stored),
  };
}

/** Recompute the store references from the in-memory captures for this example. */
export function pair({ baseline, candidate } = searches()) {
  const left = collect(baseline).result;
  const right = collect(candidate).result;

  return {
    profile,
    baseline: left,
    candidate: right,
    verified: [readBack(left), readBack(right)],
  };
}
