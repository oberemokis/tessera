import { Schema as S } from "effect";
import type {
  ChangedFile,
  ChangeInspection,
  Citation,
  PipelineJob,
  Section,
} from "../runtime/change-inspection.ts";

/** Supply text containing at least one character other than whitespace. */
export const text = S.String.check(S.isPattern(/\S/u));

/** Receive any item that names its source. */
export type Cited = {
  /** Receive the source of the item. */
  readonly citation: Citation;
};

/**
 * Detect a part whose items were all read.
 * @param section Part of an inspection, of which only the coverage counts.
 * @returns Whether a missing item permits a conclusion.
 */
export function isComplete({ coverage }: Section<unknown>) {
  return coverage === "complete";
}

/** Detect a file that is now or was before at the path. */
function touchesPath({ path, previousPath }: ChangedFile, required: string) {
  return path === required || previousPath === required;
}

/**
 * List the changed files that are now or were before at a path.
 * @param inspection Inspection with the changed files. That of a revision has none.
 * @param required Exact path within the repository.
 * @returns The files in the order of the inspection, or an empty list.
 */
export function filesAt({ files }: ChangeInspection, required: string): readonly ChangedFile[] {
  if (!files) {
    return [];
  }

  /** Compare one file with the path. */
  function isAtPath(file: ChangedFile) {
    return touchesPath(file, required);
  }

  return files.items.filter(isAtPath);
}

/** Receive the progress and the end of a check or a job. */
type Work = Pick<
  PipelineJob,
  /** Receive the progress. */
  | "status"
  /** Receive the conclusion, or null before the end. */
  | "conclusion"
>;

/** Detect a conclusion that proves a problem. The others only fail to prove a success. */
function provesProblem(conclusion: Work["conclusion"]) {
  return conclusion === "failure" || conclusion === "timedOut";
}

/**
 * Classify a counted check or job.
 * @param work Progress and conclusion of the check or the job.
 * @returns The category of the problem, or nothing for a success.
 */
export function workProblem({ status, conclusion }: Work) {
  if (status !== "completed") {
    return "pending";
  }

  if (conclusion === "success") {
    return undefined;
  }

  return provesProblem(conclusion) ? "failed" : "notSucceeded";
}
