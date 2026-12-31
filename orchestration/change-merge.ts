import { isDeepStrictEqual } from "node:util";
import { Effect, Result } from "effect";
import type { SqlClient } from "effect/sql";
import { Blocked } from "../core/guided.ts";
import {
  decodeHostIntent,
  type HostDenied,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
} from "../core/host-operation.ts";
import type { RepositoryBinding, RepositoryChange } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { judgeChange } from "../evaluation/change-gate.ts";
import {
  decideMerge,
  sameCandidate,
  type MergeCandidate,
  type MergeVerdict,
  type MergeView,
} from "../evaluation/merge-decision.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  adoptionFor,
  supportOf,
  type MergeAdoption,
  type MergeMethod,
  type MergeReason,
  type MergeSupport,
  type TargetRules,
} from "../policies/change-merge.ts";
import { hostInputDigest } from "../policies/host-write.ts";
import { collectEvidence, type ChangeReader, type Section } from "../runtime/change-inspection.ts";
import {
  mergePayload,
  type MergeCommit,
  type MergePayloadTerms,
  type MergeProvider,
  type MergeTerms,
} from "../runtime/change-merge.ts";
import {
  readWithSaved,
  RepositoryFailure,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
  type VerifiedWrite,
} from "../runtime/repository-host.ts";
import {
  deliverWrite,
  sendPrepared,
  settledFacts,
  storedFact,
  type DeliveryEnd,
  type DeliveryServices,
  type HostWrite,
  type StoredFact,
  type WriteProgress,
} from "./host-delivery.ts";
import {
  checkReads,
  type HostAttempt,
  type HostCommand,
  type HostFailure,
} from "./host-operation.ts";

/**
 * Supply everything that a merge trusts. No field comes from a request. The shared services supply
 * the store, both checks, the hosts and the reader of each repository.
 */
export type MergeServices = DeliveryServices & {
  /** Map each installation to its wire format of a merge. It enables nothing. */
  readonly providers: ReadonlyMap<string, MergeProvider>;

  /** Map each installation to the reader of its reviews, discussions and checks. */
  readonly readers: ReadonlyMap<string, ChangeReader>;

  /** List the recorded decisions of the owner. Without one no merge is available. */
  readonly adoptions: readonly MergeAdoption[];
};

/** Ask what a merge of one change would meet now. The IDs are checked when the merge is planned. */
export type MergePreviewRequest = {
  /** Identify the project whose policy governs the merge. */
  readonly projectId: string;

  /** Identify the actor who asks for the merge. */
  readonly actorId: string;

  /** Identify the request, so that a repeated one finds the same operation. */
  readonly requestId: string;

  /** Identify the run of Tessera. */
  readonly runId: string;

  /** Supply the verified change. */
  readonly source: RepositoryBinding;

  /** Supply the verified repository and account that the merge is limited to. */
  readonly destination: RepositoryBinding;

  /** Name the wanted method. */
  readonly method: MergeMethod;

  /** Supply the title and the text of the merge commit without the line of the operation. */
  readonly message: MergePayloadTerms["message"];
};

/** Ask for the merge of exactly the approved candidate. */
export type MergeRequest = MergePreviewRequest & {
  /** Supply the candidate that the preview showed and the approval covers. */
  readonly candidate: MergeCandidate;
};

/** Supply the consumed approval of one merge. */
export type MergeAuthority = Pick<
  HostCommand,
  /** Supply the terms of the approval. */
  | "scope"
  /** Supply the operation ID that the consumed approval created. */
  | "grant"
>;

/** Name the commit that a merge created. */
export type MergeResult = {
  /** Identify the commit. */
  readonly revision: string;

  /** Identify the files of the commit, which are the files of the approved head. */
  readonly tree: string;
};

/** Receive what is known about a merge after one call. */
export type MergeReceipt = StoredFact & {
  /** Say what is known about the merge. */
  readonly result:
    /** This operation merged the approved head, and the commit proves it. */
    | "published"
    /** This operation merged nothing. */
    | "refused"
    /** This operation may have merged the change. Nothing is sent again. */
    | "uncertain";

  /** Name the reason that this call saw. */
  readonly reason:
    /** The merge was refused, or its outcome stays open, for this reason. */
    | MergeReason
    /** The change is merged, or this call saw no reason. */
    | null;

  /** Identify the operation behind a published merge. */
  readonly operationId:
    /** This operation merged the change. */
    | string
    /** No merge is attributed to the operation. */
    | null;

  /** Name the commit of a published merge. */
  readonly merge:
    /** The operation created this commit. */
    | MergeResult
    /** No merge is attributed to the operation. */
    | null;
};

/** Receive what a merge would meet now. */
export type MergePreview = {
  /** Receive the first reason against the merge. */
  readonly reason:
    /** The merge would be refused for this reason. */
    | MergeReason
    /** Every check passes. */
    | null;

  /** Receive exactly what an approval has to cover. */
  readonly candidate:
    /** The change can be merged like this. */
    | MergeCandidate
    /** The merge would be refused. */
    | null;

  /** List every method with the reason against it. It is empty if no host was asked. */
  readonly support: readonly MergeSupport[];

  /** Receive the terms that an approval of the candidate must name. */
  readonly terms:
    /** An approval with these terms covers the candidate. */
    | {
        /** Name the action. */
        readonly action: string;

        /** Name the alias of the repository. */
        readonly target: string;

        /** Name the approved head. */
        readonly candidate: string;

        /** Supply the digest of every input of the operation. */
        readonly inputDigest: string;
      }
    /** There is no candidate to approve. */
    | null;
};

/** Hold what every step of one merge needs from the trusted host and the request. */
type MergeRoute = {
  /** Supply the copied request. */
  readonly request: MergePreviewRequest;

  /** Supply the change that the request names. */
  readonly change: RepositoryChange;

  /** Supply the wire format of the installation. */
  readonly provider: MergeProvider;

  /** Supply the reader of reviews, discussions and checks. */
  readonly reader: ChangeReader;

  /** Supply the trusted configuration, credentials, decisions and checks. */
  readonly services: MergeServices;
};

/** Hold what the proof of one merge needs. It names no decision, because a proof sends nothing. */
type ApprovedMerge = MergeRoute & {
  /** Supply the approved candidate. */
  readonly candidate: MergeCandidate;

  /** Supply the operation that the approval covers. */
  readonly intent: HostIntent;
};

/** Hold one merge that a recorded decision permits to send. */
type RoutedMerge = ApprovedMerge & {
  /** Supply the copy of the owner's decision from the plan, which every check of the merge uses. */
  readonly adoption: MergeAdoption;
};

/** Hold the operation of one merge with its exact bytes and the decision behind them. */
type MergePlan = {
  /** Describe the merge as a host operation. */
  readonly intent: HostIntent;

  /** Supply the bytes that the intent names by their digest. */
  readonly payload: Uint8Array;

  /** Supply a copy of the owner's decision, as it was when the merge was planned. */
  readonly adoption:
    /** The merge can be sent only while the recorded decision equals this one. */
    | MergeAdoption
    /** No decision permitted the merge, so it is planned only to audit its refusal. */
    | undefined;
};

/** Hold one planned merge with everything that carries it out. */
type PlannedMerge = {
  /** Supply the copied request. */
  readonly request: MergeRequest;

  /** Supply the operation and its bytes. */
  readonly plan: MergePlan;

  /** Supply the trusted configuration, credentials, decisions and checks. */
  readonly services: MergeServices;
};

/** Detect a change whose target is the repository that the merge is limited to. */
function entersDestination(
  { targetRepositoryId }: RepositoryChange,
  { source, destination }: MergePreviewRequest,
) {
  const sameHost = source.apiRoot === destination.apiRoot;

  return sameHost && targetRepositoryId === destination.repositoryId;
}

/** Find the change of a request. No decision can cover a source that names none. */
function requestedChange(
  request: MergePreviewRequest,
): Result.Result<RepositoryChange, MergeReason> {
  const { object } = request.source;

  if (object === undefined) {
    return Result.fail("notAdopted");
  }

  return entersDestination(object, request) ? Result.succeed(object) : Result.fail("notAdopted");
}

/** Find the decision of the owner for the wanted method and one target branch. */
function recordedAdoption(
  { projectId, destination, method }: MergePreviewRequest,
  targetBranch: string,
  { adoptions }: MergeServices,
): Result.Result<MergeAdoption, MergeReason> {
  // An accepted queue entry is no merge, so a queue has its own reason, as in the support list.
  if (method === "queue") {
    return Result.fail("queue");
  }

  return adoptionFor(
    {
      projectId,
      destination,
      targetBranch,
      method,
    },
    adoptions,
  );
}

/** Copy the decision that is recorded now for the target of an approved candidate. */
function copiedAdoption(
  request: MergeRequest,
  services: MergeServices,
): Result.Result<MergeAdoption, MergeReason> {
  const recorded = recordedAdoption(request, request.candidate.targetBranch, services);

  /** Copy the terms, because the recorded object can change in place while a host answers. */
  function copy(adoption: MergeAdoption) {
    return structuredClone(adoption);
  }

  return Result.map(recorded, copy);
}

/** List the checks that the decision of a plan requires for the head. */
function requiredChecks(adoption: MergePlan["adoption"]): MergePayloadTerms["checks"] {
  // A refusal is audited under its intent, so a merge without a decision is planned as well.
  return adoption === undefined ? [] : adoption.checks.checks;
}

/** Build the exact bytes that an approval of the candidate covers. */
function payloadOf(request: MergeRequest, adoption: MergePlan["adoption"]) {
  const { destination, candidate, message } = request;

  const { apiRoot, repositoryId } = destination;

  return mergePayload({
    repository: {
      apiRoot,
      repositoryId,
    },
    candidate,
    checks: requiredChecks(adoption),
    message,
  });
}

/** Describe the merge of a candidate as a host operation that is not validated yet. */
function intentFields(
  request: MergeRequest,
  { number }: RepositoryChange,
  payload: Uint8Array,
): unknown {
  const { projectId, actorId, requestId, runId, source, destination, candidate } = request;

  return {
    projectId,
    actorId,
    requestId,
    runId,
    action: "change.merge",
    source,
    destination,
    sourceRevision: candidate.head,
    expected: candidate.targetTip,
    locator: `change/${number}/merge`,
    candidate: candidate.head,
    payloadDigest: sha256(payload),
  };
}

/**
 * Plan the merge of one candidate without a host. A plan is no permission: it also describes a
 * merge that no decision enables.
 */
function mergePlan(
  request: MergeRequest,
  services: MergeServices,
): Result.Result<MergePlan, MergeReason> {
  const change = requestedChange(request);

  if (Result.isFailure(change)) {
    return Result.fail(change.failure);
  }

  const recorded = copiedAdoption(request, services);

  const adoption = Result.isFailure(recorded) ? undefined : recorded.success;

  const payload = payloadOf(request, adoption);

  const intent = decodeHostIntent(intentFields(request, change.success, payload));

  // The reasons name no malformed request. No decision covers one, so the reason stays true.
  if (Result.isFailure(intent)) {
    return Result.fail("notAdopted");
  }

  const plan: MergePlan = {
    intent: intent.success,
    payload,
    adoption,
  };

  return Result.succeed(plan);
}

/** Name the terms that an approval of an intent must have. */
function approvalTerms(intent: HostIntent): MergePreview["terms"] {
  return {
    action: intent.action,
    target: intent.destination.alias,
    candidate: intent.candidate,
    inputDigest: hostInputDigest(intent),
  };
}

/** Find the wire format and the reader of the installation, or refuse without asking a host. */
function routeOf(
  request: MergePreviewRequest,
  services: MergeServices,
): Result.Result<MergeRoute, MergeReason> {
  const change = requestedChange(request);

  if (Result.isFailure(change)) {
    return Result.fail(change.failure);
  }

  const { adapter } = request.destination.binding;

  const provider = services.providers.get(adapter);

  const reader = services.readers.get(adapter);

  // Without both nothing can be checked or sent, so no decision can be in force either.
  if (provider === undefined) {
    return Result.fail("notAdopted");
  }

  if (reader === undefined) {
    return Result.fail("notAdopted");
  }

  const route: MergeRoute = {
    request,
    change: change.success,
    provider,
    reader,
    services,
  };

  return Result.succeed(route);
}

/** Collect what the proof of a planned merge needs, whether or not it may be sent now. */
function approvedMerge({
  request,
  plan,
  services,
}: PlannedMerge): Result.Result<ApprovedMerge, MergeReason> {
  /** Add the approved candidate and its operation to the route. */
  function withCandidate(route: MergeRoute): ApprovedMerge {
    return {
      ...route,
      candidate: request.candidate,
      intent: plan.intent,
    };
  }

  return Result.map(routeOf(request, services), withCandidate);
}

/**
 * Collect what the sending of a planned merge needs, or the first reason against it. The decision
 * that is recorded now must equal the one of the plan in every term.
 */
function routedMerge(planned: PlannedMerge): Result.Result<RoutedMerge, MergeReason> {
  const approved = approvedMerge(planned);

  if (Result.isFailure(approved)) {
    return Result.fail(approved.failure);
  }

  const { request, plan, services } = planned;

  const present = copiedAdoption(request, services);

  if (Result.isFailure(present)) {
    return Result.fail(present.failure);
  }

  const { adoption } = plan;

  // A decision that is recorded only after the plan did not permit this merge.
  if (adoption === undefined) {
    return Result.fail("notAdopted");
  }

  if (!isDeepStrictEqual(present.success, adoption)) {
    return Result.fail("notAdopted");
  }

  const routed: RoutedMerge = {
    ...approved.success,
    adoption,
  };

  return Result.succeed(routed);
}

/** Receive a verified destination to read from, whether or not the work may also write to it. */
type Contact = {
  /** Read below the API root. */
  readonly api: RepositoryApi;

  /** Receive the verified identities. */
  readonly binding: RepositoryBinding;

  /** List the configured path segments of the destination. */
  readonly path: readonly string[];
};

/** Name the change as the wire formats and the candidate do. */
function changeId({ change }: MergeRoute) {
  return String(change.number);
}

/** Aim the inspection at the change. It cannot read a log, because no decision depends on one. */
function inspectedSource({ api, binding, path }: Contact, change: RepositoryChange): VerifiedRead {
  /** Leave a log unread, which the inspection records as missing. */
  function refuseLog(): Effect.Effect<never, RepositoryFailure> {
    return Effect.fail(
      new RepositoryFailure({
        instance: binding.binding.adapter,
        reason: "Unavailable",
      }),
    );
  }

  return {
    api: {
      get: api.get,
      download: refuseLog,
      stream: refuseLog,
    },
    binding: {
      ...binding,
      object: change,
    },
    path,
  };
}

/** Stand for a part that the inspection does not contain, so that nothing follows from it. */
const unreadPart: Section<never> = {
  coverage: "unavailable",
  items: [],
};

/**
 * Read everything that the decision depends on. The change, its target and their relation come
 * last, because they are what moves while the longer lists are read.
 */
function readView(
  route: MergeRoute,
  contact: Contact,
  adoption: MergeAdoption,
  rules: TargetRules,
): Effect.Effect<MergeView, ReadRefusal> {
  const { provider, reader } = route;

  const { api, path } = contact;

  return Effect.gen(
    /** Collect the evidence, then look at the change and its target. */
    function* readParts() {
      const source = inspectedSource(contact, route.change);

      const { inspection } = yield* collectEvidence(source, reader, undefined);

      const change = changeId(route);

      const shown = yield* provider.state(api, path, change);

      const containsTip = yield* provider.contains(api, path, shown.head, shown.targetTip);

      const view: MergeView = {
        change,
        state: shown.state,
        draft: shown.draft,
        mergeable: shown.mergeable,
        head: shown.head,
        targetBranch: shown.targetBranch,
        targetTip: shown.targetTip,
        containsTip,
        reviews: inspection.reviews ?? unreadPart,
        discussions: inspection.threads ?? unreadPart,
        gate: judgeChange(inspection, adoption.checks),
        rules,
      };

      return view;
    },
  );
}

/** Compare the present verdict with the approved candidate. */
function verdictRefusal(
  verdict: MergeVerdict,
  approved: MergeCandidate,
):
  /** The merge is refused for this reason. */
  | MergeReason
  /** The host shows exactly what was approved. */
  | undefined {
  if (!verdict.ready) {
    return verdict.reason;
  }

  return sameCandidate(approved, verdict.candidate) ? undefined : "moved";
}

/** Find the first reason that the present host gives against a merge. It writes nothing. */
function hostRefusal(
  routed: RoutedMerge,
  contact: Contact,
): Effect.Effect<
  /** The host gives this reason against the merge. */
  | MergeReason
  /** The host shows exactly what was approved. */
  | undefined,
  ReadRefusal
> {
  const { provider, candidate, adoption } = routed;

  const { api, path } = contact;

  return Effect.gen(
    /** Read the rules and the change, then decide without a further request. */
    function* inspectHost() {
      const rules = yield* provider.rules(api, path, candidate.targetBranch);

      const view = yield* readView(routed, contact, adoption, rules);

      return verdictRefusal(decideMerge(view, adoption), candidate);
    },
  );
}

/** Name the operation in the way that the last line of the merge message does. */
function markOf(operationId: string) {
  return `Tessera-Operation: ${operationId}`;
}

/** Add the line of the operation to the approved text. */
function markedMessage(message: string, operationId: string) {
  const mark = markOf(operationId);

  return message === "" ? mark : `${message}\n\n${mark}`;
}

/** Name exactly the approved head and message for the wire format. */
function mergeTerms(routed: RoutedMerge, operationId: string): MergeTerms {
  const { title, message } = routed.request.message;

  return {
    change: changeId(routed),
    head: routed.candidate.head,
    title,
    message: markedMessage(message, operationId),
  };
}

/** Say what the host shows about the merge of a change. */
type MergeSight =
  /** The commit proves that this operation merged the approved head. */
  | HostEvidence
  /** The change is merged by a commit without the mark of this operation. */
  | "foreign"
  /** The change is not merged, or a part of the proof is missing or differs. */
  | "unproven";

/** Detect a commit whose message names the operation in a line of its own. */
function isMarked({ message }: MergeCommit, operationId: string) {
  return message.split(/\r?\n/u).includes(markOf(operationId));
}

/** Detect a merge whose second parent is the approved head. A squash or a rebase has one parent. */
function joinsHead({ parents }: MergeCommit, head: string) {
  return parents.length === 2 && parents[1] === head;
}

/** Describe a proven merge commit as the effect of the operation. */
function evidenceOf(
  { intent }: ApprovedMerge,
  { binding }: Contact,
  operationId: string,
  { revision, tree }: MergeCommit,
): HostEvidence {
  const { locator, payloadDigest } = intent;

  return {
    operationId,
    // The store keeps only this ID and the revision, so the ID carries the tree of the receipt.
    effectId: `${revision}/${tree}`,
    principalId: binding.principalId,
    repositoryId: binding.repositoryId,
    locator,
    revision,
    payloadDigest,
  };
}

/** Compare a marked commit with the approved head. Only an equal tree proves the same files. */
function proveCommit(
  merge: ApprovedMerge,
  contact: Contact,
  operationId: string,
  commit: MergeCommit,
): Effect.Effect<MergeSight, ReadRefusal> {
  const { provider, candidate } = merge;

  const { api, path } = contact;

  return Effect.gen(
    /** Compare the parents, then read the files of the head. */
    function* compareCommit() {
      if (!joinsHead(commit, candidate.head)) {
        return "unproven";
      }

      // The first parent can differ from the approved tip, as long as the files stay the same.
      const head = yield* provider.commit(api, path, candidate.head);

      return head?.tree === commit.tree
        ? evidenceOf(merge, contact, operationId, commit)
        : "unproven";
    },
  );
}

/** Read how the change was merged and whether this operation did it. It writes nothing. */
function lookAtMerge(
  merge: ApprovedMerge,
  contact: Contact,
  operationId: string,
): Effect.Effect<MergeSight, ReadRefusal> {
  const { provider } = merge;

  const { api, path } = contact;

  return Effect.gen(
    /** Read the change, its merge commit and then the proof. */
    function* look() {
      const { merged } = yield* provider.state(api, path, changeId(merge));

      if (merged === null) {
        return "unproven";
      }

      const commit = yield* provider.commit(api, path, merged.revision);

      if (commit === null) {
        return "unproven";
      }

      if (!isMarked(commit, operationId)) {
        return "foreign";
      }

      return yield* proveCommit(merge, contact, operationId, commit);
    },
  );
}

/** Keep only a proven effect of what the host shows. */
function provenBy(sight: MergeSight): HostEvidence | undefined {
  return typeof sight === "string" ? undefined : sight;
}

/** Hold the commit that the answer to a merge names. */
type AcceptedMerge = {
  /** Identify the commit. */
  revision:
    /** The host accepted the merge and names this commit. */
    | string
    /** No answer names a commit, for example because the host only queued the merge. */
    | undefined;
};

/** Prove an accepted merge in the session that sent it. No failed read can hide the merge. */
function proveAnswer(
  routed: RoutedMerge,
  contact: Contact,
  operationId: string,
  { revision }: AcceptedMerge,
  progress: WriteProgress,
): Effect.Effect<void> {
  return Effect.gen(
    /** Look at the commit that the answer names, and keep the proof. */
    function* prove() {
      if (revision === undefined) {
        return;
      }

      const seen = yield* Effect.result(lookAtMerge(routed, contact, operationId));

      // Without a proof the answer stays unknown, and a later call looks for the merge again.
      if (Result.isFailure(seen)) {
        return;
      }

      const evidence = provenBy(seen.success);

      if (evidence?.revision === revision) {
        progress.answer = evidence;
      }
    },
  );
}

/** Run all checks and merge once if they pass. The progress receives only a proven merge. */
function mergeChecked(
  routed: RoutedMerge,
  verified: VerifiedWrite,
  operationId: string,
  mayStillSend: Effect.Effect<boolean>,
  progress: WriteProgress,
): Effect.Effect<
  /** The host gave this reason against the merge, and nothing was sent. */
  | MergeReason
  /** The merge was sent, and the progress holds what is known about it. */
  | undefined,
  ReadRefusal
> {
  const { provider } = routed;

  const { api, path } = verified;

  const accepted: AcceptedMerge = {
    revision: undefined,
  };

  /** Remember the named commit. The answer alone proves neither its parents nor its files. */
  function learn(body: unknown) {
    accepted.revision = provider.merged(body);

    return undefined;
  }

  return Effect.gen(
    /** Check the host, send the merge and then prove the commit. */
    function* checkAndMerge() {
      const refusal = yield* hostRefusal(routed, verified);

      if (refusal !== undefined) {
        return refusal;
      }

      const request = provider.merge(path, mergeTerms(routed, operationId));

      yield* sendPrepared(api, request, mayStillSend, progress, learn);

      yield* proveAnswer(routed, verified, operationId, accepted, progress);

      return undefined;
    },
  );
}

/** Name the reason behind a failure from before the merge. */
function failureReason(failure: RepositoryRefusal): MergeReason {
  return failure instanceof AccessDenied ? "forbidden" : "unreachable";
}

/** Stop at the reason that a check found. */
function stopAt(
  reason:
    /** The check found this reason. */
    | MergeReason
    /** Every check passed. */
    | undefined,
): Effect.Effect<void, MergeReason> {
  return reason === undefined ? Effect.void : Effect.fail(reason);
}

/** Verify the destination, then check and merge with the same credential. */
function contactDestination(
  routed: RoutedMerge,
  { operationId }: HostAttempt,
  mayStillSend: Effect.Effect<boolean>,
  progress: WriteProgress,
): Effect.Effect<void, MergeReason> {
  const { host, caller } = routed.services;

  const { destination } = routed.request;

  /** Check and merge through the verified connection. */
  function run(verified: VerifiedWrite) {
    return mergeChecked(routed, verified, operationId, mayStillSend, progress);
  }

  return writeWithSaved(host, destination, caller(destination), {
    provider: routed.provider.provider,
    run,
  }).pipe(Effect.mapError(failureReason), Effect.flatMap(stopAt));
}

/** Read from the destination with the grant of that repository. */
function readDestination<A>(
  { request, provider, services }: MergeRoute,
  read: (verified: VerifiedRead) => Effect.Effect<A, ReadRefusal>,
): Effect.Effect<A, RepositoryRefusal> {
  const { destination } = request;

  const { host, caller } = services;

  /** Drop the identities, which equal the saved ones after the verification. */
  function valueOf({ value }: RepositoryReading<A>) {
    return value;
  }

  return readWithSaved(host, destination, caller(destination), {
    provider: provider.provider,
    downloadHosts: [],
    read,
  }).pipe(Effect.map(valueOf));
}

/** Remember what one call went through, because the stored outcome does not tell it. */
type MergeCall = {
  /** State whether this call started the checks that end with the write. */
  started: boolean;

  /** State whether this call looked for an effect, which it does only after a write can be out. */
  observed: boolean;

  /** State whether the change is merged by a commit without the mark of the operation. */
  foreign: boolean;
};

/** Look for the merge of an earlier write. It needs no decision, because it sends nothing. */
function observeMerge(
  planned: PlannedMerge,
  operationId: string,
  call: MergeCall,
): Effect.Effect<readonly HostEvidence[], RepositoryRefusal> {
  const approved = approvedMerge(planned);

  if (Result.isFailure(approved)) {
    return Effect.succeed([]);
  }

  const merge = approved.success;

  /** Look at the change through the verified connection. */
  function read(contact: VerifiedRead) {
    return lookAtMerge(merge, contact, operationId);
  }

  /** List a proven merge, and remember one of somebody else. */
  function keep(sight: MergeSight): readonly HostEvidence[] {
    call.foreign = sight === "foreign";

    const evidence = provenBy(sight);

    return evidence === undefined ? [] : [evidence];
  }

  return readDestination(merge, read).pipe(Effect.map(keep));
}

/** Name why a planned merge cannot be sent now. It asks no host. */
function routeRefusal(planned: PlannedMerge):
  /** No configuration or no decision carries the merge, or the decision differs from the plan. */
  | MergeReason
  /** The merge can be sent. */
  | undefined {
  const routed = routedMerge(planned);

  return Result.isFailure(routed) ? routed.failure : undefined;
}

/** Describe a planned merge for the shared delivery. */
function hostWriteOf(planned: PlannedMerge, call: MergeCall): HostWrite<MergeReason> {
  const { plan, services } = planned;

  /** Judge the route again for each use, because the decision can change during the call. */
  function withheld() {
    return routeRefusal(planned);
  }

  /** Look for the merge that an earlier write can have caused. */
  function observe(operationId: string) {
    call.observed = true;

    return observeMerge(planned, operationId, call);
  }

  /** Check the change at its destination, then merge it at most once. */
  function send(
    attempt: HostAttempt,
    mayStillSend: Effect.Effect<boolean>,
    progress: WriteProgress,
  ): Effect.Effect<void, MergeReason> {
    call.started = true;

    const routed = routedMerge(planned);

    if (Result.isFailure(routed)) {
      return Effect.fail(routed.failure);
    }

    return contactDestination(routed.success, attempt, mayStillSend, progress);
  }

  return {
    intent: plan.intent,
    payload: plan.payload,
    services,
    withheld,
    observe,
    send,
  };
}

/** Match the effect ID of a merge, capturing the commit and its tree. */
const effectPattern =
  /^(?<revision>[0-9a-f]{40}|[0-9a-f]{64})\/(?<tree>[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Refuse a stored operation that nothing here could have written. */
function refuseDamaged(): Effect.Effect<never, Blocked> {
  return Effect.fail(
    new Blocked({
      reason: "Invalid",
    }),
  );
}

/** Describe the stored effect of a merge. An effect ID of another form is damaged. */
function storedMerge(
  effect:
    /** The store holds this receipt. */
    | HostReceipt
    /** No effect is attributed to the operation. */
    | null,
): Effect.Effect<MergeReceipt["merge"], Blocked> {
  if (effect === null) {
    return Effect.succeed(null);
  }

  const { revision, tree } = effectPattern.exec(effect.effectId)?.groups ?? {};

  if (revision === undefined) {
    return refuseDamaged();
  }

  return tree === undefined
    ? refuseDamaged()
    : Effect.succeed({
        revision,
        tree,
      });
}

/** Describe a merge that was refused without a stored outcome. */
function refusedReceipt(reason: MergeReason): MergeReceipt {
  return {
    result: "refused",
    reason,
    operationId: null,
    merge: null,
  };
}

/**
 * Detect a merge by somebody else behind an open outcome. A call that sent the merge itself cannot
 * tell, because the host can also show its own merge without the mark.
 */
function isMergedElsewhere(result: MergeReceipt["result"], { started, foreign }: MergeCall) {
  return result === "uncertain" && foreign && !started;
}

/** Describe the end of a delivery with everything that this call saw. */
function receiptOf(
  end: DeliveryEnd<MergeReason>,
  call: MergeCall,
): Effect.Effect<MergeReceipt, Blocked> {
  if (end.kind === "withheld") {
    return Effect.succeed({
      ...refusedReceipt(end.reason),
      ...storedFact(end.stored),
    });
  }

  const { effect, reason, ...facts } = settledFacts(end);

  /** Add the merge to the outcome. */
  function withMerge(merge: MergeReceipt["merge"]): MergeReceipt {
    return {
      ...facts,
      reason: isMergedElsewhere(facts.result, call) ? "mergedElsewhere" : reason,
      merge,
    };
  }

  return storedMerge(effect).pipe(Effect.map(withMerge));
}

/** Detect a denied approval in a call before which, and in which, no merge was sent. */
function endsUnsent({ reason }: HostDenied, { started, observed }: MergeCall) {
  return reason === "approval" && !started && !observed;
}

/** Describe a merge whose approval was denied before anything was sent. */
function deniedReceipt(planned: PlannedMerge): MergeReceipt {
  // The approval covers the checks of the decision. A merge that was planned without the decision
  // has another digest, and the store denies it before the route is judged, so the reason of the
  // route is found here, even if the decision is back by then. The denial does not say whether an
  // operation is stored, so the receipt does not state it either.
  return refusedReceipt(routeRefusal(planned) ?? "forbidden");
}

/** Plan a copy of a request together with the services that carry it out. */
function planMerge(
  requested: MergeRequest,
  services: MergeServices,
): Result.Result<PlannedMerge, MergeReason> {
  // The caller can change its object while a host answers, but the approved merge must stay.
  const request = structuredClone(requested);

  /** Add the request and the services to its plan. */
  function withServices(plan: MergePlan): PlannedMerge {
    return {
      request,
      plan,
      services,
    };
  }

  return Result.map(mergePlan(request, services), withServices);
}

/** Deliver a planned merge and describe its outcome. */
function deliverMerge(
  planned: PlannedMerge,
  authority: MergeAuthority,
): Effect.Effect<MergeReceipt, HostFailure, SqlClient.SqlClient> {
  return Effect.suspend(
    /** Start each run with nothing seen, because the same effect can run more than once. */
    function deliver() {
      const call: MergeCall = {
        started: false,
        observed: false,
        foreign: false,
      };

      /** Describe the outcome with what this call saw. */
      function describe(end: DeliveryEnd<MergeReason>) {
        return receiptOf(end, call);
      }

      /** Report an ended right as a refusal if nothing was sent, and keep any other denial. */
      function explain(denied: HostDenied): Effect.Effect<MergeReceipt, HostDenied> {
        return endsUnsent(denied, call)
          ? Effect.succeed(deniedReceipt(planned))
          : Effect.fail(denied);
      }

      return deliverWrite(hostWriteOf(planned, call), authority).pipe(
        Effect.flatMap(describe),
        Effect.catchTag("HostDenied", explain),
      );
    },
  );
}

/**
 * Merge exactly one approved candidate, or return what is known about an earlier attempt.
 * It sends at most one merge for an operation and never repeats a merge without an answer.
 *
 * Everything that the approval covers is read again before the merge, and any difference refuses
 * it. A merge counts as published only if its commit joins the approved head, has the files of
 * that head and names the operation. Without this proof the outcome stays uncertain.
 *
 * Each call plans the merge under the decision that is recorded then. If the recorded decision
 * differs from that one in any term before the merge is sent, the merge ends as `notAdopted`.
 *
 * A merge that no decision permits leaves no operation in the store, and its approval stays usable.
 * If the decision is withdrawn or changed only after the operation was stored, the receipt can say
 * in `stored` that the operation is stored. A receipt without this field makes no statement about
 * an operation.
 * @param request Requested merge with the approved candidate.
 * @param authority Terms and grant of the approval.
 * @param services Trusted stores, configuration, credentials, decisions and checks.
 * @returns A receipt with the created commit, or with the reason for a refusal.
 */
export function mergeChange(
  request: MergeRequest,
  authority: MergeAuthority,
  services: MergeServices,
): Effect.Effect<MergeReceipt, HostFailure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Plan the merge, and deliver only a valid plan. */
    function* merge() {
      const planned = planMerge(request, services);

      if (Result.isFailure(planned)) {
        return refusedReceipt(planned.failure);
      }

      return yield* deliverMerge(planned.success, authority);
    },
  );
}

/** Describe a merge that would be refused, with what is known about each method. */
function refusedPreview(reason: MergeReason, support: readonly MergeSupport[]): MergePreview {
  return {
    reason,
    candidate: null,
    support,
    terms: null,
  };
}

/** Describe a change that passed every check, together with the terms of its approval. */
function readyPreview(
  { request, services }: MergeRoute,
  candidate: MergeCandidate,
  support: readonly MergeSupport[],
): MergePreview {
  const plan = mergePlan(
    {
      ...request,
      candidate,
    },
    services,
  );

  // Without a valid intent nobody could approve the candidate, so it is not offered.
  if (Result.isFailure(plan)) {
    return refusedPreview(plan.failure, support);
  }

  return {
    reason: null,
    candidate,
    support,
    terms: approvalTerms(plan.success.intent),
  };
}

/** Show every method for the target branch with the reason against it. */
function supportFor({ request, services }: MergeRoute, targetBranch: string, rules: TargetRules) {
  const { projectId, destination } = request;

  return supportOf(
    {
      projectId,
      destination,
      targetBranch,
    },
    services.adoptions,
    rules,
  );
}

/** Check a change at its host without sending anything. */
function previewAt(route: MergeRoute, contact: Contact): Effect.Effect<MergePreview, ReadRefusal> {
  const { request, provider, services } = route;

  const { api, path } = contact;

  return Effect.gen(
    /** Find the target branch first, because the decision and the rules depend on it. */
    function* inspectChange() {
      const { targetBranch } = yield* provider.state(api, path, changeId(route));

      const rules = yield* provider.rules(api, path, targetBranch);

      const support = supportFor(route, targetBranch, rules);

      const adoption = recordedAdoption(request, targetBranch, services);

      if (Result.isFailure(adoption)) {
        return refusedPreview(adoption.failure, support);
      }

      const view = yield* readView(route, contact, adoption.success, rules);

      const verdict = decideMerge(view, adoption.success);

      return verdict.ready
        ? readyPreview(route, verdict.candidate, support)
        : refusedPreview(verdict.reason, support);
    },
  );
}

/** Find the route of a request, then check the change. Without a route no host is asked. */
function inspectRequest(
  request: MergePreviewRequest,
  services: MergeServices,
): Effect.Effect<MergePreview, RepositoryRefusal> {
  const found = routeOf(request, services);

  if (Result.isFailure(found)) {
    return Effect.succeed(refusedPreview(found.failure, []));
  }

  const route = found.success;

  /** Check the change through the verified connection. */
  function read(contact: VerifiedRead) {
    return previewAt(route, contact);
  }

  return readDestination(route, read);
}

/**
 * Check everything that a merge would check except the approval, without a record and a write.
 * Every answer, also a failure, needs read access to both repositories, before the checks and
 * again after them.
 * @param requested Wanted merge without a candidate.
 * @param services Trusted configuration, credentials, decisions and checks.
 * @returns The candidate with the terms of its approval, or the first reason against the merge.
 */
export function previewMerge(
  requested: MergePreviewRequest,
  services: MergeServices,
): Effect.Effect<MergePreview, RepositoryRefusal> {
  return Effect.gen(
    /** Check the change between two checks of the access. */
    function* preview() {
      // The caller can change its object while a host answers, but the shown terms must stay true.
      const request = structuredClone(requested);

      // No operation can be described before the candidate is known, so the access is checked here.
      const access = checkReads(request, [request.source, request.destination], services);

      yield* access;

      const inspected = yield* Effect.result(inspectRequest(request, services));

      // The caller can lose access while the host answers, so a failure is withheld as well.
      yield* access;

      return yield* Effect.fromResult(inspected);
    },
  );
}
