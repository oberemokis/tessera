import { Data, Effect, Schema as S } from "effect";
import { Command, StageId } from "../core/vocabulary.ts";

const { actorId, projectId } = Command.members[0].fields;

/** Start targets with an ASCII letter or digit; allow underscores and hyphens thereafter. */
const target = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u));

/** Choose to read a repository, write to it, start execution, control its CI, or merge a change. */
const action = S.Literals([
  /** Request permission to read from the target repository. */
  "repository.read",
  /** Request permission to write to the target repository. */
  "repository.write",
  /** Request permission to start execution for the target. */
  "execution.start",
  /** Request permission to start a workflow in the CI of the target repository. */
  "ci.run",
  /** Request permission to repeat a CI run of the target repository. */
  "ci.retry",
  /** Request permission to stop a CI run of the target repository. */
  "ci.cancel",
  /** Request permission to merge a change into a branch of the target repository. */
  "change.merge",
]);

/** Supply the requesting actor, project, action, and target without extra properties. */
const Request = S.Struct({
  /** Identify the actor who requests access to the target. */
  actorId,
  /** Supply the project identifier that must match both current project identifiers. */
  projectId,
  /** Specify which operation the actor wants to perform. */
  action,
  /** Name the resource the actor wants to access. */
  target,
});

/** An access request pairs actor and project identifiers with an action and target. */
type Request = typeof Request.Type;

const roles = {
  reviewer: ["repository.read"],
  implementer: [
    "repository.read",
    "repository.write",
    "execution.start",
    "ci.run",
    "ci.retry",
    "ci.cancel",
    "change.merge",
  ],
} satisfies Record<string, Request["action"][]>;

/** Supply actor, project, and stage identifiers plus a nonempty environment name. */
const context = {
  /** Identify the actor whose grants govern the operation. */
  actorId,
  /** Identify the project where the actor's grants apply. */
  projectId,
  /** Identify the stage where the grant or operation applies. */
  stageId: StageId,
  /** Supply a nonempty environment name for the access context. */
  environment: S.NonEmptyString,
};

/** Supply a target and role alongside actor, project, stage, and environment. */
const Grant = S.Struct({
  /** Specify the actor, project, stage, and environment that limit this grant. */
  ...context,

  /** Name the resource to which this grant applies. */
  target,

  /** Choose reviewer for read-only access or implementer for every action. */
  role: S.Literals([
    /** Reviewers may read repositories but cannot write, start execution, control CI, or merge. */
    "reviewer",
    /** Implementers may read and write repositories, start execution, control CI, and merge. */
    "implementer",
  ]),
});

/** Supply current context, resource, action, and nonempty lists of grants and tools. */
const Current = S.Struct({
  /** Identify the current actor, project, stage, and environment. */
  ...context,

  /** Identify the resource by its project identifier and target name. */
  resource: S.Struct({
    /** Supply the resource's project identifier, which must match the requested project. */
    projectId,
    /** Name the current resource's target for comparison with the request. */
    target,
  }),

  /** Specify the current action, which must match the requested action. */
  action,

  /** Supply at least one grant; every grant must permit the requested action. */
  lineage: S.NonEmptyArray(Grant),

  /** List one or more tools, each with a nonempty name. */
  tools: S.NonEmptyArray(S.NonEmptyString),
});

/** Current access facts describe the operation, resource, grants, and available tools. */
type Current = typeof Current.Type;

/** Stable reasons exclude untrusted payloads and private policy data. */
export class AccessDenied extends Data.TaggedError("AccessDenied")<{
  /** Denials distinguish invalid data, operation mismatches, grant failures, and tool profile violations. */
  readonly reason:
    /** The request or current access facts failed validation. */
    | "invalid"
    /** The requested actor, project, target, or action differs from current facts. */
    | "identity"
    /** A grant covers a different context or lacks the requested permission. */
    | "grant"
    /** The tool profile omits the requested action or includes an unauthorized tool. */
    | "profile"
    /** No recorded decision carries the operation, whatever the access facts say. */
    | "route";
}> {}

/** Compare the request with the current actor, both project identifiers, target, and action. */
function matchesOperation(request: Request, current: Current) {
  return (
    request.actorId === current.actorId &&
    request.projectId === current.projectId &&
    request.projectId === current.resource.projectId &&
    request.target === current.resource.target &&
    request.action === current.action
  );
}

/** Determine whether a grant matches the current actor, project, stage, environment, and target. */
function coversContext(grant: typeof Grant.Type, current: Current) {
  return (
    grant.actorId === current.actorId &&
    grant.projectId === current.projectId &&
    grant.stageId === current.stageId &&
    grant.environment === current.environment &&
    grant.target === current.resource.target
  );
}

/** Return only actions that every grant in the chain permits. */
function effectiveActions(current: Current) {
  const allowed: readonly string[] = action.literals;

  /** Keep the candidate action only if every grant permits it. */
  function allGrantsPermitAction(name: string) {
    /** Determine whether this grant's role permits the candidate action. */
    function grantRolePermitsAction(grant: NonNullable<typeof current.lineage>[number]) {
      const permissions: readonly string[] = roles[grant.role];

      return permissions.includes(name);
    }

    return current.lineage.every(grantRolePermitsAction);
  }

  return allowed.filter(allGrantsPermitAction);
}

/** Return the first denial reason or nothing when all access requirements pass. */
function decide(
  request: Request,
  current: Current,
):
  /** Receive the reason for an operation, grant, or tool profile failure. */
  | AccessDenied["reason"]
  /** The request passes all operation, grant, and tool profile checks. */
  | undefined {
  if (!matchesOperation(request, current)) {
    return "identity";
  }

  /** Determine whether this grant covers the current actor, project, stage, environment, and target. */
  function grantMatchesContext(grant: NonNullable<typeof current.lineage>[number]) {
    return coversContext(grant, current);
  }

  /** Require every grant in the lineage to match the live context. */
  function grantsCoverLineage() {
    return current.lineage.every(grantMatchesContext);
  }

  if (!grantsCoverLineage()) {
    return "grant";
  }

  const allowed = effectiveActions(current);
  if (!allowed.includes(request.action)) {
    return "grant";
  }

  // An unrestricted shell invalidates the route even for a harmless lookup.

  /** Identify a tool that at least one grant does not permit. */
  function isUnauthorizedTool(tool: string) {
    return !allowed.includes(tool);
  }

  /** The profile lacks the requested action or lists a tool outside shared permissions. */
  function omitsActionOrExceedsPermissions() {
    return !current.tools.includes(request.action) || current.tools.some(isUnauthorizedTool);
  }

  if (omitsActionOrExceedsPermissions()) {
    return "profile";
  }

  return undefined;
}

const strict = {
  onExcessProperty: "error",
} as const;

/** Reject extra fields in the requested access scope. */
const decodeRequest = S.decodeUnknownEffect(Request, strict);

/** Validate the current authorization facts independently of the request. */
const decodeCurrent = S.decodeUnknownEffect(Current, strict);

/** Create an access denial that reports invalid data without revealing validation details. */
function invalid() {
  return new AccessDenied({
    reason: "invalid",
  });
}

/** Resolve fresh trusted facts at each boundary. Never derive them from the request. */
export function authorize<E, R>(
  input: unknown,
  resolve: Effect.Effect<unknown, E, R>,
): Effect.Effect<
  Request,
  /** Callers receive an access denial for invalid data or failed policy checks. */
  | AccessDenied
  /** Callers receive the original error if resolving current access facts fails. */
  | E,
  R
> {
  /** Validate the request against fresh facts; return it on success or propagate failures. */
  return Effect.gen(function* () {
    const request = yield* decodeRequest(input).pipe(Effect.mapError(invalid));

    const facts = yield* resolve;

    const current = yield* decodeCurrent(facts).pipe(Effect.mapError(invalid));

    const reason = decide(request, current);
    if (reason) {
      return yield* new AccessDenied({
        reason,
      });
    }

    return request;
  });
}
