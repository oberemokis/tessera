import type { Candidate, ChangeInspection, WorkflowFile } from "../runtime/change-inspection.ts";

/** State whether one workflow file is the same at every commit of the candidate. */
export type WorkflowComparison =
  /** Every known commit of the candidate contains the same file. */
  | "equal"
  /** Two commits contain different files, or only one of them contains the file. */
  | "different"
  /** Something was not read, or no commit contains the file. A difference could be hidden. */
  | "unproven";

/** Read the content of a workflow file. */
function blobOf({ blob }: WorkflowFile) {
  return blob;
}

/** Read the commit of a workflow file. */
function commitOf({ commit }: WorkflowFile) {
  return commit;
}

/** Detect an entry for every known commit whose workflow file could have run. */
function hasEveryCommit(files: readonly WorkflowFile[], candidate: Candidate) {
  const { head, targetTip, mergeSha } = candidate;

  const read = new Set(files.map(commitOf));

  /** Detect a commit that the candidate does not name or whose file was read. */
  function isSettled(commit: string | null) {
    return commit === null || read.has(commit);
  }

  return [head, targetTip, mergeSha].every(isSettled);
}

/**
 * Compare one workflow file between the head, the target tip and the prepared merge, by the
 * identifier of its content. A difference counts even in an incomplete record. Equality needs a
 * complete record, a known target tip and the file at every known commit.
 */
export function compareWorkflowFile(
  { candidate, workflows }: ChangeInspection,
  path: string,
): WorkflowComparison {
  if (!workflows) {
    return "unproven";
  }

  /** Detect an entry of the compared file. */
  function isOfPath(file: WorkflowFile) {
    return file.path === path;
  }

  const files = workflows.items.filter(isOfPath);

  const blobs = new Set(files.map(blobOf));

  if (blobs.size > 1) {
    return "different";
  }

  const isWhole = workflows.coverage === "complete" && hasEveryCommit(files, candidate);

  const isEqual = isWhole && candidate.targetTip !== null && !blobs.has(null);

  return isEqual ? "equal" : "unproven";
}
