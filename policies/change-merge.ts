import { Result, Schema as S } from "effect";
import type { RepositoryBinding } from "../core/repository.ts";
import type { GatePolicy, RequiredCheck } from "../evaluation/change-gate.ts";
import { coversTarget, type RouteTarget } from "./host-write.ts";

/** Name why a merge is not available. No reason contains a value of the request or the host. */
export const MergeReason = S.Literals([
  /**
   * No recorded decision names this project, repository, account, target branch and method, or the
   * decision differs from the one that the merge was planned under.
   */
  "notAdopted",
  /** The merge would go through a queue, which no decision can adopt. */
  "queue",
  /** The host would merge onto a tip of the target that nobody approved. */
  "targetUnpinned",
  /** The account can bypass a rule that the decision relies on, or nobody knows whether it can. */
  "bypass",
  /** The active rules do not enforce what the decision requires. */
  "rules",
  /** The change is closed without a merge. */
  "closed",
  /** The author still marks the change as unfinished. */
  "draft",
  /** The change does not merge without a conflict. */
  "conflict",
  /** The head lacks the present tip of the target. */
  "behind",
  /** A reviewer asked for changes, or the present head has too few approvals. */
  "review",
  /** A discussion that must be resolved is open. */
  "discussion",
  /** The required checks did not pass for the present head. */
  "checks",
  /** The head, the target, the rules or the reviews differ from what was approved. */
  "moved",
  /** The change is merged, but not by this operation. */
  "mergedElsewhere",
  /** The right to the merge ended. */
  "forbidden",
  /** The host gave no usable or no complete answer before the merge. */
  "unreachable",
  /** The host refused the merge. */
  "rejected",
  /** The approval could not be confirmed in time before the write, and nothing was sent. */
  "unconfirmed",
]);

/** Receive why a merge is not available. */
export type MergeReason = typeof MergeReason.Type;

/** Name how a change can enter its target. */
export type MergeMethod =
  /** Join the target and the head with a new commit that has both as parents. */
  | "merge"
  /** Put the whole change into one new commit. */
  | "squash"
  /** Repeat every commit of the change on top of the target. */
  | "rebase"
  /** Move the target to the head without a new commit. */
  | "fastForward"
  /** Leave the merge to a queue of the host. */
  | "queue";

/** Name one recorded decision of the owner. */
export type MergeAdoption = RouteTarget & {
  /** Name the only method that a decision can enable. */
  readonly method: "merge";

  /** Supply the short name of the only branch that may receive a change. */
  readonly targetBranch: string;

  /**
   * Supply the checks that the head needs. Tessera judges them, and the rules of the host must
   * require each of them too. A rule names no workflow, so only Tessera judges a declared one.
   */
  readonly checks: GatePolicy;

  /** Supply the number of approvals that the present head needs and the rules must require. */
  readonly approvals: number;

  /** State whether every discussion must be resolved. The rules must then require it too. */
  readonly resolvedDiscussions: boolean;
};

/** Name one check that the host requires before a merge. */
export type EnforcedCheck = {
  /** Receive the exact name of the check. */
  readonly name: string;

  /** Identify the application that must report the check. */
  readonly producerId:
    /** Only this application can satisfy the rule. */
    | string
    /** Anyone who can report a result can satisfy the rule. */
    | null;
};

/** Receive the active rules of the target branch, in the same words for every provider. */
export type TargetRules = {
  /** State whether the host refuses a head that lacks the present tip of the target. */
  readonly upToDate: boolean;

  /** List every check that the host requires. One name can have several entries. */
  readonly checks: readonly EnforcedCheck[];

  /** Receive the number of approvals that the host requires. */
  readonly approvals: number;

  /** State whether the host refuses a change with an open discussion. */
  readonly resolvedDiscussions: boolean;

  /** List the methods that the host permits. */
  readonly methods: readonly MergeMethod[];

  /** State whether the host sends every merge into this branch through a queue. */
  readonly queue: boolean;

  /** Say whether the account can merge against the rules. */
  readonly bypass:
    /** The host holds the account to every rule. */
    | "never"
    /** The account can ignore at least one rule. */
    | "possible"
    /** At least one rule does not tell. */
    | "unknown";

  /** Receive the SHA-256 digest of the canonical rules, so that a changed rule is noticed. */
  readonly digest: string;
};

/** Name the branch that would receive a change, and the project that asks. */
export type MergeTarget = {
  /** Identify the project whose policy governs the merge. */
  readonly projectId: string;

  /** Supply the verified repository and account that the merge is limited to. */
  readonly destination: RepositoryBinding;

  /** Supply the short name of the branch. */
  readonly targetBranch: string;
};

/** Name one way to merge into a branch. */
export type MergeRoute = MergeTarget & {
  /** Name the wanted method. */
  readonly method: MergeMethod;
};

/**
 * Find the decision that enables a merge.
 * @param route Wanted project, repository, account, branch and method.
 * @param adoptions Recorded decisions of the owner. Without one no method is available.
 * @returns The first decision that names every part of the route, or `"notAdopted"`.
 */
export function adoptionFor(
  route: MergeRoute,
  adoptions: readonly MergeAdoption[],
): Result.Result<MergeAdoption, MergeReason> {
  const { projectId, destination, targetBranch, method } = route;

  /** Match a decision in every part, because no part has a wildcard. */
  function isAdopted(adoption: MergeAdoption) {
    return (
      adoption.method === method &&
      adoption.targetBranch === targetBranch &&
      coversTarget(adoption, projectId, destination)
    );
  }

  for (const adoption of adoptions) {
    if (isAdopted(adoption)) {
      return Result.succeed(adoption);
    }
  }

  return Result.fail("notAdopted");
}

/** Detect a required check that the host requires too, from the same application. */
function isCheckEnforced(required: RequiredCheck, enforced: readonly EnforcedCheck[]) {
  // A rule names an application, and never the account of a status or the source of a job. Equal IDs
  // or names would prove nothing.
  if (required.kind !== "check") {
    return false;
  }

  const { name: requiredName, appId } = required;

  /** Match the exact name and the exact application. A rule for any application is too weak. */
  function isSameCheck({ name, producerId }: EnforcedCheck) {
    return name === requiredName && producerId === appId;
  }

  return enforced.some(isSameCheck);
}

/** Detect rules that require every check of the decision. */
function enforcesChecks({ checks }: MergeAdoption, rules: TargetRules) {
  /** Look up one required check in the rules. */
  function isEnforced(required: RequiredCheck) {
    return isCheckEnforced(required, rules.checks);
  }

  return checks.checks.every(isEnforced);
}

/** Detect rules that treat open discussions at least as strictly as the decision. */
function enforcesDiscussions({ resolvedDiscussions }: MergeAdoption, rules: TargetRules) {
  return !resolvedDiscussions || rules.resolvedDiscussions;
}

/** Detect rules that permit the method and require everything that the decision requires. */
function enforcesTerms(adoption: MergeAdoption, rules: TargetRules) {
  return (
    rules.methods.includes(adoption.method) &&
    enforcesChecks(adoption, rules) &&
    rules.approvals >= adoption.approvals &&
    enforcesDiscussions(adoption, rules)
  );
}

/**
 * Compare the rules of the host with a decision. Tessera reads before the merge, so only the host
 * can refuse what changes in between. A condition that it does not enforce is therefore a refusal.
 * @param adoption Recorded decision for the target.
 * @param rules Active rules of the target branch.
 * @returns The first reason against the merge in a fixed order, or nothing for sufficient rules.
 */
export function enforcementRefusal(
  adoption: MergeAdoption,
  rules: TargetRules,
):
  /** The rules are not sufficient for this reason. */
  | MergeReason
  /** The rules enforce the whole decision. */
  | undefined {
  // Every other rule is worth nothing to an account that can ignore it, so this comes first.
  if (rules.bypass !== "never") {
    return "bypass";
  }

  if (rules.queue) {
    return "queue";
  }

  if (!rules.upToDate) {
    return "targetUnpinned";
  }

  return enforcesTerms(adoption, rules) ? undefined : "rules";
}

/** Say whether a method is available. */
export type MergeSupport = {
  /** Name the method. */
  readonly method: MergeMethod;

  /** Say why the method is not available. */
  readonly reason:
    /** The method is refused for this reason. */
    | MergeReason
    /** The method is available for a change that meets the decision. */
    | null;
};

/** List every method in the order in which it is shown. */
const methods: readonly MergeMethod[] = ["merge", "squash", "rebase", "fastForward", "queue"];

/**
 * Show each method for one branch, before anything is known about a change.
 * @param target Project, repository, account and branch.
 * @param adoptions Recorded decisions of the owner.
 * @param rules Active rules of the target branch.
 * @returns Every method in a fixed order, also the ones that are not available.
 */
export function supportOf(
  target: MergeTarget,
  adoptions: readonly MergeAdoption[],
  rules: TargetRules,
): readonly MergeSupport[] {
  /** Find the first reason against a method. */
  function reasonAgainst(method: MergeMethod) {
    // An accepted queue entry is no merge, so a queue has its own reason even where one exists.
    if (method === "queue") {
      return "queue";
    }

    const adoption = adoptionFor(
      {
        ...target,
        method,
      },
      adoptions,
    );

    return Result.isFailure(adoption)
      ? adoption.failure
      : enforcementRefusal(adoption.success, rules);
  }

  /** Pair a method with the reason against it. */
  function describeMethod(method: MergeMethod): MergeSupport {
    return {
      method,
      reason: reasonAgainst(method) ?? null,
    };
  }

  return methods.map(describeMethod);
}
