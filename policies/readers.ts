import type { Visibility } from "../core/readers.ts";

/**
 * Compare the approved readers of a repository with the present ones. Fewer readers than approved
 * are refused too, because the approval names one exact group.
 * @param approved Readers that the approval names.
 * @param present Readers that the host reports now.
 * @returns The reason against a text for other readers, or nothing for the approved group.
 */
export function audienceRefusal(
  approved: Visibility,
  present: Visibility,
):
  /** The repository has other readers than the approved ones. */
  | "audience"
  /** The approved group reads the repository. */
  | undefined {
  return present === approved ? undefined : "audience";
}
