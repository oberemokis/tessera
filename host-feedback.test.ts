import { Effect, Exit, Result, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import type { FeedbackReason, FeedbackReceipt } from "./core/host-feedback.ts";
import type { SavedIssue } from "./memory/repository-issue.ts";
import {
  feedbackPlan,
  previewFeedback,
  publishFeedback,
  type ChangeComment,
  type ChangeFinding,
  type FeedbackPreview,
  type FeedbackServices,
  type IssueUpdate,
} from "./orchestration/host-feedback.ts";
import { expectPublishedOnce, expectUnsentRefusal } from "./host-outcome-fixture.ts";
import {
  checkThenChange,
  countingStore,
  expectCheckedLast,
  revokingStore,
  storeAfterReadChecks,
  watchLastCheck,
} from "./last-check-fixture.ts";
import {
  approveWrite,
  callerSteppingBeforeFacts,
  callerOnceAt,
  ownerServices,
  projectId,
  replaceDecisions,
  savedBinding,
  withdrawDecision,
  withdrawDecisionAndReadAccess,
  type OwnerAuthority,
  type OwnerFacts,
} from "./owner-fixture.ts";
import { AccessDenied } from "./policies/access.ts";
import { isOwnEcho } from "./policies/host-feedback.ts";
import { markerOf } from "./policies/review-request.ts";
import {
  changedPath,
  feedbackChange,
  feedbackHost,
  feedbackIssue,
  feedbackRevision,
  unshownPath,
} from "./runtime/host-feedback-fixture.ts";
import {
  firstSite,
  readersWereReadLast,
  repositoryServers,
  syntheticToken,
} from "./runtime/repository-host-fixture.ts";
import {
  addressFlaws,
  reviewTarget,
  type HostForm,
  type WriteMode,
} from "./runtime/review-request-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { readFeedbackReceipts, recordFeedback } from "./state/postgres-feedback.ts";

/** Withdraw the decisions of a call and end the read access to its repository. */
const withdrawTargetDecisionAndAccess = withdrawDecisionAndReadAccess(reviewTarget.alias);

/** Start the controlled servers. They close when the test ends. */
function openServers() {
  const scope = Effect.runSync(Scope.make());

  /** Close the servers. */
  function close() {
    return Effect.runPromise(Scope.close(scope, Exit.void));
  }

  onTestFinished(close);

  return Effect.runPromise(Scope.provide(repositoryServers(), scope));
}

/** Build a host with an issue and a change, and save the binding of its repository. */
async function openWorld(form: HostForm) {
  const servers = await openServers();

  const { host, forge, route } = feedbackHost(servers, form);

  const facts: OwnerFacts = {
    role: "implementer",
    readable: new Set([reviewTarget.alias]),
  };

  const destination = await savedBinding(host, facts, {
    alias: reviewTarget.alias,
  });

  return {
    form,
    servers,
    host,
    forge,
    route,
    facts,
    destination,
    webAddress: `${servers.first.origin}/${reviewTarget.path.join("/")}`,
  };
}

/** Receive the host and the binding of one test. */
type World = Awaited<ReturnType<typeof openWorld>>;

/** Receive any request of a publication. */
type Publication =
  /** Report on the issue of the run. */
  | IssueUpdate
  /** Comment on a change as a whole. */
  | ChangeComment
  /** Comment on one line of a change. */
  | ChangeFinding;

/** Fill the fields that every request shares. */
function commandFor({ destination }: World, name: string) {
  return {
    projectId,
    actorId: "ACTOR-owner",
    requestId: `REQUEST-${name}`,
    runId: "RUN-a",
    destination,
    visibility: "private",
  } as const;
}

/** Ask to report on the issue. */
function issueUpdate(world: World, changes: Partial<IssueUpdate> = {}): IssueUpdate {
  return {
    ...commandFor(world, "update"),
    kind: "issue.update",
    executionId: "EXECUTION-a",
    update: "progress",
    issue: feedbackIssue,
    revision: feedbackRevision(world.form).head,
    text: "The journal reads entries.",
    ...changes,
  };
}

/** Ask to comment on the change. */
function changeComment(world: World, changes: Partial<ChangeComment> = {}): ChangeComment {
  return {
    ...commandFor(world, "comment"),
    kind: "change.comment",
    change: feedbackChange,
    revision: feedbackRevision(world.form),
    text: "The change reads well.",
    ...changes,
  };
}

/** Ask to comment on the added line of the change. */
function changeFinding(world: World, changes: Partial<ChangeFinding> = {}): ChangeFinding {
  return {
    ...commandFor(world, "finding"),
    kind: "change.finding",
    change: feedbackChange,
    revision: feedbackRevision(world.form),
    position: {
      path: changedPath,
      side: "new",
      line: 5,
    },
    text: "The limit is unused.",
    ...changes,
  };
}

/** Receive the captured issue of one start. */
type Captured = {
  /** Name the actor who started the run. */
  readonly actorId: string;

  /** Hold the issue as the start stored it. */
  readonly source: SavedIssue;
};

/** Capture the issue of the destination, as the start of the run stored it. */
function capturedSource({ destination, webAddress }: World): Captured {
  return {
    actorId: "ACTOR-owner",
    source: {
      version: 1,
      binding: destination,
      issue: {
        kind: "issue",
        id: feedbackIssue.id,
        number: feedbackIssue.number,
        url: `${webAddress}/issues/${feedbackIssue.number}`,
        state: "open",
        confidential: false,
      },
      contentVersion: "d".repeat(64),
      observedAt: 0,
      coverage: {
        restarted: false,
        pages: 1,
        comments: 0,
      },
      statements: [],
    },
  };
}

/** Supply the real store and the present facts, with some services replaced. */
function servicesFor(
  world: World,
  authority: OwnerAuthority,
  changes: Partial<FeedbackServices> = {},
): FeedbackServices {
  /** Supply the sound source of the run. */
  function source() {
    return Effect.succeed(capturedSource(world));
  }

  return {
    ...ownerServices(world.facts, authority),
    host: world.host,
    routes: [world.route(projectId)],
    source,
    record: recordFeedback,
    ...changes,
  };
}

/** Replace the source that the services report. */
function sourceOf(captured: Captured | null): Partial<FeedbackServices> {
  /** Supply the replaced source. */
  function source() {
    return Effect.succeed(captured);
  }

  return {
    source,
  };
}

/** Receive the database of the suite. */
type Database = DatabaseFixture["database"];

/** Approve the exact bytes that a request plans now. */
function approve(database: Database, request: Publication) {
  return approveWrite(database, Result.getOrThrow(feedbackPlan(request)).intent);
}

/** Publish with an approval and receive the result of the call. */
function publish(
  database: Database,
  world: World,
  request: Publication,
  authority: OwnerAuthority,
  changes: Partial<FeedbackServices> = {},
) {
  return database().runPromise(
    Effect.result(publishFeedback(request, authority, servicesFor(world, authority, changes))),
  );
}

/** Approve and publish one request, and receive its receipt. */
async function publishApproved(database: Database, world: World, request: Publication) {
  const authority = await approve(database, request);

  return Result.getOrThrow(await publish(database, world, request, authority));
}

/** Preview one request with the facts of this moment. */
function preview(
  database: Database,
  world: World,
  request: Publication,
  authority: OwnerAuthority,
  changes: Partial<FeedbackServices> = {},
) {
  return database().runPromise(
    Effect.result(previewFeedback(request, servicesFor(world, authority, changes))),
  );
}

/** Run a step with each read of the host that follows the write. */
function duringLaterLook({ host, forge }: World, step: () => void) {
  let looks = 0;

  const fetch = new Proxy(host.fetch, {
    /** Run the step before a read that follows the write, then send the request. */
    apply(target, self, parameters: [URL, RequestInit]) {
      const [, { method }] = parameters;

      const written = forge.writes().length > 0;

      const later = written && method !== "POST";

      if (later) {
        looks += 1;

        step();
      }

      return Reflect.apply(target, self, parameters);
    },
  });

  /** Count the reads after the write. */
  function count() {
    return looks;
  }

  return {
    services: {
      host: {
        ...host,
        fetch,
      },
    },
    count,
  };
}

/** Show the address of every general comment with a character put into it. */
function markingAddresses({ host }: World, inserted: string) {
  let marked = 0;

  const fetch = new Proxy(host.fetch, {
    /** Send the request and put the character into its answer. */
    async apply(target, self, parameters: [URL, RequestInit]) {
      const response: Response = await Reflect.apply(target, self, parameters);

      const text = await response.text();

      const distorted = text.replaceAll("#issuecomment-", `${inserted}#issuecomment-`);

      const changed = distorted !== text;

      if (changed) {
        marked += 1;
      }

      const headers = new Headers(response.headers);

      headers.delete("content-length");

      return new Response(distorted, {
        status: response.status,
        headers,
      });
    },
  });

  /** Count the answers that showed a marked address. */
  function count() {
    return marked;
  }

  return {
    services: {
      host: {
        ...host,
        fetch,
      },
    },
    count,
  };
}

/** Read the refused writes and outcomes of one request. */
function hostRefusals(database: Database, { requestId }: Publication) {
  return database().runPromise(
    Effect.gen(
      /** Read the audit entries of the request. */
      function* readEntries() {
        const sql = yield* SqlClient.SqlClient;

        return yield* sql`select actor_id,event,result,reason from tessera_audit
          where request_id=${requestId} and event in ('write','result') order by id`;
      },
    ),
  );
}

/** Read the state of each operation and every stored receipt of feedback. */
function storedOutcomes(database: Database) {
  return database().runPromise(
    Effect.gen(
      /** Read both tables. */
      function* readOutcomes() {
        const sql = yield* SqlClient.SqlClient;

        return {
          states: yield* sql`select state from tessera_host_operations`,
          receipts: yield* sql`select * from tessera_feedback_receipts`,
        };
      },
    ),
  );
}

/** Read every row that a publication can write, as one text. */
async function storedRows(database: Database) {
  const rows = await database().runPromise(
    Effect.gen(
      /** Read the four tables. */
      function* readTables() {
        const sql = yield* SqlClient.SqlClient;

        return {
          operations: yield* sql`select * from tessera_host_operations`,
          audit: yield* sql`select * from tessera_audit`,
          approvals: yield* sql`select * from tessera_approvals order by 1,2`,
          receipts: yield* sql`select * from tessera_feedback_receipts`,
        };
      },
    ),
  );

  /** Write an integer of the database as text. */
  function readable(_key: string, value: unknown) {
    return typeof value === "bigint" ? String(value) : value;
  }

  return {
    text: JSON.stringify(rows, readable),
    operations: rows.operations.length,
    approvals: JSON.stringify(rows.approvals, readable),
  };
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require an exact value without any further key, also one that holds nothing. */
function expectExactly(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require values to be absent from a text. */
function expectWithout(text: string, secrets: readonly string[]) {
  for (const secret of secrets) {
    expect(text).not.toContain(secret);
  }
}

/** Require a call that published nothing. */
function expectUnpublished(observed: unknown) {
  expect(observed).not.toMatchObject({
    success: {
      result: "published",
    },
  });
}

/** Require a denied read. */
function expectDenied(observed: unknown) {
  expect(observed).toBeInstanceOf(AccessDenied);
}

/** Match an address that names one comment. */
function expectAddress(id: string): unknown {
  return expect.stringContaining(id);
}

/** Write the body as the host must hold it after an operation wrote it. */
function markedBody(body: string, operationId: string | null) {
  return `${body}\n\n<!-- tessera-operation:${markerOf(String(operationId))} -->`;
}

/** Read the body that a request plans, without a marker. */
function plannedBody(request: Publication) {
  return Result.getOrThrow(feedbackPlan(request)).body;
}

/** Read the first comment of the host. */
function firstComment({ forge }: World) {
  const [comment] = forge.comments();

  if (!comment) {
    throw Error("The host has no comment");
  }

  return comment;
}

/** Name both wire formats. */
const forms: readonly {
  /** Select the wire format. */
  readonly form: HostForm;
}[] = [
  {
    form: "github",
  },
  {
    form: "gitlab",
  },
];

/** Describe one kind in one wire format. */
type KindCase = {
  /** Select the wire format. */
  readonly form: HostForm;

  /** Name the kind. */
  readonly kind: Publication["kind"];

  /** Build the request. */
  readonly build: (world: World) => Publication;

  /** Receive whether the host shows the line as outdated. */
  readonly outdated: boolean | null;
};

const kindCases: readonly KindCase[] = forms.flatMap(
  /** Publish every kind in one format. */
  function casesOf({ form }): readonly KindCase[] {
    return [
      {
        form,
        kind: "issue.update",
        build: issueUpdate,
        outdated: false,
      },
      {
        form,
        kind: "change.comment",
        build: changeComment,
        outdated: false,
      },
      {
        form,
        kind: "change.finding",
        build: changeFinding,
        outdated: form === "github" ? false : null,
      },
    ];
  },
);

/** List the kinds other than the given one. */
function kindsBeside(kind: Publication["kind"]) {
  const kinds: readonly Publication["kind"][] = [
    "issue.update",
    "change.comment",
    "change.finding",
  ];

  return kinds.filter(
    /** Leave out the given kind. */
    function isOther(other) {
      return other !== kind;
    },
  );
}

/** List the cases of one wire format for the kinds other than the given one. */
function casesBeside(form: HostForm, kind: Publication["kind"]) {
  const others = kindsBeside(kind);

  return kindCases.filter(
    /** Keep the wire format and leave out the given kind. */
    function isOtherCase(candidate) {
      return candidate.form === form && others.includes(candidate.kind);
    },
  );
}

/** Repeat each row of a table for both wire formats. */
function atBothHosts<Row>(rows: readonly Row[]) {
  return rows.flatMap(
    /** Add each wire format to one row. */
    function repeatRow(row) {
      return forms.map(
        /** Add one wire format. */
        function addForm({ form }) {
          return {
            ...row,
            form,
          };
        },
      );
    },
  );
}

/** Describe a cause that stops a publication before its write. */
type Refusal = {
  /** Name the cause in the title. */
  readonly cause: string;

  /** Select the wire format. */
  readonly form: HostForm;

  /** Name the reported reason. */
  readonly reason: FeedbackReason;

  /** Build the request with the fault or beside it. */
  readonly build: (world: World) => Publication;

  /** Introduce the cause on the host and return its removal. */
  readonly arrange: (world: World) => () => void;

  /** Build the replaced services. */
  readonly services?: (world: World) => Partial<FeedbackServices>;

  /** Build the accepted neighbour of a faulty request. */
  readonly accepted?: (world: World) => Publication;
};

/** Leave the host as it is. */
function keepHost() {
  /** Restore nothing. */
  return function restoreNothing() {};
}

/** Change the issue and restore it later. */
function alterIssue(changes: Parameters<World["forge"]["changeIssue"]>[0]) {
  /** Apply the change to one host. */
  return function arrange({ forge }: World) {
    forge.changeIssue(changes);

    /** Put the issue back. */
    return function restore() {
      forge.changeIssue({
        id: feedbackIssue.id,
        state: "open",
        locked: false,
        confidential: false,
      });
    };
  };
}

/** Change the change and restore it later. */
function alterChange(changes: Parameters<World["forge"]["changeChange"]>[0]) {
  /** Apply the change to one host. */
  return function arrange({ forge, form }: World) {
    forge.changeChange(changes);

    /** Put the change back. */
    return function restore() {
      forge.changeChange({
        id: feedbackChange.id,
        state: "open",
        locked: false,
        revision: feedbackRevision(form),
      });
    };
  };
}

/** Move one commit of the change. */
function moveCommit(commit: "head" | "base") {
  /** Apply the move to one host. */
  return function arrange(world: World) {
    const revision = {
      ...feedbackRevision(world.form),
      [commit]: "e".repeat(40),
    };

    return alterChange({
      revision,
    })(world);
  };
}

/** Open the repository to everybody and close it again. */
function publishRepository({ forge }: World) {
  forge.setVisibility("public");

  /** Make the repository private again. */
  return function restore() {
    forge.setVisibility("private");
  };
}

/** Ask for a finding on one line. */
function findingAt(path: string, side: "old" | "new", line: number) {
  /** Build the request for one host. */
  return function build(world: World) {
    return changeFinding(world, {
      position: {
        path,
        side,
        line,
      },
    });
  };
}

/** Report a source that differs from the sound one in one part. */
function otherSource(alter: (captured: Captured) => Captured | null) {
  /** Build the services of one host. */
  return function services(world: World) {
    return sourceOf(alter(capturedSource(world)));
  };
}

const sourceFaults: readonly {
  /** Name the difference. */
  readonly cause: string;

  /** Replace one part of the sound source. */
  readonly alter: (captured: Captured) => Captured | null;
}[] = [
  {
    cause: "another actor",
    alter: /** Name another actor. */ function alterActor(captured) {
      return {
        ...captured,
        actorId: "ACTOR-other",
      };
    },
  },
  {
    cause: "another host",
    alter: /** Name another host. */ function alterHost({ actorId, source }) {
      return {
        actorId,
        source: {
          ...source,
          binding: {
            ...source.binding,
            apiRoot: "https://other.example.test/api/v4",
          },
        },
      };
    },
  },
  {
    cause: "another repository",
    alter: /** Name another repository. */ function alterRepository({ actorId, source }) {
      return {
        actorId,
        source: {
          ...source,
          binding: {
            ...source.binding,
            repositoryId: "102",
          },
        },
      };
    },
  },
  {
    cause: "another issue ID",
    alter: /** Name another identifier. */ function alterId({ actorId, source }) {
      return {
        actorId,
        source: {
          ...source,
          issue: {
            ...source.issue,
            id: "5008",
          },
        },
      };
    },
  },
  {
    cause: "another issue number",
    alter: /** Name another number. */ function alterNumber({ actorId, source }) {
      return {
        actorId,
        source: {
          ...source,
          issue: {
            ...source.issue,
            number: 9,
          },
        },
      };
    },
  },
  {
    cause: "an execution without a source",
    alter: /** Report no source. */ function dropSource() {
      return null;
    },
  },
];

/** List the causes of one wire format. */
function refusalsOf({ form }: (typeof forms)[number]): readonly Refusal[] {
  const common: readonly Refusal[] = [
    ...sourceFaults.map(
      /** Refuse one unsound source. */
      function sourceRefusal({ cause, alter }): Refusal {
        return {
          cause,
          form,
          reason: "origin",
          build: issueUpdate,
          arrange: keepHost,
          services: otherSource(alter),
        };
      },
    ),
    {
      cause: "a locked issue",
      form,
      reason: "locked",
      build: issueUpdate,
      arrange: alterIssue({
        locked: true,
      }),
    },
    {
      cause: "another issue behind the number",
      form,
      reason: "changed",
      build: issueUpdate,
      arrange: alterIssue({
        id: "5008",
      }),
    },
    {
      cause: "a closed change",
      form,
      reason: "closed",
      build: changeComment,
      arrange: alterChange({
        state: "closed",
      }),
    },
    {
      cause: "a merged change",
      form,
      reason: "closed",
      build: changeFinding,
      arrange: alterChange({
        state: "merged",
      }),
    },
    {
      cause: "a locked change",
      form,
      reason: "locked",
      build: changeComment,
      arrange: alterChange({
        locked: true,
      }),
    },
    {
      cause: "another change behind the number",
      form,
      reason: "changed",
      build: changeComment,
      arrange: alterChange({
        id: "9032",
      }),
    },
    {
      cause: "readers who were not approved",
      form,
      reason: "audience",
      build: issueUpdate,
      arrange: publishRepository,
    },
    {
      cause: "a moved head under a comment",
      form,
      reason: "head-moved",
      build: changeComment,
      arrange: moveCommit("head"),
    },
    {
      cause: "a moved head under a finding",
      form,
      reason: "head-moved",
      build: changeFinding,
      arrange: moveCommit("head"),
    },
    {
      cause: "a moved base under a finding",
      form,
      reason: "base-moved",
      build: changeFinding,
      arrange: moveCommit("base"),
    },
    {
      cause: "a file outside the change",
      form,
      reason: "position",
      build: findingAt("src/other.ts", "new", 5),
      arrange: keepHost,
      accepted: changeFinding,
    },
    {
      cause: "a line outside the hunks",
      form,
      reason: "position",
      build: findingAt(changedPath, "new", 40),
      arrange: keepHost,
      accepted: changeFinding,
    },
    {
      cause: "a context line on the old side",
      form,
      reason: "position",
      build: findingAt(changedPath, "old", 5),
      arrange: keepHost,
      accepted: findingAt(changedPath, "old", 4),
    },
    {
      cause: "a file without a patch",
      form,
      reason: "precision",
      build: findingAt(unshownPath, "new", 5),
      arrange: keepHost,
      accepted: changeFinding,
    },
    {
      cause: "a link outside the destination",
      form,
      reason: "link",
      build: /** Link elsewhere. */ function linkElsewhere(world) {
        return changeComment(world, {
          text: "See https://elsewhere.example.test/page",
        });
      },
      arrange: keepHost,
      accepted: /** Link to the repository. */ function linkHome(world) {
        return changeComment(world, {
          text: `See ${world.webAddress}`,
        });
      },
    },
  ];

  const confidential: Refusal = {
    cause: "a confidential issue",
    form,
    reason: "confidential",
    build: issueUpdate,
    arrange: alterIssue({
      confidential: true,
    }),
  };

  // Only GitLab has confidential issues.
  return form === "github" ? common : [...common, confidential];
}

const refusals = forms.flatMap(refusalsOf);

/** Require one write and the stored comment of an approved body. */
function expectPublished(world: World, receipt: FeedbackReceipt, body: string) {
  expect(world.forge.writes()).toHaveLength(1);

  expect(world.forge.comments()).toHaveLength(1);

  expect(firstComment(world).text).toBe(markedBody(body, receipt.operationId));
}

postgresSuite(
  "feedback",
  /** Publish through controlled hosts and the real store. */
  function feedbackSuite({ database }: DatabaseFixture) {
    beforeEach(
      /** Create the tables. */
      async function migrateDatabase() {
        await database().runPromise(migrate);
      },
    );

    /** Read the receipts of the run. */
    function receipts() {
      return database().runPromise(readFeedbackReceipts(projectId, "RUN-a"));
    }

    test.each(kindCases)(
      "publishes one $kind at $form",
      /** Write once, observe the comment and keep a receipt without text or path. */
      async function publishKind({ form, kind, build, outdated }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectPublished(world, receipt, plannedBody(request));

        expectFields(receipt, {
          kind,
          result: "published",
          reason: null,
          operationId: authority.grant,
          visibility: "private",
          observed: {
            id: "7001",
            url: expectAddress("7001"),
            outdated,
          },
        });

        const stored = await receipts();

        expectFields(stored, [
          {
            receipt,
          },
        ]);

        expectWithout(JSON.stringify(stored), [
          request.text,
          changedPath,
          syntheticToken(firstSite.instance),
        ]);

        const rows = await storedRows(database);

        expectWithout(rows.text, [syntheticToken(firstSite.instance)]);
      },
    );

    test.each(forms)(
      "sends the final result to the same issue with its own approval at $form",
      /** Add a second comment and list both receipts. */
      async function publishResult({ form }) {
        const world = await openWorld(form);

        const first = await publishApproved(database, world, issueUpdate(world));

        const second = await publishApproved(
          database,
          world,
          issueUpdate(world, {
            requestId: "REQUEST-result",
            update: "result",
            text: "The journal is complete.",
          }),
        );

        expectEqual(second.result, "published");

        expectEqual(second.target, first.target);

        expectEqual(new Set([first.operationId, second.operationId]).size, 2);

        expectEqual((await receipts()).length, 2);
      },
    );

    // The test "publishes one $kind at $form" is the control, which keeps the observed address.
    test.each([
      {
        flaw: "a space",
        inserted: " ",
      },
      {
        flaw: "a hidden character",
        inserted: "\u202E",
      },
    ])(
      "keeps the receipt of a comment whose address github shows with $flaw",
      /** An address that a receipt cannot hold leaves only the description out. */
      async function keepUnclearAddress({ inserted }) {
        const world = await openWorld("github");

        const request = changeComment(world);

        const authority = await approve(database, request);

        const { services, count } = markingAddresses(world, inserted);

        const first = await publish(database, world, request, authority, services);

        const repeated = await publish(database, world, request, authority, services);

        const receipt = Result.getOrThrow(first);

        expectFields(receipt, {
          result: "published",
          operationId: authority.grant,
          observed: null,
        });

        expectEqual(Result.getOrThrow(repeated), receipt);

        // Every call adds its own receipt, and both describe the one comment.
        expectFields(await receipts(), [
          {
            receipt,
          },
          {
            receipt,
          },
        ]);

        expectEqual(world.forge.writes().length, 1);

        expect(count()).toBeGreaterThan(0);
      },
    );

    test.each(refusals)(
      "refuses $cause at $form without a write",
      /** Stop before the write, preview the same reason and accept the neighbour. */
      async function refuseCause({ form, reason, build, arrange, services, accepted }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const before = await storedRows(database);

        const restore = arrange(world);

        const changes = services?.(world) ?? {};

        const receipt = Result.getOrThrow(
          await publish(database, world, request, authority, changes),
        );

        expectFields(receipt, {
          result: "refused",
          reason,
          operationId: null,
          observed: null,
        });

        const shown = Result.getOrThrow(
          await preview(database, world, request, authority, changes),
        );

        expectEqual(shown.refusal, reason);

        expectEqual(world.forge.writes(), []);

        expectEqual((await storedRows(database)).approvals, before.approvals);

        expectWithout(JSON.stringify(receipt), [syntheticToken(firstSite.instance)]);

        restore();

        const neighbour = {
          ...(accepted ?? build)(world),
          requestId: "REQUEST-neighbour",
        };

        const published = await publishApproved(database, world, neighbour);

        expectEqual(published.result, "published");

        expectEqual(world.forge.writes().length, 1);
      },
    );

    test(
      "refuses a pull request behind the issue number at github",
      /** Keep an update off a change, even if a source names its number. */
      async function refusePullRequest() {
        const world = await openWorld("github");

        const request = issueUpdate(world, {
          issue: feedbackChange,
        });

        const authority = await approve(database, request);

        const sound = capturedSource(world);

        const receipt = Result.getOrThrow(
          await publish(
            database,
            world,
            request,
            authority,
            sourceOf({
              ...sound,
              source: {
                ...sound.source,
                issue: {
                  ...sound.source.issue,
                  ...feedbackChange,
                },
              },
            }),
          ),
        );

        expectFields(receipt, {
          result: "refused",
          reason: "changed",
        });

        expectEqual(world.forge.writes(), []);

        const neighbour = issueUpdate(world, {
          requestId: "REQUEST-neighbour",
        });

        expectEqual((await publishApproved(database, world, neighbour)).result, "published");
      },
    );

    test.each(forms)(
      "accepts an update on a closed issue and a comment over a moved base at $form",
      /** Keep what does not change the meaning of a text. */
      async function acceptHarmless({ form }) {
        const world = await openWorld(form);

        world.forge.changeIssue({
          state: "closed",
        });

        const update = await publishApproved(database, world, issueUpdate(world));

        const request = changeComment(world);

        const authority = await approve(database, request);

        moveCommit("base")(world);

        const comment = Result.getOrThrow(await publish(database, world, request, authority));

        expectEqual([update.result, comment.result], ["published", "published"]);
      },
    );

    /** Describe an approval that is used for another kind of comment. */
    type Misuse = {
      /** Name the approved kind. */
      readonly approved: string;

      /** Name the kind that is tried. */
      readonly tried: string;

      /** Build the approved request. */
      readonly own: (world: World) => Publication;

      /** Build the request that the approval does not cover. */
      readonly other: (world: World) => Publication;
    };

    const misuses: readonly Misuse[] = [
      {
        approved: "update",
        tried: "comment",
        own: issueUpdate,
        other: changeComment,
      },
      {
        approved: "comment",
        tried: "update",
        own: changeComment,
        other: issueUpdate,
      },
      {
        approved: "comment",
        tried: "finding",
        own: changeComment,
        other: changeFinding,
      },
      {
        approved: "finding",
        tried: "comment",
        own: changeFinding,
        other: changeComment,
      },
    ];

    test.each(misuses)(
      "keeps the approval of the $approved from the $tried",
      /** Write nothing for another kind and accept the approved one. */
      async function keepApproval({ own, other }) {
        const world = await openWorld("github");

        const authority = await approve(database, own(world));

        expectUnpublished(await publish(database, world, other(world), authority));

        expectEqual(world.forge.writes(), []);

        expectFields(await publish(database, world, own(world), authority), {
          success: {
            result: "published",
          },
        });
      },
    );

    test.each(kindCases)(
      "disables the $kind at $form without its decision",
      /** Store no operation and keep the approval, while the other kinds stay enabled. */
      async function disableKind({ form, kind, build }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const before = await storedRows(database);

        const others = kindsBeside(kind);

        const sound = world.route(projectId);

        const routeFaults = [
          world.route(projectId, others),
          world.route("PROJECT-other"),
          {
            ...sound,
            principalId: "999",
          },
          {
            ...sound,
            repositoryId: "999",
          },
          {
            ...sound,
            apiRoot: "https://other.example.test/api/v4",
          },
        ];

        for (const fault of routeFaults) {
          const receipt = Result.getOrThrow(
            await publish(database, world, request, authority, {
              routes: [fault],
            }),
          );

          expectFields(receipt, {
            result: "refused",
            reason: "disabled",
          });
        }

        const after = await storedRows(database);

        expectEqual(
          [after.operations, after.approvals, world.forge.writes()],
          [before.operations, before.approvals, []],
        );

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectEqual(receipt.result, "published");

        for (const other of casesBeside(form, kind)) {
          const enabled = other.build(world);

          const published = Result.getOrThrow(
            await publish(database, world, enabled, await approve(database, enabled), {
              routes: [world.route(projectId, others)],
            }),
          );

          expectEqual(published.result, "published");
        }
      },
    );

    test.each(forms)(
      "refuses a foreign link before any request to $form",
      /** Decide on the saved address alone. */
      async function refuseLinkFirst({ form }) {
        const world = await openWorld(form);

        const request = changeComment(world, {
          text: "See https://elsewhere.example.test/page",
        });

        const authority = await approve(database, request);

        const before = world.servers.first.requests().length;

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectEqual(receipt.reason, "link");

        expectEqual(world.servers.first.requests().length, before);

        const home = changeComment(world, {
          requestId: "REQUEST-home",
          text: `See ${world.webAddress}`,
        });

        expectEqual((await publishApproved(database, world, home)).result, "published");
      },
    );

    /** Describe one answer of the host to the write. */
    type WriteCase = {
      /** Select the behavior of the host. */
      readonly mode: WriteMode;

      /** Name the result of the call. */
      readonly result: FeedbackReceipt["result"];

      /** Name the reported reason. */
      readonly reason: FeedbackReason | null;
    };

    const writeCases: readonly WriteCase[] = [
      {
        mode: "lose",
        result: "published",
        reason: null,
      },
      {
        mode: "garble",
        result: "published",
        reason: null,
      },
      {
        mode: "drop",
        result: "uncertain",
        reason: null,
      },
      {
        mode: "reject",
        result: "refused",
        reason: "rejected",
      },
    ];

    test.each(atBothHosts(writeCases))(
      "reports $result after the write mode $mode at $form",
      /** Send one write and never a second one. */
      async function reportWrite({ form, mode, result, reason }) {
        const world = await openWorld(form);

        const request = issueUpdate(world);

        const authority = await approve(database, request);

        world.forge.control(mode);

        const first = Result.getOrThrow(await publish(database, world, request, authority));

        expectFields(first, {
          result,
          reason,
        });

        world.forge.control("answer");

        await publish(database, world, request, authority);

        expectEqual(world.forge.writes().length, 1);
      },
    );

    test.each(kindCases)(
      "answers a repeated and a concurrent $kind at $form from one write",
      /** Return the same operation from new services over the same database. */
      async function repeatCommand({ form, build }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const both = await Promise.all([
          publish(database, world, request, authority),
          publish(database, world, request, authority),
        ]);

        const repeated = Result.getOrThrow(await publish(database, world, request, authority));

        expectFields(repeated, {
          result: "published",
          operationId: authority.grant,
          observed: {
            id: "7001",
          },
        });

        expectEqual(both.length, 2);

        expectEqual(world.forge.writes().length, 1);
      },
    );

    /** Describe what a person does to a comment after its answer was lost. */
    type Interference = {
      /** Name the action. */
      readonly action: string;

      /** Select the wire format. */
      readonly form: HostForm;

      /** Act on the comment. */
      readonly interfere: (world: World, id: string) => void;
    };

    const interferences: readonly Interference[] = [
      ...atBothHosts<Omit<Interference, "form">>([
        {
          action: "edits",
          interfere: /** Replace the text. */ function editComment({ forge }, id) {
            forge.edit(id, "A person rewrote this.");
          },
        },
        {
          action: "deletes",
          interfere: /** Remove the comment. */ function removeComment({ forge }, id) {
            forge.remove(id);
          },
        },
        {
          action: "copies and deletes",
          interfere: /** Leave a copy of another account. */ function copyComment(world, id) {
            world.forge.add({
              text: firstComment(world).text,
            });

            world.forge.remove(id);
          },
        },
      ]),
      {
        action: "hides",
        form: "gitlab",
        interfere: /** Limit the readers. */ function hideComment({ forge }, id) {
          forge.makeInternal(id);
        },
      },
    ];

    test.each(interferences)(
      "stays uncertain when a person $action the comment at $form",
      /** Claim nothing and overwrite nothing. */
      async function keepPersonsComment({ form, interfere }) {
        const world = await openWorld(form);

        const request = issueUpdate(world);

        const authority = await approve(database, request);

        world.forge.control("drop");

        await publish(database, world, request, authority);

        const id = world.forge.add({
          authorId: world.servers.first.principalId,
          text: markedBody(plannedBody(request), authority.grant),
        });

        interfere(world, id);

        const left = world.forge.comments();

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectEqual(receipt.result, "uncertain");

        expectEqual(world.forge.writes().length, 1);

        expectEqual(world.forge.comments(), left);
      },
    );

    test.each(forms)(
      "publishes for the approved head when a push meets the write at $form",
      /** Keep the approved commit and report the line as the host shows it. */
      async function publishDuringPush({ form }) {
        const world = await openWorld(form);

        world.forge.onWrite(
          /** Remove the line. */ function pushAway() {
            world.forge.push("e".repeat(40), "gone");
          },
        );

        const receipt = await publishApproved(database, world, changeFinding(world));

        expectFields(receipt, {
          result: "published",
          observed: {
            outdated: form === "github" ? true : null,
          },
        });

        expectFields(firstComment(world).position, {
          head: feedbackRevision(form).head,
        });
      },
    );

    test.each(["role", "read"] as const)(
      "writes nothing after the %s right ends behind a preview",
      /** Check the rights again at publication. */
      async function endRight(right) {
        const world = await openWorld("github");

        const request = issueUpdate(world);

        const authority = await approve(database, request);

        const shown = Result.getOrThrow(await preview(database, world, request, authority));

        expectEqual(shown.refusal ?? null, null);

        if (right === "role") {
          world.facts.role = "reviewer";
        } else {
          world.facts.readable.delete(reviewTarget.alias);
        }

        expectUnpublished(await publish(database, world, request, authority));

        expectEqual(world.forge.writes(), []);

        world.facts.role = "implementer";

        world.facts.readable.add(reviewTarget.alias);

        const neighbour = issueUpdate(world, {
          requestId: "REQUEST-neighbour",
        });

        expectEqual((await publishApproved(database, world, neighbour)).result, "published");
      },
    );

    /** Describe one kind whose right ends during the last read before its write. */
    type LateLoss = {
      /** Name the kind in the title. */
      readonly kind: Publication["kind"];

      /** Build the request. */
      readonly build: (world: World) => Publication;
    };

    const lateLosses: readonly LateLoss[] = [
      {
        kind: "issue.update",
        build: issueUpdate,
      },
      {
        kind: "change.finding",
        build: changeFinding,
      },
      {
        kind: "change.comment",
        build: changeComment,
      },
    ];

    test.each(atBothHosts(lateLosses))(
      "writes no $kind at $form when the approval ends during the last read",
      /** Keep the reserved operation and publish only with a new approval. */
      async function endDuringRead({ form, build }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const receipt = Result.getOrThrow(
          await publish(database, world, request, authority, {
            store: revokingStore(authority),
          }),
        );

        expectFields(receipt, {
          result: "refused",
          reason: "forbidden",
          operationId: null,
          observed: null,
        });

        // A denied check is no ended decision.
        expect(receipt).not.toHaveProperty("stored");

        expectEqual(world.forge.writes(), []);

        expectEqual((await storedRows(database)).operations, 1);

        const neighbour = {
          ...build(world),
          requestId: "REQUEST-neighbour",
        };

        expectEqual((await publishApproved(database, world, neighbour)).result, "published");

        expectEqual(world.forge.writes().length, 1);
      },
    );

    /** Publish a comment and replace the recorded decisions right after its last check passed. */
    async function publishAcrossLastCheck(
      form: HostForm,
      later: (world: World) => readonly ReturnType<World["route"]>[],
    ) {
      const world = await openWorld(form);

      const request = changeComment(world);

      const authority = await approve(database, request);

      const routes = [world.route(projectId)];

      /** Record the later decisions from now on. */
      function recordLater() {
        replaceDecisions(routes, later(world));
      }

      const { store, countChecks } = countingStore(checkThenChange, recordLater, authority);

      const returned = await publish(database, world, request, authority, {
        routes,
        store,
      });

      return {
        world,
        authority,
        returned,
        passedChecks: countChecks(),
      };
    }

    /** Record no decision. */
    function noDecision() {
      return [];
    }

    /** Record a decision equal to the first one. */
    function equalDecision({ route }: World) {
      return [route(projectId)];
    }

    test.each(forms)(
      "names a decision on a comment withdrawn after the last check passed as disabled at $form",
      /** The decisions are read again before the comment leaves. */
      async function refuseDecisionWithdrawnAfterLastCheck({ form }) {
        const { world, returned, passedChecks } = await publishAcrossLastCheck(form, noDecision);

        const outcomes = await storedOutcomes(database);

        const receipt = Result.getOrThrow(returned);

        expectEqual(passedChecks, 1);

        expectUnsentRefusal(world.forge.writes(), receipt, outcomes.states, "disabled");

        expectFields(receipt, {
          stored: true,
        });
      },
    );

    // refuseDecisionWithdrawnAfterLastCheck, with a decision at the same moment, is the control
    // of this one.
    test.each(forms)(
      "publishes one comment when an equal decision is recorded after the last check at $form",
      /** An equal decision changes nothing about the write. */
      async function publishUnderEqualDecision({ form }) {
        const { world, authority, returned, passedChecks } = await publishAcrossLastCheck(
          form,
          equalDecision,
        );

        const receipt = Result.getOrThrow(returned);

        expectEqual(passedChecks, 1);

        expectPublishedOnce(world.forge.writes(), receipt, authority);
      },
    );

    test.each(forms)(
      "asks for the approval of a comment at $form behind the last access facts",
      /** A check that runs before the request that writes has a read of the facts behind it. */
      async function checkCommentLast({ form }) {
        const world = await openWorld(form);

        const request = changeComment(world);

        const authority = await approve(database, request);

        const { caller: readerOf } = ownerServices(world.facts, authority);

        /** Count the writes that have arrived. */
        function countWrites() {
          return world.forge.writes().length;
        }

        const { store, caller, seen } = watchLastCheck(readerOf, authority, countWrites);

        const returned = await publish(database, world, request, authority, {
          store,
          caller,
        });

        expectFields(returned, {
          success: {
            result: "published",
          },
        });

        expectEqual(world.forge.writes().length, 1);

        expectCheckedLast(seen());
      },
    );

    /** Match the last read of the issue or of the change that each kind makes before its write. */
    const lastTargetReads: Partial<Record<Publication["kind"], RegExp>> = {
      "issue.update": new RegExp(`/issues/${feedbackIssue.number}$`, "u"),
      "change.finding": new RegExp(`/(?:pulls|merge_requests)/${feedbackChange.number}$`, "u"),
      "change.comment": new RegExp(`/(?:pulls|merge_requests)/${feedbackChange.number}$`, "u"),
    };

    /** Publish an approved text and run a step after the last read of its issue or change. */
    async function publishAcrossTargetRead(
      { form, kind, build }: ReturnType<typeof atBothHosts<LateLoss>>[number],
      during: (world: World) => Effect.Effect<void>,
    ) {
      const world = await openWorld(form);

      const request = build(world);

      const authority = await approve(database, request);

      const { caller: readerOf } = ownerServices(world.facts, authority);

      /** Give the last request of the server if it is the awaited read, or null. */
      function matchTargetRead() {
        const last = world.servers.first.requests().at(-1);

        const wasRead = lastTargetReads[kind]?.test(last?.path ?? "") ?? false;

        return wasRead ? (last ?? null) : null;
      }

      /** Build the step at the time of the awaited read. */
      function runStep() {
        return during(world);
      }

      const { caller, stateAtStep } = callerOnceAt(readerOf, matchTargetRead, runStep);

      // The facts of the repository wait until the step ran.
      const returned = await publish(database, world, request, authority, {
        caller,
      });

      /** Say whether the step ran. */
      function wasReached() {
        return stateAtStep() !== null;
      }

      return {
        world,
        authority,
        returned,
        wasReached,
      };
    }

    /** Open the repository to everyone. */
    function becomePublic({ forge }: World) {
      return Effect.sync(
        /** Change what the host reports from now on. */
        function publishRepository() {
          forge.setVisibility("public");
        },
      );
    }

    /** Change nothing at the step. */
    function changeNothing() {
      return Effect.void;
    }

    /** Put another repository with equal readers at the approved path. */
    function exchangeRepository({ forge }: World) {
      return Effect.sync(
        /** Change which repository the host reports from now on. */
        function exchange() {
          forge.exchangeRepository();
        },
      );
    }

    // publishUnchangedAudience, which runs a step at the same moment, is the control of this one.
    test.each(atBothHosts(lateLosses))(
      "writes no $kind at $form when another repository takes the path after the last read",
      /** The last read of the readers names the repository that was approved. */
      async function refuseExchangedRepository(lateCase) {
        const { world, returned, wasReached } = await publishAcrossTargetRead(
          lateCase,
          exchangeRepository,
        );

        const outcomes = await storedOutcomes(database);

        const receipt = Result.getOrThrow(returned);

        expectEqual(wasReached(), true);

        expectUnsentRefusal(world.forge.writes(), receipt, outcomes.states, "unreachable");
      },
    );

    // publishUnchangedAudience, with the same step and no change, is the control of this one.
    test.each(atBothHosts(lateLosses))(
      "writes no $kind at $form when the repository turns public after its last read",
      /** The readers of the repository are read after the issue or the change. */
      async function refuseLateAudience(lateCase) {
        const { world, returned, wasReached } = await publishAcrossTargetRead(
          lateCase,
          becomePublic,
        );

        const outcomes = await storedOutcomes(database);

        const receipt = Result.getOrThrow(returned);

        expectEqual(wasReached(), true);

        expectUnsentRefusal(world.forge.writes(), receipt, outcomes.states, "audience");

        expectFields(receipt, {
          effect: null,
        });
      },
    );

    test.each(atBothHosts(lateLosses))(
      "writes one $kind at $form when the readers stay after its last read",
      /** The same step runs at the same moment. The readers are the last read before the write. */
      async function publishUnchangedAudience(lateCase) {
        const { world, authority, returned, wasReached } = await publishAcrossTargetRead(
          lateCase,
          changeNothing,
        );

        const receipt = Result.getOrThrow(returned);

        const requests = world.servers.first.requests();

        expectEqual(wasReached(), true);

        expectPublishedOnce(world.forge.writes(), receipt, authority);

        expectEqual(readersWereReadLast(requests, reviewTarget.path), true);
      },
    );

    /**
     * Publish an approved comment and run a step each time the host lookup asks for access facts,
     * which it first does between the reservation and the mark.
     */
    async function publishAcrossReservation(
      during: (routes: ReturnType<World["route"]>[], world: World) => Effect.Effect<void>,
    ) {
      const world = await openWorld("github");

      const request = changeComment(world);

      const authority = await approve(database, request);

      const routes = [world.route(projectId)];

      const { caller: readerOf } = ownerServices(world.facts, authority);

      /** Build the step at the time of one read of the facts. */
      function step() {
        return during(routes, world);
      }

      const returned = await publish(database, world, request, authority, {
        caller: callerSteppingBeforeFacts(readerOf, step),
        routes,
      });

      return {
        world,
        request,
        authority,
        returned,
      };
    }

    test(
      "names a decision on a comment withdrawn after the reservation and keeps its receipt",
      /** The same command under the same approval publishes once the decision is back. */
      async function nameDecisionWithdrawnAfterReservation() {
        const { world, request, authority, returned } =
          await publishAcrossReservation(withdrawDecision);

        const outcomes = await storedOutcomes(database);

        const receiptsBefore = await receipts();

        const refused = Result.getOrThrow(returned);

        expectFields(returned, {
          success: {
            result: "refused",
            reason: "disabled",
            operationId: null,
            stored: true,
          },
        });

        expectEqual(world.forge.writes(), []);

        expectFields(outcomes, {
          states: [
            {
              state: "recorded",
            },
          ],
        });

        expectFields(receiptsBefore, [
          {
            receipt: refused,
          },
        ]);

        const later = await publish(database, world, request, authority);

        const receiptsAfter = await receipts();

        const published = Result.getOrThrow(later);

        expectPublishedOnce(world.forge.writes(), published, authority);

        // The newest receipt of the command is the one of the later publish.
        expectFields(receiptsAfter, [
          {
            receipt: refused,
          },
          {
            receipt: published,
          },
        ]);
      },
    );

    // nameDecisionWithdrawnAfterReservation, with the read access kept, is the control of this one.
    test(
      "returns no receipt of a comment when read access ends with the decision",
      /** The stored operation is not named to a caller who may no longer read it. */
      async function denyWithdrawnAndUnreadable() {
        const { world, returned } = await publishAcrossReservation(withdrawTargetDecisionAndAccess);

        const receiptsAfter = await receipts();

        expectFields(returned, {
          failure: {
            _tag: "HostDenied",
            reason: "forbidden",
          },
        });

        expectEqual(receiptsAfter, []);

        expectEqual(world.forge.writes(), []);
      },
    );

    test(
      "returns no receipt of a comment when read access ends right after the reads are checked",
      /** The denial of the approval checks no access, so the check before the receipt has to. */
      async function denyUnreadableBeforeReceipt() {
        const world = await openWorld("github");

        const request = changeComment(world);

        const authority = await approve(database, request);

        const routes = [world.route(projectId)];

        // Both end after the mark has checked the reads and before it asks for the approval.
        const returned = await publish(database, world, request, authority, {
          routes,
          store: storeAfterReadChecks(withdrawTargetDecisionAndAccess(routes, world)),
        });

        const outcomes = await storedOutcomes(database);

        const receiptsAfter = await receipts();

        expectFields(returned, {
          failure: {
            _tag: "HostDenied",
            reason: "forbidden",
          },
        });

        expectFields(outcomes, {
          states: [
            {
              state: "recorded",
            },
          ],
        });

        expectEqual(receiptsAfter, []);

        expectEqual(world.forge.writes(), []);
      },
    );

    test.each(forms)(
      "previews the exact comment and writes nothing at $form",
      /** Show the body, its address and readers, and publish exactly that body. */
      async function previewBody({ form }) {
        const world = await openWorld(form);

        const request = issueUpdate(world);

        const authority = await approve(database, request);

        const before = await storedRows(database);

        const shown = Result.getOrThrow(await preview(database, world, request, authority));

        expectFields(shown, {
          body: plannedBody(request),
          url: expectAddress(`issues/${feedbackIssue.number}`),
          visibility: "private",
          notices: ["unconditional", "version-of-issue", "repository-by-name"],
        });

        expectEqual(shown.refusal ?? null, null);

        expectEqual(world.forge.writes(), []);

        expectEqual((await storedRows(database)).text, before.text);

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectPublished(world, receipt, shown.body ?? "");
      },
    );

    test.each(forms)(
      "denies a preview without the read right before any request to $form",
      /** Reveal nothing of the host. */
      async function denyPreview({ form }) {
        const world = await openWorld(form);

        const request = issueUpdate(world);

        const authority = await approve(database, request);

        const before = world.servers.first.requests().length;

        world.facts.readable.delete(reviewTarget.alias);

        const result = await preview(database, world, request, authority);

        expectDenied(Result.isFailure(result) ? result.failure : result.success);

        expectEqual(world.servers.first.requests().length, before);
      },
    );

    test.each(forms)(
      "sends nothing but reads and new comments to $form",
      /** Change no comment, merge, approval or issue state. */
      async function onlyCreate({ form }) {
        const world = await openWorld(form);

        for (const request of [issueUpdate(world), changeComment(world), changeFinding(world)]) {
          await publishApproved(database, world, request);
        }

        const methods = world.servers.first.requests().map(
          /** Read the method of one request. */
          function methodOf(request) {
            return request.method;
          },
        );

        expectEqual([...new Set(methods)].sort(), ["GET", "POST"]);

        expectEqual(world.forge.writes().length, 3);
      },
    );

    test.each(forms)(
      "recognizes its own comment and asks again for a second one at $form",
      /** Keep a quoting answer apart from the echo. */
      async function recognizeEcho({ form }) {
        const world = await openWorld(form);

        const request = changeComment(world);

        const authority = await approve(database, request);

        await publish(database, world, request, authority);

        const own = firstComment(world);

        const { principalId } = world.servers.first;

        expectEqual(isOwnEcho(own, principalId), true);

        expectEqual(
          isOwnEcho(
            {
              authorId: "77",
              text: `> ${own.text}\n\nI disagree.`,
            },
            principalId,
          ),
          false,
        );

        const again = {
          ...request,
          requestId: "REQUEST-echo",
        };

        expectUnpublished(await publish(database, world, again, authority));

        expectEqual(world.forge.writes().length, 1);

        expectEqual((await publishApproved(database, world, again)).result, "published");
      },
    );

    test.each(forms)(
      "denies the outcome when the read grant ends in the look after the write at $form",
      /** Return the grant and receive the stored outcome without another write. */
      async function denyEndedLook({ form }) {
        const world = await openWorld(form);

        const request = changeComment(world);

        const authority = await approve(database, request);

        /** End the read grant of the repository. */
        function revoke() {
          world.facts.readable.delete(reviewTarget.alias);
        }

        const look = duringLaterLook(world, revoke);

        const denied = await publish(database, world, request, authority, look.services);

        const refusalEntries = await hostRefusals(database, request);

        const outcomes = await storedOutcomes(database);

        expectFields(denied, {
          failure: {
            _tag: "HostDenied",
            reason: "forbidden",
          },
        });

        expectEqual(look.count() > 0, true);

        // A comment has one repository, so no answer is left that names the caller.
        expectEqual(refusalEntries, [
          {
            actor_id: "unresolved",
            event: "result",
            result: "denied",
            reason: "forbidden",
          },
        ]);

        expectEqual(outcomes, {
          states: [
            {
              state: "observed",
            },
          ],
          receipts: [],
        });

        world.facts.readable.add(reviewTarget.alias);

        const returned = await publish(database, world, request, authority);

        expectFields(returned, {
          success: {
            result: "published",
            operationId: authority.grant,
          },
        });

        expectEqual(world.forge.writes().length, 1);
      },
    );

    test.each(forms)(
      "returns the receipt when the read grant holds in the look after the write at $form",
      /** Notice the same reads as the ended grant and change nothing. */
      async function keepGrantInLook({ form }) {
        const world = await openWorld(form);

        const request = changeComment(world);

        const authority = await approve(database, request);

        /** Leave the grant as it is. */
        function keepGrant() {}

        const look = duringLaterLook(world, keepGrant);

        const returned = await publish(database, world, request, authority, look.services);

        const refusalEntries = await hostRefusals(database, request);

        const outcomes = await storedOutcomes(database);

        expectFields(returned, {
          success: {
            result: "published",
            operationId: authority.grant,
          },
        });

        expectEqual(look.count() > 0, true);

        expectEqual(refusalEntries, []);

        expectEqual(outcomes.receipts.length, 1);
      },
    );

    /** Describe one finding whose line the preview has to name. */
    type PreviewedLine = {
      /** Say the situation in the title. */
      readonly situation: string;

      /** Select the side of the changed file. */
      readonly side: "old" | "new";

      /** Number the line on that side. */
      readonly line: number;

      /** Replace some services of the preview. */
      readonly changes: Partial<FeedbackServices>;

      /** Name the expected reason against the write, or null without one. */
      readonly refusal: FeedbackReason | null;
    };

    const previewedLines: readonly PreviewedLine[] = [
      {
        situation: "a finding",
        side: "new",
        line: 5,
        changes: {},
        refusal: null,
      },
      {
        situation: "a refused finding",
        side: "new",
        line: 40,
        changes: {},
        refusal: "position",
      },
      {
        situation: "a finding on a removed line",
        side: "old",
        line: 4,
        changes: {},
        refusal: null,
      },
      {
        situation: "a finding without its decision",
        side: "new",
        line: 5,
        changes: {
          routes: [],
        },
        refusal: "disabled",
      },
    ];

    /** Approve one finding and preview it with the facts of this moment. */
    async function previewFinding(
      form: HostForm,
      build: (world: World) => Publication,
      changes: Partial<FeedbackServices>,
    ) {
      const world = await openWorld(form);

      const request = build(world);

      const authority = await approve(database, request);

      return Result.getOrThrow(await preview(database, world, request, authority, changes));
    }

    /** Require the reason against a previewed finding and nothing but the parts of its line. */
    function expectPreviewedLine(
      shown: Awaited<ReturnType<typeof previewFinding>>,
      refusal: FeedbackReason | null,
      position: ChangeFinding["position"],
    ) {
      expectFields(shown, {
        refusal,
      });

      expectExactly(shown.position, position);
    }

    test.each(atBothHosts(previewedLines))(
      "previews the path, side and line of $situation at $form",
      /** Name the line to the approver, whatever the answer about the write is. */
      async function previewLine({ form, side, line, changes, refusal }) {
        const shown = await previewFinding(form, findingAt(changedPath, side, line), changes);

        expectPreviewedLine(shown, refusal, {
          path: changedPath,
          side,
          line,
        });
      },
    );

    test.each(forms)(
      "previews only the path, side and line of a position with another key at $form",
      /** The clean request with the same line is the control of the payload. */
      async function previewExtraKey({ form }) {
        const world = await openWorld(form);

        const request = changeFinding(world);

        const authority = await approve(database, request);

        // The request keeps the form in which a caller without types would send it.
        const position = Object.assign({}, request.position, {
          note: "never approved",
        });

        const undecoded = Object.assign({}, request, {
          position,
        });

        const shown = Result.getOrThrow(await preview(database, world, undecoded, authority));

        const planned = Result.getOrThrow(feedbackPlan(undecoded));

        const clean = Result.getOrThrow(feedbackPlan(request));

        expectFields(shown, {
          refusal: null,
        });

        expectExactly(shown.position, {
          path: changedPath,
          side: "new",
          line: 5,
        });

        expectEqual(planned.intent.payloadDigest, clean.intent.payloadDigest);
      },
    );

    /** Publish one request and receive its result with the body that reached the host. */
    async function sendOne(world: World, request: Publication) {
      const receipt = await publishApproved(database, world, request);

      const bodies = world.forge
        .writes()
        .slice(-1)
        .map(
          /** Give the marker of every operation the same text, because their IDs differ. */
          function unmarked({ body }) {
            return body.replaceAll(markerOf(String(receipt.operationId)), "<operation>");
          },
        );

      return {
        result: receipt.result,
        bodies,
      };
    }

    /** Publish a finding and then the same finding with two unknown fields. */
    async function sendWithUnknownKeys(form: HostForm) {
      const world = await openWorld(form);

      const request = changeFinding(world);

      // Both objects keep the form in which a caller without types would send them.
      const position = Object.assign({}, request.position, {
        note: "unapproved-position-value",
      });

      const undecoded = Object.assign({}, request, {
        requestId: "REQUEST-unknown",
        position,
        note: "unapproved-request-value",
      });

      const clean = await sendOne(world, request);

      const unknown = await sendOne(world, undecoded);

      return {
        clean,
        unknown,
        writes: world.forge.writes().length,
      };
    }

    /** Require that the unknown fields changed nothing of what reached the host. */
    function expectOnlyApprovedFields({
      clean,
      unknown,
      writes,
    }: Awaited<ReturnType<typeof sendWithUnknownKeys>>) {
      expectEqual([clean.result, unknown.result], ["published", "published"]);

      expectEqual(writes, 2);

      expectEqual(unknown.bodies, clean.bodies);

      expectWithout(unknown.bodies.join(), [
        "unapproved-position-value",
        "unapproved-request-value",
      ]);
    }

    test.each(forms)(
      "sends only the approved fields of a comment with unknown keys at $form",
      /** The same finding without the unknown keys is the control. */
      async function sendApprovedFields({ form }) {
        const observed = await sendWithUnknownKeys(form);

        expectOnlyApprovedFields(observed);
      },
    );

    /** Preview both other kinds and a finding without a body, under the approval of a finding. */
    async function previewWithoutLine(form: HostForm) {
      const world = await openWorld(form);

      const authority = await approve(database, changeFinding(world));

      const unplanned = changeFinding(world, {
        text: "",
      });

      const previews: FeedbackPreview[] = [];

      for (const request of [issueUpdate(world), changeComment(world), unplanned]) {
        previews.push(Result.getOrThrow(await preview(database, world, request, authority)));
      }

      return previews;
    }

    /** Require that no preview names a line. */
    function expectNoPosition(previews: readonly FeedbackPreview[]) {
      for (const shown of previews) {
        expectFields(shown, {
          position: null,
        });
      }
    }

    test.each(forms)(
      "previews no line without a line comment or a body at $form",
      /** Keep the field empty for the other kinds and for a request without a body. */
      async function previewNoLine({ form }) {
        const previews = await previewWithoutLine(form);

        expectNoPosition(previews);
      },
    );

    /** Describe a page whose address the host shows to the approver. */
    type Page = {
      /** Name the page in the title. */
      readonly page: string;

      /** Build the comment that would appear there. */
      readonly build: (world: World) => Publication;

      /** Change the address that the host shows for the page. */
      readonly show: (world: World, url: string) => void;
    };

    const pages: readonly Page[] = [
      {
        page: "an issue",
        build: issueUpdate,
        show: /** Change the address of the issue. */ function showIssue({ forge }, url) {
          forge.changeIssue({
            url,
          });
        },
      },
      {
        page: "a change",
        build: changeComment,
        show: /** Change the address of the change. */ function showChange({ forge }, url) {
          forge.changeChange({
            url,
          });
        },
      },
    ];

    test.each(atBothHosts(pages))(
      "previews no address of $page for other readers at $form",
      /** The same preview with the approved readers is the control. */
      async function omitAddressForOthers({ form, build, show }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const plain = `${world.webAddress}/a-page`;

        show(world, plain);

        const unchanged = Result.getOrThrow(await preview(database, world, request, authority));

        world.forge.setVisibility("public");

        const changed = Result.getOrThrow(await preview(database, world, request, authority));

        expectFields(unchanged, {
          refusal: null,
          url: plain,
        });

        expectFields(changed, {
          refusal: "audience",
          url: null,
        });
      },
    );

    /** Combine every page on both hosts with every unclear character. */
    function flawedPages() {
      const hostPages = atBothHosts(pages);

      /** Add one character to each page. */
      function withFlaw(addressFlaw: (typeof addressFlaws)[number]) {
        /** Add the character to one page. */
        function addFlaw(page: (typeof hostPages)[number]) {
          return {
            ...page,
            ...addressFlaw,
          };
        }

        return hostPages.map(addFlaw);
      }

      return addressFlaws.flatMap(withFlaw);
    }

    /** Describe what an approver and a caller saw of one page. */
    type AddressSight = {
      /** Supply the preview while the address is unclear. */
      readonly unclear: unknown;

      /** Supply the preview while the address is plain. */
      readonly clear: unknown;

      /** Supply the receipt of the publication while the address is unclear. */
      readonly receipt: unknown;

      /** Supply the planned body of the comment. */
      readonly body: string;

      /** Supply the plain address. */
      readonly plain: string;

      /** Identify the approved operation. */
      readonly operationId: string;
    };

    /** Require a preview that leaves out only the unclear address, and a published comment. */
    function expectOmittedAddress({
      unclear,
      clear,
      receipt,
      body,
      plain,
      operationId,
    }: AddressSight) {
      expectFields(unclear, {
        refusal: null,
        body,
        url: null,
        visibility: "private",
      });

      expectFields(clear, {
        url: plain,
      });

      expectFields(receipt, {
        result: "published",
        operationId,
        observed: {
          id: "7001",
        },
      });
    }

    test.each(flawedPages())(
      "previews no address of $page with $flaw at $form",
      /** Leave out the address alone and still publish the comment. */
      async function omitAddress({ form, build, show, inserted }) {
        const world = await openWorld(form);

        const request = build(world);

        const authority = await approve(database, request);

        const flawed = `${world.webAddress}/a${inserted}page`;

        const plain = `${world.webAddress}/a-page`;

        show(world, flawed);

        const unclear = Result.getOrThrow(await preview(database, world, request, authority));

        show(world, plain);

        const clear = Result.getOrThrow(await preview(database, world, request, authority));

        show(world, flawed);

        const receipt = Result.getOrThrow(await publish(database, world, request, authority));

        expectOmittedAddress({
          unclear,
          clear,
          receipt,
          body: plannedBody(request),
          plain,
          operationId: authority.grant,
        });
      },
    );

    /**
     * Publish and preview a request with undecoded fields, observe what that left behind and only
     * then publish the decoded request under the same approval.
     */
    async function sendUndecodedThenDecoded(build: (world: World) => Publication, fields: object) {
      const world = await openWorld("github");

      const request = build(world);

      const authority = await approve(database, request);

      const rowsBefore = await storedRows(database);

      // The request keeps the form in which a caller without types would send it.
      const undecoded = Object.assign({}, request, fields);

      const requestsBefore = world.servers.first.requests().length;

      const answer = await publish(database, world, undecoded, authority);

      const shown = await preview(database, world, undecoded, authority);

      const requestsAfter = world.servers.first.requests().length;

      const rowsAfter = await storedRows(database);

      const storedReceipts = await receipts();

      const decoded = await publish(database, world, request, authority);

      return {
        answer,
        shown,
        requestsBefore,
        requestsAfter,
        textBefore: rowsBefore.text,
        textAfter: rowsAfter.text,
        storedReceipts,
        decoded,
      };
    }

    /** Require a refusal before a payload without any trace, and a published decoded request. */
    function expectRefusedUndecoded({
      answer,
      shown,
      requestsBefore,
      requestsAfter,
      textBefore,
      textAfter,
      storedReceipts,
      decoded,
    }: Awaited<ReturnType<typeof sendUndecodedThenDecoded>>) {
      expectFields(answer, {
        success: {
          result: "refused",
          reason: "form",
          operationId: null,
          payloadDigest: null,
        },
      });

      expectFields(shown, {
        success: {
          refusal: "form",
          body: null,
          position: null,
          url: null,
          visibility: null,
        },
      });

      expectEqual(requestsAfter, requestsBefore);

      expectEqual(textAfter, textBefore);

      expectEqual(storedReceipts, []);

      expectFields(decoded, {
        success: {
          result: "published",
        },
      });
    }

    test.each([
      {
        name: "an unknown update",
        build: issueUpdate,
        fields: {
          update: "closed",
        },
      },
      {
        name: "an unknown update and no text",
        build: issueUpdate,
        fields: {
          update: "closed",
          text: "",
        },
      },
      {
        name: "a line as text",
        build: changeFinding,
        fields: {
          position: {
            path: changedPath,
            side: "new",
            line: "7",
          },
        },
      },
      {
        name: "line zero",
        build: changeFinding,
        fields: {
          position: {
            path: changedPath,
            side: "new",
            line: 0,
          },
        },
      },
      {
        name: "an unknown side",
        build: changeFinding,
        fields: {
          position: {
            path: changedPath,
            side: "left",
            line: 5,
          },
        },
      },
    ])(
      "sends and stores nothing for $name",
      /** The decoded request under the same approval is the control. */
      async function refuseUndecoded({ build, fields }) {
        const observed = await sendUndecodedThenDecoded(build, fields);

        expectRefusedUndecoded(observed);
      },
    );
  },
);
