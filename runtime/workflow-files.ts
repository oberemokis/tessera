import { Effect, Result } from "effect";
import type {
  Candidate,
  ChangeReader,
  RunPart,
  Section,
  WorkflowBlob,
  WorkflowFile,
} from "./change-inspection.ts";
import {
  failedExtent,
  joinSections,
  recordFailure,
  replaceItems,
  unanswered,
  whole,
} from "./coverage.ts";
import type { VerifiedRead } from "./repository-host.ts";

/** Name the directory whose files the host runs. A run of another path has no file to compare. */
const workflowDirectory = ".github/workflows/";

/** Read the path of the workflow file of a run. */
function workflowPathOf({ workflowPath }: RunPart) {
  return workflowPath;
}

/** Detect a path below the directory of the workflow files. */
function isWorkflowPath(path: string) {
  return path.startsWith(workflowDirectory);
}

/** List the workflow files of the runs, each one once. */
function listWorkflowPaths(runs: readonly RunPart[]): readonly string[] {
  const paths = runs.map(workflowPathOf).filter(isWorkflowPath);

  return [...new Set(paths)];
}

/** List the commits whose workflow file could have run, each one once and the merge last. */
function listCommits({ head, mergeSha }: Candidate, targetTip: string): ReadonlySet<string> {
  return new Set(mergeSha === null ? [head, targetTip] : [head, targetTip, mergeSha]);
}

/** Look up the content of each file of a directory by its path. */
function indexBlobs(files: readonly WorkflowBlob[]): ReadonlyMap<string, string> {
  const index = new Map<string, string>();

  for (const { path, blob } of files) {
    index.set(path, blob);
  }

  return index;
}

/** Record every asked path at one commit. A path that the directory lacks has no content. */
function filesAt(
  commit: string,
  paths: readonly string[],
  files: readonly WorkflowBlob[],
): readonly WorkflowFile[] {
  const blobs = indexBlobs(files);

  /** Record one path. */
  function toFile(path: string): WorkflowFile {
    return {
      path,
      commit,
      blob: blobs.get(path) ?? null,
    };
  }

  return paths.map(toFile);
}

/** Read the directory at one commit. A failed read records no file, because none is known. */
const readCommit = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  commit: string,
  paths: readonly string[],
) {
  const answer = yield* recordFailure(reader.workflowFiles(source, commit));

  if (Result.isFailure(answer)) {
    return replaceItems<WorkflowFile>(failedExtent(answer.failure), []);
  }

  return replaceItems(whole, filesAt(commit, paths, answer.success));
});

/**
 * Read the workflow files of the runs at the head, at the target tip and at the prepared merge, so
 * that a later comparison can show whether the change altered the file that ran. Each commit costs
 * one request, whatever the number of files is. Without a run of a workflow file nothing is read.
 * @param source Verified target with its API.
 * @param reader Translation of the provider that serves the target.
 * @param candidate Commits to read. The merge is left out when it is unknown.
 * @param runs Runs of the candidate. A list that lacks a run can lack a workflow file too.
 * @returns One entry for each path and each commit that was read, with the joined coverage.
 */
export const readWorkflowFiles = Effect.fn(function* (
  source: VerifiedRead,
  reader: ChangeReader,
  candidate: Candidate,
  runs: Section<RunPart>,
) {
  const { targetTip } = candidate;

  // Without the tip nothing could be compared, and a complete part would claim the opposite.
  if (targetTip === null) {
    return replaceItems<WorkflowFile>(unanswered, []);
  }

  const paths = listWorkflowPaths(runs.items);

  const sections: Section<WorkflowFile>[] = [replaceItems(runs, [])];

  if (paths.length === 0) {
    return joinSections(sections);
  }

  for (const commit of listCommits(candidate, targetTip)) {
    sections.push(yield* readCommit(source, reader, commit, paths));
  }

  return joinSections(sections);
});
