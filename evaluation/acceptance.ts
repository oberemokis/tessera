import { Data, Result, Schema as S } from "effect";

/** Supply text with at least one character that is not white space. */
export const text = S.String.check(S.isPattern(/\S/u));

/** Supply a SHA-256 digest in lowercase hex. */
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** Supply a Git revision of 40 or 64 lowercase hex digits. */
const revision = S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));

/** Prove a claim with test cases that ran at the checked revision. */
const caseProof = S.Struct({
  /** Select test cases. */
  kind: S.Literal("case"),

  /** Name the test file, relative to the repository. */
  file: text,

  /** List full titles. Each one must match exactly one executed case of this file. */
  titles: S.NonEmptyArray(text).check(S.isUnique()),
});

/** Prove a claim with the record of a procedure that a person carried out. */
const recordProof = S.Struct({
  /** Select a record. */
  kind: S.Literal("record"),

  /** Name the record, relative to the repository. */
  path: text,

  /** Identify the exact bytes of the record. */
  digest,

  /** Select what the record must show, besides a run with the outcome `accepted`. */
  shows: S.Literals([
    /** The record names the version of every program. */
    "installation",
    /** The target branch names the commit of the change, and the count of requests is complete. */
    "route",
    /** The study has an accepted artifact. */
    "study",
  ]),
});

/** Admit that nothing proves the claim yet. */
const gap = S.Struct({
  /** Select a gap. */
  kind: S.Literal("gap"),

  /** Explain what is missing. */
  reason: text,
});

/** Describe one row of the matrix: a claim and its proof. */
export const Row = S.Struct({
  /** Identify the claim by its criterion and a short name, such as `AC-02/revoked-at-delivery`. */
  id: S.String.check(S.isPattern(/^AC-0[12]\/[a-z0-9]+(?:-[a-z0-9]+)*$/u)),

  /** Name the acceptance criterion that the claim belongs to. The ID must begin with it. */
  criterion: S.Literals([
    /** The complete route on a clean installation. */
    "AC-01",
    /** The injected failures. */
    "AC-02",
  ]),

  /** State what the proof shows, and nothing that it leaves open. */
  claim: text,

  /** Say whether a real model did the work. */
  run: S.Literals([
    /**
     * The model followed a script, and project, authority and reviewer were fixtures. The cases do run
     * the installed OpenCode, clients, PostgreSQL, Git and, in one row, Orca.
     */
    "controlled",
    /** A real model and its provider took part. */
    "live",
  ]),

  /** Supply the proof, or the reason for its absence. */
  proof: S.Union([
    /** Automated cases prove the claim. */
    caseProof,
    /** A recorded procedure proves the claim. */
    recordProof,
    /** Nothing proves the claim. */
    gap,
  ]),

  /** State what the proof does not show. Only a procedure must have a limit. */
  limit: S.NullOr(text),
});

/** Receive one row of the matrix. */
export type Row = typeof Row.Type;

/** Name what a row can require of its record. */
export type Claim = (typeof recordProof.Type)["shows"];

/**
 * Read the JSON text of a matrix.
 * @param text Content of the file.
 * @returns Its rows. A wrong, misspelled or unknown member throws.
 */
export const decodeMatrix = S.decodeUnknownSync(S.fromJsonString(S.Array(Row)), {
  onExcessProperty: "error",
});

/** Name the version of one program, or `null` if the program did not tell. */
const version = S.NullOr(text);

/** Describe the part of a record that the checker reads. */
export const RecordContent = S.Struct({
  /** Fix the meaning of every other member. */
  schemaVersion: S.Literal(1),

  /** Name the commit at which the procedure ran. */
  revision,

  /** State how the run ended. Only `accepted` is a success. */
  outcome: text,

  /** Name the provider and the model of every session, with a slash between them. */
  model: text,

  /** Identify the change that the reviewer received, if there was one. */
  change: S.NullOr(
    S.Struct({
      /** Name the commit on offer. */
      commit: revision,
    }),
  ),

  /** Describe the end of the route, once its project existed. */
  route: S.NullOr(
    S.Struct({
      /** Name the end, or `null` if the route failed or never began. */
      outcome: S.NullOr(text),

      /** Name the commit of the target branch after the run, if Git told it. */
      target: S.NullOr(revision),
    }),
  ),

  /** Name the digest of the accepted study. The checker judges its form. */
  study: S.NullOr(S.String),

  /** Tell whether the count of model requests covers every session to its end. */
  requestsComplete: S.Boolean,

  /** Name the version of each program that belongs to an installation. */
  versions: S.Struct({
    /** Name the version of Bun, which ran the procedure. */
    bun: version,

    /** Name the version of Node.js. */
    node: version,

    /** Name the version of Git. */
    git: version,

    /** Name the version of the database server. */
    postgres: version,

    /** Name the version of Orca. */
    orca: version,

    /** Name the version of OpenCode, which is unknown until it runs. */
    openCode: version,
  }),
});

/**
 * Read the JSON text of a record.
 * @param text Content of the file.
 * @returns What the checker needs. A wrong member or another schema version throws, and every member
 * that `RecordContent` does not name is ignored.
 */
export const decodeRecord = S.decodeUnknownSync(S.fromJsonString(RecordContent));

/**
 * Describe one record as the caller found it. The checker itself reads no file. It judges neither the
 * schema version, which the decoder fixes, nor the model.
 */
export type LiveRecord = Omit<typeof RecordContent.Type, "schemaVersion" | "model"> & {
  /** Name the record, relative to the repository. */
  readonly path: string;

  /** Supply the digest of the bytes that the caller read. */
  readonly digest: string;
};

/** Describe one case of a test report. */
export type ExecutedCase = {
  /** Name the test file, relative to the repository. */
  readonly file: string;

  /** Supply the titles of the suites and of the case, joined with one space. */
  readonly title: string;

  /** State the outcome. */
  readonly status:
    /** The case ran and succeeded. */
    | "passed"
    /** The case ran and failed. */
    | "failed"
    /** The case did not run, whatever reason the report gives. */
    | "skipped";
};

/** Require a live row. Until its record exists it may be a gap. */
export type LiveRequirement = {
  /** Name the row. */
  readonly id: string;

  /** Name what the record of the row must show. */
  readonly shows: Claim;
};

/** Require one row, either by its ID alone as a controlled row or as a live row. */
export type Requirement =
  /** The row with this ID must be controlled. */
  | string
  /** The row must also be live, and its record must show this claim. */
  | LiveRequirement;

/** Supply everything that the rows are compared with. */
export type Results = {
  /** List the rows that the matrix must contain. */
  readonly required: readonly Requirement[];

  /** List every case of the test reports. Two equal titles in one file are two entries. */
  readonly cases: readonly ExecutedCase[];

  /** List every record that was found. */
  readonly records: readonly LiveRecord[];
};

/** Name one reason why the matrix cannot be published. */
export type MatrixFinding =
  /** No row has a required ID. */
  | {
      /** Select a missing row. */
      readonly kind: "missing";

      /** Name the required ID. */
      readonly id: string;
    }
  /** Several rows have the same ID. */
  | {
      /** Select a repeated row. */
      readonly kind: "repeated";

      /** Name the ID once, however often it occurs. */
      readonly id: string;
    }
  /** The criterion of a row is not the one with which its ID begins. */
  | {
      /** Select a row under another criterion. */
      readonly kind: "criterion";

      /** Name the row. */
      readonly id: string;
    }
  /** A live row stands under an ID that requires a controlled one. */
  | {
      /** Select a row that should be controlled. */
      readonly kind: "controlled";

      /** Name the row. */
      readonly id: string;
    }
  /** A required live row is not live, or its record has to show another claim. */
  | {
      /** Select a row that does not meet its requirement. */
      readonly kind: "requirement";

      /** Name the row. */
      readonly id: string;

      /** Name what the record of the row must show. */
      readonly shows: Claim;
    }
  /** A title does not match exactly one case of its file. */
  | {
      /** Select an unmatched title. */
      readonly kind: "title";

      /** Name the row. */
      readonly id: string;

      /** Name the title. */
      readonly title: string;

      /** Count the matching cases: none, or more than one. */
      readonly matches: number;
    }
  /** The matching case did not pass. */
  | {
      /** Select a case without success. */
      readonly kind: "case";

      /** Name the row. */
      readonly id: string;

      /** Name the title. */
      readonly title: string;

      /** Repeat the outcome of the case. */
      readonly status: Exclude<ExecutedCase["status"], "passed">;
    }
  /** The proof does not fit the services of the row: cases are controlled, a record is live. */
  | {
      /** Select a proof of the wrong kind. */
      readonly kind: "proofKind";

      /** Name the row. */
      readonly id: string;

      /** Repeat which services the row names. */
      readonly run: Row["run"];
    }
  /** The record does not prove the claim at the checked revision. */
  | {
      /** Select an unusable record. */
      readonly kind: "record";

      /** Name the row. */
      readonly id: string;

      /** Explain why the record does not count. */
      readonly reason:
        /** No record was found at the path. */
        | "absent"
        /** The bytes differ from the digest of the row. */
        | "digest"
        /** The record names another revision. */
        | "revision"
        /** The run was not accepted, or it does not show what the row selects. */
        | "outcome";
    }
  /** A procedure does not state what it leaves open. */
  | {
      /** Select a missing limit. */
      readonly kind: "limit";

      /** Name the row. */
      readonly id: string;
    };

/** Separate the rows that no finding names. Both lists keep the order of the rows. */
export type CheckedMatrix = {
  /** Name the rows whose proof holds. */
  readonly passed: readonly string[];

  /** Name the rows without proof. None of them counts as passed. */
  readonly gaps: readonly {
    /** Name the row. */
    readonly id: string;

    /** Repeat the reason of the row. */
    readonly reason: string;
  }[];
};

/** Refuse a matrix, name every reason at once, and still tell which other rows hold. */
export class MatrixRefused extends Data.TaggedError("MatrixRefused")<
  CheckedMatrix & {
    /** List the findings in the order of the rows, after the missing IDs. */
    readonly findings: readonly MatrixFinding[];
  }
> {}

/** Explain why a record does not count. */
type RecordReason = Extract<
  MatrixFinding,
  {
    /** Select an unusable record. */
    readonly kind: "record";
  }
>["reason"];

/** Name the row that an entry is about. */
function idOf({ id }: Pick<Row, "id">) {
  return id;
}

/** Collect the rows that the entries are about, each one once. */
function idsOf(entries: readonly Pick<Row, "id">[]) {
  return new Set(entries.map(idOf));
}

/** Name the row that a requirement is about. */
function requiredId(requirement: Requirement) {
  return typeof requirement === "string" ? requirement : requirement.id;
}

/** Report one required ID without a row. */
function reportMissing(id: string): MatrixFinding {
  return {
    kind: "missing",
    id,
  };
}

/** Report every required ID that no row has. */
function findMissing(rows: readonly Row[], { required }: Results) {
  const present = idsOf(rows);

  /** Recognize an ID without a row. */
  function isMissing(id: string) {
    return !present.has(id);
  }

  return required.map(requiredId).filter(isMissing).map(reportMissing);
}

/** Report an ID of several rows. */
function reportRepetition(id: string): MatrixFinding {
  return {
    kind: "repeated",
    id,
  };
}

/** Report a repeated ID at its first row only. */
function findRepetition(rows: readonly Row[], { id }: Row, position: number) {
  /** Recognize a row with the same ID. */
  function hasSameId(other: Row) {
    return other.id === id;
  }

  const isFirst = !rows.slice(0, position).some(hasSameId);

  const isRepeated = rows.slice(position + 1).some(hasSameId);

  const isReportedHere = isFirst && isRepeated;

  return isReportedHere ? [reportRepetition(id)] : [];
}

/** Report a row under another criterion than its ID. */
function reportCriterion(id: string): MatrixFinding {
  return {
    kind: "criterion",
    id,
  };
}

/** Compare the criterion of a row with the one in its ID. */
function judgeCriterion({ id, criterion }: Row) {
  return id.startsWith(`${criterion}/`) ? [] : [reportCriterion(id)];
}

/** Report a live row in the place of a controlled one. */
function reportControlled(id: string): MatrixFinding {
  return {
    kind: "controlled",
    id,
  };
}

/** Report a row that does not meet its live requirement. */
function reportRequirement({ id, shows }: LiveRequirement): MatrixFinding {
  return {
    kind: "requirement",
    id,
    shows,
  };
}

/** Recognize a live row whose record, if it has one, must show the required claim. */
function meetsRequirement({ run, proof }: Row, { shows }: LiveRequirement) {
  const isLive = run === "live";

  const showsAnother = proof.kind === "record" && proof.shows !== shows;

  return isLive && !showsAnother;
}

/** Find the requirement of one row, if it has one. */
function findRequirement(id: string, required: readonly Requirement[]) {
  /** Recognize the requirement of this row. */
  function concernsRow(requirement: Requirement) {
    return requiredId(requirement) === id;
  }

  return required.find(concernsRow);
}

/** Compare a row with its requirement, if it has one. An ID alone requires a controlled row. */
function judgeRequirement(row: Row, { required }: Results) {
  const { id, run } = row;

  const requirement = findRequirement(id, required);

  if (requirement === undefined) {
    return [];
  }

  if (typeof requirement === "string") {
    return run === "controlled" ? [] : [reportControlled(id)];
  }

  return meetsRequirement(row, requirement) ? [] : [reportRequirement(requirement)];
}

/** Report a title that does not select exactly one case. */
function reportTitle(id: string, title: string, matches: number): MatrixFinding {
  return {
    kind: "title",
    id,
    title,
    matches,
  };
}

/** Report the one case of a title that did not pass. */
function reportCase(
  id: string,
  title: string,
  status: Exclude<ExecutedCase["status"], "passed">,
): MatrixFinding {
  return {
    kind: "case",
    id,
    title,
    status,
  };
}

/** List the cases of one file with this title. */
function findCases(file: string, title: string, cases: readonly ExecutedCase[]) {
  /** Recognize a case of this file with this title. */
  function isNamed(executed: ExecutedCase) {
    return executed.file === file && executed.title === title;
  }

  return cases.filter(isNamed);
}

/** Require exactly one case with this title in the file, and its success. */
function judgeTitle(id: string, file: string, title: string, cases: readonly ExecutedCase[]) {
  const [executed, ...others] = findCases(file, title, cases);

  if (!executed) {
    return [reportTitle(id, title, 0)];
  }

  if (others.length > 0) {
    return [reportTitle(id, title, others.length + 1)];
  }

  const { status } = executed;

  return status === "passed" ? [] : [reportCase(id, title, status)];
}

/** Judge every title of a row with test cases. */
function judgeCases(
  id: string,
  { file, titles }: typeof caseProof.Type,
  cases: readonly ExecutedCase[],
) {
  /** Judge one title of this row. */
  function judgeNamed(title: string) {
    return judgeTitle(id, file, title, cases);
  }

  return titles.flatMap(judgeNamed);
}

/** Recognize a proof that fits the services of its row. */
function fitsRun({ run, proof }: Row) {
  switch (proof.kind) {
    case "case":
      return run === "controlled";
    case "record":
      return run === "live";
    case "gap":
      return true;
  }
}

/** Report a proof that does not fit the services of its row. */
function reportProofKind({ id, run }: Row): MatrixFinding {
  return {
    kind: "proofKind",
    id,
    run,
  };
}

/** Report a live row with test cases, or a controlled row with a record. */
function judgeRun(row: Row) {
  return fitsRun(row) ? [] : [reportProofKind(row)];
}

/** Recognize the digest that an accepted study leaves. */
const isDigest = S.is(digest);

/** Recognize a target branch that names the commit of the change. */
function hasDelivered({ change, route }: LiveRecord) {
  const isIntegrated = route?.outcome === "Integrated";

  // Without a change there is no commit, and an unknown target must not count as equal to it.
  const isAtTarget = change !== null && route?.target === change.commit;

  return isIntegrated && isAtTarget;
}

/** Recognize a record that names the version of every program. */
function namesEveryVersion({ versions }: LiveRecord) {
  return !Object.values(versions).includes(null);
}

/** Recognize a record of an accepted run that shows what the row selects. */
function showsClaim(record: LiveRecord, shows: Claim) {
  if (record.outcome !== "accepted") {
    return false;
  }

  switch (shows) {
    case "installation":
      return namesEveryVersion(record);
    case "route":
      // An incomplete count would hide how much the model really did for the change.
      return record.requestsComplete && hasDelivered(record);
    case "study":
      return isDigest(record.study);
  }
}

/** Find the record that a proof names. */
function findRecord(proof: typeof recordProof.Type, records: readonly LiveRecord[]) {
  /** Recognize the record at the path of the proof. */
  function isNamed({ path }: LiveRecord) {
    return path === proof.path;
  }

  return records.find(isNamed);
}

/** Explain why no found record proves the claim at the checked revision, or return nothing. */
function refuseRecord(
  proof: typeof recordProof.Type,
  records: readonly LiveRecord[],
  checkedRevision: string,
): RecordReason | undefined {
  const found = findRecord(proof, records);

  if (!found) {
    return "absent";
  }

  if (found.digest !== proof.digest) {
    return "digest";
  }

  if (found.revision !== checkedRevision) {
    return "revision";
  }

  return showsClaim(found, proof.shows) ? undefined : "outcome";
}

/** Report a record that does not count. */
function reportRecord(id: string, reason: RecordReason): MatrixFinding {
  return {
    kind: "record",
    id,
    reason,
  };
}

/** Report a procedure without a limit. */
function reportLimit(id: string): MatrixFinding {
  return {
    kind: "limit",
    id,
  };
}

/** Judge the record of a procedure, and require that its row states a limit. */
function judgeRecord(
  { id, limit }: Row,
  proof: typeof recordProof.Type,
  records: readonly LiveRecord[],
  checkedRevision: string,
) {
  const reason = refuseRecord(proof, records, checkedRevision);

  return [
    ...(reason ? [reportRecord(id, reason)] : []),
    ...(limit === null ? [reportLimit(id)] : []),
  ];
}

/** Report everything that keeps the proof of one row from holding. A gap claims no proof. */
function judgeProof(row: Row, { cases, records }: Results, checkedRevision: string) {
  const { id, proof } = row;

  switch (proof.kind) {
    case "case":
      return judgeCases(id, proof, cases);
    case "record":
      return judgeRecord(row, proof, records, checkedRevision);
    case "gap":
      return [];
  }
}

/** Separate the rows with a proof from the gaps. Call it only for rows without a finding. */
function summarize(rows: readonly Row[]): CheckedMatrix {
  const passed: string[] = [];

  const gaps: CheckedMatrix["gaps"][number][] = [];

  for (const { id, proof } of rows) {
    if (proof.kind === "gap") {
      gaps.push({
        id,
        reason: proof.reason,
      });
    } else {
      passed.push(id);
    }
  }

  return {
    passed,
    gaps,
  };
}

/** Judge every row in the order of the matrix. */
function judgeRows(rows: readonly Row[], results: Results, checkedRevision: string) {
  /** Judge the row itself first, then what is required of it and then its proof. */
  function judgeRow(row: Row, position: number): MatrixFinding[] {
    return [
      ...findRepetition(rows, row, position),
      ...judgeCriterion(row),
      ...judgeRequirement(row, results),
      ...judgeRun(row),
      ...judgeProof(row, results, checkedRevision),
    ];
  }

  return rows.flatMap(judgeRow);
}

/** Summarize the rows that no finding names. */
function summarizeFaultless(rows: readonly Row[], findings: readonly MatrixFinding[]) {
  const refused = idsOf(findings);

  /** Recognize a row without a finding. */
  function isFaultless({ id }: Row) {
    return !refused.has(id);
  }

  return summarize(rows.filter(isFaultless));
}

/**
 * Compare the matrix with the executed cases and the found records. The function reads nothing.
 * @param rows Rows of the matrix.
 * @param results Required rows, executed cases and found records.
 * @param checkedRevision Revision that every record must name.
 * @returns The passed rows and the gaps. With findings they come inside the refusal, which then names
 * only the rows that no finding is about.
 */
export function checkMatrix(
  rows: readonly Row[],
  results: Results,
  checkedRevision: string,
): Result.Result<CheckedMatrix, MatrixRefused> {
  const findings = [...findMissing(rows, results), ...judgeRows(rows, results, checkedRevision)];

  const checked = summarizeFaultless(rows, findings);

  if (findings.length === 0) {
    return Result.succeed(checked);
  }

  return Result.fail(
    new MatrixRefused({
      ...checked,
      findings,
    }),
  );
}
