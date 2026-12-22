import { continueWith, type NextStep, runWorkflow } from "./workflow.ts";
import { jsonDigest } from "./digest.ts";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Effect, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  Blocked,
  Key,
  type Launch,
  stopping,
  LaunchInput,
  Ticket,
  type Run,
  type Work,
} from "./core/guided.ts";
import {
  advanceRuntime,
  canSubmit,
  GuidedWriter,
  permitted,
  targetFor,
} from "./orchestration/guided.ts";
import { review, testPlan } from "./orchestration/guided-review.ts";
import type { Policy } from "./orchestration/preflight.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { RuntimeFailure } from "./runtime/runtime.ts";
import {
  beginGuided,
  claimGuided,
  controlGuided,
  finishGuidedReview,
  loadGuided,
  recheckGuided,
  saveGuided,
  type Authority,
} from "./state/postgres-guided.ts";
import {
  allocate,
  holdForSubmission,
  inspectExternal,
  retireExternal,
  withActiveCheckout,
  type Lease,
  type Project,
} from "./workspace/allocation.ts";
import { checkpoint } from "./workspace/checkpoint.ts";

/** Choose whether to approve, reject, cancel, pause, or resume a guided run. */
const Control = S.Literals([
  /** Grant approval for the pending guided request. */
  "approve",
  /** Deny approval for the pending guided request. */
  "reject",
  /** Request cancellation of the guided run. */
  "cancel",
  /** Request a temporary halt to guided work. */
  "pause",
  /** Request continuation of a paused guided run. */
  "resume",
]);

/** Specify a guided read, launch, advancement, or control action for authorization. */
type Action =
  /** Request permission to read the committed guided run. */
  | "read"
  /** Request permission to start a guided run. */
  | "start"
  /** Request permission to advance guided work by one step. */
  | "advance"
  /** Request permission to approve, reject, cancel, pause, or resume guided work. */
  | typeof Control.Type;

/** Trusted host bindings. Re-resolve the actor and policy for every command and step. */
export type GuidedHost = {
  /** Supply the project for workspace allocation, checkout inspection, and checkpoints. */
  project: Project;

  /** Supply a rule that decides access by guided run key and action. */
  allow: (key: Key, action: Action) => boolean;

  /** Supply a function that retrieves the current guided execution policy. */
  policy: () => Policy;

  /** Supply the authorization used when creating a guided run. */
  authorize: Parameters<typeof beginGuided>[1];

  /** Supply the authority for guided launches, controls, rechecks, prompt claims, and reviews. */
  authority: Authority;
  /** Advance atomically with every change to authority, registration, access or policy. */
  authorizationRevision: () => bigint;

  /** Supply runtime settings without the checkout directory or workspace identity. */
  service: Omit<
    Options,
    /** The runtime takes its directory from the leased checkout path. */
    | "directory"
    /** The runtime takes its workspace identity from the active lease. */
    | "workspace"
  >;

  /** Supply an asynchronous test runner that returns observations for review. */
  test: (plan: ReturnType<typeof testPlan>) => Promise<unknown>;
};

/** A failed host action or journal operation cannot establish a safe point to resume. */
function reportUncertainOutcome() {
  return uncertain;
}

const denied = new Blocked({
  reason: "Denied",
});

const uncertain = new Blocked({
  reason: "Uncertain",
});

const drift = new Blocked({
  reason: "Drift",
});

const unknownOutcome = new RuntimeFailure({
  reason: "UnknownOutcome",
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Return a hexadecimal SHA-256 fingerprint of project identity, service URL, provider, and model. */
function registration({ project, service }: GuidedHost) {
  const { root, common, device, inode } = project;
  const { baseUrl, model } = service;

  const identity = [
    root,
    common,
    String(device),
    String(inode),
    baseUrl,
    model.providerID,
    model.id,
  ];

  return jsonDigest(identity);
}

/** Decode and return the run key only with explicit permission for the action. */
const access = Effect.fn(function* (host: GuidedHost, input: unknown, action: Action) {
  const key = yield* S.decodeUnknownEffect(Key)(input);
  if (host.allow(key, action) !== true) {
    return yield* denied;
  }

  return key;
});

/** Preserve the inspected checkout identity only for externally owned workspaces. */
function checkoutIdentity(external?: Effect.Success<ReturnType<typeof inspectExternal>>) {
  if (external) {
    return externalCheckout(external);
  }

  return {};
}

/** Keep the exact external identity that passed the base revision check. */
function externalCheckout(external: Effect.Success<ReturnType<typeof inspectExternal>>) {
  return {
    external,
  };
}

/** Resolve the guided plan once. A duplicate request must match the original snapshot. */
export const startGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const launch = yield* S.decodeUnknownEffect(LaunchInput, strict)(input);

  yield* access(host, launch.command, "start");

  if (!permitted(launch.snapshot, host.policy(), 0)) {
    return yield* denied;
  }

  const { externalPath, ...proposal } = launch;

  const registrationId = registration(host);

  /** Report external checkout inspection failures as drift. */
  function reportExternalCheckoutDrift() {
    return drift;
  }

  const external = externalPath
    ? yield* inspectExternal(host.project, externalPath, launch.base).pipe(
        Effect.mapError(reportExternalCheckoutDrift),
      )
    : undefined;

  const definition = {
    ...proposal,
    ...checkoutIdentity(external),
    registration: registrationId,
  };

  return yield* beginGuided(definition, host.authorize, host.authority);
});

/** Load a committed cursor without reselecting a profile or relying on a chat session. */
export const readGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const key = yield* access(host, input, "read");

  return yield* loadGuided(key);
});

/** Apply an authenticated operator or approver action only at its expected cursor. */
export const actGuided = Effect.fn(function* (
  host: GuidedHost,
  input: unknown,
  action: typeof Control.Type,
) {
  yield* S.decodeUnknownEffect(Control)(action);

  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);

  yield* access(host, ticket, action);

  const run = yield* controlGuided(ticket, action, host.authority);

  yield* retireCommitted(host, run);

  return run;
});

/** Pin the approved base and omit setup commands for both workspace owners. */
function allocationInputs(
  taskId: Launch["command"]["taskId"],
  executionId: Launch["command"]["executionId"],
  base: Launch["base"],
) {
  return {
    taskId,
    executionId,
    base,
    setup: [],
  } as const;
}

/** Require a clean managed worktree without accepting a caller-supplied path. */
function managedAllocation(common: ReturnType<typeof allocationInputs>) {
  return {
    ...common,
    ownership: "managed",
    dirty: "reject",
  } as const;
}

/** Reject a replacement checkout even when the external path still exists. */
function externalAllocation(
  common: ReturnType<typeof allocationInputs>,
  external: NonNullable<Launch["external"]>,
) {
  return {
    ...common,
    ownership: "external",
    dirty: "reject",
    path: external.path,
    expectedIdentity: external.identity,
  } as const;
}

/** Fence allocation with the consumed grant before touching the filesystem. */
function allocating(grant: Work["grant"]) {
  return {
    _tag: "allocating",
    grant,
  } as const;
}

/** Start the first attempt against the exact generation returned by allocation. */
function opened(
  grant: Work["grant"],
  path: Work["lease"]["path"],
  identity: Work["lease"]["identity"],
  generation: Work["lease"]["generation"],
) {
  return {
    _tag: "open",
    grant,
    attempt: 1,
    lease: {
      path,
      identity,
      generation,
    },
  } as const;
}

/** The persisted checking phase prevents rerunning an uncertain check. */
function checking(
  work: Extract<
    Work,
    {
      /** Revision pinned before the check. */
      _tag: "verify";
    }
  >,
) {
  return {
    ...work,
    _tag: "checking",
  } as const;
}

/** Bind verification to the revision captured from the active lease. */
function awaitingCheck(
  work: Extract<
    Work,
    {
      /** Output is ready for checkpointing. */
      _tag: "capture";
    }
  >,
  revision: string,
) {
  return {
    ...work,
    _tag: "verify",
    revision,
  } as const;
}

/** Request a clean checkout, specifying the expected path and identity for external workspaces. */
function request({ command, base, external }: Launch) {
  const { taskId, executionId } = command;

  const common = allocationInputs(taskId, executionId, base);

  if (!external) {
    return managedAllocation(common);
  }

  return externalAllocation(common, external);
}

/** Restore the saved lease with its allocation request, ownership, and an empty environment. */
function restoreLease(definition: Launch, saved: Work["lease"]): Lease {
  const allocation = request(definition);

  return {
    ...saved,
    request: allocation,
    ownership: allocation.ownership,
    environment: {},
  };
}

/** Retire matching external leases outside transactions, reporting drift on registration or identity mismatches. */
const retireCommitted = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { definition, progress } = run;

  /** Return the committed lease only for phases that can request retirement. */
  function retirementLease() {
    return "retire" in progress ? progress.retire : undefined;
  }

  const retirement = retirementLease();

  if (!retirement) {
    return;
  }

  // A client command can still roll back the guided savepoint with its receipt.
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return;
  }

  if (registration(host) !== definition.registration) {
    return yield* drift;
  }

  const lease = restoreLease(definition, retirement);
  if (definition.external?.identity !== lease.identity) {
    return yield* drift;
  }

  yield* retireExternal(host.project, lease).pipe(Effect.mapError(reportUncertainOutcome));
});

/** After the client receipt commits, reconcile its cancellation without advancing a pending stop. */
export const reconcileCancellation = Effect.fn(function* (host: GuidedHost, ticket: Ticket) {
  const key = yield* access(host, ticket, "cancel");

  const run = yield* loadGuided(key);

  /** The stored ticket differs from the cancellation ticket in digest or cursor. */
  function digestOrCursorDiffers() {
    return run.ticket.digest !== ticket.digest || run.ticket.cursor !== ticket.cursor;
  }

  if (digestOrCursorDiffers()) {
    return;
  }

  if (run.progress._tag === "cancelled") {
    yield* retireCommitted(host, run);
  }
});

/** Record allocation intent, allocate a workspace, then save its lease for attempt one. */
const provision = Effect.fn(function* (host: GuidedHost, run: Run, grant: Work["grant"]) {
  const pending = yield* saveGuided(run.ticket, allocating(grant));

  const { path, identity, generation } = yield* allocate(host.project, request(run.definition), {});

  return yield* saveGuided(pending.ticket, opened(grant, path, identity, generation));
});

/** Checkpoint the leased workspace for testing without approvals or artifacts. */
function archive(project: Project, lease: Lease) {
  return checkpoint(project, lease, {
    nextStage: "test",
    approved: [],
    artifacts: [],
  });
}

/** Require cancellation access when stopping; otherwise recheck authority and enforce current policy. */
const currentPolicy = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { ticket, progress, definition } = run;

  if (stopping(progress)) {
    yield* access(host, ticket, "cancel");

    return host.policy();
  }

  // Persist any revocation even when the current policy also blocks the step.
  yield* recheckGuided(run, host.authority);

  const policy = host.policy();

  const used = "attempt" in progress ? progress.attempt - 1 : 0;
  if (!permitted(definition.snapshot, policy, used)) {
    return yield* denied;
  }

  return policy;
});

/** Reject any verdict on a workspace other than the one the check started against. */
const requireUnchangedRevisionForVerdict = Effect.fn(function* (
  host: GuidedHost,
  lease: Lease,
  revision: string,
) {
  const current = yield* archive(host.project, lease);
  if (current !== revision) {
    return yield* drift;
  }
});

/** Verify the workspace revision before and after testing, then submit the review. */
const verify = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: Extract<
    Work,
    {
      /** Supply work awaiting verification of a captured workspace revision. */
      _tag: "verify";
    }
  >,
  lease: Lease,
) {
  yield* requireUnchangedRevisionForVerdict(host, lease, work.revision);

  const target = yield* targetFor(run, work);

  const pending = yield* saveGuided(run.ticket, checking(work));

  /** Ask the host to test the selected target using the generated plan. */
  function testTarget() {
    return host.test(testPlan(run, work, target));
  }

  const observations = yield* Effect.tryPromise({
    try: testTarget,
    catch: reportUncertainOutcome,
  });

  // A check may not publish a verdict on files it modified.
  yield* requireUnchangedRevisionForVerdict(host, lease, work.revision);

  /** Build a review report from the test observations and selected target. */
  function reviewObservations() {
    return review(run, work, target, observations);
  }

  /** Report an evidence failure when reviewing test observations throws an error. */
  function invalidEvidence() {
    return new Blocked({
      reason: "Evidence",
    });
  }

  const report = yield* Effect.try({
    try: reviewObservations,
    catch: invalidEvidence,
  });

  const decision = yield* finishGuidedReview(
    pending.ticket,
    report,
    host.authority,
    /** Recheck the launch snapshot against current policy using the prior attempt count. */
    function isReviewStillPermitted() {
      return permitted(run.definition.snapshot, host.policy(), work.attempt - 1);
    },
  );
  if (decision.accepted) {
    return decision.run;
  }

  yield* retireCommitted(host, decision.run);

  return yield* denied;
});

/** Create a guided progress reader and writer using the supplied SQL client. */
function store(sql: SqlClient.SqlClient) {
  /** Read the run identified by this ticket from the bound journal. */
  function read(ticket: Ticket) {
    return loadGuided(ticket).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(reportUncertainOutcome),
    );
  }

  /** Commit the supplied progress under the current ticket. */
  function save(ticket: Ticket, progress: Run["progress"]) {
    return saveGuided(ticket, progress).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(reportUncertainOutcome),
    );
  }

  return GuidedWriter.of({
    read,
    save,
  });
}

/** Return true only when registration matches and the host explicitly permits advancement. */
function canAdvance(host: GuidedHost, run: Run) {
  return (
    run.definition.registration === registration(host) && host.allow(run.ticket, "advance") === true
  );
}

/** Distinguish denied advancement from checkout hold failure, returning no refusal on success. */
const checkTarget = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  lease: Lease,
  attempt: number,
) {
  if (!canAdvance(host, run)) {
    return "access" as const;
  }

  const held = yield* Effect.isSuccess(holdForSubmission(host.project, lease, attempt));

  return held ? undefined : ("checkout" as const);
});

/** Report prompt refusals caused by access restrictions, policy violations, or changed authorization. */
function promptRefusal(host: GuidedHost, run: Run, attempt: number, revision: bigint) {
  if (!canAdvance(host, run)) {
    return "access" as const;
  }

  const policy = host.policy();

  /** Policy disallows the plan for this attempt or capabilities prohibit prompt submission. */
  function policyOrCapabilitiesBlockSubmission() {
    return (
      !permitted(run.definition.snapshot, policy, attempt - 1) || !canSubmit(policy.capabilities)
    );
  }

  if (policyOrCapabilitiesBlockSubmission()) {
    return "policy" as const;
  }

  // Authority and capabilities must have been valid together across checkout inspection.
  return host.authorizationRevision() === revision ? undefined : ("stale" as const);
}

/** Claim pending prompts subject to authority, checkout, policy, and authorization revision checks. */
const claimPrompt = Effect.fn(function* (host: GuidedHost, run: Run, lease: Lease) {
  if (run.progress._tag !== "send") {
    return false;
  }

  const { attempt } = run.progress;

  const revision = host.authorizationRevision();

  const inspect = canAdvance(host, run)
    ? checkTarget(host, run, lease, attempt)
    : Effect.succeed("access" as const);

  return yield* claimGuided(run.ticket, host.authority, {
    inspect,

    /** Reassess prompt refusal using the authorization revision captured before checkout inspection. */
    refusal: () => promptRefusal(host, run, attempt, revision),
  });
});

/** Claim the prompt using the supplied SQL client, treating failures as unknown outcomes. */
function submissionGuard(host: GuidedHost, run: Run, lease: Lease, sql: SqlClient.SqlClient) {
  /** Report an unknown runtime outcome when the prompt claim fails. */
  function reportUnknownClaimOutcome() {
    return unknownOutcome;
  }

  return claimPrompt(host, run, lease).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(reportUnknownClaimOutcome),
  );
}

/** Supply a guided work item that the runtime can advance. */
type RuntimeWork = Parameters<typeof advanceRuntime>[1];

/** Advance runtime work in the active checkout with policy capabilities and guarded submissions. */
const runSession = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: RuntimeWork,
  lease: Lease,
  policy: Policy,
) {
  yield* withActiveCheckout(
    host.project,
    lease,
    /** Perform no checkout work and return no value. */
    async function leaveCheckoutUntouched() {
      return undefined;
    },
  );

  const sql = yield* SqlClient.SqlClient;

  const options = {
    ...host.service,
    directory: lease.path,
    workspace: lease.identity,
  };

  const layer = openCode(options, submissionGuard(host, run, lease, sql));

  return yield* advanceRuntime(run, work, policy.capabilities).pipe(
    Effect.provideService(GuidedWriter, store(sql)),
    Effect.provide(layer),
  );
});

/** Capture revisions, verify work, or advance sessions; treat ongoing checks as uncertain. */
const advanceWork = Effect.fn(function* (host: GuidedHost, run: Run, work: Work, policy: Policy) {
  const lease = restoreLease(run.definition, work.lease);

  switch (work._tag) {
    case "checking":
      return yield* uncertain;
    case "capture": {
      const revision = yield* archive(host.project, lease);

      return yield* saveGuided(run.ticket, awaitingCheck(work, revision));
    }
    case "verify":
      return yield* verify(host, run, work, lease);
    default:
      return yield* runSession(host, run, work, lease, policy);
  }
});

/** Retire committed work or advance one authorized step at the current cursor. */
const advanceCurrentTicket = Effect.fn(function* (host: GuidedHost, run: Run, ticket: Ticket) {
  const { progress, definition } = run;

  if (!("grant" in progress)) {
    yield* retireCommitted(host, run);

    return ticket;
  }

  if (progress._tag === "paused") {
    return ticket;
  }

  if (progress._tag === "allocating") {
    return yield* uncertain;
  }

  if (definition.registration !== registration(host)) {
    return yield* drift;
  }

  const policy = yield* currentPolicy(host, run);

  const next =
    progress._tag === "ready"
      ? yield* provision(host, run, progress.grant)
      : yield* advanceWork(host, run, progress, policy);

  yield* retireCommitted(host, next);

  return next.ticket;
});

/** Execute at most one committed intent. Replayed steps first discover any newer cursor. */
export const stepGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return yield* uncertain;
  }

  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);

  const key = yield* access(host, ticket, "advance");

  const run = yield* loadGuided(key);

  /** The stored digest differs or the stored cursor trails the requested cursor. */
  function digestDiffersOrCursorLags() {
    return run.ticket.digest !== ticket.digest || run.ticket.cursor < ticket.cursor;
  }

  if (digestDiffersOrCursorLags()) {
    return yield* drift;
  }

  if (run.ticket.cursor !== ticket.cursor) {
    return run.ticket;
  }

  return yield* advanceCurrentTicket(host, run, ticket);
});

/** Stop at an unchanged cursor until a new decision arrives. */
function decideNextStep(current: Ticket, ticket: Ticket): NextStep<Ticket> {
  if (ticket.cursor === current.cursor) {
    return undefined;
  }

  return continueWith(ticket);
}

/** Register before DBOS.launch. One invocation drains available work to the next wait. */
export function registerGuided(
  host: GuidedHost,
  execute: (step: ReturnType<typeof stepGuided>) => Promise<Ticket>,
) {
  /** Keep private guided failures out of the durable DBOS history. */
  async function executeStep(ticket: Ticket) {
    try {
      return await execute(stepGuided(host, ticket));
    } catch {
      // DBOS persists failures; never include connection details or provider payloads.
      throw Error("Guided step blocked; reconcile the committed cursor");
    }
  }

  /** Resume this registration with the original step payload and cursor policy. */
  async function run(initial: Ticket) {
    return runWorkflow(initial, executeStep, decideNextStep);
  }

  return DBOS.registerWorkflow(run, {
    name: "tessera-guided-v1",
  });
}
