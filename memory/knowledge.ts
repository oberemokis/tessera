import { sha256 } from "../digest.ts";
import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Result, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type Authorize, type Entry, validatedCatalog, lookup } from "./specifications.ts";

/** Identify the project and workspace for a knowledge snapshot. */
type Scope = {
  /** Specify which project the knowledge snapshot belongs to. */
  project: string;
  /** Specify which workspace the knowledge snapshot covers. */
  workspace: string;
};

/** Receive catalog entries by ID when file validation succeeds. */
type Catalog = Result.Result.Success<ReturnType<typeof validatedCatalog>>;

/** Specify one relation's type and target entry ID. */
type Relation = Entry["value"]["relations"][number];

/** Choose incoming for links to an entry or outgoing for links from it. */
type Direction =
  /** Select links that point to the current entry. */
  | "incoming"
  /** Select links that originate from the current entry. */
  | "outgoing";

/** Receive a link's direction, relation type, and neighboring entry ID. */
type Edge = {
  /** Indicate whether the link points toward or away from the entry. */
  direction: Direction;
  /** Identify the relation type that the source entry declares. */
  type: Relation["type"];
  /** Identify the source of an incoming link or target of an outgoing link. */
  id: string;
};

/** Supply a starting entry ID, direction, relation type, and neighbor limit. */
type Query = Edge & {
  /** Set an integer limit of 1 to 100 distinct neighbors. */
  limit: number;
};

/** Receive a catalog entry with its file hash and directional links. */
type Indexed = Entry & {
  /** Receive the SHA-256 hash of the entry's file contents. */
  hash: string;
  /** Receive both incoming and outgoing links for the entry. */
  edges: Edge[];
};

/** Receive a digest and indexed entries for a specific project and workspace. */
type Snapshot = Scope & {
  /** Receive a digest combining the manifest hash and entry hashes in catalog order. */
  digest: string;
  /** Look up indexed entries by ID within this snapshot. */
  rows: Map<string, Indexed>;
};

/** Trusted role projection and current authority for a whole requested subtree. */
export type Projection = {
  /** Supply 1 to 32 pointers identifying the requested document subtrees. */
  pointers: readonly string[];
  /** Supply a rule authorizing each subtree by entry ID, file path, and pointer. */
  authorize: Authorize;
  /** Set an integer limit of 1 to 1,048,576 bytes for serialized JSON. */
  bytes: number;
};

/** Queries signal unavailable context for missing, inconsistent, unauthorized, or oversized data. */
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

/**
 * Compare file contents with the snapshot, treating missing text as empty.
 * @param text Unmodified UTF-8 content, or undefined for a missing file.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
function digest(
  text:
    /** Supply the text to hash without modification. */
    | string
    /** Missing text produces the same digest as an empty string. */
    | undefined,
) {
  return sha256(text ?? "");
}

/** Follow a declared relation to the target in its source document. */
function outgoingEdge(type: Relation["type"], target: string): Edge {
  return {
    direction: "outgoing",
    type,
    id: target,
  };
}

/** Point the reverse edge back at the document that owns the relation. */
function incomingEdge(type: Relation["type"], owner: string): Edge {
  return {
    direction: "incoming",
    type,
    id: owner,
  };
}

/** Build a scoped snapshot with file hashes and links in both directions. */
function prepare(scope: Scope, files: ReadonlyMap<string, string>, catalog: Catalog): Snapshot {
  const rows = new Map<string, Indexed>();

  const identity = [digest(files.get("manifest.json"))];

  for (const [id, entry] of catalog) {
    const hash = digest(files.get(entry.path));

    identity.push(hash);

    rows.set(id, {
      ...entry,
      hash,
      edges: [],
    });
  }

  for (const [id, row] of rows) {
    for (const { type, target } of row.value.relations) {
      row.edges.push(outgoingEdge(type, target));

      rows.get(target)?.edges.push(incomingEdge(type, id));
    }
  }

  return {
    ...scope,
    digest: digest(identity.join("")),
    rows,
  };
}

/** Replace one snapshot's index in a transaction that serializes competing rebuilds. */
const rebuild = Effect.fn(function* ({ project, workspace, digest, rows }: Snapshot) {
  const sql = yield* SqlClient.SqlClient;

  // Serialize replacements of one snapshot, including the first insert.
  const key = JSON.stringify([project, workspace, digest]);

  yield* sql.withTransaction(
    Effect.gen(
      /** Lock the scoped snapshot, delete its rows, and insert replacement entries. */
      function* replaceSnapshotRows() {
        yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;

        yield* sql`delete from tessera_knowledge where project=${project} and workspace=${workspace} and snapshot=${digest}`;

        for (const [id, row] of rows) {
          yield* sql`insert into tessera_knowledge(project,workspace,snapshot,id,hash,document,edges)
    values(${project},${workspace},${digest},${id},${row.hash},${JSON.stringify(row.value)}::jsonb,${JSON.stringify(row.edges)}::jsonb)`;
        }
      },
    ),
  );
});

/** Receive a stored entry's ID, file hash, JSON document, and relations. */
type Stored = {
  /** Identify the stored entry within its workspace snapshot. */
  id: string;
  /** Receive the file hash stored alongside the indexed document. */
  hash: string;
  /** Receive the entry's stored content as a JSON document. */
  document: Schema.Json;
  /** Receive the stored incoming and outgoing links for this entry. */
  edges: Edge[];
};

/** Confirm the snapshot entry exists and matches the stored hash, document, and ordered links. */
function matches(
  stored: Stored,
  expected:
    /** Supply the indexed entry against which the stored record must match. */
    | Indexed
    /** A missing snapshot entry always prevents a match. */
    | undefined,
) {
  return (
    expected !== undefined &&
    stored.hash === expected.hash &&
    isDeepStrictEqual(stored.document, expected.value) &&
    isDeepStrictEqual(stored.edges, expected.edges)
  );
}

/** Return records by ID or report unavailable context for count or content mismatches. */
const verified = Effect.fn(function* (snapshot: Snapshot, ids: string[]) {
  const { project, workspace, digest, rows } = snapshot;

  const sql = yield* SqlClient.SqlClient;

  const records = yield* sql<Stored>`select id,hash,document,edges from tessera_knowledge
 where project=${project} and workspace=${workspace} and snapshot=${digest} and id in ${sql.in(ids)}`;

  if (records.length !== ids.length) {
    return yield* unavailable;
  }

  const found = new Map<string, Stored>();

  for (const record of records) {
    if (!matches(record, rows.get(record.id))) {
      return yield* unavailable;
    }

    found.set(record.id, record);
  }

  return found;
});

/**
 * Validate a positive count before using it as a limit.
 * @param n Requested count.
 * @param maximum Largest permitted count, inclusive.
 * @returns True for a safe integer between one and the ceiling.
 */
function bounded(n: number, maximum: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= maximum;
}

/** Require an existing entry and explicit role authorization for the requested subtree. */
function allowed(snapshot: Snapshot, id: string, pointer: string, role: Projection) {
  const entry = snapshot.rows.get(id);

  return (
    entry !== undefined &&
    role.authorize({
      id,
      path: entry.path,
      pointer,
    }) === true
  );
}

/** Return all requested fields or nothing for missing data, invalid counts, or denied access. */
function project(
  snapshot: Snapshot,
  record:
    /** Provide the stored record whose document supplies the requested fields. */
    | Stored
    /** A missing record yields no projected fields. */
    | undefined,
  role: Projection,
) {
  if (!record) {
    return undefined;
  }

  if (!bounded(role.pointers.length, 32)) {
    return undefined;
  }

  const fields = new Map<string, Schema.Json>();

  for (const pointer of role.pointers) {
    if (!allowed(snapshot, record.id, pointer, role)) {
      return undefined;
    }

    const value = lookup(record.document, pointer);
    if (value === undefined) {
      return undefined;
    }

    fields.set(pointer, value);
  }

  return Object.fromEntries(fields);
}

/** Require serialized JSON to fit the role's valid byte budget. */
function fits(value: unknown, role: Projection) {
  return bounded(role.bytes, 1048576) && Buffer.byteLength(JSON.stringify(value)) <= role.bytes;
}

/** Return verified, authorized fields within budget or report unavailable context. */
const context = Effect.fn(function* (snapshot: Snapshot, id: string, role: Projection) {
  const records = yield* verified(snapshot, [id]);

  const fields = project(snapshot, records.get(id), role);

  if (!fields) {
    return yield* unavailable;
  }

  if (!fits(fields, role)) {
    return yield* unavailable;
  }

  return fields;
});

/** Return distinct matching IDs or nothing for missing roots, invalid limits, or overflow. */
function neighbors(snapshot: Snapshot, query: Query) {
  const root = snapshot.rows.get(query.id);

  if (!root) {
    return undefined;
  }

  if (!bounded(query.limit, 100)) {
    return undefined;
  }

  const ids = new Set<string>();

  for (const edge of root.edges) {
    /** The link's direction or relation type differs from the query's. */
    function mismatchesDirectionOrType() {
      return edge.direction !== query.direction || edge.type !== query.type;
    }

    if (mismatchesDirectionOrType()) {
      continue;
    }

    ids.add(edge.id);
    if (ids.size > query.limit) {
      return undefined;
    }
  }

  return [...ids];
}

/** Always require a visible root; outgoing edges also belong to the root's projection. */
function mayTraverseRoot(snapshot: Snapshot, query: Query, role: Projection) {
  if (!allowed(snapshot, query.id, "/id", role)) {
    return false;
  }

  return query.direction !== "outgoing" || allowed(snapshot, query.id, "/relations", role);
}

/** Return verified neighbors with authorized fields within budget or report unavailable context. */
const related = Effect.fn(function* (snapshot: Snapshot, query: Query, role: Projection) {
  const ids = neighbors(snapshot, query);
  if (!ids) {
    return yield* unavailable;
  }

  const records = yield* verified(snapshot, [...new Set([query.id, ...ids])]);

  // Even the list of neighbors would disclose a hidden root.
  if (!mayTraverseRoot(snapshot, query, role)) {
    return yield* unavailable;
  }

  const results = [];

  /** Require relation access on the side that owns the edge before exposing its endpoint. */
  function neighborFields(id: string) {
    /** An incoming query lacks permission to read the neighboring entry's relations. */
    function lacksIncomingNeighborRelationAccess() {
      return query.direction === "incoming" && !allowed(snapshot, id, "/relations", role);
    }

    // An incoming edge belongs to the neighbor, not to the visible root.
    if (lacksIncomingNeighborRelationAccess()) {
      return undefined;
    }

    if (!allowed(snapshot, id, "/id", role)) {
      return undefined;
    }

    return project(snapshot, records.get(id), role);
  }

  for (const id of ids) {
    const fields = neighborFields(id);
    if (!fields) {
      return yield* unavailable;
    }

    results.push({
      id,
      fields,
    });
  }

  if (!fits(results, role)) {
    return yield* unavailable;
  }

  return results;
});

/** Bind rebuilds and mandatory queries to one freshly captured workspace snapshot. */
export function knowledge(scope: Scope, files: ReadonlyMap<string, string>) {
  /** Bind the digest, rebuild, and both queries to one catalog snapshot. */
  function bindKnowledgeSnapshot(catalog: Catalog) {
    const snapshot = prepare(scope, files, catalog);

    return {
      digest: snapshot.digest,
      rebuild: rebuild(snapshot),

      /** Retrieve authorized entry fields from the captured snapshot or report unavailable context. */
      context: (id: string, role: Projection) => context(snapshot, id, role),

      /** Copy the relation query and retrieve authorized neighbors from the captured snapshot. */
      related: (query: Query, role: Projection) =>
        related(
          snapshot,
          {
            ...query,
          },
          role,
        ),
    };
  }

  return Result.map(validatedCatalog(files), bindKnowledgeSnapshot);
}
