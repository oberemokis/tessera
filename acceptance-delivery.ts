import { randomUUID } from "node:crypto";
import { Effect, Schema as S } from "effect";
import { archiveCommit, type CommittedWork } from "./acceptance-commit.ts";
import {
  type Accounts,
  type ApprovedDelivery,
  type Change,
  type DeliveryInput,
  type DeliveryScope,
  type DeliveryWrite,
  type Installation,
  type Receipt,
  RouteStopped,
  type Steps,
  stoppedAt,
  type StopReason,
} from "./acceptance-contract.ts";
import {
  operatorEvidence,
  requireReadable,
  shareEvidence,
  sortedJson,
  storeText,
} from "./acceptance-evidence.ts";
import type { Facts } from "./policies/approval.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { EngineeringCandidate, type EngineeringSnapshot } from "./workflows/artifacts.ts";
import type { Project } from "./workspace/allocation.ts";
import { whileCandidate } from "./workspace/checkpoint.ts";
import { deliveryPlan } from "./workspace/delivery-plan.ts";
import { integrate, type VerifiedWork } from "./workspace/delivery.ts";
import { git } from "./workspace/git-root.ts";

/** Keep the commit on offer with everything that proves its content. */
export type FrozenCandidate = {
  /** Supply the committed change with its plan and its lease. */
  readonly work: CommittedWork;

  /** Identify the commit and all inputs of its check. */
  readonly candidate: typeof EngineeringCandidate.Type;

  /** Name the stored text that the candidate identifies as its inputs. */
  readonly inputs: Reference;

  /** Supply the lease and the checkpoint of the commit, as the delivery compares them. */
  readonly verified: VerifiedWork;
};

/** Pair a frozen candidate with the installation that holds its checkout. */
export type CandidateContext = {
  /** Supply the trusted hosts and accounts. */
  readonly installation: Installation;

  /** Supply the commit that the stages judge. */
  readonly frozen: FrozenCandidate;
};

const decodeCandidate = S.decodeUnknownEffect(EngineeringCandidate);

/** Write everything that the result of the check depends on. Its digest identifies the candidate. */
function describeInputs(
  { environment }: Installation,
  { change, stored }: CommittedWork,
  checkpointId: string,
) {
  return sortedJson({
    base: change.base,
    commit: change.commit,
    diff: change.digest,
    checkpoint: checkpointId,
    checks: stored.plan.checks,
    environment,
  });
}

/**
 * Archive the checkout at the commit and identify the candidate by all inputs of its check. A
 * checkout that does not hold exactly the files of the commit stops the route with `WorkChanged` at
 * `commit`. Nothing else stops it here.
 * @param installation Trusted project, accounts and environment.
 * @param work Committed change, whose checkout is still leased.
 * @returns The candidate for the stages and the checkpoint for the delivery.
 */
export const freezeCandidate = Effect.fn(function* (
  installation: Installation,
  work: CommittedWork,
) {
  const { stored, change, report } = work;

  const audience = operatorEvidence(installation.accounts);

  // The guided run stored its report for the operator alone, but both clients have to show it.
  yield* shareEvidence(audience, report);

  const verified = yield* archiveCommit(installation, work);

  const description = describeInputs(installation, work, verified.checkpointId);

  const inputs = yield* storeText(audience, description);

  const candidate = yield* decodeCandidate({
    project: stored.plan.projectId,
    revision: change.commit,
    inputs: inputs.digest,
  });

  return {
    work,
    candidate,
    inputs,
    verified,
  } satisfies FrozenCandidate;
});

/** Name every failure of freezing. Errors of the product keep their own types. */
export type CandidateFailure = Effect.Error<ReturnType<typeof freezeCandidate>>;

/** Do nothing while the checkout is locked, because only the comparison counts. */
function onlyCompare() {
  return Promise.resolve();
}

/**
 * Compare the checkout with the frozen candidate.
 * @param context Installation and candidate.
 * @returns Whether the checkout still stands at the commit with the content of the checkpoint.
 */
export const holdsCandidate = Effect.fn(function* ({ installation, frozen }: CandidateContext) {
  const { lease, checkpointId, artifacts } = frozen.verified;
  const { revision } = frozen.candidate;

  // Unlike `compareCandidate`, this also reports a file that no checkpoint can hold as a change.
  const { matches } = yield* whileCandidate(
    installation.project,
    lease,
    checkpointId,
    artifacts,
    revision,
    onlyCompare,
  );

  return matches;
});

/**
 * Read the tree of a directory at one revision.
 * @param project Project whose main checkout knows the revision.
 * @param revision Commit to read.
 * @param path Name of the directory, relative to the project.
 * @returns The object ID of the tree, or `null` if the revision does not have the directory.
 */
const readTree = Effect.fn(function* ({ root }: Project, revision: string, path: string) {
  /** List the directory itself and not what it holds. */
  function listDirectory() {
    return git(root, "ls-tree", "-d", revision, "--", path);
  }

  const entry = yield* Effect.tryPromise(listDirectory);

  // Git prints `<mode> tree <id>`, a tab and the path, or nothing at all.
  const [, , tree = null] = entry.split(/\s/u);

  return tree;
});

/** Describe the delivery of the accepted commit under a new approval. */
const describeDelivery = Effect.fn(function* (
  { project, target, source, specification }: Installation,
  { base, commit }: Change,
  engineering: EngineeringSnapshot,
) {
  return {
    approvalId: `APPROVAL-${randomUUID()}`,
    target,
    source,
    specification: {
      path: specification,
      before: yield* readTree(project, base, specification),
      after: yield* readTree(project, commit, specification),
    },
    engineering,
  } satisfies DeliveryInput;
});

/** Describe what the program submits to the approval ledger. */
type Submission = {
  /** Supply the write, for which the host resolves the present authority. */
  readonly write: DeliveryWrite;

  /** Supply the frozen terms. The ledger denies them if they differ from the present ones. */
  readonly scope: DeliveryScope;

  /** Name what happens to the approval. */
  readonly event:
    /** Ask for the approval as the operator. */
    | "request"
    /** Permit the write as the approver. */
    | "approve"
    /** Refuse the write as the approver. */
    | "reject"
    /** Use the given approval as the operator. */
    | "retry";
};

/** Recognize the events that only the approver submits. */
function answersRequest(event: Submission["event"]) {
  return event === "approve" || event === "reject";
}

/** Put the approver in place of the operator and keep the rest of the present authority. */
function asApprover(facts: Facts, { projectId, approverId }: Accounts) {
  return {
    ...facts,
    caller: {
      projectId,
      actorId: approverId,
      role: "approver",
    },
  };
}

/** Report a refusal before the delivery, or an authority that the host cannot resolve. */
function approvalRefused(cause?: unknown) {
  return stoppedAt("approval", "NotAccepted", cause);
}

/** Ask the host for the authority that counts now. The host throws if it cannot resolve it. */
function resolveFacts(installation: Installation, write: DeliveryWrite) {
  /** Ask about exactly this write. */
  function readFacts() {
    return installation.facts(write);
  }

  return Effect.try({
    try: readFacts,
    catch: approvalRefused,
  });
}

/** Resolve the present authority for one event. */
const authorityFor = Effect.fn(function* (
  installation: Installation,
  { write, event }: Submission,
) {
  const facts = yield* resolveFacts(installation, write);

  return answersRequest(event) ? asApprover(facts, installation.accounts) : facts;
});

/** Submit one event under the frozen terms. */
const submitEvent = Effect.fn(function* (installation: Installation, submission: Submission) {
  const { scope, event } = submission;

  // The ledger runs this inside its transaction, because the authority can change before that.
  const authority = authorityFor(installation, submission);

  const decision = yield* decideApproval(
    {
      scope,
      event,
    },
    authority,
  );

  return {
    scope,
    decision,
  };
});

/** Record one event and stop if the ledger denies it. */
const recordEvent = Effect.fn(function* (installation: Installation, submission: Submission) {
  const { decision } = yield* submitEvent(installation, submission);

  if (decision.result === "denied") {
    return yield* stoppedAt("approval", "NotAccepted");
  }
});

/** Derive the one write of a delivery. The plan refuses a snapshot that is not accepted. */
const planWrite = Effect.fn(function* (project: Project, input: DeliveryInput) {
  /** Derive the whole plan, which throws for an input that it refuses. */
  function plan() {
    return deliveryPlan(project, input);
  }

  const { scope } = yield* Effect.try({
    try: plan,
    catch: approvalRefused,
  });

  return scope;
});

/** Tell whether the operator asks and the approver answers, both in the project of the accounts. */
function namesAccounts({ caller, live }: Facts, { projectId, operatorId, approverId }: Accounts) {
  const isProject = caller.projectId === projectId && live.projectId === projectId;

  const isOperator = caller.actorId === operatorId && live.actorId === operatorId;

  return isProject && isOperator && live.approverId === approverId;
}

/** Freeze the terms that count now, if they name the accounts of the route. */
const freezeScope = Effect.fn(function* (installation: Installation, write: DeliveryWrite) {
  const facts = yield* resolveFacts(installation, write);

  if (!namesAccounts(facts, installation.accounts)) {
    return yield* stoppedAt("approval", "Misconfigured");
  }

  // The plan, and never the host, supplies the write itself. The ledger compares these terms with
  // the live ones, so it denies the request if the host names another write.
  const scope: DeliveryScope = Object.freeze({
    ...facts.live,
    ...write,
  });

  return scope;
});

/**
 * Ask the approver for exactly one write. The ledger has the request before the approver sees it,
 * and it records the answer for the same terms. The route can stop at `approval` for these reasons:
 *
 * - `Misconfigured`: the authority names another operator, approver or project.
 * - `NotAccepted`: the delivery plan refuses the snapshot, the host cannot resolve the authority,
 *   the ledger denies the request or the answer, or the approver refuses. The ledger denies a
 *   request if the authority names another write.
 *
 * A stop before the question to the approver leaves no request in the ledger.
 * @param installation Trusted project, branches, accounts and authority.
 * @param steps Supplies the answer of the approver.
 * @param frozen Commit on offer with the lease and the checkpoint of its checkout.
 * @param engineering Snapshot that the engineering route has just accepted.
 * @returns The approved delivery. A refusal is recorded too, and then the route stops.
 */
export const obtainApproval = Effect.fn(function* (
  installation: Installation,
  steps: Steps,
  { work, verified }: FrozenCandidate,
  engineering: EngineeringSnapshot,
) {
  const input = yield* describeDelivery(installation, work.change, engineering);

  const write = yield* planWrite(installation.project, input);

  const scope = yield* freezeScope(installation, write);

  /** Show the frozen terms to the approver. */
  function askApprover() {
    return steps.approveDelivery(scope);
  }

  // The request precedes the question, so that nobody answers for terms that the ledger denies.
  yield* recordEvent(installation, {
    write,
    scope,
    event: "request",
  });

  const answer = yield* Effect.tryPromise(askApprover);

  yield* recordEvent(installation, {
    write,
    scope,
    event: answer,
  });

  if (answer === "reject") {
    return yield* stoppedAt("approval", "NotAccepted");
  }

  return {
    input,
    scope,
    verified,
  } satisfies ApprovedDelivery;
});

/** Describe a stop of the delivery itself. Only after `Uncertain` the target may have moved. */
function deliveryStopped(delivery: ApprovedDelivery, reason: StopReason, cause?: unknown) {
  return new RouteStopped({
    at: "delivery",
    reason,
    delivery,
    cause,
  });
}

/** Receive everything that `integrate` can report without a failure. */
export type DeliveryOutcome = Effect.Success<ReturnType<typeof integrate>>;

/**
 * Judge what `integrate` reported. This decision reads and writes nothing.
 * @param outcome Report of the delivery.
 * @param delivery Approved delivery, which a stop names for the inspection.
 * @returns The same outcome if the target branch moved, or else the stop that explains the end.
 */
export function judgeDelivery(
  outcome: DeliveryOutcome,
  delivery: ApprovedDelivery,
): Receipt | RouteStopped {
  switch (outcome.status) {
    case "integrated":
      return outcome;
    case "uncertain":
      return deliveryStopped(delivery, "Uncertain");
    case "blocked":
      return deliveryStopped(
        delivery,
        outcome.reason === "Changed" ? "WorkChanged" : "NotAccepted",
      );
  }
}

/**
 * Advance the target branch to the approved commit, if the checkout still has the checked content.
 * The route can stop at `delivery` for these reasons:
 *
 * - `WorkChanged`: the checkout lost the checked content, and the target branch did not move.
 * - `NotAccepted`: the delivery was blocked for another reason, and the target branch did not move.
 * - `Uncertain`: the target branch may have moved, and `inspectDelivery` can tell.
 *
 * Every other failure of this first call comes before the update and passes unchanged. An authority
 * that the host cannot resolve is one of them, and it stops at `approval` with `NotAccepted`.
 * @param installation Trusted project, accounts and authority.
 * @param delivery Approved delivery.
 * @returns The receipt of the delivery.
 */
export const deliverChange = Effect.fn(function* (
  installation: Installation,
  delivery: ApprovedDelivery,
) {
  const { project, accounts } = installation;
  const { input, scope, verified } = delivery;

  /** Read the evidence and ask the ledger in both phases, because both can change between them. */
  const authorize = Effect.fn(function* (write: DeliveryWrite) {
    yield* requireReadable(accounts, input.engineering.verified);

    return yield* submitEvent(installation, {
      write,
      scope,
      event: "retry",
    });
  });

  /** Report that the target branch may have moved. */
  function leftOpen(cause: unknown) {
    return Effect.fail(deliveryStopped(delivery, "Uncertain", cause));
  }

  // These two failures can follow the Git update, when the receipt is recorded or read. In the
  // first call for a delivery every other one comes before the update: an invalid input, a denied
  // approval, an authority that cannot be resolved, unreadable evidence or a checkout without its
  // private state. Those pass unchanged. In a later call they say nothing about an earlier update,
  // so `inspectDelivery` replaces them.
  const outcome = yield* integrate(project, input, authorize, verified).pipe(
    Effect.catchTags({
      DeliveryUnavailable: leftOpen,
      DeliveryMismatch: leftOpen,
    }),
  );

  const judged = judgeDelivery(outcome, delivery);

  if (judged instanceof RouteStopped) {
    return yield* judged;
  }

  return judged;
});

/** Name every failure of the steps in this file. Errors of the product keep their own types. */
export type DeliveryFailure = Effect.Error<
  ReturnType<
    /** Obtain the approval. */
    | typeof obtainApproval
    /** Advance the target branch. */
    | typeof deliverChange
  >
>;
