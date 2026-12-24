/**
 * Name a step that relies on a captured issue. Cancelling, pausing and rejecting are never judged
 * here, so that a run can always be stopped.
 */
export type IssueStep =
  /** Accept the issue as the task of a run. */
  | "approve"
  /** Continue a run whose issue was accepted earlier. */
  | "resume"
  /** Give the accepted issue to another worker. */
  | "handoff";

/** Count the items of the brief that nobody has settled. */
export type OpenItems = {
  /** Count the topics whose claims contradict each other. */
  readonly conflicts: number;

  /** Count the questions that the review raised. */
  readonly questions: number;

  /** Count the comment statements that the review does not cover. */
  readonly unreviewedComments: number;
};

/** Describe what is known about a captured issue directly before a step. */
export type IssueStanding = {
  /** Supply the result of the latest access check. */
  readonly access:
    /** The caller may read the target. */
    | "granted"
    /** The caller may no longer read the target. */
    | "denied"
    /** The check gave no answer. */
    | "unknown";

  /** Supply the result of comparing the captured content with the host. */
  readonly content:
    /** The host still has the captured content. */
    | "current"
    /** The host has other content. */
    | "changed"
    /** The content was not compared, or the comparison gave no answer. */
    | "unchecked";

  /** Supply the open items of the brief. */
  readonly open: OpenItems;
};

/** Receive the decision about one step. Only `allow` lets it happen. */
export type IssueVerdict =
  /** Nothing prevents the step. */
  | "allow"
  /** The caller may not read the target. */
  | "denied"
  /** The access or the content could not be checked. A later attempt can succeed. */
  | "unavailable"
  /** The issue changed after the capture and needs a new review. */
  | "changed"
  /** The brief has an open item. */
  | "unclear";

/** Detect an item of the brief that nobody has settled. */
function hasOpenItem({ conflicts, questions, unreviewedComments }: OpenItems) {
  return conflicts > 0 || questions > 0 || unreviewedComments > 0;
}

/** Judge an approval whose access is granted. An open item counts only for current content. */
function judgeApproval({ content, open }: IssueStanding): IssueVerdict {
  if (content === "changed") {
    return "changed";
  }

  if (content === "unchecked") {
    return "unavailable";
  }

  return hasOpenItem(open) ? "unclear" : "allow";
}

/**
 * Decide whether a step may rely on a captured issue. Access is judged first: `denied` stays
 * `denied`, and `unknown` is `unavailable`. Resuming and handing off need nothing else.
 * An approval also needs current content: `changed` stays `changed`, and `unchecked` is
 * `unavailable`. Any open item then makes it `unclear`.
 */
export function judgeIssueStep(step: IssueStep, standing: IssueStanding): IssueVerdict {
  if (standing.access === "denied") {
    return "denied";
  }

  if (standing.access === "unknown") {
    return "unavailable";
  }

  // The task was accepted earlier, so a later change of the issue does not stop the run.
  if (step !== "approve") {
    return "allow";
  }

  return judgeApproval(standing);
}
