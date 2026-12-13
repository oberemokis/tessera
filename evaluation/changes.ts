import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Result, Schema as S } from "effect";
import { validatedCatalog } from "../memory/specifications.ts";
import { evaluate } from "./evidence.ts";
import { applyPatch } from "./patch.ts";

const text = S.NonEmptyString;
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));
const link = S.Struct({
  requirement: text,
  criterion: text,
  decision: text,
  symbol: text,
  test: text,
  command: S.NonEmptyArray(S.String),
  tool: text,
  trials: S.NonEmptyArray(text).check(S.isUnique()),
});
const planSchema = S.Struct({
  project: text,
  revision: text,
  inputs: digest,
  links: S.NonEmptyArray(link),
});
const strict = { onExcessProperty: "error" } as const;
const decodePlan = S.decodeUnknownSync(planSchema, strict);
const decodeEdits = S.decodeUnknownSync(
  S.NonEmptyArray(S.Struct({ id: text, expected: digest, patch: S.Array(S.Json) })),
  strict,
);
type Files = ReadonlyMap<string, string>;
type Plan = typeof planSchema.Type;
type Proof = {
  observedAt: ReturnType<typeof propose>["candidate"];
  approval: ReturnType<typeof propose>["candidate"] | null;
  exports: readonly string[];
  tests: readonly string[];
  records: readonly unknown[];
  verified: readonly unknown[];
};

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function graph(files: Files) {
  const catalog = validatedCatalog(files);
  if (Result.isFailure(catalog)) throw Error("Graph: " + catalog.failure.reason);

  return catalog.success;
}

function applyBatch(files: Files, input: unknown) {
  const before = graph(files);
  const next = new Map(files);
  const edited = new Set<string>();

  for (const { id, expected, patch } of decodeEdits(input)) {
    const entry = before.get(id);
    if (!entry || edited.has(id)) throw Error("Invalid edit target");

    const original = files.get(entry.path);
    if (original === undefined || hash(original) !== expected) throw Error("Stale patch");

    const value = applyPatch(JSON.parse(original), patch);
    next.set(entry.path, JSON.stringify(value, null, 2) + "\n");
    edited.add(id);
  }

  return next;
}

function identity(files: Files) {
  return [...files.keys()].sort().map((path) => [path, files.get(path)]);
}

function prepare(files: Files, edits: unknown, policy: unknown) {
  const plan = decodePlan(policy);
  const next = applyBatch(files, edits);
  const catalog = graph(next);
  const inputs = hash(JSON.stringify([plan, identity(files), identity(next)]));
  const candidate = Object.freeze({ project: plan.project, revision: plan.revision, inputs });

  return { candidate, next, catalog, plan };
}

/** Review a detached proposal. Its identity covers all captured bytes and the trusted check plan. */
export function propose(files: Files, edits: unknown, policy: unknown) {
  const { candidate, next } = prepare(files, edits, policy);

  return { candidate, preview: next };
}

type Prepared = ReturnType<typeof prepare>;

function traceDrift({ catalog, plan, candidate }: Prepared, proof: Proof) {
  const drift: string[] = [];
  const mapped = new Set<string>();

  if (!isDeepStrictEqual(proof.observedAt, candidate)) drift.push("Inventory");

  for (const { requirement, criterion, decision, symbol, test } of plan.links) {
    const req = catalog.get(requirement)?.value;
    const adr = catalog.get(decision)?.value;
    if (
      req?.kind !== "requirement" ||
      req.status !== "accepted" ||
      !req.acceptanceCriteria?.some((c) => c.id === criterion)
    )
      drift.push("Requirement:" + requirement);
    else mapped.add(criterion);

    if (adr?.kind !== "decision" || adr.status !== "accepted") drift.push("Decision:" + decision);
    if (!proof.exports.includes(symbol)) drift.push("Export:" + symbol);
    if (!proof.tests.includes(test)) drift.push("Test:" + test);
  }

  for (const { value } of catalog.values()) {
    if (value.kind !== "requirement" || value.status !== "accepted") continue;
    if (!value.acceptanceCriteria?.length) drift.push("NoCriteria:" + value.id);
    for (const { id } of value.acceptanceCriteria ?? []) {
      if (!mapped.has(id)) drift.push("Unmapped:" + id);
    }
  }

  return drift;
}

function checks(plan: Plan) {
  return plan.links.map(({ criterion, tool, trials }) => ({
    id: criterion,
    tool,
    trials,
    metric: null,
  }));
}

function evidenceDrift(plan: Plan, evaluation: ReturnType<typeof evaluate>) {
  const commands = new Map(
    evaluation.records.map((record) => [record.observation, record.command]),
  );
  const drift: string[] = [];

  for (const verdict of evaluation.verdicts) {
    const link = plan.links.find((item) => item.criterion === verdict.criterion);
    if (verdict.status !== "passed") drift.push("Evidence:" + verdict.criterion);

    if (verdict.samples.some((id) => !isDeepStrictEqual(commands.get(id), link?.command)))
      drift.push("Command:" + verdict.criterion);
  }

  return drift;
}

/** Rebuild under the writer lock. Only a complete approved replacement can leave this gate. */
export function publish(files: Files, edits: unknown, policy: unknown, proof: Proof) {
  const prepared = prepare(files, edits, policy);
  const { candidate, plan, next } = prepared;
  const drift = traceDrift(prepared, proof);
  const evaluation = evaluate({
    candidate,
    criteria: checks(plan),
    records: proof.records,
    verified: proof.verified,
  });
  const trace = plan.links.map((link, index) => ({
    ...link,
    ...evaluation.verdicts[index],
    candidate,
  }));

  if (!isDeepStrictEqual(proof.approval, candidate)) drift.push("Approval");
  drift.push(...evidenceDrift(plan, evaluation));

  if (drift.length) return { published: false as const, trace, drift };

  return { published: true as const, trace, drift, files: next };
}
