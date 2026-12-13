import { Data, Effect, Schema as S } from "effect";
import { Command, StageId } from "../core/vocabulary.ts";

const { actorId, projectId } = Command.members[0].fields;
const target = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u));
const action = S.Literals(["repository.read", "repository.write", "execution.start"]);

const Request = S.Struct({ actorId, projectId, action, target });
type Request = typeof Request.Type;

const roles = {
  reviewer: ["repository.read"],
  implementer: ["repository.read", "repository.write", "execution.start"],
} satisfies Record<string, Request["action"][]>;

const context = { actorId, projectId, stageId: StageId, environment: S.NonEmptyString };

const Grant = S.Struct({
  ...context,
  target,
  role: S.Literals(["reviewer", "implementer"]),
});

const Current = S.Struct({
  ...context,
  resource: S.Struct({ projectId, target }),
  action,
  lineage: S.NonEmptyArray(Grant),
  tools: S.NonEmptyArray(S.NonEmptyString),
});
type Current = typeof Current.Type;

/** Stable reasons exclude untrusted payloads and private policy data. */
export class AccessDenied extends Data.TaggedError("AccessDenied")<{
  readonly reason: "invalid" | "identity" | "grant" | "profile";
}> {}

function matchesOperation(request: Request, current: Current) {
  return (
    request.actorId === current.actorId &&
    request.projectId === current.projectId &&
    request.projectId === current.resource.projectId &&
    request.target === current.resource.target &&
    request.action === current.action
  );
}

function coversContext(grant: typeof Grant.Type, current: Current) {
  return (
    grant.actorId === current.actorId &&
    grant.projectId === current.projectId &&
    grant.stageId === current.stageId &&
    grant.environment === current.environment &&
    grant.target === current.resource.target
  );
}

function effectiveActions(current: Current) {
  const allowed: readonly string[] = action.literals;

  return allowed.filter((name) =>
    current.lineage.every((grant) => {
      const permissions: readonly string[] = roles[grant.role];

      return permissions.includes(name);
    }),
  );
}

function decide(request: Request, current: Current): AccessDenied["reason"] | undefined {
  if (!matchesOperation(request, current)) return "identity";

  if (!current.lineage.every((grant) => coversContext(grant, current))) return "grant";

  const allowed = effectiveActions(current);
  if (!allowed.includes(request.action)) return "grant";

  // An unrestricted shell invalidates the route even for a harmless lookup.
  if (
    !current.tools.includes(request.action) ||
    current.tools.some((tool) => !allowed.includes(tool))
  )
    return "profile";

  return undefined;
}

const strict = { onExcessProperty: "error" } as const;
const decodeRequest = S.decodeUnknownEffect(Request, strict);
const decodeCurrent = S.decodeUnknownEffect(Current, strict);

function invalid() {
  return new AccessDenied({ reason: "invalid" });
}

/** Resolve fresh trusted facts at each boundary. Never derive them from the request. */
export function authorize<E, R>(
  input: unknown,
  resolve: Effect.Effect<unknown, E, R>,
): Effect.Effect<Request, AccessDenied | E, R> {
  return Effect.gen(function* () {
    const request = yield* decodeRequest(input).pipe(Effect.mapError(invalid));

    const facts = yield* resolve;
    const current = yield* decodeCurrent(facts).pipe(Effect.mapError(invalid));

    const reason = decide(request, current);
    if (reason) return yield* new AccessDenied({ reason });

    return request;
  });
}
