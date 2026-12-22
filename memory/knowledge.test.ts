import { repositoryGit as git } from "../workspace/git-fixture.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { type Authorize, openSpecifications } from "./specifications.ts";
import { knowledge, migrateKnowledge } from "./knowledge.ts";

const scope = {
  project: "p",
  workspace: "left",
};

/** Authorize every request for access to specification fields. */
const grant = () => true;

const role = {
  pointers: ["/title"],
  authorize: grant,
  bytes: 1024,
};

const query = {
  id: "REQ",
  direction: "outgoing",
  type: "verified-by",
  limit: 1,
} as const;

/** Build a manifest and three specifications, defaulting the requirement title to Resume. */
function files(title = "Resume") {
  const base = {
    schemaVersion: 1,
    kind: "scenario",
    status: "accepted",
    relations: [],
  };

  /** Return a document ID and its corresponding JSON file path. */
  function createManifestEntry(id: string) {
    return {
      id,
      path: id + ".json",
    };
  }

  /** Pair each of the three document IDs with its JSON file path. */
  function buildManifestEntries() {
    return ["REQ", "TEST", "OTHER"].map(createManifestEntry);
  }

  const documents = buildManifestEntries();

  const relations = [
    {
      type: "verified-by",
      target: "TEST",
    },
    {
      type: "affects",
      target: "OTHER",
    },
  ];

  return new Map([
    [
      "manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        documents,
      }),
    ],
    [
      "REQ.json",
      JSON.stringify({
        ...base,
        id: "REQ",
        kind: "requirement",
        title,
        relations,
      }),
    ],
    [
      "TEST.json",
      JSON.stringify({
        ...base,
        id: "TEST",
        title: "Retry",
      }),
    ],
    [
      "OTHER.json",
      JSON.stringify({
        ...base,
        id: "OTHER",
        title: "Unrelated",
      }),
    ],
  ]);
}

/** Commit the sample specifications, clone the repository, and return the clone path. */
function repositories(root: string) {
  const other = join(root, "copy");

  git(root, "init", "-q");

  for (const [name, text] of files()) {
    writeFileSync(join(root, name), text);
  }

  git(root, "add", "*.json");

  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );

  git(root, "clone", "-q", root, other);

  return other;
}

/**
 * Change the requirement in one working tree without moving its commit.
 * @param root - Checkout receiving the local edit.
 * @param title - Requirement title specific to that workspace.
 * @returns Nothing; a write failure fails the fixture.
 */
function editRequirement(root: string, title: string) {
  writeFileSync(join(root, "REQ.json"), files(title).get("REQ.json") ?? "");
}

/**
 * Collect only files in the fixture catalog.
 * @param read - Resolve one relative file name in the selected tree.
 * @returns Manifest and document contents keyed by file name.
 */
function snapshot(read: (name: string) => string) {
  const source = new Map<string, string>();

  for (const name of files().keys()) {
    source.set(name, read(name));
  }

  return source;
}

/** Include edits in the workspace even when its HEAD matches another tree. */
function workingFiles(root: string) {
  /** Read the current bytes of this fixture document as UTF-8. */
  function read(name: string) {
    return readFileSync(join(root, name), "utf8");
  }

  return snapshot(read);
}

/** Read the committed tree independently of any dirty workspace files. */
function committedFiles(root: string) {
  /** Resolve a path in HEAD, ignoring edits to the corresponding file. */
  function read(name: string) {
    return git(root, "show", "HEAD:" + name);
  }

  return snapshot(read);
}

postgresSuite(
  "snapshot knowledge",
  /** The knowledge index isolates workspaces, restricts reads, and rejects inconsistent snapshots. */
  function verifySnapshotKnowledge({ database }) {
    beforeEach(
      /** Apply knowledge database migrations before each test. */
      async function migrateKnowledgeTables() {
        await database().runPromise(migrateKnowledge);
      },
    );

    test(
      "separate dirty trees at one commit and rebuild only committed specifications",
      /** Workspaces sharing a commit retain separate edits, while committed rebuilds ignore unlisted files. */
      async function isolateWorkspaceEdits() {
        const root = mkdtempSync(join(tmpdir(), "knowledge-"));

        try {
          const copy = repositories(root);

          const originalCommit = git(root, "rev-parse", "HEAD");

          const clonedCommit = git(copy, "rev-parse", "HEAD");

          expectMatchingCommits(clonedCommit, originalCommit);

          editRequirement(root, "Left");

          editRequirement(copy, "Right");

          const db = database();

          const left = Result.getOrThrow(knowledge(scope, workingFiles(root)));

          const right = Result.getOrThrow(
            knowledge(
              {
                ...scope,
                workspace: "right",
              },
              workingFiles(copy),
            ),
          );

          await Promise.all([
            db.runPromise(left.rebuild),
            db.runPromise(right.rebuild),
            db.runPromise(left.rebuild),
          ]);

          expectRequirementTitle(await db.runPromise(left.context("REQ", role)), {
            "/title": "Left",
          });

          expectRequirementTitle(await db.runPromise(right.context("REQ", role)), {
            "/title": "Right",
          });

          const sql = await db.runPromise(SqlClient.SqlClient);

          await db.runPromise(sql`truncate tessera_knowledge`);

          const source = committedFiles(root);

          source.set("local-status.json", '{"run":"secret"}');

          const clean = Result.getOrThrow(knowledge(scope, source));

          await db.runPromise(clean.rebuild);

          const exact = Result.getOrThrow(openSpecifications(source, grant));

          expectRequirementTitle(await db.runPromise(clean.context("REQ", role)), {
            "/title": Result.getOrThrow(exact("REQ", "/title")),
          });

          expectOnlyManifestDocuments(
            await db.runPromise(sql`select id from tessera_knowledge order by id`),
            [
              {
                id: "OTHER",
              },
              {
                id: "REQ",
              },
              {
                id: "TEST",
              },
            ],
          );

          expectNoJournalTable(
            await db.runPromise(sql`select to_regclass('tessera_journal') as journal`),
            [
              {
                journal: null,
              },
            ],
          );
        } finally {
          rmSync(root, {
            recursive: true,
            force: true,
          });
        }
      },
      30000,
    );

    /**
     * Check that both dirty trees started at the same commit.
     * @param observed - The revision checked out by the clone.
     * @param expected - The original fixture revision.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectMatchingCommits(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /**
     * Match exactly the requirement fields visible in this snapshot.
     * @param observed - Context returned for the requirement.
     * @param expected - Title projection for the selected working tree or commit.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectRequirementTitle(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The rebuilt index contains exactly the three manifest documents and excludes local status. */
    function expectOnlyManifestDocuments(
      observed: readonly SqlConnection.Row[],
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /** The knowledge rebuild leaves the database without a journal table. */
    function expectNoJournalTable(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "project only authorized fields and bound typed neighbors in both directions",
      /** Queries follow verification links in either direction and enforce field permissions and limits. */
      async function limitRelatedDocumentReads() {
        const index = Result.getOrThrow(knowledge(scope, files()));

        const db = database();

        await db.runPromise(index.rebuild);

        expectRelatedDocuments(await db.runPromise(index.related(query, role)), [
          {
            id: "TEST",
            fields: {
              "/title": "Retry",
            },
          },
        ]);

        expectRelatedDocuments(
          await db.runPromise(
            index.related(
              {
                ...query,
                id: "TEST",
                direction: "incoming",
              },
              role,
            ),
          ),
          [
            {
              id: "REQ",
              fields: {
                "/title": "Resume",
              },
            },
          ],
        );

        for (const policy of [
          {
            ...role,
            bytes: 2,
          },
          {
            ...role,
            pointers: ["/absent"],
          },
          {
            ...role,
            /** Reject any field of the protected neighbor. */
            authorize: function excludeVerifier({ id }: Parameters<Authorize>[0]) {
              return id !== "TEST";
            },
          },
        ]) {
          expectKnowledgeFailure(await db.runPromise(Effect.flip(index.related(query, policy))), {
            _tag: "ContextUnavailable",
          });
        }
      },
    );

    /**
     * Check the complete ordered list of authorized neighbors and their visible fields.
     * @param observed - Documents reached through the requested relation.
     * @param expected - Expected neighbor IDs and field projections.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectRelatedDocuments(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /**
     * Check the reason why the requested knowledge cannot be delivered.
     * @param observed - Knowledge lookup result.
     * @param expected - Required failure fields.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectKnowledgeFailure(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "recheck the root and relation owner when reusing the same knowledge index",
      /** Revoke each grant after a successful read without rebuilding or changing the edge. */
      async function revokeTraversalGrants() {
        const db = database();

        const index = Result.getOrThrow(knowledge(scope, files()));

        await db.runPromise(index.rebuild);

        let withheld:
          /** The field whose permission was revoked on the requirement. */
          | string
          /** All fields remain accessible. */
          | undefined;

        /** Only REQ owns the declared relation, even when TEST is the starting entry. */
        function allowField({ id, pointer }: Parameters<Authorize>[0]) {
          return id !== "REQ" || pointer !== withheld;
        }

        const policy = {
          ...role,
          authorize: allowField,
        };

        const outgoing = index.related(query, policy);

        const incoming = index.related(
          {
            ...query,
            id: "TEST",
            direction: "incoming",
          },
          policy,
        );

        const targets = await db.runPromise(outgoing);

        expectRelatedDocuments(targets, [
          {
            id: "TEST",
            fields: {
              "/title": "Retry",
            },
          },
        ]);

        withheld = "/id";

        const hiddenRoot = await db.runPromise(Effect.flip(outgoing));

        expectKnowledgeFailure(hiddenRoot, {
          _tag: "ContextUnavailable",
        });

        withheld = undefined;

        const origins = await db.runPromise(incoming);

        expectRelatedDocuments(origins, [
          {
            id: "REQ",
            fields: {
              "/title": "Resume",
            },
          },
        ]);

        withheld = "/relations";

        const hiddenTarget = await db.runPromise(Effect.flip(outgoing));

        expectKnowledgeFailure(hiddenTarget, {
          _tag: "ContextUnavailable",
        });

        const hiddenOrigin = await db.runPromise(Effect.flip(incoming));

        expectKnowledgeFailure(hiddenOrigin, {
          _tag: "ContextUnavailable",
        });
      },
    );

    test(
      "fail mandatory reads on scope, content or graph drift and repair by rebuilding",
      /** Reads fail on scope, content, or relationship mismatches; rebuilding restores valid context. */
      async function repairStaleKnowledge() {
        const db = database();

        const index = Result.getOrThrow(knowledge(scope, files()));

        await db.runPromise(index.rebuild);

        for (const other of [
          knowledge(
            {
              ...scope,
              project: "q",
            },
            files(),
          ),
          knowledge(
            {
              ...scope,
              workspace: "w",
            },
            files(),
          ),
          knowledge(scope, files("edited")),
        ]) {
          const stale = Result.getOrThrow(other);

          expectKnowledgeFailure(await db.runPromise(Effect.flip(stale.context("TEST", role))), {
            _tag: "ContextUnavailable",
          });
        }

        const sql = await db.runPromise(SqlClient.SqlClient);

        await db.runPromise(sql`delete from tessera_knowledge where id='TEST'`);

        expectKnowledgeFailure(await db.runPromise(Effect.flip(index.related(query, role))), {
          _tag: "ContextUnavailable",
        });

        await db.runPromise(index.rebuild);

        await db.runPromise(sql`update tessera_knowledge set document='{}' where id='REQ'`);

        expectKnowledgeFailure(await db.runPromise(Effect.flip(index.context("REQ", role))), {
          _tag: "ContextUnavailable",
        });

        await db.runPromise(index.rebuild);

        expectRequirementTitle(await db.runPromise(index.context("REQ", role)), {
          "/title": "Resume",
        });
      },
    );

    test(
      "roll back a partial replacement and reject altered hashes and edges",
      /** Failed rebuilds preserve prior data, and reads reject altered links and hashes. */
      async function rollBackFailedRebuild() {
        const db = database();

        const sql = await db.runPromise(SqlClient.SqlClient);

        const index = Result.getOrThrow(knowledge(scope, files()));

        await db.runPromise(index.rebuild);

        await db.runPromise(
          sql`alter table tessera_knowledge add constraint reject_test check(id<>'TEST') not valid`,
        );

        await expectRebuildFailure(db.runPromise(index.rebuild), "SqlError");

        expectRelatedDocuments(await db.runPromise(index.related(query, role)), [
          {
            id: "TEST",
            fields: {
              "/title": "Retry",
            },
          },
        ]);

        await db.runPromise(sql`update tessera_knowledge set edges='[]' where id='REQ'`);

        expectKnowledgeFailure(await db.runPromise(Effect.flip(index.related(query, role))), {
          _tag: "ContextUnavailable",
        });

        await db.runPromise(sql`update tessera_knowledge set hash='invalid' where id='OTHER'`);

        expectKnowledgeFailure(await db.runPromise(Effect.flip(index.context("OTHER", role))), {
          _tag: "ContextUnavailable",
        });
      },
    );

    /** The rebuild fails when a database constraint rejects TEST. */
    async function expectRebuildFailure(observed: Promise<void>, expected: string) {
      await expect(observed).rejects.toMatchObject({
        _tag: expected,
      });
    }

    test(
      "reject overflow rather than silently dropping a required neighbor",
      /** Queries fail rather than omit required neighbors beyond the requested limit. */
      async function rejectNeighborOverflow() {
        const source = files();

        const text = source.get("REQ.json") ?? "";

        source.set("REQ.json", text.replace("affects", "verified-by"));

        const index = Result.getOrThrow(knowledge(scope, source));

        const db = database();

        await db.runPromise(index.rebuild);

        expectKnowledgeFailure(await db.runPromise(Effect.flip(index.related(query, role))), {
          _tag: "ContextUnavailable",
        });

        expectBothVerifiers(
          await db.runPromise(
            index.related(
              {
                ...query,
                limit: 2,
              },
              role,
            ),
          ),
          2,
        );
      },
    );

    /** The query returns two related documents when the limit is two. */
    function expectBothVerifiers(observed: unknown, expected: number) {
      expect(observed).toHaveLength(expected);
    }
  },
);
