import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { benchmark, type BenchmarkProfile } from "./benchmark.ts";

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const dataset = ["a", "b", "c", "d", "e", "f", "g", "h"];
const hardware = `${process.arch} ${cpus()[0]?.model ?? "unknown CPU"}`;

function linear(query: string) {
  let probes = 0;

  for (const value of dataset) {
    probes++;
    if (value === query) return probes;
  }

  return null;
}

function binary(query: string) {
  let left = 0;
  let right = dataset.length - 1;
  let probes = 0;

  while (left <= right) {
    const middle = Math.floor((left + right) / 2);
    const value = dataset[middle];
    if (value === undefined) throw Error("Invalid search window");

    probes++;
    if (value === query) return probes;

    if (value < query) left = middle + 1;
    else right = middle - 1;
  }

  return null;
}

function trial(query: string, index: number) {
  return { id: `row-${index}`, input: digest(query) };
}

export const queries = ["a", "d", "h", "missing"];

function exclusions(repetitions: BenchmarkProfile["repetitions"]) {
  const absent = digest("missing");

  return repetitions
    .filter(({ input }) => input === absent)
    .map(({ id }) => ({ id, reason: "Negative control: absent key" }));
}

export function plan(rows: string[]): BenchmarkProfile {
  const repetitions = rows.map(trial);

  return {
    schemaVersion: 1,
    project: "search",
    workload: digest("count key probes for successful exact lookups"),
    dataset: digest(dataset),
    environment: { hardware, runtime: process.version, concurrency: 1 },
    metric: { name: "key probes", unit: "probes", scale: "ratio" },
    warmup: [trial("g", -1)],
    repetitions,
    exclusions: exclusions(repetitions),
  };
}

export const profile = {
  schemaVersion: 1,
  benchmark: plan(queries),
  baseline: { runId: "scan", build: digest(linear.toString()) },
  candidate: { runId: "bisect", build: digest(binary.toString()) },
  method: "paired-median",
  better: "lower",
  minimumGain: 1,
};

function measure(search: typeof linear, query: string, index: number) {
  const value = search(query);
  const outcome =
    value === null
      ? ({ _tag: "failed", reason: "Not found" } as const)
      : ({ _tag: "measured", value } as const);

  return { ...trial(query, index), outcome };
}

function start(side: "baseline" | "candidate", rows: string[], search: typeof linear) {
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

    if (left !== undefined) baseline.repetitions.push(measure(linear, left, index));
    if (right !== undefined) candidate.repetitions.push(measure(binary, right, index));
  }

  return { baseline, candidate };
}

export function collect(artifact: unknown) {
  return benchmark({ ownerId: "lab", artifact });
}

function readBack(result: ReturnType<typeof collect>["result"]) {
  const stored = JSON.parse(JSON.stringify(result.artifact));

  return { ownerId: "lab", digest: digest(stored) };
}

/** Recompute the store references from the in-memory captures for this example. */
export function pair({ baseline, candidate } = searches()) {
  const left = collect(baseline).result;
  const right = collect(candidate).result;

  return { profile, baseline: left, candidate: right, verified: [readBack(left), readBack(right)] };
}
