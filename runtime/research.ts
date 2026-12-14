import { isDeepStrictEqual } from "node:util";
import type { OpenCodeClient } from "@opencode/client";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { correlation } from "./history.ts";
import { nativeSource } from "./native-source.ts";
import { assignment, denied, type Options, remote } from "./opencode.ts";
import { type SubmissionGuard, uncertain } from "./operations.ts";
import { evidence, readCall } from "./read-evidence.ts";
import { compileRead, type ReadPlan, type ReadProfile, SourceFailure } from "./read-profile.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";

type Failure = RuntimeFailure | SourceFailure;
type Request = Awaited<ReturnType<OpenCodeClient["permission"]["list"]>>[number];
type Work = { session: string; project: string };
type Provenance = NonNullable<ReturnType<typeof evidence>> &
  Work & { target: Target; build: string };
type Observation =
  | { state: "running" | "unknown" | "failed" }
  | { state: "completed"; provenance: Provenance };

/** Submit a single read, permit its exact native call once, or reconcile without granting access. */
export class Research extends Context.Service<
  Research,
  {
    submit: (target: Target) => Effect.Effect<string, Failure>;
    grant: (target: Target) => Effect.Effect<"waiting" | "sent", Failure>;
    observe: (target: Target) => Effect.Effect<Observation, Failure>;
  }
>()("tessera/Research") {}

function canGrant(request: Request, plan: ReadPlan) {
  // OpenCode 2.5.1 marks mandatory human approvals with required: true.
  return (
    request.metadata?.required === undefined &&
    request.action === plan.action &&
    isDeepStrictEqual(request.resources, ["*"]) &&
    isDeepStrictEqual(request.metadata?.input, plan.input)
  );
}

function pending(
  request: Request,
  call: NonNullable<ReturnType<typeof readCall>>,
  plan: ReadPlan,
  session: string,
) {
  return (
    !call.outcome &&
    call.item.state.status === "running" &&
    request.sessionID === session &&
    request.id &&
    canGrant(request, plan) &&
    request.source?.type === "tool" &&
    request.source.messageID === call.message &&
    request.source.id === call.item.id
  );
}

function research(
  sql: SqlClient.SqlClient,
  options: Options,
  plan: ReadPlan,
  permit: SubmissionGuard,
) {
  const { client, create, locate, authorize, readHistory } = assignment(
    options,
    sql,
    plan.restriction,
  );
  const source = nativeSource(client, options, plan);

  const submit = Effect.fn(function* (target: Target) {
    const session = yield* create(target);
    const saved = yield* locate(target, "dispatch");
    if (saved?.session !== session || saved.submitted) return yield* uncertain;

    const checkDispatch = () => authorize(target, "dispatch");

    yield* source.initialize(session);
    yield* source.verify(saved, checkDispatch);

    const messages = yield* readHistory(target, session, "dispatch");
    if (messages.length) return yield* uncertain;

    yield* saved.store.claim(session, permit);
    yield* source.verify(saved, checkDispatch);

    const receipt = yield* remote((signal) => {
      checkDispatch();

      return client.session.prompt(
        { sessionID: session, text: plan.text, metadata: correlation(target) },
        { signal },
      );
    });
    if (!receipt?.id || receipt.sessionID !== session) return yield* uncertain;

    return session;
  });

  const reopen = Effect.fn(function* (target: Target, action: "grant" | "observe") {
    const saved = yield* locate(target, action);
    if (!saved?.submitted) return yield* uncertain;

    // Live context includes private history. Check access before asking for it.
    yield* source.identity();
    yield* source.verify(saved, () => authorize(target, action));

    return saved;
  });

  const inspect = Effect.fn(function* (
    target: Target,
    session: string,
    action: "grant" | "observe",
  ) {
    const messages = yield* readHistory(target, session, action);

    return readCall(target, messages, plan);
  });

  const grant = Effect.fn(function* (target: Target) {
    const saved = yield* reopen(target, "grant");
    if (saved.grant !== null || saved.outcome) return yield* uncertain;

    const sessionID = saved.session;
    const requests = yield* remote((signal) => client.permission.list({ sessionID }, { signal }));
    if (!Array.isArray(requests)) return yield* uncertain;
    if (!requests.length) return "waiting" as const;

    const [request] = requests;
    const call = yield* inspect(target, sessionID, "grant");
    if (requests.length !== 1 || !request || !call || !pending(request, call, plan, sessionID))
      return yield* denied;

    yield* saved.store.grant(sessionID, call.key);
    yield* source.verify(saved, () => authorize(target, "grant"));

    yield* remote((signal) => {
      authorize(target, "grant");

      return client.permission.reply(
        { sessionID, requestID: request.id, decision: "once" },
        { signal },
      );
    });

    return "sent" as const;
  });

  const observe = Effect.fn(function* (target: Target) {
    const saved = yield* reopen(target, "observe");
    const { session, project } = saved;

    const call = yield* inspect(target, session, "observe");
    const active = yield* remote((signal) => client.session.active({ signal }));
    if (!active || typeof active !== "object" || Array.isArray(active)) return yield* uncertain;

    if (active[session]?.type === "running" && !saved.outcome) return { state: "running" } as const;
    if (active[session] || !saved.outcome) return { state: "unknown" } as const;
    if (!call) return { state: "failed" } as const;
    if (call.outcome !== saved.outcome) return { state: "unknown" } as const;

    const result = evidence(plan, call, saved.grant);
    if (!result) return { state: "failed" } as const;

    yield* source.identity();
    if (!options.allow(target, "observe")) return yield* denied;

    const provenance = { ...result, session, project, target, build: "2.5.1" };
    return { state: "completed", provenance } as const;
  });

  return Research.of({ submit, grant, observe });
}

/** Bind an isolated, trusted OpenCode installation and one reviewed public read profile. */
export function openCodeResearch(
  options: Options,
  profile: ReadProfile,
  permit: SubmissionGuard = Effect.succeed(true),
) {
  return Layer.effect(
    Research,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* Effect.try({
        try: () => compileRead(profile),
        catch: () => new SourceFailure({ reason: "UnsafeProfile" }),
      });

      return research(sql, options, plan, permit);
    }),
  );
}
