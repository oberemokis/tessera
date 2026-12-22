import { jsonDigest, sha256 } from "../digest.ts";
import { isDeepStrictEqual } from "node:util";
import { Result, Schema as S } from "effect";
import { validatedCatalog } from "../memory/specifications.ts";
import { evaluate } from "./evidence.ts";
import { applyPatch } from "./patch.ts";

/** Supply a string containing at least one character. */
const text = S.NonEmptyString;

/** Supply exactly 64 lowercase hexadecimal digits for the digest. */
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** Link a requirement, criterion, and decision to an export, test, command, tool, and trials. */
const link = S.Struct({
  /** Supply a nonempty identifier for the linked requirement. */
  requirement: text,

  /** Supply a nonempty identifier for the requirement's acceptance criterion. */
  criterion: text,

  /** Supply a nonempty identifier for the linked decision. */
  decision: text,

  /** Supply a nonempty name for the expected exported symbol. */
  symbol: text,

  /** Supply a nonempty name for the linked test. */
  test: text,

  /** Supply the command as a nonempty list of strings. */
  command: S.NonEmptyArray(S.String),

  /** Supply a nonempty name for the planned verification tool. */
  tool: text,

  /** Supply one or more distinct, nonempty trial identifiers. */
  trials: S.NonEmptyArray(text).check(S.isUnique()),
});

/** Supply a project, revision, input digest, and at least one verification link. */
const planSchema = S.Struct({
  /** Supply a nonempty identifier for the project under review. */
  project: text,

  /** Supply a nonempty identifier for the proposed revision. */
  revision: text,

  /** Supply the plan's input digest as 64 lowercase hexadecimal digits. */
  inputs: digest,

  /** Supply at least one link connecting a requirement to its verification steps. */
  links: S.NonEmptyArray(link),
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Reject malformed or extended change plans before checking provenance. */
const decodePlan = S.decodeUnknownSync(planSchema, strict);

/** Require at least one identified edit with a digest and a JSON patch. */
const decodeEdits = S.decodeUnknownSync(
  S.NonEmptyArray(
    S.Struct({
      /** Supply the nonempty identifier of the catalog entry to edit. */
      id: text,
      /** Supply the original file's expected SHA-256 digest in lowercase hexadecimal. */
      expected: digest,
      /** Supply a possibly empty list of JSON values for the patch. */
      patch: S.Array(S.Json),
    }),
  ),
  strict,
);

/** Supply a read-only mapping from file paths to text contents. */
type Files = ReadonlyMap<string, string>;

/** Receive the decoded project, revision, input digest, and verification links. */
type Plan = typeof planSchema.Type;

/** Supply the observed candidate, approval details, exports, tests, records, and verified report references. */
type Proof = {
  /** Identify the candidate whose exports and tests the inventory describes. */
  observedAt: ReturnType<typeof propose>["candidate"];

  /** Supply the approved candidate's identity or indicate that approval is absent. */
  approval:
    /** Identify the candidate that received publication approval. */
    | ReturnType<typeof propose>["candidate"]
    /** Indicate that the proof contains no publication approval. */
    | null;

  /** Supply a read-only list of observed exported symbol names. */
  exports: readonly string[];

  /** Supply a read-only list of observed test names. */
  tests: readonly string[];

  /** Supply a read-only list of observation records for evaluation. */
  records: readonly unknown[];

  /** Supply a read-only list of verified report references. */
  verified: readonly unknown[];
};

/** Return the validated catalog or throw an error explaining why validation failed. */
function graph(files: Files) {
  const catalog = validatedCatalog(files);
  if (Result.isFailure(catalog)) {
    throw Error("Graph: " + catalog.failure.reason);
  }

  return catalog.success;
}

/** Resolve each target once against the original catalog, even after earlier patches. */
function editTarget(catalog: ReturnType<typeof graph>, edited: ReadonlySet<string>, id: string) {
  const entry = catalog.get(id);
  if (!entry) {
    throw Error("Invalid edit target");
  }

  if (edited.has(id)) {
    throw Error("Invalid edit target");
  }

  return entry;
}

/** Check the original bytes before parsing the document or applying any patch. */
function originalDocument(files: Files, path: string, expected: string) {
  const original = files.get(path);
  if (original === undefined) {
    throw Error("Stale patch");
  }

  if (sha256(original) !== expected) {
    throw Error("Stale patch");
  }

  return original;
}

/** Patch a copy of the files, rejecting unknown, repeated, or stale targets. */
function applyBatch(files: Files, input: unknown) {
  const before = graph(files);

  const next = new Map(files);

  const edited = new Set<string>();

  for (const { id, expected, patch } of decodeEdits(input)) {
    const entry = editTarget(before, edited, id);

    const original = originalDocument(files, entry.path, expected);

    const value = applyPatch(JSON.parse(original), patch);

    next.set(entry.path, JSON.stringify(value, null, 2) + "\n");

    edited.add(id);
  }

  return next;
}

/**
 * Give identical inventories a stable representation regardless of insertion order.
 * @param files File contents indexed by the project path.
 * @returns Path and content pairs in ascending path order.
 */
function identity(files: Files) {
  /** Pair the file path with its text contents. */
  function pathContentPair(path: string) {
    return [path, files.get(path)];
  }

  return [...files.keys()].sort().map(pathContentPair);
}

/** Validate edits and derive the candidate digest from the plan and both file snapshots. */
function prepare(files: Files, edits: unknown, policy: unknown) {
  const plan = decodePlan(policy);

  const next = applyBatch(files, edits);

  const catalog = graph(next);

  const inputs = jsonDigest([plan, identity(files), identity(next)]);

  const candidate = Object.freeze({
    project: plan.project,
    revision: plan.revision,
    inputs,
  });

  return {
    candidate,
    next,
    catalog,
    plan,
  };
}

/** Review a detached proposal. Its identity covers all captured bytes and the trusted check plan. */
export function propose(files: Files, edits: unknown, policy: unknown) {
  const { candidate, next } = prepare(files, edits, policy);

  return {
    candidate,
    preview: next,
  };
}

/** Receive the frozen candidate identity, edited files, validated catalog, and decoded plan. */
type Prepared = ReturnType<typeof prepare>;

/** Report inventory mismatches, invalid links, missing exports or tests, and gaps in criterion coverage. */
function traceDrift({ catalog, plan, candidate }: Prepared, proof: Proof) {
  const drift: string[] = [];

  const mapped = new Set<string>();

  if (!isDeepStrictEqual(proof.observedAt, candidate)) {
    drift.push("Inventory");
  }

  /** Check a single trace link and credit only criteria of accepted requirements. */
  function checkLink({ requirement, criterion, decision, symbol, test }: Plan["links"][number]) {
    const req = catalog.get(requirement)?.value;

    const adr = catalog.get(decision)?.value;

    /** Return whether this acceptance criterion's identifier matches the linked criterion identifier. */
    function matchesLinkedCriterion(
      c: NonNullable<NonNullable<typeof req>["acceptanceCriteria"]>[number],
    ) {
      return c.id === criterion;
    }

    /** The link identifies no accepted requirement containing the specified criterion. */
    function lacksAcceptedRequirementWithCriterion() {
      return (
        req?.kind !== "requirement" ||
        req.status !== "accepted" ||
        !req.acceptanceCriteria?.some(matchesLinkedCriterion)
      );
    }

    if (lacksAcceptedRequirementWithCriterion()) {
      drift.push("Requirement:" + requirement);
    } else {
      mapped.add(criterion);
    }

    /** The link identifies no accepted decision in the catalog. */
    function lacksAcceptedDecision() {
      return adr?.kind !== "decision" || adr.status !== "accepted";
    }

    if (lacksAcceptedDecision()) {
      drift.push("Decision:" + decision);
    }

    if (!proof.exports.includes(symbol)) {
      drift.push("Export:" + symbol);
    }

    if (!proof.tests.includes(test)) {
      drift.push("Test:" + test);
    }
  }

  /** Report missing criteria and unmapped requirements even when no link mentions them. */
  function checkCoverage() {
    for (const { value } of catalog.values()) {
      /** The entry is not a requirement or lacks accepted status. */
      function isNotAcceptedRequirement() {
        return value.kind !== "requirement" || value.status !== "accepted";
      }

      if (isNotAcceptedRequirement()) {
        continue;
      }

      if (!value.acceptanceCriteria?.length) {
        drift.push("NoCriteria:" + value.id);
      }

      for (const { id } of value.acceptanceCriteria ?? []) {
        if (!mapped.has(id)) {
          drift.push("Unmapped:" + id);
        }
      }
    }
  }

  for (const link of plan.links) {
    checkLink(link);
  }

  checkCoverage();

  return drift;
}

/** Convert each plan link into an evaluation criterion without a metric. */
function checks(plan: Plan) {
  /** Return the criterion identifier, tool, and trials with no metric. */
  function buildTrialCriterion({
    criterion,
    tool,
    trials,
  }: NonNullable<typeof plan.links>[number]) {
    return {
      id: criterion,
      tool,
      trials,
      metric: null,
    };
  }

  return plan.links.map(buildTrialCriterion);
}

/** Report each criterion with a nonpassing verdict or a mismatched sample command. */
function evidenceDrift(plan: Plan, evaluation: ReturnType<typeof evaluate>) {
  /** Pair the observation identifier with its recorded command. */
  function observationCommandPair(record: NonNullable<typeof evaluation.records>[number]) {
    return [record.observation, record.command] as const;
  }

  /** Pair every observed command with its recorded observation. */
  function observationCommands() {
    return evaluation.records.map(observationCommandPair);
  }

  const commands = new Map(observationCommands());

  const drift: string[] = [];

  for (const verdict of evaluation.verdicts) {
    /** Return whether this link and the verdict share a criterion identifier. */
    function matchesVerdictCriterion(item: NonNullable<typeof plan.links>[number]) {
      return item.criterion === verdict.criterion;
    }

    /** Find the first plan link matching the verdict's criterion identifier. */
    function findVerdictLink() {
      return plan.links.find(matchesVerdictCriterion);
    }

    const link = findVerdictLink();

    if (verdict.status !== "passed") {
      drift.push("Evidence:" + verdict.criterion);
    }

    /** Return whether the sample's recorded command differs from the planned command. */
    function hasCommandMismatch(id: string) {
      return !isDeepStrictEqual(commands.get(id), link?.command);
    }

    /** Detect disagreement between a sample and its recorded command. */
    function hasMismatchedCommand() {
      return verdict.samples.some(hasCommandMismatch);
    }

    if (hasMismatchedCommand()) {
      drift.push("Command:" + verdict.criterion);
    }
  }

  return drift;
}

/** Keep the trace and rejection reasons without exposing any candidate files. */
function withheldPublication<Trace>(
  trace: Trace,
  drift: string[],
): {
  /** Reject this candidate. */
  published: false;
  /** Retain the evaluated proof links. */
  trace: Trace;
  /** Identify discrepancies with the plan. */
  drift: string[];
  /** Never expose unpublished file contents. */
  files?: never;
} {
  return {
    published: false as const,
    trace,
    drift,
  };
}

/** Release the prepared files only alongside the trace that passed all checks. */
function approvedPublication<Trace>(
  trace: Trace,
  drift: string[],
  files: ReturnType<typeof prepare>["next"],
) {
  return {
    published: true as const,
    trace,
    drift,
    files,
  };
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

  /** Merge this link with the verdict at its position and the candidate. */
  function buildTraceEntry(link: NonNullable<typeof plan.links>[number], index: number) {
    return {
      ...link,
      ...evaluation.verdicts[index],
      candidate,
    };
  }

  /** Combine plan links with corresponding verdicts and the candidate in plan order. */
  function buildPublicationTrace() {
    return plan.links.map(buildTraceEntry);
  }

  const trace = buildPublicationTrace();

  if (!isDeepStrictEqual(proof.approval, candidate)) {
    drift.push("Approval");
  }

  drift.push(...evidenceDrift(plan, evaluation));

  if (drift.length) {
    return withheldPublication(trace, drift);
  }

  return approvedPublication(trace, drift, next);
}
