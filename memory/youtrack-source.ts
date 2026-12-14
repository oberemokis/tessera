import { Clock, Effect, Schema as S } from "effect";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const handle = S.String.check(S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u));
const Scope = S.Struct({
  origin: S.String,
  project: S.String.check(S.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u)),
  account: handle,
  revision: handle,
});
type Scope = typeof Scope.Type;

const Request = S.Struct({ scope: Scope, issue: S.String, pageSize: S.Int });
const decode = S.decodeUnknownEffect(Request, { onExcessProperty: "error" });

/** Bind this trusted scope to one authorized workspace, recipient and OpenCode profile. */
export type YouTrackRequest = typeof Request.Type;

/** Native selectors only. The reader owns tool names, transport and credentials. */
export type YouTrackQuery =
  | { readonly kind: "issue"; readonly issueId: string }
  | {
      readonly kind: "comments";
      readonly issueId: string;
      readonly offset: number;
      readonly limit: number;
    };

type Receipt = {
  scope: Scope;
  request: YouTrackQuery;
  observedAt: number;
  complete: boolean;
  hash: string;
  result: unknown;
};

/** Supply fresh, verified OpenCode reads, never assertions from model text. */
export type YouTrackSource<R = never> = {
  authorize: (scope: Scope, issueId: string) => Effect.Effect<boolean, unknown, R>;
  read: (scope: Scope, query: YouTrackQuery) => Effect.Effect<Receipt, unknown, R>;
};

/** SHA-256 over JSON wire order, matching the research result receipt. */
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function canonical(origin: string) {
  const url = URL.parse(origin);

  return url?.protocol === "https:" && url.origin === origin;
}

/** Never search or follow a redirect to disambiguate a selector. */
export function issueKey(project: string, key: string) {
  return key.startsWith(`${project}-`) && /^[1-9][0-9]{0,15}$/u.test(key.slice(project.length + 1));
}

function target({ scope, issue, pageSize }: YouTrackRequest) {
  if (!canonical(scope.origin) || pageSize < 1 || pageSize > 10) return undefined;

  const prefix = `${scope.origin}/issue/`;
  const issueId = issue.startsWith(prefix) ? issue.slice(prefix.length) : issue;
  if (!issueKey(scope.project, issueId)) return undefined;

  return { scope: Object.freeze(scope), issueId, url: prefix + issueId, pageSize };
}

const coverage = Effect.fail("Coverage" as const);

function detach(result: unknown) {
  const text = JSON.stringify(result);
  const bytes = Buffer.byteLength(text);
  if (bytes > 1_048_576) return undefined;

  const data: unknown = JSON.parse(text);
  if (!isDeepStrictEqual(result, data)) return undefined;

  return { data, bytes, hash: digest(data) };
}

function verify(scope: Scope, query: YouTrackQuery, receipt: Receipt, started: number) {
  return Effect.gen(function* () {
    if (!receipt || !isDeepStrictEqual(receipt.scope, scope))
      return yield* Effect.fail("Denied" as const);

    const { observedAt, complete, request } = receipt;
    if (complete !== true || !isDeepStrictEqual(request, query)) return yield* coverage;

    const finished = yield* Clock.currentTimeMillis;
    if (!Number.isSafeInteger(observedAt) || observedAt < started || observedAt > finished)
      return yield* coverage;

    const value = yield* Effect.try({
      try: () => detach(receipt.result),
      catch: () => "Coverage" as const,
    });
    if (!value || value.hash !== receipt.hash) return yield* coverage;

    return { ...value, observedAt };
  });
}

function accessCheck<R>(source: YouTrackSource<R>, scope: Scope, issueId: string) {
  return Effect.gen(function* () {
    const allowed = yield* source
      .authorize(scope, issueId)
      .pipe(Effect.mapError(() => "Denied" as const));

    if (allowed !== true) return yield* Effect.fail("Denied" as const);
  });
}

function checkedRead<R>(
  source: YouTrackSource<R>,
  scope: Scope,
  authorize: ReturnType<typeof accessCheck<R>>,
) {
  return Effect.fn(function* (query: YouTrackQuery) {
    yield* authorize;

    const started = yield* Clock.currentTimeMillis;
    const receipt = yield* source
      .read(scope, Object.freeze(query))
      .pipe(Effect.mapError(() => "Unavailable" as const));

    return yield* verify(scope, query, receipt, started);
  });
}

/** Check the current grant before each read and again before handing off any private data. */
export function bind<R>(input: YouTrackRequest, source: YouTrackSource<R>) {
  return Effect.gen(function* () {
    const request = yield* decode(input).pipe(Effect.mapError(() => "Selector" as const));
    const selected = target(request);
    if (!selected) return yield* Effect.fail("Selector" as const);

    const { scope, issueId, pageSize } = selected;
    const authorize = accessCheck(source, scope, issueId);
    const read = checkedRead(source, scope, authorize);

    const header = read({ kind: "issue", issueId });
    const page = (offset: number) => read({ kind: "comments", issueId, offset, limit: pageSize });

    return { ...selected, authorize, header, page };
  });
}
