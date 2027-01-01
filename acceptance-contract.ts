import { Data, type Effect } from "effect";
import type { GuidedHost } from "./guided.ts";
import type { HarnessHost } from "./harness.ts";
import type { Approval, Facts } from "./policies/approval.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import type { EngineeringSnapshot, StageArtifact } from "./workflows/artifacts.ts";
import type { researchRoute } from "./workflows/research.ts";
import type { Lease, Project } from "./workspace/allocation.ts";
import type { DeliveryPlan } from "./workspace/delivery-plan.ts";
import type { integrate, VerifiedWork } from "./workspace/delivery.ts";

/** Ask a client for the two changes that a person makes to a guided run. */
export type ClientStep =
  /** Start the run from an issue. Tessera manages its checkout, which has no setup. */
  | {
      /** Select the start. */
      _tag: "Start";

      /** Name the new run. */
      runId: string;

      /** Name its only guided execution, which the route then advances. */
      executionId: string;

      /** Name the issue as `<alias>#<number>`. */
      issue: string;

      /** Supply the text to approve. It quotes the digest of the stored engineering plan. */
      plan: string;
    }
  /** Approve the plan of the run from the other client. */
  | {
      /** Select the approval. */
      _tag: "Approve";

      /** Name the started run. */
      runId: string;

      /** Name its guided execution. */
      executionId: string;
    };

/** Describe the one commit that a reviewer judges. */
export type Change = {
  /** Name the only parent of the commit. */
  base: string;

  /** Name the commit on offer. */
  commit: string;

  /**
   * Identify the change by one SHA-256 hex digest. It covers the `sortedJson` of an object with
   * exactly `base`, `commit` and `diff`, so equal diffs of two commits have different digests.
   */
  digest: string;

  /** Supply the Git diff between both revisions. */
  diff: string;
};

/** Describe one finding exactly as the engineering route stores it. */
export type Finding = Extract<
  StageArtifact,
  {
    /** Select the artifact of a reviewer. */
    _tag: "review";
  }
>["findings"][number];

/** Carry the answer of a reviewer. */
export type ReviewAnswer = {
  /**
   * Repeat the digest of the judged change, which stands for its base, commit and diff. Another value
   * answers another change.
   */
  digest: string;

  /** State the verdict. */
  decision:
    /** Accept the change, unless a finding blocks it. */
    | "approve"
    /** Refuse the change. */
    | "reject";

  /**
   * List what the reviewer found, or nothing. The program adds one finding of its own, which names
   * the judged digest. Five findings with 3,000 characters in all their texts fit beside it, if a
   * quotation mark or a backslash counts as four characters and a line break as three. The exact
   * limit is the input of the storing tool: 4,096 characters, which hold the whole review as JSON
   * text within JSON text. The route stores nothing of a longer review and stops with `NotAccepted`.
   */
  findings: Finding[];
};

/** Describe the one write of a delivery, as the delivery plan derives it. */
export type DeliveryWrite = DeliveryPlan["scope"];

/** Describe the complete terms of the approval of one write: who, where, by which policy, how long. */
export type DeliveryScope = Readonly<Approval["scope"] & DeliveryWrite>;

/** Supply everything that a person or another program does outside the host program. */
export type Steps = {
  /** Carry out one change through a client, and resolve when the server has accepted it. */
  client(step: ClientStep): Promise<void>;

  /** Read stored evidence through a client. The route compares the bytes with the stored digest. */
  read(reference: Reference): Promise<Uint8Array>;

  /**
   * Judge the frozen change. The host authenticates who answers, because the program records every
   * answer under the reviewer of the installation. It also checks that the reviewer may still review
   * when the answer arrives, because a review can take long and the program does not ask for it.
   *
   * A binary patch in the diff is encoded and not readable. The reviewer decodes it or refuses the
   * change.
   */
  review(change: Change): Promise<ReviewAnswer>;

  /**
   * Answer for the approver whether the write may happen under exactly these terms. The ledger
   * already holds the request with them, and the route records the answer for the same terms. The
   * host authenticates who answers, because the program records every answer under the approver of
   * the installation.
   */
  approveDelivery(scope: DeliveryScope): Promise<
    /** Allow the write. */
    | "approve"
    /** Refuse the write. */
    | "reject"
  >;
};

/** Describe the check of the guided run with the values that its observations report. */
export type Check = {
  /** Name the criterion that the check decides. */
  readonly criterion: string;

  /** Name the tool that runs it. */
  readonly tool: string;

  /**
   * Supply the executable and its arguments. They become shared evidence, so they must be free of
   * secrets and personal data.
   */
  readonly command: readonly [string, ...string[]];
};

/** Name the accounts behind the stored evidence. The reviewer and the approver can be the same. */
export type Accounts = {
  /** Name the project that owns the run and its evidence. */
  readonly projectId: string;

  /** Name the operator, who starts the run and stores the evidence. */
  readonly operatorId: string;

  /** Name the approver, who may read the evidence. It is not the operator. */
  readonly approverId: string;

  /** Name the reviewer, who judges the change and owns the stored review. It is not the operator. */
  readonly reviewerId: string;
};

/** Describe the question of the standalone study and where its agent works. */
export type StudyRequest = {
  /**
   * State the question without white space around it. The agent receives it with the path and the
   * digest of every source in one text of at most 4,096 characters. A longer text stops the study
   * with `Misconfigured` before it stores anything.
   */
  readonly question: string;

  /**
   * List the absolute paths of the documents that the findings must cite. The study reads each one
   * once and pins its bytes. They become shared evidence and the input of an agent, so they must
   * already be free of secrets and personal data. Every study lets the approver read them again,
   * even if that access was withdrawn before. Evidence is named by its bytes, so two documents with
   * equal bytes stop the study with `Misconfigured` before it stores anything.
   */
  readonly sources: readonly [string, ...string[]];

  /**
   * Name an existing, private and empty directory outside the project. The agent may read and write
   * in it. A directory serves one study only, so the study refuses one that holds anything.
   */
  readonly directory: string;
};

/**
 * Supply the trusted parts of one installation. None of them comes from a client.
 *
 * The program makes four choices that no member changes: no documentation stage, no security review
 * (`securityReview` and `securitySensitive` are `false`), one check and no rework. They suit the
 * project that the program accepts. A host whose change can be sensitive or needs documentation has
 * to change them in the program itself.
 *
 * The program stores its texts with a retention of `0` seconds and leaves their lifetime to the
 * host. The host must not collect artifacts while a route or a study runs. To keep evidence or to
 * inspect a delivery later, it must extend the retention before it collects anything: it stores the
 * same bytes again for the same owner with a longer retention.
 */
export type Installation = {
  /**
   * Identify the main checkout. A study requires it without uncommitted changes and compares its
   * commit, refs, status and Git settings afterwards. Neither the requirement nor the comparison
   * sees a file that Git ignores by the rules of the project.
   *
   * The route delivers only changes of files that Git tracks at the base. It never delivers a file
   * that the agent creates: the checkpoint of the run refuses it, so the run cannot end with it.
   *
   * The route compares the files of its own checkout with the raw bytes of the commit. A project
   * whose checkout differs from its commits by conversion, for example by `text`, `ident` or a
   * filter, therefore stops with `WorkChanged`. A project with symbolic links or submodules ends
   * before that, because a checkpoint of `workspace/checkpoint.ts` takes only regular files.
   */
  project: Project;

  /** Supply the accounts that the route stores evidence for. */
  accounts: Accounts;

  /**
   * Advance the guided run that changes the project. Directly before the route commits, names the
   * commit with a branch and repeats the check, it asks `allow` for `advance` and judges the frozen
   * settings of the run by `policy`. It does not check the grant of the plan again, because a run
   * that has ended holds none.
   *
   * `authorize` also decides about every execution of a stage or of the study. `operations` must be
   * absent, because the repeated check calls `test` without an operation. A host with operations
   * stops the route with `Misconfigured` before it stores anything.
   *
   * The results of `test` must be free of secrets and personal data. The approver reads the report
   * of the run itself too, and not only the one of the repeated check.
   *
   * The host must not let an agent write into the Git directory of the project. The program runs
   * Git there with the rights of the host, and a setting or a hook can name a program of the agent.
   */
  guided: GuidedHost;

  /** Supply the one check that `guided` runs, which the engineering plan makes mandatory. */
  check: Check;

  /**
   * Name every version and setting that the result of the check depends on. They become part of the
   * candidate, so a change of one of them needs a new check. They also become shared evidence, so
   * they must be free of secrets and personal data.
   */
  environment: Readonly<Record<string, string>>;

  /**
   * Run the engineering stages and the study. The host must register the tools
   * `acceptance-requirements`, `acceptance-development`, `acceptance-testing`, `acceptance-review`
   * and `acceptance-study` in the version `agentContract.version` of `runtime/adapters.ts`. Each one
   * receives `{ content }`, stores exactly this text and returns `{ ownerId, digest }` of the stored
   * bytes. The reviewer owns the review and the operator every other text. Operator and approver must
   * be able to read all of them. The host judges a check with the rule `stored` by the returned
   * digest: it passes with this digest as its reference, and it fails without one.
   *
   * The input of a storing tool holds the complete stored text, and it stays in the plan of the
   * harness. The right `read` of this host must therefore be as narrow as the access to the
   * evidence.
   *
   * The host must not let an agent write into the Git directory of the project, for the reason that
   * `guided` names. A study notices changed Git settings only after its agent has ended.
   */
  harness: HarnessHost;

  /**
   * Supply the research question, which has nothing to do with the issue. The agent of `harness` that
   * answers it must not be able to read secrets, because the study stores its findings as they are.
   */
  study: StudyRequest;

  /** Name the issue that the route starts from, as `<alias>#<number>`. */
  issue: string;

  /**
   * Name the branch that receives the change. No worktree may have it checked out. The name follows
   * the same rule as `source` and differs from it.
   */
  target: string;

  /**
   * Name the branch that the route creates for the commit. The delivery plan accepts only names
   * that match `^[a-z0-9][a-z0-9_-]{0,127}$`. The route stops with `Misconfigured` before it stores
   * anything if `source` or `target` does not match, if they are equal, if the source branch exists
   * already, or if Git refuses it beside another branch, as it refuses `a` beside `a/b`. The route
   * never removes the branch, so a later run needs another name.
   */
  source: string;

  /** Name the directory of the specification, relative to the project. */
  specification: string;

  /**
   * Resolve the present authority of the operator for one write. `live` must name exactly this write
   * and the terms that count now, or the route stops with `NotAccepted`. The caller and
   * `live.actorId` must be the operator and `live.approverId` the approver, all in the project of the
   * accounts, or it stops with `Misconfigured`. Both stops come before the request is recorded.
   *
   * The route takes the terms of the approval from the first answer. It asks again inside the
   * transaction of every ledger event, and the ledger denies an answer with other terms, so never
   * keep an answer. Each write needs a request ID of its own, because the ledger takes an ID only
   * once in a project.
   *
   * A host that cannot resolve the authority throws. The route then stops with `NotAccepted` at
   * `approval` and keeps the thrown value as `cause`. It does so during the delivery too, before
   * the target branch moves. `inspectDelivery` reports `Uncertain` instead.
   */
  facts(write: DeliveryWrite): Facts;

  /**
   * Store one item before the program goes on. The host must store it durably and privately, because
   * it is all that a cleanup or an inspection has after this program was lost.
   *
   * The program hands over a run before a client starts it, a harness before its execution starts and
   * an approved delivery before its dispatch. An item can therefore name something that never began.
   * The lease of the checkout follows as soon as the run names it. A rejection ends the route or the
   * study before the next effect.
   */
  keep(item: Kept): Promise<void>;
};

/**
 * Name one step of the host program that can stop, in the order of the route. The approval of the
 * plan is missing, because only an error of its client ends the route there.
 */
export type Step =
  /** Freeze and store the engineering plan. */
  | "plan"
  /** Let a client start the run. */
  | "start"
  /** Advance the run to its end. */
  | "run"
  /** Commit the checked content on the source branch. */
  | "commit"
  /** Store the requirements. */
  | "requirements"
  /** Store the candidate. */
  | "development"
  /** Store the check results. */
  | "testing"
  /** Store the answer of the reviewer. */
  | "review"
  /** Obtain the approval of the delivery. */
  | "approval"
  /** Advance the target branch. */
  | "delivery"
  /** Read every reference again through a client. */
  | "evidence"
  /** Run the study, which is no part of the route. */
  | "study";

/** Explain why a step did not finish. */
export type StopReason =
  /**
   * One account has two roles that exclude each other, the authority of a delivery names other
   * accounts, or the guided host has operations. The delivery plan would refuse the name of a
   * branch, source and target have the same name, the source branch exists already, or Git refuses
   * it beside another one, such as `a` beside `a/b`. A study reports a directory that is not empty,
   * sources with equal bytes and a brief that is too long.
   */
  | "Misconfigured"
  /**
   * The checkout lost the content that was checked, gained a file or differs from the bytes of its
   * commit, or the project had uncommitted changes before a study or changed during it.
   */
  | "WorkChanged"
  /** The run ended without checked work or findings, or its work changes no file. */
  | "RunEnded"
  /** The run or the harness is still open, and only this program stopped waiting for it. */
  | "StillActive"
  /**
   * A workflow, the access policy, the approver or the delivery refused, the run started with another
   * plan or on another base, the authority names another write or cannot be resolved, a stage
   * artifact was too long to store, a harness that stores an artifact ended without an output, a
   * client did not show the stored evidence, or a study left no valid findings.
   */
  | "NotAccepted"
  /** The reviewer answered for another change. */
  | "ReviewedOther"
  /** The delivery may have moved the target branch. Only an inspection can tell. */
  | "Uncertain";

/** Describe the delivery that the program proposes, as `integrate` decodes it. */
export type DeliveryInput = {
  /** Name the approval that permits the write. */
  readonly approvalId: string;

  /** Name the branch that receives the change. */
  readonly target: string;

  /** Name the branch that holds the commit. */
  readonly source: string;

  /** Describe the directory of the specification on both sides of the change. */
  readonly specification: {
    /** Name the directory, relative to the project. */
    readonly path: string;

    /** Name its tree at the base. */
    readonly before:
      /** The base has this tree. */
      | string
      /** The base does not have the directory. */
      | null;

    /** Name its tree at the commit. */
    readonly after:
      /** The commit has this tree. */
      | string
      /** The commit does not have the directory. */
      | null;
  };

  /** Supply the accepted stages with all evidence that they rest on. */
  readonly engineering: EngineeringSnapshot;
};

/** Keep an approved delivery with everything that its dispatch and every inspection need. */
export type ApprovedDelivery = {
  /** Supply the input, from which `integrate` derives the approved write again. */
  readonly input: DeliveryInput;

  /** Supply the frozen terms that the approver answered. Every later event repeats them. */
  readonly scope: DeliveryScope;

  /** Supply the lease and the checkpoint that the checkout must still match. */
  readonly verified: VerifiedWork;
};

/** Name one execution by its IDs. `readGuided` and `readHarness` read its present ticket with them. */
type KeptKey = {
  /** Name the project. */
  readonly projectId: string;

  /** Name the run. */
  readonly runId: string;

  /** Name the execution. */
  readonly executionId: string;
};

/**
 * Name one matter that the program can leave open. Every item is plain JSON data, and a copy that was
 * written and read as JSON text serves as well.
 */
export type Kept =
  /** Name the guided run. */
  | {
      /** Select the run. */
      readonly _tag: "Run";

      /** Supply the key for `readGuided`, whose ticket `actGuided(host, ticket, "cancel")` needs. */
      readonly key: KeptKey;
    }
  /** Name one execution of a stage or of the study. */
  | {
      /** Select the harness. */
      readonly _tag: "Harness";

      /** Supply the key for `readHarness`, whose ticket `cancelHarness(host, ticket)` needs. */
      readonly key: KeptKey;
    }
  /** Name the isolated checkout of the run. */
  | {
      /** Select the checkout. */
      readonly _tag: "Checkout";

      /** Supply the lease exactly as the functions of `workspace/allocation.ts` compare it. */
      readonly lease: Lease;
    }
  /** Name the approved delivery. */
  | {
      /** Select the delivery. */
      readonly _tag: "Delivery";

      /** Supply everything that `inspectDelivery` needs. */
      readonly delivery: ApprovedDelivery;
    };

/**
 * Report that the program stopped without a result. A stop before `delivery` leaves the target branch
 * as it was. A stop at `evidence` comes after the target branch has moved.
 *
 * Errors of the product pass through unchanged, except for these, which stay as `cause`:
 *
 * - A failed checkpoint at the commit becomes `WorkChanged` if the checkout differs from the commit,
 *   also by a missing file.
 * - An error that the engineering route, the delivery plan or the research route throws becomes
 *   `NotAccepted`, and so does a file of findings that cannot be read or decoded.
 * - An error that leaves the end of a delivery open becomes `Uncertain`.
 * - A failure of the harness becomes `WorkChanged` if the project changed during a study.
 * - An error that `Installation.facts` throws becomes `NotAccepted`, and `Uncertain` in
 *   `inspectDelivery`.
 *
 * The program never cleans up, because it cannot prove that nobody works any more. Work can stay
 * open after every failure: a run after `NotAccepted` at `start`, an agent after `WorkChanged` at
 * `study`, and both after `StillActive` and after every failure that is no `RouteStopped`. The kept
 * key decides and not the reason, so the host reads every item that `Installation.keep` received
 * and cancels what is still open:
 *
 * - Only the operator cancels a run, with `actGuided(host, ticket, "cancel")`, and a harness, with
 *   `cancelHarness(host, ticket)`. The ticket comes from `readGuided` or `readHarness` with the kept
 *   key. Both save the stop, and further steps of the same host carry it out.
 * - `readHarness` finds nothing if the execution never started, or if it started and the harness
 *   was refused. The execution then exists without a harness.
 * - The checkout of the run stays leased after every end, even after success. The operator releases
 *   the kept lease with the functions of `workspace/allocation.ts`: with `releaseAccounted` once
 *   every attempt of the execution is accounted for, or with `release` only after the writer has
 *   verifiably ended. Both keep the files.
 */
export class RouteStopped extends Data.TaggedError("RouteStopped")<{
  /** Name the step that did not finish. */
  readonly at: Step;

  /** Explain why it did not finish. */
  readonly reason: StopReason;

  /**
   * Supply the approved delivery at the steps `delivery` and `evidence`, or `null` at every other
   * step. At `delivery` the reason tells the end: after `Uncertain` the target branch may have
   * moved, and `inspectDelivery` with this value can tell. Every other reason reports a blocked
   * delivery, which did not move it.
   */
  readonly delivery:
    /** `integrate` was called under this approval. */
    | ApprovedDelivery
    /** The stop says nothing about a delivery, and the target branch did not move. */
    | null;

  /**
   * Supply the failure that the stop replaces, or that a client reported, if there is one. After
   * `WorkChanged` at `study` it can also tell how the harness of the agent ended. It can hold
   * untrusted text, so a host must not log it unread.
   */
  readonly cause?: unknown;
}> {}

/**
 * Describe a stop that names no delivery.
 * @param at Step that did not finish.
 * @param reason Why it did not finish.
 * @param cause Failure or end of a harness that the stop replaces, if there is one.
 * @returns The failure, whose `delivery` is `null`.
 */
export function stoppedAt(at: Step, reason: StopReason, cause?: unknown): RouteStopped {
  return new RouteStopped({
    at,
    reason,
    delivery: null,
    cause,
  });
}

/** Describe the delivery that advanced the target branch. */
export type Receipt = Extract<
  Effect.Success<ReturnType<typeof integrate>>,
  {
    /** Leave out a blocked or an uncertain delivery. */
    readonly status: "integrated";
  }
>;

/** Report a change that reached the target branch. */
export type Integrated = {
  /** Select the delivered change. */
  readonly _tag: "Integrated";

  /** List the stored evidence in the order in which the route created it. */
  readonly references: readonly Reference[];

  /** Supply the receipt of the delivery. */
  readonly receipt: Receipt;
};

/** Report a change that the reviewer refused. The target branch did not move. */
export type Rejected = {
  /** Select the refused change. */
  readonly _tag: "Rejected";

  /** Name the stored answer of the reviewer. */
  readonly reference: Reference;
};

/** Report a study that finished without a change. */
export type Studied = {
  /** Supply the accepted protocol with its findings. */
  readonly artifact: Extract<
    ReturnType<typeof researchRoute>,
    {
      /** Leave out a pending or a blocked study. */
      readonly status: "accepted";
    }
  >["artifact"];

  /** Name the stored artifact, which every client with access can read. */
  readonly reference: Reference;
};
