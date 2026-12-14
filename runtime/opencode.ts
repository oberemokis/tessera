import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Context, Effect, Layer, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { isDeepStrictEqual } from "node:util";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  RuntimeFailure,
  Sessions,
  Target,
} from "./runtime.ts";
import { correlation, history } from "./history.ts";
import { operations, uncertain, type SubmissionGuard } from "./operations.ts";

/** Trusted endpoint, credential headers and current workspace lease policy. */
export type Options = {
  baseUrl: string;
  headers: Record<string, string>;
  directory: string;
  workspace: string;
  model: { id: string; providerID: string };
  allow: (target: Target, action: string) => boolean;
  fetch?: typeof fetch;
};
const capabilities = Object.freeze(["loadSession", "dispatch", "observe", "requestCancellation"]);
export const denied = new RuntimeFailure({ reason: "Denied" });
const isTarget = S.is(Target);

function valid(target: Target) {
  return isTarget(target) && Object.keys(target).every((key) => Object.hasOwn(Target.fields, key));
}
type Work = { target: Target; session: string };

/** Bound service calls and discard potentially private transport errors. */
export function remote<A>(call: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({
    try: (signal) => call(AbortSignal.any([signal, AbortSignal.timeout(15000)])),
    catch: (error) => (error === denied ? denied : uncertain),
  });
}

/** Read a bounded ascending history; a broken cursor invalidates the whole observation. */
async function pages(
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
  authorize: () => void,
) {
  const messages: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;

  for (let i = 0; i < 256; i++) {
    authorize();

    const page = await client.message.list(
      { sessionID, limit: 1, ...(cursor ? { cursor } : { order: "asc" }) },
      { signal },
    );
    if (!Array.isArray(page.data) || page.data.length > 1) throw uncertain;

    messages.push(...page.data);
    const next = page.cursor.next;
    if (next == null) return messages;
    if (!next || typeof next !== "string" || cursors.has(next) || !page.data.length)
      throw uncertain;

    cursors.add(next);
    cursor = next;
  }

  throw uncertain;
}

/** A separate binding prevents ordinary sessions from reopening restricted work. */
type Restriction = {
  agent: string;
  profile: string;
  permissions: { action: string; resource: string; effect: "deny" | "ask" }[];
};

/** Common service, project and operation fences for dedicated OpenCode sessions. */
export function assignment(options: Options, sql: SqlClient.SqlClient, restriction?: Restriction) {
  const { baseUrl, headers, directory, workspace, model, allow } = options;
  if (new URL(baseUrl).origin !== baseUrl) throw Error("Expected a credential-free service origin");

  const client = OpenCode.make({ baseUrl, headers, fetch: options.fetch ?? fetch });
  const bind = operations(sql);

  function authorize(target: Target, action: string) {
    if (!valid(target) || target.workspace !== workspace || allow(target, action) !== true)
      throw denied;
  }

  function readHistory(target: Target, session: string, action: "dispatch" | "grant" | "observe") {
    return remote((signal) => pages(client, session, signal, () => authorize(target, action)));
  }

  const check = Effect.fn(function* (target: Target, action: string) {
    if (!valid(target) || target.workspace !== workspace || allow(target, action) !== true)
      return yield* denied;

    const project = yield* remote(async (signal) => {
      const info = await client.server.info({ signal });
      const location = await client.location.get({ location: { directory } }, { signal });
      if (info.version !== "2.5.1" || location.directory !== directory || !location.project.id)
        throw uncertain;

      return location.project.id;
    });

    const research = restriction && { project, build: "2.5.1", profile: restriction.profile };
    const store = bind(target, baseUrl, directory, model, research);

    return { project, store };
  });

  const locate = Effect.fn(function* (target: Target, action = "loadSession") {
    const { project, store } = yield* check(target, action);
    const saved = yield* store.lookup;
    if (!saved) return undefined;

    const session = yield* remote((signal) =>
      client.session.get({ sessionID: saved.session }, { signal }),
    );
    if (
      session?.id !== saved.session ||
      session.location?.directory !== directory ||
      session.model?.id !== model.id ||
      session.model.providerID !== model.providerID ||
      session.revert !== undefined ||
      (restriction &&
        (session.agent !== restriction.agent ||
          session.parentID !== undefined ||
          session.fork !== undefined ||
          !isDeepStrictEqual(session.permissions, restriction.permissions))) ||
      session.projectID !== project ||
      !isDeepStrictEqual(session.metadata, correlation(target))
    )
      return yield* uncertain;

    return { ...saved, store, project, outcome: session.outcome };
  });

  const create = Effect.fn(function* (target: Target) {
    const { store, project } = yield* check(target, "create");
    yield* store.reserve;

    const session = yield* remote((signal) => {
      authorize(target, "create");

      // A fixed title prevents an extra model request for title generation.
      return client.session.create(
        {
          title: "Tessera",
          location: { directory },
          model,
          metadata: correlation(target),
          ...(restriction && { agent: restriction.agent, permissions: restriction.permissions }),
        },
        { signal },
      );
    });
    if (typeof session?.id !== "string" || !session.id.trim() || session.projectID !== project)
      return yield* uncertain;

    yield* store.attach(session.id);

    return session.id;
  });

  return { client, check, authorize, create, locate, readHistory };
}

function adapter(options: Options, sql: SqlClient.SqlClient, permit: SubmissionGuard) {
  const { client, check, authorize, create, locate, readHistory } = assignment(options, sql);

  const observe = Effect.fn(function* ({ target, session }: Work) {
    const saved = yield* locate(target, "observe");
    if (!saved?.submitted || saved.session !== session) return yield* uncertain;

    const messages = yield* readHistory(target, session, "observe");
    const result = history(target, messages);
    if (!result) return yield* uncertain;

    const active = yield* remote((signal) => client.session.active({ signal }));
    if (!active || typeof active !== "object" || Array.isArray(active)) return yield* uncertain;

    if (active[session]?.type === "running" && !result.outcome)
      return { state: "running" } as const;
    if (active[session] !== undefined || !result.outcome || saved.outcome !== result.outcome)
      return { state: "unknown" } as const;

    if (result.outcome === "interrupted") return { state: "cancelled" } as const;
    if (result.outcome === "failed") return { state: "failed" } as const;

    return { state: "completed", reference: `${session}:${result.ids.at(-1)}` } as const;
  });

  const dispatch = Dispatch.of({
    submit: Effect.fn(function* ({ target, session, payload, hard, enabled }) {
      if (Object.keys(hard).length || enabled.some((name) => !capabilities.includes(name)))
        return yield* denied;

      const saved = yield* locate(target, "dispatch");
      if (!saved || saved.session !== session || saved.submitted) return yield* uncertain;

      const messages = yield* readHistory(target, session, "dispatch");
      if (messages.length) return yield* uncertain;

      yield* saved.store.claim(session, permit);

      const receipt = yield* remote((signal) => {
        authorize(target, "dispatch");

        return client.session.prompt(
          { sessionID: session, text: payload, metadata: correlation(target) },
          { signal },
        );
      });
      if (!receipt?.id || receipt.sessionID !== session) return yield* uncertain;
    }),
  });

  const cancel = Effect.fn(function* (work: Work) {
    const current = yield* observe(work);
    if (current.state !== "running") return yield* uncertain;

    const receipt = yield* remote((signal) => {
      authorize(work.target, "requestCancellation");

      return client.session.interrupt({ sessionID: work.session }, { signal });
    });
    if (receipt?.interrupted !== true) return yield* uncertain;

    return "requested" as const;
  });

  return Context.make(AgentRuntime, {
    probe: (target, phase) =>
      check(target, phase).pipe(
        Effect.as({ target, phase, capabilities, hard: {}, estimates: {} }),
      ),
  }).pipe(
    Context.add(Sessions, {
      create,
      locate: (target) => locate(target).pipe(Effect.map((value) => value?.session)),
    }),
    Context.add(Dispatch, dispatch),
    Context.add(Observation, { observe }),
    Context.add(Reconciliation, { reconcile: observe }),
    Context.add(Cancellation, { cancel }),
  );
}

/** Bind one assignment to OpenCode 2.5.1. The guard runs inside the submission transaction. */
export function openCode(options: Options, permit: SubmissionGuard = Effect.succeed(true)) {
  return Layer.effectContext(
    Effect.map(SqlClient.SqlClient, (sql) => adapter(options, sql, permit)),
  );
}
