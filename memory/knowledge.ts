import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Result, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type Authorize, type Entry, validatedCatalog, lookup } from "./specifications.ts";

type Scope = { project: string; workspace: string };
type Catalog = Result.Result.Success<ReturnType<typeof validatedCatalog>>;
type Relation = Entry["value"]["relations"][number];
type Direction = "incoming" | "outgoing";
type Edge = { direction: Direction; type: Relation["type"]; id: string };
type Query = Edge & { limit: number };
type Indexed = Entry & { hash: string; edges: Edge[] };
type Snapshot = Scope & { digest: string; rows: Map<string, Indexed> };

/** Trusted role projection and current authority for a whole requested subtree. */
export type Projection = { pointers: readonly string[]; authorize: Authorize; bytes: number };

class ContextUnavailable extends Data.TaggedError("ContextUnavailable") {}
const unavailable = Effect.fail(new ContextUnavailable());

/** Install the disposable index independently of the execution journal. */
export const migrateKnowledge = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table if not exists tessera_knowledge(
 project text, workspace text, snapshot text, id text,
 hash text not null, document jsonb not null, edges jsonb not null,
 primary key(project,workspace,snapshot,id))`;
});

function digest(text: string | undefined) {
  return createHash("sha256")
    .update(text ?? "")
    .digest("hex");
}

function prepare(scope: Scope, files: ReadonlyMap<string, string>, catalog: Catalog): Snapshot {
  const rows = new Map<string, Indexed>();
  const identity = [digest(files.get("manifest.json"))];

  for (const [id, entry] of catalog) {
    const hash = digest(files.get(entry.path));
    identity.push(hash);
    rows.set(id, { ...entry, hash, edges: [] });
  }

  for (const [id, row] of rows) {
    for (const { type, target } of row.value.relations) {
      row.edges.push({ direction: "outgoing", type, id: target });
      rows.get(target)?.edges.push({ direction: "incoming", type, id });
    }
  }

  return { ...scope, digest: digest(identity.join("")), rows };
}

const rebuild = Effect.fn(function* ({ project, workspace, digest, rows }: Snapshot) {
  const sql = yield* SqlClient.SqlClient;
  // Serialize replacements of one snapshot, including the first insert.
  const key = JSON.stringify([project, workspace, digest]);

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
      yield* sql`delete from tessera_knowledge where project=${project} and workspace=${workspace} and snapshot=${digest}`;

      for (const [id, row] of rows) {
        yield* sql`insert into tessera_knowledge(project,workspace,snapshot,id,hash,document,edges)
    values(${project},${workspace},${digest},${id},${row.hash},${JSON.stringify(row.value)}::jsonb,${JSON.stringify(row.edges)}::jsonb)`;
      }
    }),
  );
});

type Stored = { id: string; hash: string; document: Schema.Json; edges: Edge[] };

function matches(stored: Stored, expected: Indexed | undefined) {
  return (
    expected !== undefined &&
    stored.hash === expected.hash &&
    isDeepStrictEqual(stored.document, expected.value) &&
    isDeepStrictEqual(stored.edges, expected.edges)
  );
}

const verified = Effect.fn(function* (snapshot: Snapshot, ids: string[]) {
  const { project, workspace, digest, rows } = snapshot;
  const sql = yield* SqlClient.SqlClient;
  const records = yield* sql<Stored>`select id,hash,document,edges from tessera_knowledge
 where project=${project} and workspace=${workspace} and snapshot=${digest} and id in ${sql.in(ids)}`;

  if (records.length !== ids.length) return yield* unavailable;
  const found = new Map<string, Stored>();

  for (const record of records) {
    if (!matches(record, rows.get(record.id))) return yield* unavailable;

    found.set(record.id, record);
  }

  return found;
});

function bounded(n: number, maximum: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= maximum;
}

function allowed(snapshot: Snapshot, id: string, pointer: string, role: Projection) {
  const entry = snapshot.rows.get(id);

  return entry !== undefined && role.authorize({ id, path: entry.path, pointer }) === true;
}

function project(snapshot: Snapshot, record: Stored | undefined, role: Projection) {
  if (!record || !bounded(role.pointers.length, 32)) return undefined;

  const fields = new Map<string, Schema.Json>();
  for (const pointer of role.pointers) {
    if (!allowed(snapshot, record.id, pointer, role)) return undefined;

    const value = lookup(record.document, pointer);
    if (value === undefined) return undefined;

    fields.set(pointer, value);
  }

  return Object.fromEntries(fields);
}

function fits(value: unknown, role: Projection) {
  return bounded(role.bytes, 1048576) && Buffer.byteLength(JSON.stringify(value)) <= role.bytes;
}

const context = Effect.fn(function* (snapshot: Snapshot, id: string, role: Projection) {
  const records = yield* verified(snapshot, [id]);
  const fields = project(snapshot, records.get(id), role);
  if (!fields || !fits(fields, role)) return yield* unavailable;

  return fields;
});

function neighbors(snapshot: Snapshot, query: Query) {
  const root = snapshot.rows.get(query.id);
  if (!root || !bounded(query.limit, 100)) return undefined;

  const ids = new Set<string>();
  for (const edge of root.edges) {
    if (edge.direction !== query.direction || edge.type !== query.type) continue;

    ids.add(edge.id);
    if (ids.size > query.limit) return undefined;
  }

  return [...ids];
}

const related = Effect.fn(function* (snapshot: Snapshot, query: Query, role: Projection) {
  const ids = neighbors(snapshot, query);
  if (!ids) return yield* unavailable;

  const records = yield* verified(snapshot, [...new Set([query.id, ...ids])]);
  if (!allowed(snapshot, query.id, "/id", role)) return yield* unavailable;
  if (query.direction === "outgoing" && !allowed(snapshot, query.id, "/relations", role))
    return yield* unavailable;

  const results = [];
  for (const id of ids) {
    if (query.direction === "incoming" && !allowed(snapshot, id, "/relations", role))
      return yield* unavailable;
    if (!allowed(snapshot, id, "/id", role)) return yield* unavailable;

    const fields = project(snapshot, records.get(id), role);
    if (!fields) return yield* unavailable;

    results.push({ id, fields });
  }

  if (!fits(results, role)) return yield* unavailable;

  return results;
});

/** Bind rebuilds and mandatory queries to one freshly captured workspace snapshot. */
export function knowledge(scope: Scope, files: ReadonlyMap<string, string>) {
  return Result.map(validatedCatalog(files), (catalog) => {
    const snapshot = prepare(scope, files, catalog);

    return {
      digest: snapshot.digest,
      rebuild: rebuild(snapshot),
      context: (id: string, role: Projection) => context(snapshot, id, role),
      related: (query: Query, role: Projection) => related(snapshot, { ...query }, role),
    };
  });
}
