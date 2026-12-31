import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Schema as S,
  type Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { bearer } from "./api/local-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import { Control, Decision, SourceRemoval, Start } from "./api/operations.ts";
import { legacyAdapter } from "./core/binding.ts";
import type { Key, Ticket } from "./core/guided.ts";
import { commandDigest, jsonDigest } from "./digest.ts";
import { repository } from "./guided-fixture.ts";
import { readGuided, stepGuided } from "./guided.ts";
import { routes, samplePath, success } from "./runtime/repository-host-fixture.ts";
import {
  answer,
  approverSession,
  changeDuringInsert,
  control,
  initial,
  listen,
  operatorSession,
  owner,
  sessionGrant,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import {
  fillerComments,
  issueRoutes,
  issueServers,
  plainComment,
  type IssueServers,
} from "./memory/repository-issue-fixture.ts";
import {
  captureIssue,
  issueSource,
  type IssueTarget,
  type SavedIssue,
} from "./memory/repository-issue.ts";
import type { BriefReview, Reading } from "./memory/task-brief.ts";
import { AccessDenied } from "./policies/access.ts";
import { decodeAuthority } from "./policies/approval.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { controlledRuntime } from "./runtime/controlled-fixture.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { loadRunSource, recordRunSource } from "./state/postgres-issues.ts";

/** Select the server of one wire format. */
type HostName =
  /** Use the GitHub server. */
  | "github"
  /** Use the GitLab server. */
  | "gitlab";

const hostNames: HostName[] = ["github", "gitlab"];

/** Name the digest that the fixture start had before a start could name an issue. */
const plainStartDigest = "2b3715e30a301c00f57a89460a38a13d2bb57c1038a002a0af346bd6120d2c1d";

/** Read a saved issue as a reviewer does, or leave it without a review. */
type Reviewer = (saved: SavedIssue) => BriefReview | undefined;

/** Read the first statement as the requirement and every other one as background. */
function readingOf(_statement: unknown, at: number): Reading {
  if (at > 0) {
    return {
      at,
      kind: "context",
    };
  }

  return {
    at,
    kind: "requirement",
    topic: "goal",
    value: "kept",
  };
}

/** Cover every statement of the exact version, so that nothing stays unclear. */
function trustedReview(saved: SavedIssue): BriefReview {
  return {
    version: saved.contentVersion,
    entries: saved.statements.map(readingOf),
  };
}

/** Give the session an issue source for one host, with access that a test can withdraw. */
function connectIssues(servers: IssueServers, host: HostName, session: ClientSession) {
  const lookup = servers.lookup(servers[host].alias);

  let allowed = true;

  let reviewer: Reviewer = trustedReview;

  /** Replace the review of every later decision. */
  function reviewWith(next: Reviewer) {
    reviewer = next;
  }

  /** Read the present access of the caller. */
  function currentFacts() {
    return allowed
      ? lookup.facts
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  const caller = {
    ...lookup,
    facts: Effect.suspend(currentFacts),
  };

  /** Read issues of the fixture host as the permitted caller. */
  function issues() {
    return issueSource(servers.host(), caller, reviewer);
  }

  /** Connect the source to the guided host of the session. */
  function connect() {
    Object.assign(session.guided, {
      issues,
    });
  }

  /** Leave the guided host without any issue source. */
  function disconnect() {
    Object.assign(session.guided, {
      issues: undefined,
    });
  }

  /** Change whether the account may read the repository. */
  function permit(value: boolean) {
    allowed = value;
  }

  connect();

  return {
    connect,
    disconnect,
    permit,
    reviewWith,
    reference: lookup.reference,
  };
}

/** Open the servers and an operator session that can start runs from issues of one host. */
const openIssueSession = Effect.fn(
  /** Install the journals, then connect the issue source. */
  function* (host: HostName) {
    const session = yield* setup;

    const servers = yield* issueServers();

    const issues = connectIssues(servers, host, session);

    return {
      servers,
      session,
      issues,
    };
  },
);

/** Open another listener after the first one, as a restarted service does. */
const reopen = Effect.fn(
  /** Acquire a new session and listener over the same database. */
  function* (servers: IssueServers, host: HostName) {
    const session = yield* operatorSession();

    connectIssues(servers, host, session);

    return yield* listen(session);
  },
);

/** Open the listeners of the operator and the approver over the same issue servers. */
const openDecisions = Effect.fn(
  /** Connect both sessions to the issue source. */
  function* connectBoth(host: HostName) {
    const world = yield* openIssueSession(host);

    const approving = yield* approverSession();

    const approval = connectIssues(world.servers, host, approving);

    const api = yield* listen(world.session);

    const lead = yield* listen(approving);

    /** Change the repository access of both accounts. */
    function permit(value: boolean) {
      world.issues.permit(value);

      approval.permit(value);
    }

    return {
      ...world,
      api,
      lead,
      approving,
      approval,
      permit,
    };
  },
);

/** Name the listeners and controls of one decision scenario. */
type Decisions = Effect.Success<ReturnType<typeof openDecisions>>;

/** Start one run from the sample issue and return the ticket of its plan. */
const startFromSample = Effect.fn(
  /** Send the given start with the reference of the issue. */
  function* sendStart({ api, issues }: Decisions, command: typeof start) {
    const { ticket } = yield* api.start({
      payload: {
        ...command,
        issue: issues.reference,
      },
    });

    return ticket;
  },
);

/** Start the first run with the reference of the issue. */
function startIssueRun(api: Api, issues: World["issues"]) {
  return api.start({
    payload: {
      ...start,
      issue: issues.reference,
    },
  });
}

/** Build an approval under its own request key, so that two runs can be answered. */
function secondApproval(ticket: Ticket) {
  return S.decodeUnknownSync(Decision)({
    ...answer(ticket, "approve"),
    requestId: "REQUEST-answer-second",
  });
}

/** The refusal that asks for a fresh and clear source. */
const sourceConflict = {
  _tag: "Failure",
  failure: {
    _tag: "Conflict",
    reason: "source",
  },
};

/** Require the refusal about the source of a run. */
function expectSourceConflict(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject(sourceConflict);
}

/** Run a decision that must be refused because of its source. */
function blockedBySource<A, E, R>(request: Effect.Effect<A, E, R>) {
  return Effect.map(Effect.result(request), expectSourceConflict);
}

/** Cover everything but the comments, as a review from before they were read. */
function skipComments(saved: SavedIssue): BriefReview {
  /** Keep the entries of the title, the description and the fields. */
  function citesNoComment({ at }: Reading) {
    return saved.statements[at]?.part !== "comment";
  }

  const { version, entries } = trustedReview(saved);

  return {
    version,
    entries: entries.filter(citesNoComment),
  };
}

/** Replace the reading of the second statement in the trusted review. */
function readingSecondAs(saved: SavedIssue, reading: Reading): BriefReview {
  const { version, entries } = trustedReview(saved);

  /** Keep every other reading. */
  function replaced(entry: Reading) {
    return entry.at === reading.at ? reading : entry;
  }

  return {
    version,
    entries: entries.map(replaced),
  };
}

/** Claim two values for one topic in the first two statements. */
function disagreeing(saved: SavedIssue): BriefReview {
  return readingSecondAs(saved, {
    at: 1,
    kind: "requirement",
    topic: "goal",
    value: "dropped",
  });
}

/** Leave one question about the second statement open. */
function questioning(saved: SavedIssue): BriefReview {
  return readingSecondAs(saved, {
    at: 1,
    kind: "question",
    question: "Which value applies?",
  });
}

/** Repeat one table row for each host. */
function acrossHosts<Row>(rows: readonly Row[]) {
  return hostNames.flatMap(
    /** Pair one host with every row. */
    function rowsOn(host) {
      return rows.map(
        /** Name the host of one row. */
        function onHost(row) {
          return {
            ...row,
            host,
          };
        },
      );
    },
  );
}

const unclearReviews: {
  /** Name what keeps the brief from being ready. */
  readonly doubt: string;

  /** Read the issue with that doubt. */
  readonly reviewer: Reviewer;
}[] = [
  {
    doubt: "a comment has no review",
    reviewer: skipComments,
  },
  {
    doubt: "two statements conflict",
    reviewer: disagreeing,
  },
  {
    doubt: "a question is open",
    reviewer: questioning,
  },
];

/** Edit the title of the sample issue after the start. */
function editTitle(servers: IssueServers, host: HostName) {
  servers[host].update({
    title: "Another title",
  });
}

/** Add a comment that contradicts the description. */
function addContradiction(servers: IssueServers, host: HostName) {
  servers[host].update({
    comments: [
      plainComment(7101, "The profile stores the color.\nA missing profile loses it."),
      plainComment(7103, "Nothing has to survive a restart."),
    ],
  });
}

const issueChanges = [
  {
    change: "an edited title",
    apply: editTitle,
  },
  {
    change: "a contradicting comment",
    apply: addContradiction,
  },
];

/** Build a third start with its own request and execution. */
const thirdStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-third",
  runId: "RUN-third",
  executionId: "EXEC-third",
});

/** Build a rejection under its own request key. */
function thirdRejection(ticket: Ticket) {
  return S.decodeUnknownSync(Decision)({
    ...answer(ticket, "reject"),
    requestId: "REQUEST-answer-third",
  });
}

/** Build an approval under the given request key. */
function approvalUnder(ticket: Ticket, requestId: string) {
  return S.decodeUnknownSync(Decision)({
    ...answer(ticket, "approve"),
    requestId,
  });
}

/** Build a start without an issue under its own request and execution. */
const plainStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-plain",
  runId: "RUN-plain",
  executionId: "EXEC-plain",
});

/** Count the stored issue sources, whatever commands the journal holds. */
function* storedSources() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select count(*)::int sources from tessera_run_sources`;
}

/** Require that every recorded request only reads. */
function expectOnlyReads(
  requests: readonly {
    /** Supply the HTTP method. */
    readonly method: string;
  }[],
) {
  /** The request could change something on the host. */
  function writes({
    method,
  }: {
    /** Supply the HTTP method. */
    readonly method: string;
  }) {
    return method !== "GET";
  }

  expect(requests.filter(writes)).toEqual([]);
}

/** Put the captured title and comments back on the server. */
function restoreIssue(servers: IssueServers, host: HostName, original: OriginalIssue) {
  servers[host].update(original);
}

/** Hold the title and the comments of the issue as they were captured. */
type OriginalIssue = {
  /** Supply the captured title. */
  readonly title: string;

  /** Supply the captured comments. */
  readonly comments: ReturnType<typeof plainComment>[];
};

/** Name the captured content of the sample issues, which a change can be undone to. */
const originals: Record<HostName, OriginalIssue> = {
  github: {
    title: "Keep the widget color after a restart",
    comments: [
      plainComment(7101, "The profile stores the color.\nA missing profile loses it."),
      plainComment(7102, "Please add a test for the missing profile."),
    ],
  },
  gitlab: {
    title: "Show the gadget name in the report",
    comments: [
      plainComment(8101, "The name can contain spaces.\nIt is never empty."),
      plainComment(8102, "The printed report needs the same change."),
    ],
  },
};

/** List every text of the captured issue that a withheld answer must not contain. */
function protectedTexts(shown: {
  /** Name the captured issue. */
  readonly issue: {
    /** Supply its web address. */
    readonly url: string;
  };

  /** Hold the captured quotes. */
  readonly brief: {
    /** List the quotes. */
    readonly statements: readonly {
      /** Supply the quoted line. */
      readonly quote: string;
    }[];
  };
}) {
  /** Take the text of one statement. */
  function quoted({
    quote,
  }: {
    /** Supply the quoted line. */
    readonly quote: string;
  }) {
    return quote;
  }

  /** An empty quote occurs in every text and proves nothing. */
  function isText(text: string) {
    return text.trim().length > 0;
  }

  return [shown.issue.url, ...shown.brief.statements.map(quoted)].filter(isText);
}

/** Require that no protected text occurs in the written answers. */
function expectWithout(observed: unknown, texts: readonly string[]) {
  const written = JSON.stringify(observed);

  /** The answer contains this text. */
  function occurs(text: string) {
    return written.includes(JSON.stringify(text).slice(1, -1));
  }

  expect(texts.filter(occurs)).toEqual([]);
}

/** Run a request that must be denied without any text of the issue. */
function withheld<A, E, R>(request: Effect.Effect<A, E, R>, texts: readonly string[]) {
  /** Check the tag and the content of the answer. */
  function compare(result: Result.Result<A, E>) {
    expectRefused(result, "Forbidden");

    expectWithout(result, texts);
  }

  return Effect.map(Effect.result(request), compare);
}

/** Give the guided project a commit and start runs from it, so that a step can allocate. */
function committedSession(session: ClientSession): ClientSession {
  const { root } = session.guided.project;

  writeFileSync(join(root, "opencode.jsonc"), "{}\n");

  const base = repository(root, "approved\n");

  /** Resolve the fixture settings at the committed revision. */
  function prepare(selection: Parameters<ClientSession["prepare"]>[0]) {
    return Effect.map(session.prepare(selection), atRevision);
  }

  /** Replace the placeholder revision of the settings. */
  function atRevision(settings: unknown) {
    return Object.assign({}, settings, {
      base,
    });
  }

  return {
    ...session,
    prepare,
  };
}

/** Copy the session so that its guided host can hide one execution from readers. */
function hidingSession(session: ClientSession, executionId: Key["executionId"]) {
  const { guided } = session;

  let hidden = false;

  /** Tell a read of the execution while it is hidden. */
  function hidesRead(...[key, action]: Parameters<ClientSession["guided"]["allow"]>) {
    return hidden && action === "read" && key.executionId === executionId;
  }

  /** Refuse a hidden read, and otherwise return the answer of the guided host. */
  const allow: ClientSession["guided"]["allow"] = (key, action) => {
    return !hidesRead(key, action) && guided.allow(key, action);
  };

  /** Hide the execution from readers, or show it again. */
  function setHidden(value: boolean) {
    hidden = value;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        allow,
      },
    },
    setHidden,
  };
}

/** Name another approver in the live assignment that the guided host reports. */
function reassigned(facts: Effect.Success<ReturnType<typeof decodeAuthority>>) {
  return {
    ...facts,
    live: {
      ...facts.live,
      approverId: "ACTOR-other",
    },
  };
}

/** Let a test withdraw the authority of the approver from the guided host and restore it. */
function withdrawableApprover(session: ClientSession) {
  const present = session.guided.authority;

  let withdrawn = false;

  /** Answer as the host does, unless the approver is withdrawn. */
  const authority: ClientSession["guided"]["authority"] = Effect.fn(
    /** Change only the assigned approver of the live answer. */
    function* resolveAssignment(scope, event) {
      const current = yield* present(scope, event);

      if (!withdrawn) {
        return current;
      }

      const facts = yield* decodeAuthority(current).pipe(Effect.orDie);

      return reassigned(facts);
    },
  );

  /** Withdraw the approver, or assign them again. */
  function withdraw(value: boolean) {
    withdrawn = value;
  }

  Object.assign(session.guided, {
    authority,
  });

  return withdraw;
}

/** Let a test withdraw the approver for the next question about authority only. */
function withdrawingOnce(session: ClientSession) {
  const withdraw = withdrawableApprover(session);

  const present = session.guided.authority;

  /** Answer as the withdrawable host does, then assign the approver again. */
  const authority: ClientSession["guided"]["authority"] = Effect.fn(
    /** Keep this answer and restore the assignment for later questions. */
    function* answerThenRestore(scope, event) {
      const current = yield* present(scope, event);

      withdraw(false);

      return current;
    },
  );

  Object.assign(session.guided, {
    authority,
  });

  /** Withdraw the approver until the host was asked once. */
  function arm() {
    withdraw(true);
  }

  return arm;
}

/** Keep the refusal of a step as a value that two runs can be compared by. */
function refusedWith<E>(refusal: E) {
  return {
    refusal,
  };
}

/** Mark a step that was not refused, without its ticket. */
function passedStep() {
  return {
    refusal: undefined,
  };
}

/** Name the outcome of one step. */
function outcomeOf<A, E, R>(step: Effect.Effect<A, E, R>) {
  return Effect.match(step, {
    onFailure: refusedWith,
    onSuccess: passedStep,
  });
}

/** The outcome of a step that the guided host refused. */
const guidedRefusal = {
  refusal: {
    _tag: "GuidedBlocked",
  },
};

/** Start and approve two runs that the guided host can step. */
const approveTwoRuns = Effect.fn(
  /** Use a committed project for both starts. */
  function* approveBoth(host: HostName) {
    const world = yield* openDecisions(host);

    const api = yield* listen(committedSession(world.session));

    const committed = {
      ...world,
      api,
    };

    const first = yield* startFromSample(committed, start);

    const second = yield* startFromSample(committed, secondStart);

    const approved = yield* world.lead.decide({
      payload: answer(first, "approve"),
    });

    const other = yield* world.lead.decide({
      payload: secondApproval(second),
    });

    return {
      ...committed,
      first: approved.ticket,
      second: other.ticket,
    };
  },
);

/** Require a blocked step under one public reason. */
function expectBlocked(observed: Result.Result<unknown, unknown>, reason: string) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "GuidedBlocked",
      reason,
    },
  });
}

/** Run a step that must be blocked. */
function blocked<A, E, R>(step: Effect.Effect<A, E, R>, reason: string) {
  /** Compare the outcome with the expected block. */
  function compare(result: Result.Result<A, E>) {
    expectBlocked(result, reason);
  }

  return Effect.map(Effect.result(step), compare);
}

/** Read the committed phase of one run. */
const phaseOf = Effect.fn(
  /** Load the run that the ticket names. */
  function* loadPhase(session: ClientSession, { projectId, runId, executionId }: Ticket) {
    const { progress } = yield* readGuided(session.guided, {
      projectId,
      runId,
      executionId,
    });

    return progress._tag;
  },
);

/** Name what the audit records about one read. */
function* issueReadAudit() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select action, result from tessera_audit
    where action in ('read.issueRuns', 'read.runSource')`;
}

/** Require an allowed and a denied record of one read action. */
function expectBothDecisions(records: unknown, action: string) {
  expect(records).toEqual(
    expect.arrayContaining([
      {
        action,
        result: "allowed",
      },
      {
        action,
        result: "denied",
      },
    ]),
  );
}

/** Name the execution of the fixture start. */
const firstExecution = {
  projectId: start.projectId,
  runId: start.runId,
  executionId: start.executionId,
};

/** Build a second start with its own request and execution. */
const secondStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-second",
  runId: "RUN-second",
  executionId: "EXEC-second",
});

/** Name one run as the list of an issue reports it. */
function listed({ runId, executionId, actorId, requestId }: typeof start) {
  return {
    runId,
    executionId,
    actorId,
    requestId,
    profile: initial.snapshot.name,
  };
}

/** Count the stored executions, sources and client receipts. */
function* storedCounts() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select
    (select count(*)::int from tessera_executions) executions,
    (select count(*)::int from tessera_run_sources) sources,
    (select count(*)::int from tessera_client_commands) receipts`;
}

/** Name the counts of a number of complete starts. */
function starts(count: number) {
  return [
    {
      executions: count,
      sources: count,
      receipts: count,
    },
  ];
}

/** Name the part of a recorded request that tells which object it asked for. */
type IssueRequest = {
  /** Supply the requested path. */
  readonly path: string;
};

/** Count the requests for issues and comments that one server received. */
function issueReads(servers: IssueServers, host: HostName) {
  /** The path addresses an issue. */
  function asksIssue({ path }: IssueRequest) {
    return path.includes("/issues/");
  }

  return servers[host].requests().filter(asksIssue).length;
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require a positive count. */
function expectSome(observed: number) {
  expect(observed).toBeGreaterThan(0);
}

/** Require a refusal under one public tag. */
function expectRefused(observed: Result.Result<unknown, unknown>, tag: string) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: tag,
    },
  });
}

/** Run a request that must be refused under one public tag. */
function refused<A, E, R>(request: Effect.Effect<A, E, R>, tag: string) {
  /** Compare the outcome with the expected refusal. */
  function compare(result: Result.Result<A, E>) {
    expectRefused(result, tag);
  }

  return Effect.map(Effect.result(request), compare);
}

/** Describe the world that one refused start changes and repairs. */
type World = Effect.Success<ReturnType<typeof openIssueSession>>;

/** Describe one reason why a start cannot capture its issue. */
type Problem = {
  /** Name the reason. */
  readonly problem: string;

  /** Select the server. */
  readonly host: HostName;

  /** Expect this public refusal. */
  readonly expected: string;

  /** Optionally name another reference than the sample issue. */
  readonly reference?: string;

  /** Introduce the reason. */
  readonly introduce: (world: World) => void;

  /** Remove the reason. */
  readonly repair: (world: World) => void;
};

/** Leave the world as it is, for a case that needs no change. */
function keepWorld() {}

/** Answer every later read of the repository with a server error. */
function silenceRepository(servers: IssueServers, host: HostName) {
  servers[host].answer(routes[host].repository(samplePath), {
    status: 503,
    headers: {},
    body: {},
  });
}

/** Name the field in which each host writes the path of a repository. */
const repositoryPathFields: Record<HostName, string> = {
  github: "full_name",
  gitlab: "path_with_namespace",
};

/** Answer with the repository of the server again, in the form of its host. */
function answerRepository(servers: IssueServers, host: HostName) {
  const repository = {
    id: Number(servers[host].repositoryId),
    [repositoryPathFields[host]]: samplePath.join("/"),
  };

  servers[host].answer(routes[host].repository(samplePath), success(repository));
}

/** Let the guided host of a session run its agent work on the in-memory runtime. */
function runOnControlled(session: ClientSession, runtime: ReturnType<typeof controlledRuntime>) {
  // A start whose settings name no adapter binds the legacy name.
  const stand = {
    ...runtime.executor(),
    adapter: legacyAdapter,
  };

  Object.assign(session.guided, {
    executors: Result.getOrThrow(createRegistry([stand])),
  });
}

/** Start and approve one run whose sessions and prompts a test can count. */
const approveCountedRun = Effect.fn(
  /** Install the in-memory runtime before the start records its executor. */
  function* approveCounted(host: HostName) {
    const world = yield* openDecisions(host);

    const runtime = controlledRuntime();

    runOnControlled(world.session, runtime);

    const api = yield* listen(committedSession(world.session));

    const committed = {
      ...world,
      api,
    };

    const first = yield* startFromSample(committed, start);

    const approved = yield* world.lead.decide({
      payload: answer(first, "approve"),
    });

    return {
      ...committed,
      runtime,
      ticket: approved.ticket,
    };
  },
);

/** Approve two counted runs: one is about to send its prompt and the other one is paused. */
const approveSendingAndPaused = Effect.fn(
  /** Step the first run to its prompt and pause the second one. */
  function* prepareBoth(host: HostName) {
    const world = yield* approveCountedRun(host);

    const opening = yield* stepGuided(world.session.guided, world.ticket);

    const sending = yield* stepGuided(world.session.guided, opening);

    const second = yield* startFromSample(world, secondStart);

    const approved = yield* world.lead.decide({
      payload: secondApproval(second),
    });

    const paused = yield* world.api.control({
      payload: control(approved.ticket, "pause"),
    });

    return {
      ...world,
      sending,
      paused: paused.ticket,
    };
  },
);

/** Name the execution of the second start. */
const secondKey = {
  projectId: secondStart.projectId,
  runId: secondStart.runId,
  executionId: secondStart.executionId,
};

/** Name the digest of the stored issue of one run. */
const storedDigest = Effect.fn(
  /** Load the column of the source row. */
  function* loadDigest({ executionId }: Key) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select source_digest from tessera_run_sources
      where execution_id = ${executionId}`;
  },
);

/** Name the source digest that the command of one request recorded. */
const recordedDigest = Effect.fn(
  /** Load the column of the stored command. */
  function* loadRecorded(requestId: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select source_digest from tessera_client_commands
      where request_id = ${requestId}`;
  },
);

/** Require that a refused command left the run in its phase and stored no command. */
function expectUndecided(observedPhase: unknown, expectedPhase: string, storedCommands: unknown) {
  expectEqual(observedPhase, expectedPhase);

  expectEqual(storedCommands, []);
}

/** Build an approval of the ticket that names this source digest. */
function approvalNaming(ticket: Ticket, sourceDigest: string) {
  return S.decodeUnknownSync(Decision)({
    ...answer(ticket, "approve"),
    sourceDigest,
  });
}

/** Name the digest of one stored command and tell whether it holds a source digest. */
const storedCommand = Effect.fn(
  /** Load the row of the request. */
  function* loadCommand(requestId: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select digest, command ? 'sourceDigest' as named
      from tessera_client_commands where request_id = ${requestId}`;
  },
);

/** Send an approval as the approver and keep its outcome and what it left behind. */
const observeApproval = Effect.fn(
  /** Read the run before and after the decision. */
  function* sendAndObserve(
    { session, lead }: Decisions,
    ticket: Ticket,
    payload: ReturnType<typeof approvalNaming>,
  ) {
    const phaseBefore = yield* phaseOf(session, ticket);

    const outcome = yield* Effect.result(
      lead.decide({
        payload,
      }),
    );

    return {
      outcome,
      phaseBefore,
      phaseAfter: yield* phaseOf(session, ticket),
      storedCommands: yield* recordedDigest(payload.requestId),
      audit: yield* newestAudit(payload.requestId),
    };
  },
);

/** Require an approval that was refused for its source, audited as such and not stored. */
function expectRefusedBySource({
  outcome,
  phaseBefore,
  phaseAfter,
  storedCommands,
  audit,
}: Effect.Success<ReturnType<typeof observeApproval>>) {
  expectSourceConflict(outcome);

  expectUndecided(phaseAfter, phaseBefore, storedCommands);

  expectFields(audit, [
    {
      event: "source",
    },
  ]);
}

/** Require an audit whose newest entry is no refusal about the source. */
function expectNoSourceRefusal(audit: unknown) {
  expect(audit).not.toMatchObject([
    {
      event: "source",
    },
  ]);
}

/** Name an alias that no configuration registers. */
const unknownReference = "widgets-unknown#7";

/** Copy the session so that its grant returns only after the first question about a command. */
function lateGrant(session: ClientSession): ClientSession {
  let asked = false;

  /** Refuse the first question, then answer as the session does. */
  const allow: ClientSession["allow"] = (resource) => {
    if (asked) {
      return session.allow(resource);
    }

    asked = true;

    return false;
  };

  return {
    ...session,
    allow,
  };
}

/** Label the same texts with another content version. */
function underOtherVersion(source: SavedIssue): SavedIssue {
  return {
    ...source,
    contentVersion: jsonDigest("another content"),
  };
}

/** The title of a record that was replaced under its old version label. */
const replacedTitle = "Another stored title";

/** Put another text into the title statement and keep every other statement. */
function retitled(statement: SavedIssue["statements"][number]) {
  // The statement that summarizes the issue quotes its title.
  const isTitle = statement.part === "summary";

  return isTitle
    ? {
        ...statement,
        quote: replacedTitle,
      }
    : statement;
}

/** Change the stored title and keep the content version. */
function underSameVersion(source: SavedIssue): SavedIssue {
  return {
    ...source,
    statements: source.statements.map(retitled),
  };
}

/** Name the execution of a record, also of a captured one, whose IDs are plain strings. */
type RecordKey = Pick<Parameters<typeof recordRunSource>[0], "executionId">;

/** Delete the stored record of one execution, so that its row is lost. */
const loseRecord = Effect.fn(
  /** Delete the row without a removal request. */
  function* deleteRow({ executionId }: RecordKey) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`delete from tessera_run_sources
      where execution_id = ${executionId}`;
  },
);

/** Replace the stored issue of one run, together with the digest of its bytes. */
const replaceStoredIssue = Effect.fn(
  /** Delete the row, then record the same facts with the changed issue. */
  function* replaceRow(key: Key, change: (source: SavedIssue) => SavedIssue = underOtherVersion) {
    const stored = yield* loadRunSource(key);

    yield* loseRecord(key);

    yield* recordRunSource({
      ...key,
      actorId: stored.actorId,
      requestId: stored.requestId,
      profile: stored.profile,
      source: change(stored.source),
    });
  },
);

/**
 * Put a captured record back in the place of the stored one. `replaceStoredIssue` cannot do this,
 * because it loads the record first, and a load refuses a replaced record that was approved.
 */
const restoreRecord = Effect.fn(
  /** Delete the row, then record the captured one again. */
  function* recordAgain(captured: Parameters<typeof recordRunSource>[0]) {
    yield* loseRecord(captured);

    yield* recordRunSource(captured);
  },
);

/** Capture the stored record of the first run, so that a test can restore it. */
const captureFirstRecord = Effect.fn(
  /** Add the key of the run to its stored record. */
  function* captureRecord() {
    return {
      ...firstExecution,
      ...(yield* loadRunSource(firstExecution)),
    };
  },
);

/** Name the caller that the guided host opens an issue source for. */
type SourceCaller = Parameters<NonNullable<ClientSession["guided"]["issues"]>>[0];

/** Open the issue source that the session was connected to. */
function connectedSource(guided: ClientSession["guided"], caller: SourceCaller) {
  const source = guided.issues?.(caller);

  if (!source) {
    throw Error("Missing issue source");
  }

  return source;
}

/** Let a test replace the stored issue while the preparation of a command looks at it. */
function replacingAfterRecheck(
  session: ClientSession,
  sql: SqlClient.SqlClient,
  key: Key,
): ClientSession {
  const { guided } = session;

  /** Open the original source and replace the row after each of its comparisons. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    /** Compare through the original source, then replace the stored row. */
    function recheck(saved: unknown) {
      const replace = replaceStoredIssue(key).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orDie,
      );

      return source.recheck(saved).pipe(Effect.tap(replace));
    }

    return {
      ...source,
      recheck,
    };
  }

  return {
    ...session,
    guided: {
      ...guided,
      issues,
    },
  };
}

/** Copy the session so that a test can end an access inside a chosen read question. */
function endingAtRead(session: ClientSession, end: () => void) {
  const { guided } = session;

  let remaining = 0;

  /** Count the read questions and end the access at the last one. */
  function countRead() {
    remaining -= 1;

    if (remaining === 0) {
      end();
    }
  }

  /** Count the question first, then answer as the given session does. */
  const allow: ClientSession["guided"]["allow"] = (key, action) => {
    if (action === "read") {
      countRead();
    }

    return guided.allow(key, action);
  };

  /** End the access inside the question with this number, counted from now on. */
  function arm(question: number) {
    remaining = question;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        allow,
      },
    },
    arm,
  };
}

/** Copy the session so that a test can end its read grant on executions. */
function endableRead(session: ClientSession) {
  const { guided } = session;

  let ended = false;

  /** Tell a read question that comes after the grant ended. */
  function asksEndedRead(action: Parameters<ClientSession["guided"]["allow"]>[1]) {
    return ended && action === "read";
  }

  /** Refuse an ended read grant, and otherwise answer as the guided host does. */
  const allow: ClientSession["guided"]["allow"] = (key, action) => {
    return asksEndedRead(action) ? false : guided.allow(key, action);
  };

  /** End the read grant. */
  function end() {
    ended = true;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        allow,
      },
    },
    end,
  };
}

/** Name every audited decision of one read action, the oldest first. */
const auditedReads = Effect.fn(
  /** Load the rows of the action in the order in which they were written. */
  function* loadDecisions(action: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select result, reason from tessera_audit
      where action = ${action} order by id`;
  },
);

/** An audited read that was allowed. */
const allowedRead = {
  result: "allowed",
  reason: "allow",
};

/** One allowed read, then a second one that was refused only after its audit allowed it. */
function refusedAfterAudit(reason: "forbidden" | "unavailable") {
  return [
    allowedRead,
    allowedRead,
    {
      result: "denied",
      reason,
    },
  ];
}

/** Copy the session so that the repository access ends inside the third question about a list. */
function endingDuringList(session: ClientSession, end: () => void) {
  let remaining = 0;

  /** Count the questions and end the access at the last one. */
  function countList() {
    remaining -= 1;

    if (remaining === 0) {
      end();
    }
  }

  /** Answer as the session does, even while the access ends. */
  const allow: ClientSession["allow"] = (resource) => {
    if (resource.operation === "issueRuns") {
      countList();
    }

    return session.allow(resource);
  };

  /** End the access inside the third question that follows, which comes after the audit. */
  function arm() {
    remaining = 3;
  }

  return {
    session: {
      ...session,
      allow,
    },
    arm,
  };
}

/** Name the refusal of one task by the guided host. */
function refusedGrant(taskId: string) {
  return Effect.succeed({
    ...owner,
    target: taskId,
    policy: "v2",
    reason: "grant",
  } as const);
}

/** Copy the session so that its guided host denies the grant on one task. */
function withoutTaskGrant(session: ClientSession, taskId: string): ClientSession {
  const { guided } = session;

  /** Refuse the task, and otherwise return the answer of the guided host. */
  const authorize: ClientSession["guided"]["authorize"] = (command) => {
    return command.taskId === taskId ? refusedGrant(taskId) : guided.authorize(command);
  };

  return {
    ...session,
    guided: {
      ...guided,
      authorize,
    },
  };
}

/** Keep the caller and the approval facts, but take away the role that decides. */
function withoutDecidingRole(session: ClientSession): ClientSession {
  const { guided } = session;

  /** Report the caller as an auditor on every lookup. */
  const authority: ClientSession["guided"]["authority"] = Effect.fn(
    /** Change only the role of the live answer. */
    function* resolveAsAuditor(scope, event) {
      const current = yield* guided.authority(scope, event);

      const facts = yield* decodeAuthority(current).pipe(Effect.orDie);

      return {
        ...facts,
        caller: {
          ...facts.caller,
          role: "auditor",
        },
      };
    },
  );

  return {
    ...session,
    guided: {
      ...guided,
      authority,
    },
  };
}

/** Copy the session so that the task grant can end inside a later check of the issue. */
function withdrawingTask(session: ClientSession, taskId: string) {
  const { guided } = session;

  let remaining = 0;

  let withdrawn = false;

  /** Count a check of the issue and withdraw the task grant at the last one. */
  function countConfirm() {
    remaining -= 1;

    if (remaining === 0) {
      withdrawn = true;
    }
  }

  /** Open the original source and count each of its access checks. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    /** Check through the original source, then count the check. */
    function confirm(saved: unknown) {
      return source.confirm(saved).pipe(Effect.tap(Effect.sync(countConfirm)));
    }

    return {
      ...source,
      confirm,
    };
  }

  /** Tell a question about the task after its grant ended. */
  function refusesTask(asked: string) {
    return withdrawn && asked === taskId;
  }

  /** Refuse the withdrawn task, and otherwise return the answer of the guided host. */
  const authorize: ClientSession["guided"]["authorize"] = (command) => {
    if (refusesTask(command.taskId)) {
      return refusedGrant(taskId);
    }

    return guided.authorize(command);
  };

  /** Withdraw the grant inside the second check that follows. */
  function arm() {
    remaining = 2;
  }

  /** Learn whether the grant has ended. */
  function hasWithdrawn() {
    return withdrawn;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        issues,
        authorize,
      },
    },
    arm,
    hasWithdrawn,
  };
}

/** Count the requests for comments that one server received. */
function commentReads(servers: IssueServers, host: HostName) {
  /** GitHub calls them comments, and GitLab calls them notes. */
  function asksComments({ path }: IssueRequest) {
    return path.includes("/comments") || path.includes("/notes");
  }

  return servers[host].requests().filter(asksComments).length;
}

/** Require that a written answer does not hold the quoted value. */
function expectWithoutValue(observed: unknown, value: string) {
  expect(JSON.stringify(observed)).not.toContain(JSON.stringify(value));
}

/** Read the issue of a plan, which a plan of a run without an issue does not have. */
function issueOfPlan(plan: object) {
  return "issue" in plan ? plan.issue : undefined;
}

/** Require a plan that says nothing about an issue. */
function expectNoIssue(plan: object) {
  expect(plan).not.toHaveProperty("issue");
}

/** Return no review, so that every statement stays unreviewed. */
function noReview() {
  return undefined;
}

/** Read the audit rows of refused handoffs. The bigint columns need the database to write JSON. */
function* handoffRecords() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select to_jsonb(entry) as entry from tessera_audit entry
    where action = 'execution.handoff'`;
}

/** Read the operation grant of one run. A waiting or finished run has none. */
const grantOf = Effect.fn(
  /** Load the progress of the run that the ticket names. */
  function* loadGrant(session: ClientSession, { projectId, runId, executionId }: Ticket) {
    const { progress } = yield* readGuided(session.guided, {
      projectId,
      runId,
      executionId,
    });

    return "grant" in progress ? progress.grant : undefined;
  },
);

/** Require the operation of the grant and a request ID of its own on the one record. */
function expectHandoffIdentity(records: unknown, grant: unknown) {
  expect(records).toMatchObject([
    {
      entry: {
        operation_id: grant,
        request_id: expect.stringMatching(/^REQUEST-[0-9a-f-]{36}$/u),
      },
    },
  ]);
}

/** Name the one record that a refused handoff of the first run leaves. */
const refusedHandoff = [
  {
    entry: {
      actor_id: start.actorId,
      action: "execution.handoff",
      target: `${start.runId}:${start.executionId}`,
      policy: "redacted",
      event: "handoff",
      result: "denied",
      reason: "forbidden",
    },
  },
];

const hidings = [
  {
    object: "issue",
    hidden: {
      issueType: "issue",
      confidential: true,
    },
    open: {
      issueType: "issue",
      confidential: false,
    },
  },
  {
    object: "task",
    hidden: {
      issueType: "task",
      confidential: true,
    },
    open: {
      issueType: "issue",
      confidential: false,
    },
  },
] as const;

/** Connect both sessions to a source whose configuration does not name the alias any more. */
function forgetAlias({ servers, session, approving }: Decisions, host: HostName) {
  const present = servers.host();

  const { alias } = servers[host];

  const mappings = new Map(present.repositories.directory.mappings);

  mappings.delete(alias);

  const changed = {
    ...present,
    repositories: {
      ...present.repositories,
      directory: {
        ...present.repositories.directory,
        mappings,
      },
    },
  };

  /** Read issues through the changed configuration. */
  function issues() {
    return issueSource(changed, servers.lookup(alias), trustedReview);
  }

  Object.assign(session.guided, {
    issues,
  });

  Object.assign(approving.guided, {
    issues,
  });
}

/** Name the newest audit row of one request. */
const newestAudit = Effect.fn(
  /** Load the last row that the request wrote. */
  function* loadNewest(requestId: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select result, event from tessera_audit
      where request_id = ${requestId} order by id desc limit 1`;
  },
);

/** Name the content version that the command of one request recorded. */
const recordedVersion = Effect.fn(
  /** Load the column of the stored command. */
  function* loadVersion(requestId: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select content_version from tessera_client_commands
      where request_id = ${requestId}`;
  },
);

/** Copy the session so that it refuses the status of one execution after some questions. */
function refusingStatus(session: ClientSession, executionId: Key["executionId"]) {
  let remaining = Number.POSITIVE_INFINITY;

  /** Tell a question about the status of the chosen execution. */
  function asksStatus(resource: Parameters<ClientSession["allow"]>[0]) {
    return resource.operation === "status" && resource.input.executionId === executionId;
  }

  /** Count one question and tell whether the grant still holds. */
  function stillGranted() {
    remaining -= 1;

    return remaining >= 0;
  }

  /** Refuse the ended grant, and otherwise answer as the session does. */
  const allow: ClientSession["allow"] = (resource) => {
    if (asksStatus(resource)) {
      return stillGranted() && session.allow(resource);
    }

    return session.allow(resource);
  };

  /** Keep the grant for this number of questions, counted from now on. */
  function endAfter(questions: number) {
    remaining = questions;
  }

  return {
    session: {
      ...session,
      allow,
    },
    endAfter,
  };
}

/** Copy the session so that its source can name another issue at the second look. */
function movingTarget(session: ClientSession) {
  const { guided } = session;

  let remaining = Number.POSITIVE_INFINITY;

  /** Move the number at the chosen look. */
  function seen(target: IssueTarget) {
    remaining -= 1;

    return remaining === 0
      ? {
          ...target,
          number: target.number + 1,
        }
      : target;
  }

  /** Open the original source and change one of its answers. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    /** Locate through the original source. */
    function locate(reference: string) {
      return source.locate(reference).pipe(Effect.map(seen));
    }

    return {
      ...source,
      locate,
    };
  }

  /** Change the second answer that follows. */
  function arm() {
    remaining = 2;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        issues,
      },
    },
    arm,
  };
}

/** Hold the reason of a removal, which only the source record may keep. */
const removalReason = "The issue held a secret.";

/** Name the execution of one start, as the API reads it. */
function executionOf({ projectId, runId, executionId }: typeof start) {
  return {
    projectId,
    runId,
    executionId,
  };
}

/** Build the removal of the captured text of one execution. */
function removalOf({ projectId, runId, executionId }: Key, requestId: string) {
  return S.decodeUnknownSync(SourceRemoval)({
    projectId,
    runId,
    executionId,
    requestId,
    reason: removalReason,
  });
}

/** Build a start that no run was ever created from. */
const unknownStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-unknown",
  runId: "RUN-unknown",
  executionId: "EXEC-unknown",
});

/** Build a fourth start with its own request and execution. */
const fourthStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-fourth",
  runId: "RUN-fourth",
  executionId: "EXEC-fourth",
});

/** Copy the session so that it holds every grant except the removal of a source. */
function withoutRemovalGrant(session: ClientSession): ClientSession {
  /** Refuse the removal, and otherwise answer as the session does. */
  function allow(resource: Parameters<ClientSession["allow"]>[0]) {
    return resource.operation !== "removeSource" && session.allow(resource);
  }

  return {
    ...session,
    allow,
  };
}

/** Copy the session so that its removal grant is missing at the second question only. */
function missingSecondRemovalGrant(session: ClientSession): ClientSession {
  let asked = 0;

  /** Count one question about a removal and tell whether the grant is there. */
  function grantedNow() {
    asked += 1;

    return asked !== 2;
  }

  /** Answer about a removal by the count, and otherwise as the session does. */
  function allow(resource: Parameters<ClientSession["allow"]>[0]) {
    if (resource.operation === "removeSource") {
      return grantedNow() && session.allow(resource);
    }

    return session.allow(resource);
  }

  return {
    ...session,
    allow,
  };
}

/** Move a removal request to a project that the session does not belong to. */
function underOtherProject(removal: typeof SourceRemoval.Type) {
  return S.decodeUnknownSync(SourceRemoval)({
    ...removal,
    projectId: "PROJECT-other",
  });
}

/** Read the audit rows of removals with one result. Only the database writes a bigint as JSON. */
const removalRows = Effect.fn(
  /** Load the rows in the order in which they were written. */
  function* loadRemovals(result: "allowed" | "denied") {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select to_jsonb(entry) as entry from tessera_audit entry
      where action = 'write.removeSource' and result = ${result} order by entry.id`;
  },
);

/** Read the whole audit. */
function* auditRows() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select to_jsonb(entry) as entry from tessera_audit entry`;
}

/** Name the row of a removal that was refused, which names neither run nor policy. */
const refusedRemoval = {
  entry: {
    actor_id: start.actorId,
    action: "write.removeSource",
    policy: "redacted",
    event: "write",
    result: "denied",
    reason: "forbidden",
  },
};

/** Name what a permitted removal request did. */
type RemovalEvent =
  /** The request removed the text. */
  | "write"
  /** The request repeated an earlier removal. */
  | "replay"
  /** Another removal or another run holds the text or the key. */
  | "conflict"
  /** The run does not exist or has no captured text. */
  | "absent"
  /** The run named an issue, but the record of its text is missing. */
  | "lost";

/** Name the one row of a permitted removal request. */
function allowedRemoval({ runId, executionId }: Key, requestId: string, event: RemovalEvent) {
  return {
    entry: {
      request_id: requestId,
      actor_id: start.actorId,
      action: "write.removeSource",
      target: `${runId}:${executionId}`,
      policy: "client-v1",
      event,
      result: "allowed",
      reason: "allow",
    },
  };
}

/** Name the event of one audit row and nothing else. */
function removalWithEvent(event: RemovalEvent) {
  return {
    entry: {
      event,
    },
  };
}

/** A session whose grant on a removal a test can end. */
type Revocable = {
  /** Answer until the grant ends. */
  readonly session: ClientSession;

  /** End the grant. */
  readonly end: () => void;
};

/** Copy the session so that its own grant can end. */
function endingGrant(session: ClientSession): Revocable {
  const grant = sessionGrant();

  return {
    session: {
      ...session,
      allow: grant.allow,
    },
    end: grant.revoke,
  };
}

/** Copy the session so that its guided host can hide the first execution. */
function hidingFirst(session: ClientSession): Revocable {
  const hider = hidingSession(session, firstExecution.executionId);

  /** Hide the execution from now on. */
  function end() {
    hider.setHidden(true);
  }

  return {
    session: hider.session,
    end,
  };
}

const lateLosses = [
  {
    loss: "the removal grant ends",
    open: endingGrant,
  },
  {
    loss: "the execution is hidden",
    open: hidingFirst,
  },
];

/** Describe one answer to a removal request whose grant ends before its release. */
type LateAnswer = {
  /** Name the answer. */
  readonly answer: string;

  /** List the removals that come first. */
  readonly earlier: readonly (typeof SourceRemoval.Type)[];

  /** Supply the request whose answer is lost. */
  readonly payload: typeof SourceRemoval.Type;

  /** List the events of the permitted requests, the repeated one included. */
  readonly events: readonly RemovalEvent[];

  /** Expect this outcome when the request is repeated with the grant. */
  readonly later: object;

  /** Expect this outcome of reading the first source. */
  readonly source: object;
};

/** The outcome of a request that succeeds. */
const succeeded = {
  _tag: "Success",
};

/** Name the outcome of a request that is refused under one public tag. */
function failedWith(tag: string) {
  return {
    _tag: "Failure",
    failure: {
      _tag: tag,
    },
  };
}

const lateAnswers: LateAnswer[] = [
  {
    answer: "a receipt",
    earlier: [],
    payload: removalOf(executionOf(start), "REQUEST-removal"),
    events: ["write", "replay"],
    later: succeeded,
    source: failedWith("NotFound"),
  },
  {
    answer: "a conflict",
    earlier: [removalOf(executionOf(start), "REQUEST-earlier")],
    payload: removalOf(executionOf(start), "REQUEST-removal"),
    events: ["write", "conflict", "conflict"],
    later: failedWith("Conflict"),
    source: failedWith("NotFound"),
  },
  {
    answer: "a missing run",
    earlier: [],
    payload: removalOf(executionOf(unknownStart), "REQUEST-removal"),
    events: ["absent", "absent"],
    later: failedWith("NotFound"),
    source: succeeded,
  },
];

/** Let the commit of a permitted removal wait for a lock that a test can hold. */
function* holdRemovalCommits() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create function hold_removal() returns trigger language plpgsql as
    'begin perform pg_advisory_xact_lock(4711); return null; end'`;

  // A deferred trigger runs at the commit, after every check inside the transaction.
  yield* sql`create constraint trigger hold_removal after insert on tessera_audit
    deferrable initially deferred for each row
    when (new.action like '%removeSource' and new.result = 'allowed')
    execute function hold_removal()`;
}

/** Change state while the commit of a removal waits, then let the request finish. */
const changeBeforeCommit = Effect.fn(
  /** Hold the lock that the trigger of the removal asks for. */
  function* holdCommit<A, E, R>(request: Effect.Effect<A, E, R>, change: Effect.Effect<void>) {
    const sql = yield* SqlClient.SqlClient;

    /** Apply the change once the request waits to commit. */
    function* whileHeld() {
      yield* sql`select pg_advisory_xact_lock(4711)`;

      const pending = yield* Effect.forkScoped(request);

      yield* waitForQuery("blocked");

      yield* change;

      return pending;
    }

    // Joining inside the transaction would wait on the lock held by this very client.
    const pending = yield* sql.withTransaction(Effect.gen(whileHeld));

    return yield* Fiber.join(pending);
  },
);

const unstorableReasons = [
  {
    flaw: "a NUL character",
    reason: "The issue held\u0000 a secret.",
  },
  {
    flaw: "a cut emoji",
    reason: "The issue held a secret \ud83e",
  },
];

/** Name the address and the credential of one local listener. */
type Listener = Effect.Success<ReturnType<typeof listen>>["server"];

/**
 * Post a body as raw JSON, so that no schema of a client checks it or drops a field first.
 * @param server Listener that receives the request.
 * @param route Path of the operation, which starts with a slash.
 * @param body Value that is sent as JSON.
 * @returns The HTTP status of the answer.
 */
async function postRaw(server: Listener, route: string, body: object) {
  const response = await fetch(`${server.origin}${route}`, {
    method: "POST",
    headers: {
      authorization: bearer(server),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  return response.status;
}

/** One answer of the issue host that a test keeps back. */
type Hold = {
  /** Opens once the host was asked. */
  readonly asked: Deferred.Deferred<void>;

  /** Lets the answer pass once it is open. */
  readonly released: Deferred.Deferred<void>;
};

/** Make the two signals that hold one answer back. */
const makeHold = Effect.all({
  asked: Deferred.make<void>(),
  released: Deferred.make<void>(),
});

/** Name the issue source that a session was connected to. */
type ConnectedSource = ReturnType<typeof connectedSource>;

/**
 * Return the function that opens an issue source. Its sources are like the connected one, with
 * another answer about the access.
 */
function issuesWithConfirm(
  guided: ClientSession["guided"],
  replaceConfirm: (source: ConnectedSource) => ConnectedSource["confirm"],
) {
  /** Open the original source and replace its check of the access. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    return {
      ...source,
      confirm: replaceConfirm(source),
    };
  }

  return issues;
}

/** Copy the session so that a test can hold the next answer about the access to a stored issue. */
function holdingConfirm(session: ClientSession) {
  const { guided } = session;

  let next: Hold | undefined;

  /** Keep only the chosen answer back. */
  function pause() {
    if (!next) {
      return Effect.void;
    }

    const { asked, released } = next;

    next = undefined;

    return Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(released)));
  }

  /** Delay one answer of the original source. */
  function delayed(source: ConnectedSource) {
    /** Check through the original source, then wait if the test asked for it. */
    function confirm(saved: unknown) {
      return source.confirm(saved).pipe(Effect.tap(Effect.suspend(pause)));
    }

    return confirm;
  }

  const issues = issuesWithConfirm(guided, delayed);

  /** Hold the answer that comes next. */
  function choose(hold: Hold) {
    next = hold;

    return hold;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        issues,
      },
    },
    // Each hold is new. An open one stays open, so it would keep no second answer back.
    arm: makeHold.pipe(Effect.map(choose)),
  };
}

/** Name the controls of one held answer. */
type HeldAnswer = ReturnType<typeof holdingConfirm>;

/** Change state while one request waits at a hold, then release it and return its outcome. */
const changeWhileHeld = Effect.fn(
  /** Keep the request running beside the change. */
  function* runBesideChange<A, E, R, F, Q>(
    { asked, released }: Hold,
    request: Effect.Effect<A, E, R>,
    change: Effect.Effect<unknown, F, Q>,
  ) {
    const pending = yield* Effect.forkScoped(Effect.result(request));

    yield* Deferred.await(asked);

    yield* change;

    yield* Deferred.succeed(released, undefined);

    return yield* Fiber.join(pending);
  },
);

/** Change state while the host's answer to one request is held, then release the answer. */
const changeDuringConfirmation = Effect.fn(
  /** Hold the answer that the host gives next. */
  function* holdAnswer<A, E, R, F, Q>(
    held: HeldAnswer,
    request: Effect.Effect<A, E, R>,
    change: Effect.Effect<unknown, F, Q>,
  ) {
    const hold = yield* held.arm;

    return yield* changeWhileHeld(hold, request, change);
  },
);

/** Leave the next check of the access to a stored issue without an answer from its host. */
const unansweredConfirm = Effect.fn(
  /** Replace the issue source of the session, which answers again after this one check. */
  function* leaveUnanswered(session: ClientSession) {
    const hold: Hold = yield* makeHold;

    // Keep the source that is replaced below; reading it from the session later would call the
    // replacement again.
    const original = {
      ...session.guided,
    };

    let pending = true;

    /** Tell that the host was asked, then wait and die unless the step is interrupted first. */
    const silence = Deferred.succeed(hold.asked, undefined).pipe(
      Effect.andThen(Deferred.await(hold.released)),
      Effect.andThen(Effect.die("The issue source died.")),
    );

    /** Leave the next check of the original source unanswered. */
    function unanswered(source: ConnectedSource) {
      /** Keep the first check silent and pass every later one to the host. */
      function confirm(saved: unknown) {
        if (pending) {
          pending = false;

          return silence;
        }

        return source.confirm(saved);
      }

      return confirm;
    }

    Object.assign(session.guided, {
      issues: issuesWithConfirm(original, unanswered),
    });

    return hold;
  },
);

/** End one running step while its issue host is silent. */
type FinishStep = (
  pending: Fiber.Fiber<unknown, unknown>,
  released: Hold["released"],
) => Effect.Effect<unknown>;

/** Interrupt the step before the host answers. */
function interruptStep(pending: Fiber.Fiber<unknown, unknown>) {
  return Fiber.interrupt(pending);
}

/** Let the issue source die while the host is asked. */
function killSource(_pending: Fiber.Fiber<unknown, unknown>, released: Hold["released"]) {
  return Deferred.succeed(released, undefined);
}

/** Describe one end of a step that is neither a success nor an expected error. */
type StepEnd = {
  /** Say what happens to the step. */
  readonly end: string;

  /** Bring that end about. */
  readonly finish: FinishStep;

  /** Require the exit that belongs to this end. */
  readonly expectExit: (exit: Exit.Exit<unknown, unknown>) => void;
};

const stepEnds: StepEnd[] = [
  {
    end: "is interrupted",
    finish: interruptStep,
    expectExit: expectInterruption,
  },
  {
    end: "dies",
    finish: killSource,
    expectExit: expectDefect,
  },
];

/**
 * List every case on every host.
 * @param cases Cases that do not name a host.
 * @returns One copy of each case for every host, with the name of that host.
 */
function onEveryHost<Case extends object>(cases: readonly Case[]) {
  /** List every case with the name of one host. */
  function casesOn(host: HostName) {
    /** Add the name of the host to one case. */
    function onHost(testCase: Case) {
      return {
        host,
        ...testCase,
      };
    }

    return cases.map(onHost);
  }

  return hostNames.flatMap(casesOn);
}

const unansweredStepCases = onEveryHost(stepEnds);

/** Start a step, change the world once its host was asked, end the step and wait for its end. */
const endStepAtHost = Effect.fn(
  /** Keep the step running beside the change. */
  function* endUnansweredStep(
    session: ClientSession,
    ticket: Ticket,
    finish: FinishStep,
    change: () => void,
  ) {
    const { asked, released } = yield* unansweredConfirm(session);

    const pending = yield* Effect.forkScoped(stepGuided(session.guided, ticket));

    yield* Deferred.await(asked);

    change();

    yield* finish(pending, released);

    return yield* Fiber.await(pending);
  },
);

/**
 * Keep the next question about authority waiting, so that a policy check stays open. In a handoff,
 * the first question about the authority comes from the policy check.
 */
const heldAuthority = Effect.fn(
  /** Replace the authority of the session, which answers at once after this one question. */
  function* holdAuthority(session: ClientSession) {
    const hold: Hold = yield* makeHold;

    const present = session.guided.authority;

    let pending = true;

    /** Wait at the first question, then answer as the host does at that later moment. */
    const authority: ClientSession["guided"]["authority"] = Effect.fn(
      /** Keep only the first answer back. */
      function* answerLater(scope, event) {
        if (pending) {
          pending = false;

          yield* Deferred.succeed(hold.asked, undefined);

          yield* Deferred.await(hold.released);
        }

        return yield* present(scope, event);
      },
    );

    Object.assign(session.guided, {
      authority,
    });

    return hold;
  },
);

/** Change the world while the host is asked, then interrupt the step during its policy check. */
const interruptCheckedStep = Effect.fn(
  /** Keep the step and its interruption running beside the held check. */
  function* interruptDuringCheck(session: ClientSession, ticket: Ticket, change: () => void) {
    const { asked, released } = yield* heldAuthority(session);

    // The copy takes the held authority along, so it is made after the replacement.
    const asking = changingAtConfirm(session, Effect.sync(change));

    const pending = yield* Effect.forkScoped(stepGuided(asking.guided, ticket));

    yield* Deferred.await(asked);

    // An uninterruptible check makes the interruption wait, so send it before the release.
    const stopping = yield* Effect.forkScoped(Fiber.interrupt(pending), {
      startImmediately: true,
    });

    yield* Deferred.succeed(released, undefined);

    yield* Fiber.join(stopping);

    return yield* Fiber.await(pending);
  },
);

/** Change state while the policy check of one step is held, then release the check. */
const changeDuringPolicyCheck = Effect.fn(
  /** Hold the question about the authority that the step asks first. */
  function* holdStep<A, E, R>(
    session: ClientSession,
    ticket: Ticket,
    change: Effect.Effect<A, E, R>,
  ) {
    const hold = yield* heldAuthority(session);

    return yield* changeWhileHeld(hold, stepGuided(session.guided, ticket), change);
  },
);

/**
 * Step the run on a guided host that lost its executors, while a change lands at the question of the
 * issue host.
 */
const stepWithoutExecutor = Effect.fn(
  /** Return how the step ended. */
  function* stepOnBareHost(session: ClientSession, ticket: Ticket, change: () => void) {
    const asking = changingAtConfirm(session, Effect.sync(change));

    const executors: ClientSession["guided"]["executors"] = Result.getOrThrow(createRegistry([]));

    const bare = {
      ...asking.guided,
      executors,
    };

    return yield* outcomeOf(stepGuided(bare, ticket));
  },
);

/** Name the change that takes the authority of the approver away. */
function withdrawalBy(withdraw: ReturnType<typeof withdrawableApprover>) {
  /** Take the authority of the approver away. */
  function withdrawNow() {
    withdraw(true);
  }

  return withdrawNow;
}

/** Start and approve a run without an issue, to compare an issue run with. */
const approveRunWithoutIssue = Effect.fn(
  /** Start the plain run and let the approver approve it. */
  function* approvePlain(api: Api, lead: Api) {
    const plain = yield* api.start({
      payload: plainStart,
    });

    const approved = yield* lead.decide({
      payload: approvalUnder(plain.ticket, "REQUEST-answer-plain"),
    });

    return approved.ticket;
  },
);

/** Step the plain run and then the issue run, and read the phase of each. */
const stepBothRuns = Effect.fn(
  /** Keep what each step and each run show, for a comparison. */
  function* stepBoth(session: ClientSession, first: Ticket, plain: Ticket) {
    const plainStep = yield* outcomeOf(stepGuided(session.guided, plain));

    const issueStep = yield* outcomeOf(stepGuided(session.guided, first));

    const issuePhase = yield* phaseOf(session, first);

    const plainPhase = yield* phaseOf(session, plain);

    return {
      plainStep,
      issueStep,
      issuePhase,
      plainPhase,
    };
  },
);

/** Require that the issue run is refused like the run without an issue. */
function expectKeptWithdrawal({
  plainStep,
  issueStep,
  issuePhase,
  plainPhase,
}: Effect.Success<ReturnType<typeof stepBothRuns>>) {
  expectFields(plainStep, guidedRefusal);

  expectEqual(issueStep, plainStep);

  expectEqual(issuePhase, plainPhase);
}

/** Name what a test needs to step two runs around the return of the approver. */
type Restoration = {
  /** Supply the session whose guided host steps both runs. */
  readonly session: ClientSession;

  /** Withdraw the approver, or assign them again. */
  readonly withdraw: ReturnType<typeof withdrawableApprover>;

  /** Name the run that started from an issue. */
  readonly first: Ticket;

  /** Name the run without an issue. */
  readonly plain: Ticket;
};

/** Step the plain run while the approver is withdrawn, then both runs after their return. */
const stepAcrossRestoration = Effect.fn(
  /** Keep what the runs show before and after the return. */
  function* stepAroundReturn({ session, withdraw, first, plain }: Restoration) {
    const whileWithdrawn = yield* outcomeOf(stepGuided(session.guided, plain));

    withdraw(false);

    const restored = yield* stepBothRuns(session, first, plain);

    return {
      whileWithdrawn,
      restored,
    };
  },
);

/** Require that the withdrawal was saved, so that the returned approver revives no approval. */
function expectSavedWithdrawal({
  whileWithdrawn,
  restored,
}: Effect.Success<ReturnType<typeof stepAcrossRestoration>>) {
  expectFields(whileWithdrawn, guidedRefusal);

  expectKeptWithdrawal(restored);
}

/** Step the run once and read its phase before and after. */
const phasesAroundStep = Effect.fn(
  /** Keep both phases of the one step. */
  function* stepOnce(session: ClientSession, ticket: Ticket) {
    const before = yield* phaseOf(session, ticket);

    yield* stepGuided(session.guided, ticket);

    const after = yield* phaseOf(session, ticket);

    return {
      before,
      after,
    };
  },
);

/** Require that the approval still counted, so that the step handed the work over. */
function expectHandoffGoesOn({
  before,
  after,
}: Effect.Success<ReturnType<typeof phasesAroundStep>>) {
  expectEqual(before, "ready");

  expectEqual(after, "open");
}

/** Tell that a step which succeeded ended in neither of the expected ways. */
function succeededInstead() {
  return false;
}

/** Require an exit that holds an interruption and no refusal. */
function expectInterruption(exit: Exit.Exit<unknown, unknown>) {
  const interrupted = Exit.match(exit, {
    onFailure: Cause.hasInterruptsOnly,
    onSuccess: succeededInstead,
  });

  expect(interrupted).toBe(true);
}

/**
 * Require an exit that holds the interruption beside the refusal of the step. The refusal came
 * first, because the interruption waited for the end of the policy check.
 */
function expectInterruptedRefusal(exit: Exit.Exit<unknown, unknown>, reason: string) {
  const interrupted = Exit.hasInterrupts(exit);

  const refusal = Option.getOrUndefined(Exit.findErrorOption(exit));

  expect(interrupted).toBe(true);

  expect(refusal).toMatchObject({
    _tag: "GuidedBlocked",
    reason,
  });
}

/** Tell a cause that holds a defect and no expected error. */
function holdsDefectWithoutError(cause: Cause.Cause<unknown>) {
  const hasDefect = Cause.hasDies(cause);

  const hasNoError = Option.isNone(Cause.findErrorOption(cause));

  return hasDefect && hasNoError;
}

/** Require an exit of a step that died. */
function expectDefect(exit: Exit.Exit<unknown, unknown>) {
  const died = Exit.match(exit, {
    onFailure: holdsDefectWithoutError,
    onSuccess: succeededInstead,
  });

  expect(died).toBe(true);
}

/** Name the operations of one listener. */
type Api = Effect.Success<ReturnType<typeof listen>>;

/** Describe one change of a stored source while the host confirms the access to it. */
type StoredChange = {
  /** Name what happens to the stored record. */
  readonly change: string;

  /** Change the record of the first run. */
  readonly apply: (api: Api) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>;

  /** Expect this refusal of the source. */
  readonly refusal: string;
};

/** Remove the text of the first run. */
function removeFirstText(api: Api) {
  return api.removeSource({
    payload: removalOf(executionOf(start), "REQUEST-removal"),
  });
}

const storedChanges: StoredChange[] = [
  {
    change: "the text is removed",
    apply: removeFirstText,
    refusal: "NotFound",
  },
  {
    change: "the record is replaced",
    /** Put another record in the place of the loaded one. */
    apply() {
      return replaceStoredIssue(firstExecution, underSameVersion);
    },
    refusal: "ServiceUnavailable",
  },
];

/** Delete the stored record of the first run, so that its row is lost. */
const loseFirstRecord = Effect.fn(
  /** Lose the record of the first execution. */
  function* deleteFirstRow() {
    yield* loseRecord(firstExecution);
  },
);

/** Delete the stored record of the first run and its stored commands. */
const loseFirstRecordAndStart = Effect.fn(
  /** Leave no row that ties the run to an issue. */
  function* deleteBothRows() {
    const sql = yield* SqlClient.SqlClient;

    yield* loseFirstRecord();

    yield* sql`delete from tessera_client_commands
      where execution_id = ${firstExecution.executionId}`;
  },
);

/**
 * Delete the stored record of the first run and the command of its start. The stored approval stays,
 * so that a repeat of it is still known, which `loseFirstRecordAndStart` would prevent.
 */
const loseFirstRecordAndStartOnly = Effect.fn(
  /** Keep every command of the execution but the start. */
  function* deleteRecordAndStart() {
    const sql = yield* SqlClient.SqlClient;

    yield* loseFirstRecord();

    yield* sql`delete from tessera_client_commands
      where request_id = ${start.requestId}`;
  },
);

/** Let the database fail at every update of a stored record. Return the repair. */
const breakRecordUpdates = Effect.fn(
  /** Raise an error in a trigger, as a full or damaged table does. */
  function* failUpdates() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`create function fail_update() returns trigger language plpgsql as
      'begin raise exception ''The table is damaged.''; end'`;

    yield* sql`create trigger fail_update before update on tessera_run_sources
      for each row execute function fail_update()`;

    return sql`drop trigger fail_update on tessera_run_sources`;
  },
);

/** Describe one change of the stored record while the host confirms a handoff. */
type HandoffChange = Pick<StoredChange, "change" | "apply">;

const handoffChanges: HandoffChange[] = [
  ...storedChanges,
  {
    change: "the row is missing",
    /** Lose the record of the first run. */
    apply() {
      return loseFirstRecord();
    },
  },
  {
    change: "the row and its start are missing",
    /** Leave nothing that ties the first run to an issue. */
    apply() {
      return loseFirstRecordAndStart();
    },
  },
];

/**
 * Copy the session so that a change lands while its host is asked about the access. The change is
 * applied at every check.
 */
function changingAtConfirm(session: ClientSession, change: Effect.Effect<unknown>): ClientSession {
  const { guided } = session;

  /** Apply the change before the answer of the original source. */
  function changing(source: ConnectedSource) {
    /** Apply the change, then check through the original source. */
    function confirm(saved: unknown) {
      return change.pipe(Effect.andThen(source.confirm(saved)));
    }

    return confirm;
  }

  return {
    ...session,
    guided: {
      ...guided,
      issues: issuesWithConfirm(guided, changing),
    },
  };
}

/** Name the stored text of one run, which a removal empties. */
const storedText = Effect.fn(
  /** Load the column of the source row. */
  function* loadText({ executionId }: Key) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select source from tessera_run_sources
      where execution_id = ${executionId}`;
  },
);

/** Name what a test needs to make the issue of a run unreadable. */
type IssueWorld = Pick<World, "servers" | "issues"> & {
  /** Select the server. */
  readonly host: HostName;
};

/** Describe one reason why the issue of a stored text cannot be read. */
type UnreadableIssue = {
  /** Name the reason. */
  readonly state: string;

  /** Bring that reason about. */
  readonly lose: (world: IssueWorld) => void;
};

const unreadableIssues: UnreadableIssue[] = [
  {
    state: "its host is silent",
    /** Answer every read of the repository with a server error. */
    lose({ servers, host }) {
      silenceRepository(servers, host);
    },
  },
  {
    state: "the access to it ended",
    /** Take the access of the caller to the issue away. */
    lose({ issues }) {
      issues.permit(false);
    },
  },
];

const unreadableRemovals = onEveryHost(unreadableIssues);

/** Copy the session so that the repository falls silent right after a capture. */
function silencedAfterCapture(session: ClientSession, servers: IssueServers, host: HostName) {
  const { guided } = session;

  let armed = false;

  /** Silence the repository once, if the test asked for it. */
  function silence() {
    if (armed) {
      armed = false;

      silenceRepository(servers, host);
    }
  }

  /** Open the original source and silence its host after a capture. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    /** Capture through the original source, then silence the repository. */
    function capture(reference: string) {
      return source.capture(reference).pipe(Effect.tap(Effect.sync(silence)));
    }

    return {
      ...source,
      capture,
    };
  }

  /** Silence the repository after the capture that comes next. */
  function arm() {
    armed = true;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        issues,
      },
    },
    arm,
  };
}

/** Name the run of the first start again, under another request and execution. */
const staleStart = S.decodeUnknownSync(Start)({
  ...start,
  requestId: "REQUEST-stale",
  executionId: "EXEC-stale",
});

/** Copy the session so that one change lands right after the next comparison of a stored issue. */
function changingAfterRecheck(session: ClientSession) {
  const { guided } = session;

  let pending: Effect.Effect<unknown> = Effect.void;

  /** Hand out the waiting change once. */
  function land() {
    const change = pending;

    pending = Effect.void;

    return change;
  }

  /** Open the original source and apply the change after its comparison. */
  function issues(caller: SourceCaller) {
    const source = connectedSource(guided, caller);

    /** Compare through the original source, then let the waiting change land. */
    function recheck(saved: unknown) {
      return source.recheck(saved).pipe(Effect.tap(Effect.suspend(land)));
    }

    return {
      ...source,
      recheck,
    };
  }

  /** Apply this change after the next comparison. */
  function arm(change: Effect.Effect<unknown>) {
    pending = change;
  }

  return {
    session: {
      ...session,
      guided: {
        ...guided,
        issues,
      },
    },
    arm,
  };
}

/** Require one answer and one anonymous audit row for every removal without the grant. */
const refuseUngrantedRemovals = Effect.fn(
  /** Ask about a stored text, an unknown run and a run without an issue. */
  function* removeThreeRuns(barred: Api) {
    const known = yield* Effect.result(
      barred.removeSource({
        payload: removalOf(executionOf(start), "REQUEST-known"),
      }),
    );

    const unknown = yield* Effect.result(
      barred.removeSource({
        payload: removalOf(executionOf(unknownStart), "REQUEST-unknown-removal"),
      }),
    );

    const plain = yield* Effect.result(
      barred.removeSource({
        payload: removalOf(executionOf(plainStart), "REQUEST-plain-removal"),
      }),
    );

    expectRefused(known, "Forbidden");

    expectEqual(unknown, known);

    expectEqual(plain, known);

    const refusals = yield* removalRows("denied");

    expectFields(refusals, [refusedRemoval, refusedRemoval, refusedRemoval]);

    expectWithout(refusals, [
      start.runId,
      start.executionId,
      unknownStart.runId,
      unknownStart.executionId,
      plainStart.runId,
      plainStart.executionId,
      "REQUEST-known",
      "REQUEST-unknown-removal",
      "REQUEST-plain-removal",
    ]);
  },
);

/** Require that a granted removal reports a run without a captured text as missing. */
const refuseAbsentRemovals = Effect.fn(
  /** Ask about the unknown run, then about the run without an issue. */
  function* removeAbsentTexts(api: Api) {
    for (const absent of [unknownStart, plainStart]) {
      yield* refused(
        api.removeSource({
          payload: removalOf(executionOf(absent), `REQUEST-absent-${absent.runId}`),
        }),
        "NotFound",
      );
    }
  },
);

/** Remove the captured text of each of these starts. */
const removeTextsOf = Effect.fn(
  /** Remove one after another, each under a key of its own. */
  function* removeEach(api: Api, starts: readonly (typeof Start.Type)[]) {
    for (const removedStart of starts) {
      yield* api.removeSource({
        payload: removalOf(executionOf(removedStart), `REQUEST-removal-${removedStart.runId}`),
      });
    }
  },
);

/** Require that every command that needs a removed text is refused, and keep the answers. */
const refuseCommandsWithoutText = Effect.fn(
  /** Approve, resume, repeat the start and hand work to the agent. */
  function* sendBlocked<A, E, R>(
    { api, lead, session, runtime, waiting, paused, ready }: FourRuns,
    repeatedStart: Effect.Effect<A, E, R>,
  ) {
    const approval = yield* Effect.result(
      lead.decide({
        payload: answer(waiting, "approve"),
      }),
    );

    expectRefused(approval, "ServiceUnavailable");

    const resumption = yield* Effect.result(
      api.control({
        payload: control(paused, "resume"),
      }),
    );

    expectRefused(resumption, "ServiceUnavailable");

    const replay = yield* Effect.result(repeatedStart);

    expectRefused(replay, "ServiceUnavailable");

    const handoff = yield* Effect.result(stepGuided(session.guided, ready));

    expectBlocked(handoff, "Uncertain");

    expectEqual(runtime.sessions(), 0);

    return [approval, resumption, replay, handoff];
  },
);

/** Name the world in which four runs wait for the removal of their texts. */
type FourRuns = Effect.Success<ReturnType<typeof prepareFourRuns>>;

/** Describe one change that lands between the judgement of an approval and its lock. */
type RacingChange = {
  /** Name what happens to the stored record. */
  readonly change: string;

  /** Change the record of the first run. */
  readonly apply: (api: Api, sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown, never>;

  /** Expect this outcome of the same approval afterwards. */
  readonly later: object;
};

const racingChanges: RacingChange[] = [
  {
    change: "another record takes its place",
    /** Put another record under the same version label. */
    apply(_api, sql) {
      return replaceStoredIssue(firstExecution, underSameVersion).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    },
    later: succeeded,
  },
  {
    change: "its text is removed",
    /** Remove the text through another listener. */
    apply(api) {
      return api.removeSource({
        payload: removalOf(executionOf(start), "REQUEST-removal"),
      });
    },
    later: failedWith("ServiceUnavailable"),
  },
];

/** Build a pause under its own request key, so that two runs can be paused. */
function pauseUnder(ticket: Ticket, requestId: string) {
  return S.decodeUnknownSync(Control)({
    ...control(ticket, "pause"),
    requestId,
  });
}

/** Resume a run under a request key of its own, so that several runs can be resumed. */
function resumeUnder(ticket: Ticket, requestId: string) {
  return S.decodeUnknownSync(Control)({
    ...control(ticket, "resume"),
    requestId,
  });
}

/**
 * Start four runs from one issue: one waits for its approval, one is paused, and two are ready for
 * their first step.
 */
const prepareFourRuns = Effect.fn(
  /** Count the sessions and prompts of every handoff. */
  function* prepareRuns() {
    const world = yield* openDecisions("github");

    const runtime = controlledRuntime();

    runOnControlled(world.session, runtime);

    const api = yield* listen(committedSession(world.session));

    const committed = {
      ...world,
      api,
    };

    const waiting = yield* startFromSample(committed, start);

    const second = yield* startFromSample(committed, secondStart);

    const third = yield* startFromSample(committed, thirdStart);

    const fourth = yield* startFromSample(committed, fourthStart);

    const approved = yield* world.lead.decide({
      payload: secondApproval(second),
    });

    const paused = yield* api.control({
      payload: control(approved.ticket, "pause"),
    });

    const ready = yield* world.lead.decide({
      payload: approvalUnder(third, "REQUEST-answer-third"),
    });

    const kept = yield* world.lead.decide({
      payload: approvalUnder(fourth, "REQUEST-answer-fourth"),
    });

    return {
      ...committed,
      runtime,
      waiting,
      paused: paused.ticket,
      ready: ready.ticket,
      kept: kept.ticket,
    };
  },
);

const problems: Problem[] = [
  {
    problem: "a pull request",
    host: "github",
    expected: "NotFound",
    /** Serve a pull request under the number. */
    introduce({ servers }) {
      servers.github.update({
        isPullRequest: true,
      });
    },
    /** Serve the issue again. */
    repair({ servers }) {
      servers.github.update({
        isPullRequest: false,
      });
    },
  },
  {
    problem: "an unknown alias",
    host: "github",
    expected: "Forbidden",
    reference: unknownReference,
    introduce: keepWorld,
    repair: keepWorld,
  },
  {
    problem: "an account without access",
    host: "gitlab",
    expected: "Forbidden",
    /** Withdraw the repository access. */
    introduce({ issues }) {
      issues.permit(false);
    },
    /** Grant the access again. */
    repair({ issues }) {
      issues.permit(true);
    },
  },
  {
    problem: "a confidential issue",
    host: "gitlab",
    expected: "ServiceUnavailable",
    /** Hide the issue from a part of the readers. */
    introduce({ servers }) {
      servers.gitlab.update({
        confidential: true,
      });
    },
    /** Open the issue again. */
    repair({ servers }) {
      servers.gitlab.update({
        confidential: false,
      });
    },
  },
  {
    problem: "a confidential task",
    host: "gitlab",
    expected: "ServiceUnavailable",
    /** Serve a hidden task under the number. */
    introduce({ servers }) {
      servers.gitlab.update({
        issueType: "task",
        confidential: true,
      });
    },
    /** Serve the open issue again. */
    repair({ servers }) {
      servers.gitlab.update({
        issueType: "issue",
        confidential: false,
      });
    },
  },
  {
    problem: "a task without the mark",
    host: "gitlab",
    expected: "NotFound",
    /** Serve an open task under the number. */
    introduce({ servers }) {
      servers.gitlab.update({
        issueType: "task",
      });
    },
    /** Serve the issue again. */
    repair({ servers }) {
      servers.gitlab.update({
        issueType: "issue",
      });
    },
  },
  {
    problem: "an unavailable host",
    host: "gitlab",
    expected: "ServiceUnavailable",
    /** Answer the issue with a server error. */
    introduce({ servers }) {
      servers.gitlab.answer(issueRoutes.gitlab.issue, {
        status: 503,
        headers: {},
        body: {},
      });
    },
    /** Answer with the issue again. */
    repair({ servers }) {
      servers.gitlab.answer(issueRoutes.gitlab.issue, success(servers.gitlab.issueBody()));
    },
  },
  {
    problem: "a host without issues",
    host: "github",
    expected: "ServiceUnavailable",
    /** Remove the issue source. */
    introduce({ issues }) {
      issues.disconnect();
    },
    /** Restore the issue source. */
    repair({ issues }) {
      issues.connect();
    },
  },
];

/** Describe one way in which the issue of a new start stops being readable before its release. */
type ReceiptLoss = {
  /** Name what happens. */
  readonly loss: string;

  /** Lose the answer about the issue. */
  readonly end: (world: World, host: HostName) => void;

  /** Get the answer back. */
  readonly restore: (world: World, host: HostName) => void;

  /** Expect this public refusal. */
  readonly expected: string;

  /** Expect these denied rows in the audit of the request. */
  readonly denials: readonly {
    /** Name the audited result. */
    readonly result: "denied";
  }[];
};

const receiptLosses: ReceiptLoss[] = [
  {
    loss: "the access ends",
    /** Withdraw the repository access. */
    end({ issues }) {
      issues.permit(false);
    },
    /** Grant the access again. */
    restore({ issues }) {
      issues.permit(true);
    },
    expected: "Forbidden",
    denials: [
      {
        result: "denied",
      },
    ],
  },
  {
    loss: "the host falls silent",
    /** Answer the repository with a server error. */
    end({ servers }, host) {
      silenceRepository(servers, host);
    },
    /** Answer with the repository again. */
    restore({ servers }, host) {
      answerRepository(servers, host);
    },
    expected: "ServiceUnavailable",
    denials: [],
  },
];

/** Name the denied rows that one request left in the audit. */
const auditedDenials = Effect.fn(
  /** Load the refusals of the request. */
  function* loadDenials(requestId: string) {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select result from tessera_audit
      where request_id = ${requestId} and result = 'denied'`;
  },
);

postgresSuite(
  "runs started from an issue",
  /** A start stores its captured issue once, and every read of it needs current access. */
  function verifyIssueStarts({ database }) {
    /** Run one scenario against the database of the current test. */
    function run<A, E>(
      program: Effect.Effect<
        A,
        E,
        /** Access to the database of the test. */
        | SqlClient.SqlClient
        /** Lifetime of the servers and listeners. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test.each(hostNames)(
      "start a run from an issue of %s and show its source",
      /** The stored source matches the captured issue and lists exactly this run. */
      function showSource(host) {
        return run(
          Effect.gen(
            /** Start, then read the source and the runs of the issue. */
            function* startFromIssue() {
              const { servers, session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              const saved = yield* captureIssue(
                servers.host(),
                servers.lookup(servers[host].alias),
              );

              const receipt = yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              expectFields(receipt.ticket, firstExecution);

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              expectFields(shown, {
                start: {
                  actorId: start.actorId,
                  requestId: start.requestId,
                  profile: initial.snapshot.name,
                },
                issue: {
                  installation: servers[host].instance,
                  repositoryId: servers[host].repositoryId,
                  kind: "issue",
                  id: saved.issue.id,
                  number: saved.issue.number,
                  url: saved.issue.url,
                },
                version: saved.contentVersion,
                current: true,
                brief: {
                  statements: saved.statements,
                },
              });

              const found = yield* api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              expectEqual(found.runs, [listed(start)]);
            },
          ),
        );
      },
    );

    test(
      "start another run from the same issue with a new request",
      /** Both runs are listed in the order of their creation. */
      function startTwice() {
        return run(
          Effect.gen(
            /** Start two runs from one issue. */
            function* startBoth() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.start({
                payload: {
                  ...secondStart,
                  issue: issues.reference,
                },
              });

              const found = yield* api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              expectEqual(found.runs, [listed(start), listed(secondStart)]);
            },
          ),
        );
      },
    );

    test(
      "list only the runs that the guided host shows to the reader",
      /** A hidden run is left out of the list, even when its record is damaged. */
      function listShownRuns() {
        return run(
          Effect.gen(
            /** Start two runs from one issue, then hide the second one. */
            function* hideSecondRun() {
              const { session, issues } = yield* openIssueSession("github");

              const reader = hidingSession(session, secondStart.executionId);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.start({
                payload: {
                  ...secondStart,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start), listed(secondStart)]);

              reader.setHidden(true);

              const filtered = yield* list;

              expectEqual(filtered.runs, [listed(start)]);

              const sql = yield* SqlClient.SqlClient;

              // An empty profile does not decode, so loading this record would fail the list.
              yield* sql`update tessera_run_sources set profile = ''
                where execution_id = ${secondStart.executionId}`;

              const spared = yield* list;

              expectEqual(spared.runs, [listed(start)]);

              const secondExecution = {
                projectId: secondStart.projectId,
                runId: secondStart.runId,
                executionId: secondStart.executionId,
              };

              yield* refused(
                api.runSource({
                  params: secondExecution,
                }),
                "Forbidden",
              );

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              expectFields(shown, {
                start: {
                  actorId: start.actorId,
                  requestId: start.requestId,
                  profile: initial.snapshot.name,
                },
              });

              reader.setHidden(false);

              // The same request now loads the damaged record, which proves that it is damaged.
              yield* refused(list, "ServiceUnavailable");
            },
          ),
        );
      },
    );

    test(
      "keep starts without an issue as they were",
      /** No host is asked, no source exists and the stored digest is unchanged. */
      function startWithoutIssue() {
        return run(
          Effect.gen(
            /** Start without naming an issue. */
            function* startPlain() {
              const { servers, session } = yield* openIssueSession("github");

              const api = yield* listen(session);

              yield* api.start({
                payload: start,
              });

              expectEqual(servers.github.requests(), []);

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "NotFound",
              );

              const sql = yield* SqlClient.SqlClient;

              expectEqual(yield* sql`select digest from tessera_client_commands`, [
                {
                  digest: plainStartDigest,
                },
              ]);
            },
          ),
        );
      },
    );

    test.each(problems)(
      "refuse a start from $problem and store nothing",
      /** The refused key stays free and starts the run once the reason is gone. */
      function refuseStart({ host, expected, reference, introduce, repair }) {
        return run(
          Effect.gen(
            /** Start while the reason holds, then again without it. */
            function* refuseThenStart() {
              const world = yield* openIssueSession(host);

              const api = yield* listen(world.session);

              introduce(world);

              yield* refused(
                api.start({
                  payload: {
                    ...start,
                    issue: reference ?? world.issues.reference,
                  },
                }),
                expected,
              );

              expectEqual(yield* Effect.gen(storedCounts), starts(0));

              repair(world);

              yield* api.start({
                payload: {
                  ...start,
                  issue: world.issues.reference,
                },
              });

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test(
      "never ask a host for a caller who may not submit",
      /** The refused caller reaches no host, and the permitted one does. */
      function guardHost() {
        return run(
          Effect.gen(
            /** Start without the session grant, then with it. */
            function* startUngranted() {
              const { servers, session, issues } = yield* openIssueSession("github");

              /** Withhold the session grant. */
              function deny() {
                return false;
              }

              const barred = yield* listen({
                ...session,
                allow: deny,
              });

              const payload = {
                ...start,
                issue: issues.reference,
              };

              yield* refused(
                barred.start({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(servers.github.requests(), []);

              expectEqual(servers.secretReads(), 0);

              const api = yield* listen(session);

              yield* api.start({
                payload,
              });

              expectSome(servers.github.requests().length);
            },
          ),
        );
      },
    );

    test(
      "return one run and one receipt when two clients race with the same request",
      /** Both answers are equal, and one row of each kind is stored. */
      function raceStarts() {
        return run(
          Effect.gen(
            /** Send the same start through two listeners at once. */
            function* startConcurrently() {
              const { session, issues } = yield* openIssueSession("github");

              const first = yield* listen(session);

              const second = yield* listen(session);

              const payload = {
                ...start,
                issue: issues.reference,
              };

              const answers = yield* Effect.all(
                [
                  first.start({
                    payload,
                  }),
                  second.start({
                    payload,
                  }),
                ],
                {
                  concurrency: 2,
                },
              );

              expectEqual(answers[1], answers[0]);

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test.each([
      {
        change: "the issue unchanged",
        title: "Keep the widget color after a restart",
      },
      {
        change: "the issue edited in between",
        title: "Another title",
      },
    ])(
      "return the first receipt after a lost answer and a restart with $change",
      /** The repeated start gets the first receipt and reads no comment again. */
      function replayStart({ title }) {
        return run(
          Effect.gen(
            /** Start, restart the service and repeat. */
            function* startAndRepeat() {
              const { servers, session, issues } = yield* openIssueSession("github");

              const payload = {
                ...start,
                issue: issues.reference,
              };

              const api = yield* listen(session);

              const first = yield* api.start({
                payload,
              });

              servers.github.update({
                title,
              });

              const read = issueReads(servers, "github");

              expectSome(read);

              const comments = commentReads(servers, "github");

              const restarted = yield* reopen(servers, "github");

              expectEqual(
                yield* restarted.start({
                  payload,
                }),
                first,
              );

              // The preparation and the release of the repeat each read the header once.
              expectEqual(issueReads(servers, "github"), read + 2);

              expectEqual(commentReads(servers, "github"), comments);

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test.each(acrossHosts(receiptLosses))(
      "withhold the receipt of a new start on $host when $loss before release",
      /** The run is kept, and the same request key returns its receipt later. */
      function withholdNewReceipt({ host, end, restore, expected, denials }) {
        return run(
          Effect.gen(
            /** Lose the issue while the start commits, then repeat without and with it. */
            function* loseBeforeRelease() {
              const world = yield* openIssueSession(host);

              const api = yield* listen(world.session);

              const request = api.start({
                payload: {
                  ...start,
                  issue: world.issues.reference,
                },
              });

              /** Lose the issue once the start has passed every other check. */
              function loseIssue() {
                end(world, host);
              }

              const released = yield* changeDuringInsert(
                Effect.result(request),
                Effect.sync(loseIssue),
                "tessera_client_commands",
              );

              expectRefused(released, expected);

              expectEqual(yield* auditedDenials(start.requestId), denials);

              expectEqual(yield* Effect.gen(storedCounts), starts(1));

              expectEqual(yield* Effect.result(request), released);

              restore(world, host);

              const receipt = yield* request;

              expectFields(receipt.ticket, firstExecution);

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "release the receipt of a new start on %s at once while its issue is readable",
      /** A commit that waits changes nothing about the receipt. */
      function releaseNewReceipt(host) {
        return run(
          Effect.gen(
            /** Start while the insert of the command waits. */
            function* startWithAccess() {
              const { session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              const request = api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const receipt = yield* changeDuringInsert(
                request,
                Effect.void,
                "tessera_client_commands",
              );

              expectFields(receipt.ticket, firstExecution);

              expectEqual(yield* auditedDenials(start.requestId), []);
            },
          ),
        );
      },
    );

    test(
      "refuse the same request with another issue",
      /** The first issue still replays, and another one conflicts with the stored request. */
      function refuseOtherIssue() {
        return run(
          Effect.gen(
            /** Reuse the request key for the next number. */
            function* reuseKey() {
              const { servers, session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              const payload = {
                ...start,
                issue: issues.reference,
              };

              const first = yield* api.start({
                payload,
              });

              expectEqual(
                yield* api.start({
                  payload,
                }),
                first,
              );

              yield* refused(
                api.start({
                  payload: {
                    ...start,
                    issue: `${servers.github.alias}#8`,
                  },
                }),
                "Conflict",
              );

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test(
      "refuse the stored receipt to another user and to a user without repository access",
      /** The owner replays the receipt until the repository access ends. */
      function guardReceipt() {
        return run(
          Effect.gen(
            /** Repeat the start as another user, then after the access ended. */
            function* repeatWithoutRight() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              const payload = {
                ...start,
                issue: issues.reference,
              };

              const first = yield* api.start({
                payload,
              });

              const other = yield* listen({
                ...session,
                actorId: "ACTOR-other",
              });

              yield* refused(
                other.start({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(
                yield* api.start({
                  payload,
                }),
                first,
              );

              issues.permit(false);

              yield* refused(
                api.start({
                  payload,
                }),
                "Forbidden",
              );

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "Forbidden",
              );
            },
          ),
        );
      },
    );

    test.each(acrossHosts(unclearReviews))(
      "block an approval on $host while $doubt",
      /** The same request passes once a trusted review leaves nothing unclear. */
      function blockUnclear({ host, reviewer }) {
        return run(
          Effect.gen(
            /** Approve with the doubt, then without it. */
            function* approveTwice() {
              const world = yield* openDecisions(host);

              const ticket = yield* startFromSample(world, start);

              const payload = answer(ticket, "approve");

              world.approval.reviewWith(reviewer);

              yield* blockedBySource(
                world.lead.decide({
                  payload,
                }),
              );

              world.approval.reviewWith(trustedReview);

              const approved = yield* world.lead.decide({
                payload,
              });

              expectFields(approved.ticket, firstExecution);
            },
          ),
        );
      },
    );

    test.each(acrossHosts(issueChanges))(
      "block decisions on $host after $change and keep the citations",
      /** Only an approval waits for the captured content. Resume, reject, pause and cancel do not. */
      function blockChanged({ host, apply }) {
        return run(
          Effect.gen(
            /** Decide on the changed issue, then undo the change and approve. */
            function* decideOnChangedIssue() {
              const world = yield* openDecisions(host);

              const { api, lead, servers } = world;

              const first = yield* startFromSample(world, start);

              const second = yield* startFromSample(world, secondStart);

              const third = yield* startFromSample(world, thirdStart);

              const approved = yield* lead.decide({
                payload: secondApproval(second),
              });

              const captured = yield* api.runSource({
                params: firstExecution,
              });

              const approval = answer(first, "approve");

              apply(servers, host);

              yield* blockedBySource(
                lead.decide({
                  payload: approval,
                }),
              );

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              expectFields(shown, {
                current: false,
                version: captured.version,
              });

              expectEqual(shown.brief.statements, captured.brief.statements);

              const paused = yield* api.control({
                payload: control(approved.ticket, "pause"),
              });

              // The plan was approved with the captured text, so the content is not judged again.
              const resumed = yield* api.control({
                payload: control(paused.ticket, "resume"),
              });

              yield* lead.decide({
                payload: thirdRejection(third),
              });

              yield* api.control({
                payload: control(resumed.ticket, "cancel"),
              });

              restoreIssue(servers, host, originals[host]);

              yield* lead.decide({
                payload: approval,
              });
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "withhold the source of %s after access ends",
      /** No answer holds a text of the issue, the row stays and cancel works. */
      function withholdSource(host) {
        return run(
          Effect.gen(
            /** Read and decide before and after the access ends. */
            function* loseAccess() {
              const world = yield* openDecisions(host);

              const { api, lead } = world;

              const first = yield* startFromSample(world, start);

              const second = yield* startFromSample(world, secondStart);

              const approved = yield* lead.decide({
                payload: secondApproval(second),
              });

              const paused = yield* api.control({
                payload: control(approved.ticket, "pause"),
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const texts = [originals[host].title, ...protectedTexts(shown)];

              const approval = answer(first, "approve");

              const resume = control(paused.ticket, "resume");

              world.permit(false);

              yield* withheld(
                api.runSource({
                  params: firstExecution,
                }),
                texts,
              );

              yield* withheld(
                api.issueRuns({
                  params: {
                    projectId: start.projectId,
                  },
                  query: {
                    issue: world.issues.reference,
                  },
                }),
                texts,
              );

              yield* withheld(
                lead.decide({
                  payload: approval,
                }),
                texts,
              );

              yield* withheld(
                api.control({
                  payload: resume,
                }),
                texts,
              );

              expectEqual(yield* Effect.gen(storedSources), [
                {
                  sources: 2,
                },
              ]);

              world.permit(true);

              const decided = yield* lead.decide({
                payload: approval,
              });

              yield* api.control({
                payload: resume,
              });

              world.permit(false);

              yield* api.control({
                payload: control(decided.ticket, "cancel"),
              });
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep decisions on %s waiting while the host does not answer",
      /** Nothing is stored, a rejection still works and the same requests pass later. */
      function awaitHost(host) {
        return run(
          Effect.gen(
            /** Decide while the host is silent, then again after it answers. */
            function* decideDuringOutage() {
              const world = yield* openDecisions(host);

              const { api, lead, servers } = world;

              const first = yield* startFromSample(world, start);

              const second = yield* startFromSample(world, secondStart);

              const third = yield* startFromSample(world, thirdStart);

              const approved = yield* lead.decide({
                payload: secondApproval(second),
              });

              const paused = yield* api.control({
                payload: control(approved.ticket, "pause"),
              });

              const approval = answer(first, "approve");

              const resume = control(paused.ticket, "resume");

              const stored = yield* Effect.gen(storedCounts);

              silenceRepository(servers, host);

              yield* refused(
                lead.decide({
                  payload: approval,
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.control({
                  payload: resume,
                }),
                "ServiceUnavailable",
              );

              expectEqual(yield* Effect.gen(storedCounts), stored);

              yield* lead.decide({
                payload: thirdRejection(third),
              });

              answerRepository(servers, host);

              const decided = yield* lead.decide({
                payload: approval,
              });

              expectFields(decided.ticket, firstExecution);

              yield* api.control({
                payload: resume,
              });
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "send no work to the agent after access to the issue of %s ends",
      /** A refused or unanswered check leaves the run ready. A passed check lets it open. */
      function guardHandoff(host) {
        return run(
          Effect.gen(
            /** Step approved runs without access, with it and with a silent host. */
            function* stepApproved() {
              const world = yield* approveTwoRuns(host);

              const { session, servers, issues, first, second } = world;

              issues.permit(false);

              yield* blocked(stepGuided(session.guided, first), "Denied");

              expectEqual(yield* phaseOf(session, first), "ready");

              issues.permit(true);

              yield* stepGuided(session.guided, first);

              expectEqual(yield* phaseOf(session, first), "open");

              servers[host].answer(routes[host].repository(samplePath), {
                status: 503,
                headers: {},
                body: {},
              });

              yield* blocked(stepGuided(session.guided, second), "Uncertain");

              expectEqual(yield* phaseOf(session, second), "ready");
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a withdrawal made while the host of %s is silent, as without an issue",
      /** The restored role and host do not revive the approval of the run. */
      function guardSilentWithdrawal(host) {
        return run(
          Effect.gen(
            /** Withdraw and restore around one step of a plain run and of an issue run. */
            function* withdrawDuringOutage() {
              const world = yield* approveTwoRuns(host);

              const { api, lead, session, servers, first } = world;

              const plain = yield* api.start({
                payload: plainStart,
              });

              const other = yield* lead.decide({
                payload: approvalUnder(plain.ticket, "REQUEST-answer-plain"),
              });

              const withdraw = withdrawableApprover(session);

              silenceRepository(servers, host);

              withdraw(true);

              const plainDuringOutage = yield* outcomeOf(stepGuided(session.guided, other.ticket));

              const issueDuringOutage = yield* outcomeOf(stepGuided(session.guided, first));

              expectFields(plainDuringOutage, guidedRefusal);

              expectEqual(issueDuringOutage, plainDuringOutage);

              withdraw(false);

              answerRepository(servers, host);

              const expected = yield* outcomeOf(stepGuided(session.guided, other.ticket));

              const observed = yield* outcomeOf(stepGuided(session.guided, first));

              expectFields(expected, guidedRefusal);

              expectEqual(observed, expected);

              expectEqual(yield* phaseOf(session, first), yield* phaseOf(session, other.ticket));

              // The withdrawal ended both runs. It hides their plans too, so no answer names a conflict.
              const plainAgain = yield* Effect.result(
                lead.decide({
                  payload: approvalUnder(other.ticket, "REQUEST-answer-plain-again"),
                }),
              );

              const issueAgain = yield* Effect.result(
                lead.decide({
                  payload: approvalUnder(first, "REQUEST-answer-again"),
                }),
              );

              expectRefused(plainAgain, "Forbidden");

              expectEqual(issueAgain, plainAgain);

              const third = yield* startFromSample(world, thirdStart);

              const renewed = yield* lead.decide({
                payload: approvalUnder(third, "REQUEST-answer-third"),
              });

              yield* stepGuided(session.guided, renewed.ticket);

              expectEqual(yield* phaseOf(session, renewed.ticket), "open");
            },
          ),
        );
      },
    );

    test.each(unansweredStepCases)(
      "keep a withdrawal of a step that $end while the host of $host leaves it unanswered",
      /** The restored role and host do not revive the approval of the ended step. */
      function guardEndedStepWithdrawal({ host, finish, expectExit }) {
        return run(
          Effect.gen(
            /** Withdraw and restore around one step that ends without an expected error. */
            function* withdrawAroundEndedStep() {
              const { api, lead, session, first } = yield* approveTwoRuns(host);

              const plain = yield* approveRunWithoutIssue(api, lead);

              const withdraw = withdrawableApprover(session);

              const ended = yield* endStepAtHost(session, first, finish, withdrawalBy(withdraw));

              const observed = yield* stepAcrossRestoration({
                session,
                withdraw,
                first,
                plain,
              });

              expectExit(ended);

              expectSavedWithdrawal(observed);
            },
          ),
        );
      },
    );

    test.each(unansweredStepCases)(
      "continue after a step that $end while the host of $host leaves it unanswered",
      /** An ended step alone withdraws nothing. */
      function keepEndedStepApproval({ host, finish, expectExit }) {
        return run(
          Effect.gen(
            /** End one step without a withdrawal, then step again. */
            function* stepAfterEndedStep() {
              const { session, first } = yield* approveTwoRuns(host);

              const ended = yield* endStepAtHost(session, first, finish, keepWorld);

              const phases = yield* phasesAroundStep(session, first);

              expectExit(ended);

              expectHandoffGoesOn(phases);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a withdrawal of a failed step of %s that is interrupted during its policy check",
      /** The check after a failed question of the host saves the withdrawal before the step ends. */
      function guardFailedStepCheck(host) {
        return run(
          Effect.gen(
            /** Fail the question of the host, then interrupt the check that follows. */
            function* interruptCheckOfFailedStep() {
              const { api, lead, session, servers, first } = yield* approveTwoRuns(host);

              const plain = yield* approveRunWithoutIssue(api, lead);

              const withdraw = withdrawableApprover(session);

              /** Silence the host and take the authority away while the step asks about the issue. */
              function failAndWithdraw() {
                silenceRepository(servers, host);

                withdraw(true);
              }

              const ended = yield* interruptCheckedStep(session, first, failAndWithdraw);

              answerRepository(servers, host);

              const observed = yield* stepAcrossRestoration({
                session,
                withdraw,
                first,
                plain,
              });

              expectInterruptedRefusal(ended, "Denied");

              expectSavedWithdrawal(observed);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "continue after a failed step of %s that is interrupted during its policy check",
      /** The interrupted check alone withdraws nothing. */
      function keepFailedStepApproval(host) {
        return run(
          Effect.gen(
            /** Fail the question of the host, interrupt the check, then step again. */
            function* stepAfterFailedStep() {
              const { session, servers, first } = yield* approveTwoRuns(host);

              /** Silence the host while the step asks about the issue. */
              function fail() {
                silenceRepository(servers, host);
              }

              const ended = yield* interruptCheckedStep(session, first, fail);

              answerRepository(servers, host);

              const phases = yield* phasesAroundStep(session, first);

              expectInterruptedRefusal(ended, "Uncertain");

              expectHandoffGoesOn(phases);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a withdrawal of an allowed handoff of %s that is interrupted during its policy check",
      /** An interruption does not stop the check that follows the answer of the host. */
      function guardAllowedHandoffCheck(host) {
        return run(
          Effect.gen(
            /** Withdraw while the host is asked, then interrupt the check after its answer. */
            function* interruptCheckOfAllowedHandoff() {
              const { api, lead, session, first } = yield* approveTwoRuns(host);

              const plain = yield* approveRunWithoutIssue(api, lead);

              const withdraw = withdrawableApprover(session);

              const ended = yield* interruptCheckedStep(session, first, withdrawalBy(withdraw));

              const observed = yield* stepAcrossRestoration({
                session,
                withdraw,
                first,
                plain,
              });

              expectInterruptedRefusal(ended, "Denied");

              expectSavedWithdrawal(observed);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "continue after an allowed handoff of %s that is interrupted during its policy check",
      /** The interrupted check alone withdraws nothing. */
      function keepAllowedHandoffApproval(host) {
        return run(
          Effect.gen(
            /** Interrupt the check after an allowed handoff, then step again. */
            function* stepAfterAllowedHandoff() {
              const { session, first } = yield* approveTwoRuns(host);

              const ended = yield* interruptCheckedStep(session, first, keepWorld);

              const phases = yield* phasesAroundStep(session, first);

              expectInterruption(ended);

              expectHandoffGoesOn(phases);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "do not notice a withdrawal that is taken back before the policy check of a step of %s",
      /**
       * Record a documented limit: only the policy check saves a withdrawal, so one that ends while
       * the host is asked leaves no trace.
       */
      function keepUnseenWithdrawal(host) {
        return run(
          Effect.gen(
            /** Withdraw and restore the approver before the answer of the host reaches the step. */
            function* withdrawBeforeCheck() {
              const { session, first } = yield* approveTwoRuns(host);

              const withdraw = withdrawableApprover(session);

              const held = holdingConfirm(session);

              /** Take the authority of the approver away and give it back at once. */
              function withdrawAndRestore() {
                withdraw(true);

                withdraw(false);
              }

              const step = yield* changeDuringConfirmation(
                held,
                stepGuided(held.session.guided, first),
                Effect.sync(withdrawAndRestore),
              );

              expectFields(step, succeeded);

              expectEqual(yield* phaseOf(session, first), "open");
            },
          ),
        );
      },
    );

    test(
      "keep a withdrawal of a step that lost its executor",
      /** A missing executor does not keep the withdrawal from being saved. */
      function guardLostExecutorWithdrawal() {
        return run(
          Effect.gen(
            /** Withdraw while the issue host is asked, on a guided host without the executor. */
            function* withdrawWithoutExecutor() {
              const { api, lead, session, first } = yield* approveTwoRuns("github");

              const plain = yield* approveRunWithoutIssue(api, lead);

              const withdraw = withdrawableApprover(session);

              const bareStep = yield* stepWithoutExecutor(session, first, withdrawalBy(withdraw));

              const observed = yield* stepAcrossRestoration({
                session,
                withdraw,
                first,
                plain,
              });

              expectFields(bareStep, guidedRefusal);

              expectSavedWithdrawal(observed);
            },
          ),
        );
      },
    );

    test(
      "continue after a step that lost its executor",
      /** A missing executor alone withdraws nothing. */
      function keepLostExecutorApproval() {
        return run(
          Effect.gen(
            /** Step on a host without the executor, then on the host that has it. */
            function* stepAfterLostExecutor() {
              const { session, first } = yield* approveTwoRuns("github");

              const bareStep = yield* stepWithoutExecutor(session, first, keepWorld);

              const phases = yield* phasesAroundStep(session, first);

              expectFields(bareStep, guidedRefusal);

              expectHandoffGoesOn(phases);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a withdrawal that a resumption of %s meets, as without an issue",
      /** The restored role does not revive the approval of a paused run. */
      function guardResumedWithdrawal(host) {
        return run(
          Effect.gen(
            /** Withdraw and restore around one resumption of a plain run and of an issue run. */
            function* withdrawDuringPause() {
              const { api, lead, session, first } = yield* approveTwoRuns(host);

              const plain = yield* api.start({
                payload: plainStart,
              });

              const other = yield* lead.decide({
                payload: approvalUnder(plain.ticket, "REQUEST-answer-plain"),
              });

              const plainPaused = yield* api.control({
                payload: pauseUnder(other.ticket, "REQUEST-pause-plain"),
              });

              const issuePaused = yield* api.control({
                payload: pauseUnder(first, "REQUEST-pause-issue"),
              });

              const withdraw = withdrawableApprover(session);

              withdraw(true);

              yield* refused(
                api.control({
                  payload: resumeUnder(plainPaused.ticket, "REQUEST-resume-plain"),
                }),
                "Forbidden",
              );

              yield* refused(
                api.control({
                  payload: resumeUnder(issuePaused.ticket, "REQUEST-resume-issue"),
                }),
                "Forbidden",
              );

              withdraw(false);

              const expected = yield* Effect.result(
                api.control({
                  payload: resumeUnder(plainPaused.ticket, "REQUEST-resume-plain-again"),
                }),
              );

              const observed = yield* Effect.result(
                api.control({
                  payload: resumeUnder(issuePaused.ticket, "REQUEST-resume-issue-again"),
                }),
              );

              expectRefused(expected, "Forbidden");

              expectEqual(observed, expected);

              const plainDenials = yield* auditedDenials("REQUEST-resume-plain");

              expectSome(plainDenials.length);

              expectEqual(yield* auditedDenials("REQUEST-resume-issue"), plainDenials);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a withdrawal met while access to the issue of %s is gone too",
      /** Both return, and the approval stays withdrawn as for a run without an issue. */
      function guardJointWithdrawal(host) {
        return run(
          Effect.gen(
            /** Lose access and authority together, step once and restore both. */
            function* withdrawBoth() {
              const world = yield* approveTwoRuns(host);

              const { api, lead, session, issues, first } = world;

              const plain = yield* api.start({
                payload: plainStart,
              });

              const other = yield* lead.decide({
                payload: approvalUnder(plain.ticket, "REQUEST-answer-plain"),
              });

              const withdraw = withdrawableApprover(session);

              issues.permit(false);

              withdraw(true);

              expectFields(
                yield* outcomeOf(stepGuided(session.guided, other.ticket)),
                guidedRefusal,
              );

              yield* blocked(stepGuided(session.guided, first), "Denied");

              withdraw(false);

              issues.permit(true);

              const expected = yield* outcomeOf(stepGuided(session.guided, other.ticket));

              const observed = yield* outcomeOf(stepGuided(session.guided, first));

              expectFields(expected, guidedRefusal);

              expectEqual(observed, expected);

              const third = yield* startFromSample(world, thirdStart);

              const renewed = yield* lead.decide({
                payload: approvalUnder(third, "REQUEST-answer-third"),
              });

              yield* stepGuided(session.guided, renewed.ticket);

              expectEqual(yield* phaseOf(session, renewed.ticket), "open");
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "keep a run of %s paused when the approver is back only for the transaction",
      /** A resumption whose issue nobody judged stores nothing and withdraws nothing. */
      function guardReturningApprover(host) {
        return run(
          Effect.gen(
            /** Resume across the return of the approver, then with a readable issue. */
            function* resumeUnjudged() {
              const { api, session, issues, first } = yield* approveTwoRuns(host);

              const paused = yield* api.control({
                payload: pauseUnder(first, "REQUEST-pause-issue"),
              });

              const withdrawNext = withdrawingOnce(session);

              issues.permit(false);

              withdrawNext();

              yield* refused(
                api.control({
                  payload: resumeUnder(paused.ticket, "REQUEST-resume-issue"),
                }),
                "ServiceUnavailable",
              );

              expectEqual(yield* phaseOf(session, paused.ticket), "paused");

              expectEqual(yield* recordedVersion("REQUEST-resume-issue"), []);

              issues.permit(true);

              yield* api.control({
                payload: resumeUnder(paused.ticket, "REQUEST-resume-issue-again"),
              });

              expectEqual(yield* phaseOf(session, paused.ticket), "ready");
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "continue under the first approval after the host of %s answers again",
      /** A silent host alone withdraws nothing. */
      function guardSilentHost(host) {
        return run(
          Effect.gen(
            /** Step while the host is silent, then after it answers. */
            function* stepAfterOutage() {
              const { session, servers, first } = yield* approveTwoRuns(host);

              silenceRepository(servers, host);

              yield* blocked(stepGuided(session.guided, first), "Uncertain");

              answerRepository(servers, host);

              yield* stepGuided(session.guided, first);

              expectEqual(yield* phaseOf(session, first), "open");
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "stop an open run of %s after access to the issue ends",
      /** No session opens and no prompt is sent without access. Observation goes on. */
      function guardOpenRun(host) {
        return run(
          Effect.gen(
            /** Withdraw the access before opening, before sending and after the prompt. */
            function* stepWithoutAccess() {
              const { session, issues, runtime, ticket } = yield* approveCountedRun(host);

              const opening = yield* stepGuided(session.guided, ticket);

              expectEqual(yield* phaseOf(session, opening), "open");

              issues.permit(false);

              yield* blocked(stepGuided(session.guided, opening), "Denied");

              expectEqual(yield* phaseOf(session, opening), "open");

              expectEqual(runtime.sessions(), 0);

              issues.permit(true);

              const sending = yield* stepGuided(session.guided, opening);

              expectEqual(yield* phaseOf(session, sending), "send");

              expectEqual(runtime.sessions(), 1);

              issues.permit(false);

              yield* blocked(stepGuided(session.guided, sending), "Denied");

              expectEqual(yield* phaseOf(session, sending), "send");

              expectEqual(runtime.prompts(), 0);

              issues.permit(true);

              const observing = yield* stepGuided(session.guided, sending);

              expectEqual(yield* phaseOf(session, observing), "observe");

              expectEqual(runtime.prompts(), 1);

              issues.permit(false);

              // The prompt is already sent, so reading its outcome hands no work to the agent.
              const observed = yield* stepGuided(session.guided, observing);

              expectEqual(yield* phaseOf(session, observed), "capture");

              expectEqual(runtime.prompts(), 1);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "ask the host of %s only with GET over the whole flow of a run",
      /** Capture, decisions, a step and both reads change nothing on the host. */
      function onlyRead(host) {
        return run(
          Effect.gen(
            /** Drive one run from its start to its cancellation. */
            function* driveRun() {
              const { api, session, servers, issues, first } = yield* approveTwoRuns(host);

              const opened = yield* stepGuided(session.guided, first);

              yield* api.runSource({
                params: firstExecution,
              });

              yield* api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              yield* api.control({
                payload: control(opened, "cancel"),
              });

              expectSome(servers[host].requests().length);

              expectOnlyReads(servers[host].requests());
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "record who read the issue of a run on %s without its text",
      /** Allowed and denied reads are both in the audit. */
      function auditReads(host) {
        return run(
          Effect.gen(
            /** Read with access, then without it. */
            function* readTwice() {
              const { session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const reads = [
                api.runSource({
                  params: firstExecution,
                }),
                api.issueRuns({
                  params: {
                    projectId: start.projectId,
                  },
                  query: {
                    issue: issues.reference,
                  },
                }),
              ] as const;

              const shown = yield* reads[0];

              yield* reads[1];

              issues.permit(false);

              yield* refused(reads[0], "Forbidden");

              yield* refused(reads[1], "Forbidden");

              const records = yield* Effect.gen(issueReadAudit);

              expectBothDecisions(records, "read.runSource");

              expectBothDecisions(records, "read.issueRuns");

              const sql = yield* SqlClient.SqlClient;

              // The rows hold a bigint, which only the database can write as JSON.
              const written = yield* sql`
                select to_jsonb(entry) as entry from tessera_audit entry`;

              expectSome(written.length);

              expectWithout(written, [originals[host].title, ...protectedTexts(shown)]);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "withhold the source of %s after the session loses its read grant",
      /** The host of the issue is not asked at all. */
      function guardGrant(host) {
        return run(
          Effect.gen(
            /** Read with the grant, then without it. */
            function* loseGrant() {
              const { servers, session, issues } = yield* openIssueSession(host);

              const grant = sessionGrant();

              const api = yield* listen({
                ...session,
                allow: grant.allow,
              });

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.runSource({
                params: firstExecution,
              });

              const asked = servers[host].requests().length;

              grant.revoke();

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "Forbidden",
              );

              yield* refused(
                api.issueRuns({
                  params: {
                    projectId: start.projectId,
                  },
                  query: {
                    issue: issues.reference,
                  },
                }),
                "Forbidden",
              );

              expectEqual(servers[host].requests().length, asked);
            },
          ),
        );
      },
    );

    test(
      "refuse an approval whose grant returns only after the check of the issue",
      /** A late grant does not let an approval pass without a judgement of the issue. */
      function guardLateApproval() {
        return run(
          Effect.gen(
            /** Approve with a late grant, then again with the grant. */
            function* approveLate() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const late = yield* listen(lateGrant(world.approving));

              const payload = answer(ticket, "approve");

              const stored = yield* Effect.gen(storedCounts);

              editTitle(world.servers, "github");

              yield* refused(
                late.decide({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(yield* Effect.gen(storedCounts), stored);

              const waiting = yield* world.api.status({
                params: firstExecution,
              });

              expectFields(waiting, {
                phase: "waiting",
              });

              yield* blockedBySource(
                late.decide({
                  payload,
                }),
              );
            },
          ),
        );
      },
    );

    test(
      "refuse a resumption whose grant returns only after the check of the issue",
      /** A late grant does not let a resumption pass without a check of the access. */
      function guardLateResume() {
        return run(
          Effect.gen(
            /** Resume with a late grant and no access, then with both. */
            function* resumeLate() {
              const world = yield* openDecisions("github");

              const first = yield* startFromSample(world, start);

              const approved = yield* world.lead.decide({
                payload: answer(first, "approve"),
              });

              const paused = yield* world.api.control({
                payload: control(approved.ticket, "pause"),
              });

              const late = yield* listen(lateGrant(world.session));

              const payload = control(paused.ticket, "resume");

              const stored = yield* Effect.gen(storedCounts);

              world.permit(false);

              yield* refused(
                late.control({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(yield* Effect.gen(storedCounts), stored);

              const stillPaused = yield* world.api.status({
                params: firstExecution,
              });

              expectFields(stillPaused, {
                phase: "paused",
              });

              world.permit(true);

              const resumed = yield* late.control({
                payload,
              });

              expectFields(resumed.ticket, firstExecution);
            },
          ),
        );
      },
    );

    test(
      "refuse an approval when the stored issue is not the judged one",
      /** The transaction compares the stored version with the judged one. */
      function guardReplacedIssue() {
        return run(
          Effect.gen(
            /** Approve while the row is replaced, then again with the replaced row. */
            function* approveReplaced() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const sql = yield* SqlClient.SqlClient;

              const replacing = yield* listen(
                replacingAfterRecheck(world.approving, sql, firstExecution),
              );

              const payload = answer(ticket, "approve");

              const stored = yield* Effect.gen(storedCounts);

              yield* refused(
                replacing.decide({
                  payload,
                }),
                "ServiceUnavailable",
              );

              expectEqual(yield* Effect.gen(storedCounts), stored);

              yield* blockedBySource(
                world.lead.decide({
                  payload,
                }),
              );
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "name the issue and its version in the plan of %s",
      /** The plan tells the approver which issue it rests on, without reading any text of it. */
      function showPlanIssue(host) {
        return run(
          Effect.gen(
            /** Read the plan with a review, without one and of a start without an issue. */
            function* readPlans() {
              const { servers, session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const texts = [originals[host].title, ...protectedTexts(shown)];

              const asked = commentReads(servers, host);

              const identity = {
                installation: shown.issue.installation,
                repositoryId: shown.issue.repositoryId,
                number: shown.issue.number,
                version: shown.version,
              };

              const reviewed = yield* api.plan({
                params: firstExecution,
              });

              expectEqual(issueOfPlan(reviewed), {
                ...identity,
                ready: true,
              });

              expectWithout(reviewed, texts);

              issues.reviewWith(noReview);

              const unreviewed = yield* api.plan({
                params: firstExecution,
              });

              expectEqual(issueOfPlan(unreviewed), {
                ...identity,
                ready: false,
              });

              expectEqual(commentReads(servers, host), asked);

              yield* api.start({
                payload: secondStart,
              });

              const plain = yield* api.plan({
                params: {
                  projectId: secondStart.projectId,
                  runId: secondStart.runId,
                  executionId: secondStart.executionId,
                },
              });

              expectNoIssue(plain);
            },
          ),
        );
      },
    );

    test(
      "withhold the source when the access ends while the read is recorded",
      /** The access is checked again after the audit of an allowed read. */
      function guardAuditedRead() {
        return run(
          Effect.gen(
            /** Read with access, then end it inside the last read question. */
            function* loseDuringAudit() {
              const { session, issues } = yield* openIssueSession("github");

              /** End the repository access of the reader. */
              function endAccess() {
                issues.permit(false);
              }

              const reader = endingAtRead(session, endAccess);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const read = api.runSource({
                params: firstExecution,
              });

              const shown = yield* read;

              const texts = [originals.github.title, ...protectedTexts(shown)];

              reader.arm(3);

              yield* withheld(read, texts);

              expectEqual(yield* auditedReads("read.runSource"), refusedAfterAudit("forbidden"));
            },
          ),
        );
      },
    );

    test(
      "ask no host about an issue for an approver without the role",
      /** The role is known before the host of the issue can answer anything. */
      function guardRole() {
        return run(
          Effect.gen(
            /** Approve at a silent host without the role, then with it. */
            function* approveWithoutRole() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const auditor = yield* listen(withoutDecidingRole(world.approving));

              const payload = answer(ticket, "approve");

              silenceRepository(world.servers, "github");

              const asked = world.servers.github.requests().length;

              yield* refused(
                auditor.decide({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(world.servers.github.requests().length, asked);

              yield* refused(
                world.lead.decide({
                  payload,
                }),
                "ServiceUnavailable",
              );
            },
          ),
        );
      },
    );

    test(
      "answer an unknown alias like a repository without access",
      /** Neither answer tells which aliases are configured. */
      function hideAliases() {
        return run(
          Effect.gen(
            /** Start with an unknown alias, then without access, then with it. */
            function* compareAnswers() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              const unknown = yield* Effect.result(
                api.start({
                  payload: {
                    ...start,
                    issue: unknownReference,
                  },
                }),
              );

              const known = {
                ...start,
                issue: issues.reference,
              };

              issues.permit(false);

              const barred = yield* Effect.result(
                api.start({
                  payload: known,
                }),
              );

              expectRefused(barred, "Forbidden");

              expectEqual(unknown, barred);

              issues.permit(true);

              yield* api.start({
                payload: known,
              });
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "record one refusal when access to the issue of %s ends before a step",
      /** Only a refused handoff is in the audit, and its record holds no text of the issue. */
      function auditHandoff(host) {
        return run(
          Effect.gen(
            /** Step without access, with it and with a silent host. */
            function* stepAndAudit() {
              const { api, session, servers, issues, first, second } = yield* approveTwoRuns(host);

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const texts = [originals[host].title, ...protectedTexts(shown)];

              const grant = yield* grantOf(session, first);

              issues.permit(false);

              yield* blocked(stepGuided(session.guided, first), "Denied");

              const records = yield* Effect.gen(handoffRecords);

              expectFields(records, refusedHandoff);

              expectHandoffIdentity(records, grant);

              expectWithout(records, texts);

              issues.permit(true);

              yield* stepGuided(session.guided, first);

              expectEqual(yield* Effect.gen(handoffRecords), records);

              silenceRepository(servers, host);

              yield* blocked(stepGuided(session.guided, second), "Uncertain");

              expectEqual(yield* Effect.gen(handoffRecords), records);
            },
          ),
        );
      },
    );

    test(
      "stop a run whose stored issue was removed",
      /** Without its source a run is neither shown nor advanced, but it can be cancelled. */
      function guardRemovedSource() {
        return run(
          Effect.gen(
            /** Remove the stored issues, then decide, read, step and cancel. */
            function* removeSources() {
              const world = yield* openDecisions("github");

              const { session, lead } = world;

              const api = yield* listen(committedSession(session));

              const committed = {
                ...world,
                api,
              };

              const first = yield* startFromSample(committed, start);

              const second = yield* startFromSample(committed, secondStart);

              const third = yield* startFromSample(committed, thirdStart);

              const plain = yield* api.start({
                payload: plainStart,
              });

              const approved = yield* lead.decide({
                payload: secondApproval(second),
              });

              const other = yield* lead.decide({
                payload: approvalUnder(third, "REQUEST-answer-third"),
              });

              const paused = yield* api.control({
                payload: control(other.ticket, "pause"),
              });

              const sql = yield* SqlClient.SqlClient;

              yield* sql`delete from tessera_run_sources`;

              const stored = yield* Effect.gen(storedCounts);

              yield* refused(
                lead.decide({
                  payload: answer(first, "approve"),
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.control({
                  payload: control(paused.ticket, "resume"),
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "ServiceUnavailable",
              );

              yield* blocked(stepGuided(session.guided, approved.ticket), "Uncertain");

              expectEqual(yield* phaseOf(session, approved.ticket), "ready");

              expectEqual(yield* Effect.gen(storedCounts), stored);

              yield* api.control({
                payload: control(paused.ticket, "cancel"),
              });

              yield* lead.decide({
                payload: approvalUnder(plain.ticket, "REQUEST-answer-plain"),
              });
            },
          ),
        );
      },
    );

    test(
      "withhold a repeated receipt when the task grant ends during the last check of the issue",
      /** The task grant is the last thing that is asked before the release. */
      function guardRepeatedReceipt() {
        return run(
          Effect.gen(
            /** Repeat a start, then repeat it while the task grant ends. */
            function* repeatDuringWithdrawal() {
              const { session, issues } = yield* openIssueSession("github");

              const world = withdrawingTask(session, start.taskId);

              const api = yield* listen(world.session);

              const request = api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const first = yield* request;

              expectEqual(yield* request, first);

              world.arm();

              yield* refused(request, "Forbidden");

              expectEqual(world.hasWithdrawn(), true);
            },
          ),
        );
      },
    );

    test.each(hidings)(
      "withhold a run from an issue that became a confidential $object",
      /** No text is shown and no work goes on, but the run can be cancelled. */
      function guardConfidential({ hidden, open }) {
        return run(
          Effect.gen(
            /** Read and decide while the issue is confidential, then while it is open. */
            function* hideIssue() {
              const world = yield* openDecisions("gitlab");

              const { api, lead, servers } = world;

              const first = yield* startFromSample(world, start);

              const second = yield* startFromSample(world, secondStart);

              const approved = yield* lead.decide({
                payload: secondApproval(second),
              });

              const paused = yield* api.control({
                payload: control(approved.ticket, "pause"),
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const texts = [originals.gitlab.title, ...protectedTexts(shown)];

              const approval = answer(first, "approve");

              const stored = yield* Effect.gen(storedCounts);

              servers.gitlab.update(hidden);

              yield* withheld(
                api.runSource({
                  params: firstExecution,
                }),
                texts,
              );

              const barred = yield* api.plan({
                params: firstExecution,
              });

              expectEqual(issueOfPlan(barred), "withheld");

              yield* withheld(
                lead.decide({
                  payload: approval,
                }),
                texts,
              );

              yield* withheld(
                api.control({
                  payload: control(paused.ticket, "resume"),
                }),
                texts,
              );

              expectEqual(yield* Effect.gen(storedCounts), stored);

              yield* api.control({
                payload: control(paused.ticket, "cancel"),
              });

              servers.gitlab.update(open);

              const reopened = yield* api.runSource({
                params: firstExecution,
              });

              expectEqual(reopened.brief.statements, shown.brief.statements);

              const decided = yield* lead.decide({
                payload: approval,
              });

              expectFields(decided.ticket, firstExecution);
            },
          ),
        );
      },
    );

    test.each(hidings)(
      "send no work to the agent after the issue became a confidential $object",
      /** The refused handoff is in the audit, and the open issue lets the step go on. */
      function guardConfidentialHandoff({ hidden, open }) {
        return run(
          Effect.gen(
            /** Step while the issue is confidential, then while it is open. */
            function* stepHidden() {
              const { session, servers, first } = yield* approveTwoRuns("gitlab");

              const grant = yield* grantOf(session, first);

              servers.gitlab.update(hidden);

              yield* blocked(stepGuided(session.guided, first), "Denied");

              expectEqual(yield* phaseOf(session, first), "ready");

              const records = yield* Effect.gen(handoffRecords);

              expectFields(records, refusedHandoff);

              expectHandoffIdentity(records, grant);

              servers.gitlab.update(open);

              yield* stepGuided(session.guided, first);

              expectEqual(yield* phaseOf(session, first), "open");

              expectEqual(yield* Effect.gen(handoffRecords), records);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "withhold the issue of a plan from a reader without repository access on %s",
      /** The plan names the issue only while the host confirms the access of the reader. */
      function guardPlanIssue(host) {
        return run(
          Effect.gen(
            /** Read the plan without access, with a silent host and without an issue source. */
            function* readWithoutAccess() {
              const { servers, session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const source = yield* api.runSource({
                params: firstExecution,
              });

              const read = api.plan({
                params: firstExecution,
              });

              const shown = yield* read;

              expectFields(issueOfPlan(shown), {
                repositoryId: source.issue.repositoryId,
                version: source.version,
              });

              const hidden = {
                ...shown,
                issue: "withheld",
              };

              issues.permit(false);

              const barred = yield* read;

              expectEqual(barred, hidden);

              expectWithoutValue(barred, source.issue.repositoryId);

              expectWithoutValue(barred, source.version);

              issues.permit(true);

              silenceRepository(servers, host);

              expectEqual(yield* read, hidden);

              answerRepository(servers, host);

              issues.disconnect();

              expectEqual(yield* read, hidden);

              issues.connect();

              expectEqual(yield* read, shown);
            },
          ),
        );
      },
    );

    test(
      "withhold the issue of a plan when the access ends while the read is recorded",
      /** The access is asked after the audit of the plan. */
      function guardAuditedPlan() {
        return run(
          Effect.gen(
            /** Read with access, then end it inside the question that follows the audit. */
            function* loseDuringPlanAudit() {
              const { session, issues } = yield* openIssueSession("github");

              /** End the repository access of the reader. */
              function endAccess() {
                issues.permit(false);
              }

              const reader = endingAtRead(session, endAccess);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const read = api.plan({
                params: firstExecution,
              });

              const shown = yield* read;

              // A plan asks while it loads, after its load and after its audit.
              reader.arm(3);

              expectEqual(yield* read, {
                ...shown,
                issue: "withheld",
              });
            },
          ),
        );
      },
    );

    test(
      "refuse the whole plan when the read grant ends while the host confirms the issue",
      /** A lost read grant releases nothing of the plan, unlike a lost access to the issue. */
      function guardPlanGrant() {
        return run(
          Effect.gen(
            /** Read with the grant, then end it inside the question that follows the host. */
            function* loseDuringConfirmation() {
              const { servers, session, issues } = yield* openIssueSession("github");

              const grant = endableRead(session);

              const reader = endingAtRead(grant.session, grant.end);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const read = api.plan({
                params: firstExecution,
              });

              const shown = yield* read;

              expectFields(issueOfPlan(shown), {
                ready: true,
              });

              const asked = issueReads(servers, "github");

              // A plan asks while it loads, after its load, after its audit and after the host.
              reader.arm(4);

              yield* refused(read, "Forbidden");

              // The one request shows that the grant ended after the host was asked.
              expectEqual(issueReads(servers, "github"), asked + 1);

              expectEqual(yield* auditedReads("read.plan"), refusedAfterAudit("forbidden"));
            },
          ),
        );
      },
    );

    test(
      "answer a restricted issue like a missing one",
      /** No failure tells whether a number names a hidden issue. */
      function hideRestricted() {
        return run(
          Effect.gen(
            /** Start from two restricted issues and a missing one, then from the open one. */
            function* compareRestricted() {
              const { servers, session, issues } = yield* openIssueSession("gitlab");

              const api = yield* listen(session);

              const request = api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              servers.gitlab.update({
                confidential: true,
              });

              const confidential = yield* Effect.result(request);

              servers.gitlab.update({
                confidential: false,
                comments: [
                  {
                    ...plainComment(8101, "A note for members."),
                    internal: true,
                  },
                ],
              });

              const internal = yield* Effect.result(request);

              servers.gitlab.update({
                comments: originals.gitlab.comments,
              });

              servers.gitlab.answer(issueRoutes.gitlab.issue, {
                status: 404,
                headers: {},
                body: {},
              });

              const absent = yield* Effect.result(request);

              expectRefused(absent, "ServiceUnavailable");

              expectEqual(confidential, absent);

              expectEqual(internal, absent);

              servers.gitlab.answer(issueRoutes.gitlab.issue, success(servers.gitlab.issueBody()));

              yield* request;

              expectEqual(yield* Effect.gen(storedCounts), starts(1));
            },
          ),
        );
      },
    );

    test(
      "ask no host about an issue for a caller without the grant on the task",
      /** The grant on the task is known before the host of the issue can answer anything. */
      function guardTaskGrant() {
        return run(
          Effect.gen(
            /** Start without the task grant, with it and again without it. */
            function* startWithoutTask() {
              const { servers, session, issues } = yield* openIssueSession("github");

              const payload = {
                ...start,
                issue: issues.reference,
              };

              const barred = yield* listen(withoutTaskGrant(session, start.taskId));

              yield* refused(
                barred.start({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(servers.github.requests(), []);

              const api = yield* listen(session);

              yield* api.start({
                payload,
              });

              const asked = servers.github.requests().length;

              expectSome(asked);

              yield* refused(
                barred.start({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(servers.github.requests().length, asked);
            },
          ),
        );
      },
    );

    test(
      "withhold the runs of an issue when the access ends while the read is recorded",
      /** The access is checked again after the audit of an allowed list. */
      function guardAuditedList() {
        return run(
          Effect.gen(
            /** List with access, then end it inside the question that follows the audit. */
            function* loseDuringListAudit() {
              const { session, issues } = yield* openIssueSession("github");

              /** End the repository access of the reader. */
              function endAccess() {
                issues.permit(false);
              }

              const reader = endingDuringList(session, endAccess);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start)]);

              reader.arm();

              yield* refused(list, "Forbidden");

              expectEqual(yield* auditedReads("read.issueRuns"), refusedAfterAudit("forbidden"));
            },
          ),
        );
      },
    );

    test(
      "withhold the runs of an issue when its host falls silent while the read is recorded",
      /** A check without an answer releases no list, and the audit calls it unavailable. */
      function guardSilentList() {
        return run(
          Effect.gen(
            /** List, then silence the repository inside the question that follows the audit. */
            function* silenceDuringListAudit() {
              const { servers, session, issues } = yield* openIssueSession("github");

              /** Let the host answer every later check of the repository with a server error. */
              function silence() {
                silenceRepository(servers, "github");
              }

              const reader = endingDuringList(session, silence);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start)]);

              reader.arm();

              yield* refused(list, "ServiceUnavailable");

              expectEqual(yield* auditedReads("read.issueRuns"), refusedAfterAudit("unavailable"));

              answerRepository(servers, "github");

              const recovered = yield* list;

              expectEqual(recovered.runs, [listed(start)]);
            },
          ),
        );
      },
    );

    test(
      "refuse decisions and handoffs after the alias left the configuration",
      /** An alias that is gone is an ended access, and it is audited like one. */
      function guardRemovedAlias() {
        return run(
          Effect.gen(
            /** Decide and step without the alias, then with it again. */
            function* loseAlias() {
              const world = yield* approveTwoRuns("github");

              const { api, lead, session, first, second } = world;

              const third = yield* startFromSample(world, thirdStart);

              const paused = yield* api.control({
                payload: control(second, "pause"),
              });

              const approval = approvalUnder(third, "REQUEST-answer-third");

              const resume = control(paused.ticket, "resume");

              const grant = yield* grantOf(session, first);

              forgetAlias(world, "github");

              yield* refused(
                lead.decide({
                  payload: approval,
                }),
                "Forbidden",
              );

              yield* refused(
                api.control({
                  payload: resume,
                }),
                "Forbidden",
              );

              expectFields(yield* newestAudit(approval.requestId), [
                {
                  result: "denied",
                },
              ]);

              expectFields(yield* newestAudit(resume.requestId), [
                {
                  result: "denied",
                },
              ]);

              yield* blocked(stepGuided(session.guided, first), "Denied");

              const records = yield* Effect.gen(handoffRecords);

              expectFields(records, refusedHandoff);

              expectHandoffIdentity(records, grant);

              world.issues.connect();

              world.approval.connect();

              yield* lead.decide({
                payload: approval,
              });

              yield* api.control({
                payload: resume,
              });

              yield* stepGuided(session.guided, first);
            },
          ),
        );
      },
    );

    test.each([
      {
        grant: "is missing",
        questions: 0,
      },
      {
        grant: "ends after the list was loaded",
        questions: 1,
      },
    ])(
      "leave out a run whose status grant $grant",
      /** The list needs the grant of the session on the status, asked again at the end. */
      function guardStatusGrant({ questions }) {
        return run(
          Effect.gen(
            /** List two runs with the grant, then without it for the second one. */
            function* loseStatus() {
              const { session, issues } = yield* openIssueSession("github");

              const reader = refusingStatus(session, secondStart.executionId);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.start({
                payload: {
                  ...secondStart,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start), listed(secondStart)]);

              reader.endAfter(questions);

              const filtered = yield* list;

              expectEqual(filtered.runs, [listed(start)]);
            },
          ),
        );
      },
    );

    test(
      "answer a discussion with unread comments as unavailable on gitlab",
      /** An unread comment can be internal, so no text is shown and no approval is judged. */
      function guardUnreadComments() {
        return run(
          Effect.gen(
            /** Read the current source, then read and approve after the discussion grew. */
            function* growDiscussion() {
              const world = yield* openDecisions("gitlab");

              const ticket = yield* startFromSample(world, start);

              const read = world.api.runSource({
                params: firstExecution,
              });

              expectFields(yield* read, {
                current: true,
              });

              world.servers.gitlab.update({
                comments: [
                  ...fillerComments(200),
                  {
                    ...plainComment(9500, "A note for members."),
                    internal: true,
                  },
                ],
              });

              yield* refused(read, "ServiceUnavailable");

              yield* refused(
                world.lead.decide({
                  payload: answer(ticket, "approve"),
                }),
                "ServiceUnavailable",
              );
            },
          ),
        );
      },
    );

    test(
      "record the approved content version and refuse a replaced record",
      /** Only an approval names a version, and a later record must match it. */
      function guardApprovedVersion() {
        return run(
          Effect.gen(
            /** Approve and pause, replace the records, then read, resume and step. */
            function* replaceApproved() {
              const world = yield* approveTwoRuns("github");

              const { api, session, first, second } = world;

              const pause = control(second, "pause");

              const paused = yield* api.control({
                payload: pause,
              });

              const secondExecution = {
                ...firstExecution,
                runId: secondStart.runId,
                executionId: secondStart.executionId,
              };

              const shown = yield* api.runSource({
                params: secondExecution,
              });

              expectEqual(yield* recordedVersion("REQUEST-answer-second"), [
                {
                  content_version: shown.version,
                },
              ]);

              expectEqual(yield* recordedVersion(start.requestId), [
                {
                  content_version: null,
                },
              ]);

              expectEqual(yield* recordedVersion(pause.requestId), [
                {
                  content_version: null,
                },
              ]);

              yield* replaceStoredIssue(secondExecution);

              yield* replaceStoredIssue(firstExecution);

              yield* refused(
                api.runSource({
                  params: secondExecution,
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.control({
                  payload: control(paused.ticket, "resume"),
                }),
                "ServiceUnavailable",
              );

              yield* blocked(stepGuided(session.guided, first), "Uncertain");

              yield* startFromSample(world, thirdStart);

              const thirdExecution = {
                ...firstExecution,
                runId: thirdStart.runId,
                executionId: thirdStart.executionId,
              };

              yield* replaceStoredIssue(thirdExecution);

              yield* api.runSource({
                params: thirdExecution,
              });
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "refuse an approved record of %s that was replaced under the same version",
      /** The source is not shown, the run is not resumed and no prompt is sent. */
      function guardSameVersion(host) {
        return run(
          Effect.gen(
            /** Replace both approved records, then read, resume and step. */
            function* replaceUnderVersion() {
              const { api, session, runtime, sending, paused } =
                yield* approveSendingAndPaused(host);

              yield* replaceStoredIssue(firstExecution, underSameVersion);

              yield* replaceStoredIssue(secondKey, underSameVersion);

              yield* refused(
                api.runSource({
                  params: secondKey,
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.plan({
                  params: secondKey,
                }),
                "ServiceUnavailable",
              );

              yield* refused(
                api.control({
                  payload: control(paused, "resume"),
                }),
                "ServiceUnavailable",
              );

              yield* blocked(stepGuided(session.guided, sending), "Uncertain");

              expectEqual(yield* phaseOf(session, sending), "send");

              expectEqual(runtime.prompts(), 0);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "read, resume and send work for an unchanged approved record of %s",
      /** The comparison with the approval refuses nothing without a replacement. */
      function keepUnchanged(host) {
        return run(
          Effect.gen(
            /** Read, resume and step the untouched records. */
            function* useUnchanged() {
              const { api, session, runtime, sending, paused } =
                yield* approveSendingAndPaused(host);

              yield* api.runSource({
                params: secondKey,
              });

              yield* api.plan({
                params: secondKey,
              });

              yield* api.control({
                payload: control(paused, "resume"),
              });

              yield* stepGuided(session.guided, sending);

              expectEqual(runtime.prompts(), 1);
            },
          ),
        );
      },
    );

    /** Name what a handoff that must not send left behind. */
    type UnsentHandoff = {
      /** Supply the outcome of the sending step. */
      readonly step: Result.Result<unknown, unknown>;

      /** Count the sent prompts. */
      readonly prompts: number;

      /** Supply the committed phase of the run. */
      readonly phase: string;

      /** Supply the audit rows of the handoff. */
      readonly records: unknown;
    };

    /** Require a step with an unknown end that sent no prompt and left the run about to send. */
    function expectUnsentHandoff({ step, prompts, phase, records }: UnsentHandoff) {
      expectBlocked(step, "Uncertain");

      expectEqual(prompts, 0);

      expectEqual(phase, "send");

      // An unknown end is no refusal, so it leaves no row in the audit.
      expectEqual(records, []);
    }

    /** Require a step that succeeded and sent its one prompt. */
    function expectOnePrompt(step: unknown, prompts: number) {
      expectFields(step, succeeded);

      expectEqual(prompts, 1);
    }

    test.each(handoffChanges)(
      "send no prompt when $change while the host confirms the handoff",
      /** The record that was confirmed must still be the stored one before the prompt goes out. */
      function guardChangedHandoff({ apply }) {
        return run(
          Effect.gen(
            /** Change the record while the confirmation of the sending step is held. */
            function* changeDuringHandoff() {
              const { api, session, runtime, sending } = yield* approveSendingAndPaused("github");

              const held = holdingConfirm(session);

              const step = yield* changeDuringConfirmation(
                held,
                stepGuided(held.session.guided, sending),
                apply(api),
              );

              const left = {
                step,
                prompts: runtime.prompts(),
                phase: yield* phaseOf(session, sending),
                records: yield* Effect.gen(handoffRecords),
              };

              expectUnsentHandoff(left);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "send no prompt for a record of %s that is removed during the policy check",
      /** The policy check can be slow, so the record is compared after it. */
      function guardRemovedDuringCheck(host) {
        return run(
          Effect.gen(
            /** Remove the text while the policy check of the sending step is held. */
            function* removeDuringCheck() {
              const { api, session, runtime, sending } = yield* approveSendingAndPaused(host);

              const step = yield* changeDuringPolicyCheck(session, sending, removeFirstText(api));

              const left = {
                step,
                prompts: runtime.prompts(),
                phase: yield* phaseOf(session, sending),
                records: yield* Effect.gen(handoffRecords),
              };

              expectUnsentHandoff(left);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "send one prompt after a held policy check of an unchanged record of %s",
      /** Holding the policy check alone refuses nothing. */
      function keepHeldCheck(host) {
        return run(
          Effect.gen(
            /** Hold the policy check of the sending step and release it. */
            function* releaseHeldCheck() {
              const { session, runtime, sending } = yield* approveSendingAndPaused(host);

              const step = yield* changeDuringPolicyCheck(session, sending, Effect.void);

              expectOnePrompt(step, runtime.prompts());
            },
          ),
        );
      },
    );

    test(
      "send one prompt after a held confirmation of an unchanged record",
      /** Holding the answer of the host alone refuses nothing. */
      function keepHeldHandoff() {
        return run(
          Effect.gen(
            /** Hold the confirmation of the sending step and release it. */
            function* releaseHeldHandoff() {
              const { session, runtime, sending } = yield* approveSendingAndPaused("github");

              const held = holdingConfirm(session);

              const step = yield* changeDuringConfirmation(
                held,
                stepGuided(held.session.guided, sending),
                Effect.void,
              );

              expectOnePrompt(step, runtime.prompts());
            },
          ),
        );
      },
    );

    test(
      "refuse as denied when the record is replaced while the host refuses the access",
      /** The store is asked last, so the refusal of the host still leaves its audit entry. */
      function keepRefusedHandoff() {
        return run(
          Effect.gen(
            /** End the access, then replace the record while the host is asked. */
            function* replaceDuringRefusal() {
              const { session, issues, runtime, sending } =
                yield* approveSendingAndPaused("github");

              const sql = yield* SqlClient.SqlClient;

              const replace = replaceStoredIssue(firstExecution, underSameVersion).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.orDie,
              );

              const changing = changingAtConfirm(session, replace);

              const grant = yield* grantOf(session, sending);

              issues.permit(false);

              yield* blocked(stepGuided(changing.guided, sending), "Denied");

              expectEqual(runtime.prompts(), 0);

              expectEqual(yield* phaseOf(session, sending), "send");

              const records = yield* Effect.gen(handoffRecords);

              expectFields(records, refusedHandoff);

              expectHandoffIdentity(records, grant);
            },
          ),
        );
      },
    );

    test(
      "keep a withdrawal of a handoff whose record is replaced while the host confirms it",
      /** The policy check saves the withdrawal although the confirmed record is gone. */
      function guardReplacedHandoffWithdrawal() {
        return run(
          Effect.gen(
            /** Replace and withdraw during the confirmation, then restore both and step again. */
            function* withdrawDuringReplacement() {
              const { session, runtime, sending } = yield* approveSendingAndPaused("github");

              const withdraw = withdrawableApprover(session);

              // The copy takes the guided host along, so it is made after `withdrawableApprover`
              // changed it.
              const held = holdingConfirm(session);

              const captured = yield* captureFirstRecord();

              const replaceAndWithdraw = replaceStoredIssue(firstExecution, underSameVersion).pipe(
                Effect.andThen(Effect.sync(withdrawalBy(withdraw))),
              );

              const step = yield* changeDuringConfirmation(
                held,
                stepGuided(held.session.guided, sending),
                replaceAndWithdraw,
              );

              withdraw(false);

              yield* restoreRecord(captured);

              const next = yield* Effect.result(stepGuided(session.guided, sending));

              expectBlocked(step, "Denied");

              expectBlocked(next, "Denied");

              expectEqual(runtime.prompts(), 0);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "approve and continue a record of %s that was replaced before the approval",
      /** The approval records the digest of the bytes that were judged for it. */
      function approveReplacedEarlier(host) {
        return run(
          Effect.gen(
            /** Replace the record of a waiting run, then approve, read and step. */
            function* replaceThenApprove() {
              const world = yield* openDecisions(host);

              const api = yield* listen(committedSession(world.session));

              const ticket = yield* startFromSample(
                {
                  ...world,
                  api,
                },
                start,
              );

              yield* replaceStoredIssue(firstExecution, underSameVersion);

              const approved = yield* world.lead.decide({
                payload: answer(ticket, "approve"),
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              expectFields(shown.brief.statements[0], {
                quote: replacedTitle,
              });

              expectEqual(
                yield* recordedDigest("REQUEST-answer"),
                yield* storedDigest(firstExecution),
              );

              expectEqual(yield* recordedDigest(start.requestId), [
                {
                  source_digest: null,
                },
              ]);

              yield* stepGuided(world.session.guided, approved.ticket);

              expectEqual(yield* phaseOf(world.session, approved.ticket), "open");
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "show the digest of the stored record of %s in the source and the removal receipt",
      /** The source and the removal receipt name the digest of the same stored bytes. */
      function showRecordDigest(host) {
        return run(
          Effect.gen(
            /** Start, read the source, then remove its text. */
            function* readThenRemove() {
              const { session, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              yield* startIssueRun(api, issues);

              const stored = yield* storedDigest(firstExecution);

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              expectEqual(
                [
                  {
                    source_digest: shown.sourceDigest,
                  },
                ],
                stored,
              );

              const receipt = yield* api.removeSource({
                payload: removalOf(firstExecution, "REQUEST-removal"),
              });

              expectEqual(shown.sourceDigest, receipt.sourceDigest);
            },
          ),
        );
      },
    );

    /** The host received as many requests after the step as before it. */
    function expectHostNotAsked(observed: number, expected: number) {
      expectEqual(observed, expected);
    }

    /** Name what the accepted approval of a stored record shows. */
    type AcceptedApproval = {
      /** Count the requests to the host that the accepted approval sent. */
      readonly hostQuestions: number;

      /** Supply the source digest that the command recorded. */
      readonly recorded: unknown;

      /** Supply the digest of the stored record. */
      readonly stored: unknown;
    };

    /** Require an approval that asked the host and recorded the digest of the stored record. */
    function expectAcceptedRecord({ hostQuestions, recorded, stored }: AcceptedApproval) {
      expectSome(hostQuestions);

      expectEqual(recorded, stored);
    }

    test.each(hostNames)(
      "refuse an approval of %s that names a record replaced under the same version",
      /** The refusal asks the host nothing and leaves the request key free. */
      function guardReadRecord(host) {
        return run(
          Effect.gen(
            /** Read, replace and approve, then approve the stored record. */
            function* approveReplacedRecord() {
              const world = yield* openDecisions(host);

              const ticket = yield* startFromSample(world, start);

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              yield* replaceStoredIssue(firstExecution, underSameVersion);

              const asked = world.servers[host].requests().length;

              const payload = approvalNaming(ticket, shown.sourceDigest);

              const refusal = yield* observeApproval(world, ticket, payload);

              const askedAfterRefusal = world.servers[host].requests().length;

              const current = yield* world.api.runSource({
                params: firstExecution,
              });

              // Reading the source asks the host too, so count the approval from here.
              const askedBeforeApproval = world.servers[host].requests().length;

              // The same request key: the refused approval stored no command.
              yield* world.lead.decide({
                payload: approvalNaming(ticket, current.sourceDigest),
              });

              const accepted = {
                hostQuestions: world.servers[host].requests().length - askedBeforeApproval,
                recorded: yield* recordedDigest(payload.requestId),
                stored: yield* storedDigest(firstExecution),
              };

              expectRefusedBySource(refusal);

              expectHostNotAsked(askedAfterRefusal, asked);

              expectAcceptedRecord(accepted);
            },
          ),
        );
      },
    );

    test.each(hostNames)(
      "refuse an approval of %s that names the digest of a record whose issue was edited",
      /** The stored record is unchanged, so its digest alone does not accept the edited issue. */
      function guardEditedIssue(host) {
        return run(
          Effect.gen(
            /** Read the record, edit the issue, then approve what was read. */
            function* approveEditedIssue() {
              const world = yield* openDecisions(host);

              const ticket = yield* startFromSample(world, start);

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              editTitle(world.servers, host);

              const payload = approvalNaming(ticket, shown.sourceDigest);

              const refusal = yield* observeApproval(world, ticket, payload);

              expectRefusedBySource(refusal);
            },
          ),
        );
      },
    );

    test(
      "refuse an approval whose record and start vanish before its commit",
      /** Without its start the run looks like one without an issue, but a record was judged. */
      function guardVanishedRecord() {
        return run(
          Effect.gen(
            /** Delete both rows while the audit of the approval waits. */
            function* vanishDuringApproval() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const phase = yield* phaseOf(world.session, ticket);

              const payload = answer(ticket, "approve");

              yield* refused(
                changeDuringInsert(
                  world.lead.decide({
                    payload,
                  }),
                  loseFirstRecordAndStart(),
                  "tessera_audit",
                ),
                "ServiceUnavailable",
              );

              expectUndecided(
                yield* phaseOf(world.session, ticket),
                phase,
                yield* recordedDigest(payload.requestId),
              );
            },
          ),
        );
      },
    );

    test(
      "refuse a digest for a run without an issue",
      /** No record can match, and only a caller who may see the run learns that. */
      function guardPlainRunDigest() {
        return run(
          Effect.gen(
            /** Name a digest without and with the grant, then approve without one. */
            function* approvePlainRun() {
              const world = yield* openDecisions("github");

              const { ticket } = yield* world.api.start({
                payload: plainStart,
              });

              // The task grant is asked only at a start, so the deciding role stands for it here.
              const barred = yield* listen(withoutDecidingRole(world.approving));

              const phase = yield* phaseOf(world.session, ticket);

              const payload = approvalNaming(ticket, jsonDigest("no record"));

              yield* refused(
                barred.decide({
                  payload,
                }),
                "Forbidden",
              );

              const refusal = yield* observeApproval(world, ticket, payload);

              // The refusal of the barred caller must not have moved the run either.
              expectEqual(refusal.phaseBefore, phase);

              expectRefusedBySource(refusal);

              yield* world.lead.decide({
                payload: answer(ticket, "approve"),
              });
            },
          ),
        );
      },
    );

    /** Require the refusal of a request key that already names another command. */
    function expectRequestConflict(observed: Result.Result<unknown, unknown>) {
      expectFields(observed, {
        failure: {
          _tag: "Conflict",
          reason: "request",
        },
      });
    }

    test(
      "refuse the key of an approval that is repeated with another digest",
      /** The digest is part of the command, so an equal repeat alone returns the receipt. */
      function guardRepeatedDigest() {
        return run(
          Effect.gen(
            /** Approve, repeat, change the digest and repeat again. */
            function* repeatWithDigests() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              const payload = approvalNaming(ticket, shown.sourceDigest);

              const first = yield* world.lead.decide({
                payload,
              });

              const repeated = yield* world.lead.decide({
                payload,
              });

              expectEqual(repeated, first);

              const altered = approvalNaming(ticket, jsonDigest("another record"));

              const conflicted = yield* Effect.result(
                world.lead.decide({
                  payload: altered,
                }),
              );

              expectRequestConflict(conflicted);

              const kept = yield* world.lead.decide({
                payload,
              });

              expectEqual(kept, first);
            },
          ),
        );
      },
    );

    test(
      "approve a run of an issue in OpenCode with the digest that its source showed",
      /** The plugin must pass the named digest on unchanged. */
      function approveThroughPlugin() {
        return run(
          Effect.gen(
            /** Read the source through the API, then approve it in OpenCode. */
            function* approveWithPlugin() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              const approver = yield* openCode(world.lead.server, {
                ...owner,
                actorId: initial.approverId,
              });

              const input = {
                runId: start.runId,
                executionId: start.executionId,
                action: "approve",
                requestId: "REQUEST-decision",
                digest: ticket.digest,
                expectedVersion: ticket.cursor,
                sourceDigest: shown.sourceDigest,
              };

              yield* approver.call("decide", input);

              expectEqual(
                yield* recordedDigest(input.requestId),
                yield* storedDigest(firstExecution),
              );

              expectFields(yield* storedCommand(input.requestId), [
                {
                  named: true,
                },
              ]);
            },
          ),
        );
      },
      45000,
    );

    test(
      "answer a repeated approval again once its replaced record is back",
      /** The run is unavailable without its approved record. The approval itself stays valid. */
      function keepRepeatedApproval() {
        return run(
          Effect.gen(
            /** Approve, replace the record and repeat, then restore the record and repeat again. */
            function* repeatAfterReplacement() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const captured = yield* captureFirstRecord();

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              const payload = approvalNaming(ticket, shown.sourceDigest);

              const first = yield* world.lead.decide({
                payload,
              });

              yield* replaceStoredIssue(firstExecution, underSameVersion);

              // The request is known already, so the named digest causes no conflict.
              yield* refused(
                world.lead.decide({
                  payload,
                }),
                "ServiceUnavailable",
              );

              yield* restoreRecord(captured);

              const repeated = yield* world.lead.decide({
                payload,
              });

              expectEqual(repeated, first);
            },
          ),
        );
      },
    );

    test(
      "answer a repeated approval as unavailable once its record and its start are lost",
      /** The approval was accepted, so the lost record is no conflict about the source. */
      function guardRepeatWithoutStart() {
        return run(
          Effect.gen(
            /** Approve, lose the record and the start command, then repeat the approval. */
            function* repeatAfterLoss() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const shown = yield* world.api.runSource({
                params: firstExecution,
              });

              const payload = approvalNaming(ticket, shown.sourceDigest);

              yield* world.lead.decide({
                payload,
              });

              yield* loseFirstRecordAndStartOnly();

              const repeat = yield* observeApproval(world, ticket, payload);

              expectRefused(repeat.outcome, "ServiceUnavailable");

              expectNoSourceRefusal(repeat.audit);

              expectEqual(repeat.phaseAfter, repeat.phaseBefore);
            },
          ),
        );
      },
    );

    test(
      "store an approval without a digest under the digest of its own fields",
      /** An absent field must not change the digest, or a repeated command would conflict. */
      function guardUnnamedApproval() {
        return run(
          Effect.gen(
            /** Approve without the field and read the stored command. */
            function* approveWithoutDigest() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const payload = answer(ticket, "approve");

              yield* world.lead.decide({
                payload,
              });

              expectEqual(yield* storedCommand(payload.requestId), [
                {
                  digest: commandDigest(payload),
                  named: false,
                },
              ]);
            },
          ),
        );
      },
    );

    test(
      "refuse a rejection that names a digest",
      /** Only an approval rests on a record. The body is refused past the typed client too. */
      function guardRejectionDigest() {
        return run(
          Effect.gen(
            /** Post a rejection with a digest, then the same one without it. */
            function* rejectWithDigest() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const payload = answer(ticket, "reject");

              const phase = yield* phaseOf(world.session, ticket);

              const refusedStatus = yield* Effect.promise(
                /** Post a rejection that names a well-formed digest. */
                function postNamed() {
                  return postRaw(world.lead.server, "/v1/decisions", {
                    ...payload,
                    sourceDigest: jsonDigest("any record"),
                  });
                },
              );

              expectEqual(refusedStatus, 400);

              expectUndecided(
                yield* phaseOf(world.session, ticket),
                phase,
                yield* recordedDigest(payload.requestId),
              );

              const acceptedStatus = yield* Effect.promise(
                /** Post the rejection without a digest. */
                function postPlain() {
                  return postRaw(world.lead.server, "/v1/decisions", payload);
                },
              );

              expectEqual(acceptedStatus, 200);
            },
          ),
        );
      },
    );

    test(
      "name the cause of a conflict in the audit",
      /** A conflict about the issue differs from a conflict about the version. */
      function auditConflicts() {
        return run(
          Effect.gen(
            /** Approve a changed issue, then approve it restored and answer a stale plan. */
            function* causeConflicts() {
              const world = yield* openDecisions("github");

              const ticket = yield* startFromSample(world, start);

              const payload = answer(ticket, "approve");

              editTitle(world.servers, "github");

              yield* blockedBySource(
                world.lead.decide({
                  payload,
                }),
              );

              expectFields(yield* newestAudit(payload.requestId), [
                {
                  event: "source",
                },
              ]);

              restoreIssue(world.servers, "github", originals.github);

              yield* world.lead.decide({
                payload,
              });

              const stale = approvalUnder(ticket, "REQUEST-answer-stale");

              yield* refused(
                world.lead.decide({
                  payload: stale,
                }),
                "Conflict",
              );

              expectFields(yield* newestAudit(stale.requestId), [
                {
                  event: "conflict",
                },
              ]);
            },
          ),
        );
      },
    );

    test(
      "refuse a list whose reference names another issue after the audit",
      /** The released list must belong to the target that is confirmed last. */
      function guardMovedTarget() {
        return run(
          Effect.gen(
            /** List with two equal answers of the source, then with two different ones. */
            function* moveTarget() {
              const { session, issues } = yield* openIssueSession("github");

              const reader = movingTarget(session);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start)]);

              reader.arm();

              yield* refused(list, "ServiceUnavailable");

              expectEqual(yield* auditedReads("read.issueRuns"), refusedAfterAudit("unavailable"));
            },
          ),
        );
      },
    );

    test(
      "leave out a run that is hidden while the list is recorded",
      /** Each run is asked about again after the list was loaded. */
      function guardHiddenRun() {
        return run(
          Effect.gen(
            /** List two runs, then hide the second one after the list was loaded. */
            function* hideDuringList() {
              const { session, issues } = yield* openIssueSession("github");

              const hider = hidingSession(session, secondStart.executionId);

              /** Hide the second run from the reader. */
              function hideSecond() {
                hider.setHidden(true);
              }

              // Loading asks about both runs, so the third question comes after it.
              const reader = endingAtRead(hider.session, hideSecond);

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.start({
                payload: {
                  ...secondStart,
                  issue: issues.reference,
                },
              });

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const complete = yield* list;

              expectEqual(complete.runs, [listed(start), listed(secondStart)]);

              reader.arm(3);

              const filtered = yield* list;

              expectEqual(filtered.runs, [listed(start)]);
            },
          ),
        );
      },
    );

    test(
      "refuse a removal without the grant the same way for every run and keep the text",
      /** With the grant and the read the text is gone, and one audit row names the run. */
      function guardRemovalGrant() {
        return run(
          Effect.gen(
            /** Ask without the grant, then without the read, then with both. */
            function* removeWithoutGrant() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              const barred = yield* listen(withoutRemovalGrant(session));

              const hider = hidingSession(session, firstExecution.executionId);

              const unread = yield* listen(hider.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              yield* api.start({
                payload: plainStart,
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              yield* refuseUngrantedRemovals(barred);

              hider.setHidden(true);

              yield* refused(
                unread.removeSource({
                  payload: removalOf(firstExecution, "REQUEST-unread"),
                }),
                "Forbidden",
              );

              expectEqual(
                yield* api.runSource({
                  params: firstExecution,
                }),
                shown,
              );

              yield* refuseAbsentRemovals(api);

              const removed = yield* api.removeSource({
                payload: removalOf(firstExecution, "REQUEST-removal"),
              });

              expectFields(removed, {
                runId: start.runId,
                executionId: start.executionId,
                contentVersion: shown.version,
              });

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "NotFound",
              );

              expectFields(yield* removalRows("allowed"), [
                allowedRemoval(
                  executionOf(unknownStart),
                  `REQUEST-absent-${unknownStart.runId}`,
                  "absent",
                ),
                allowedRemoval(
                  executionOf(plainStart),
                  `REQUEST-absent-${plainStart.runId}`,
                  "absent",
                ),
                allowedRemoval(firstExecution, "REQUEST-removal", "write"),
              ]);

              expectWithout(yield* Effect.gen(auditRows), [removalReason]);
            },
          ),
        );
      },
    );

    test(
      "record the repeat and the conflict of a removal without its reason",
      /** A key that removed one text conflicts on another run, whose text stays. */
      function auditRepeatedRemoval() {
        return run(
          Effect.gen(
            /** Remove, repeat, ask anew and reuse the key for a second run. */
            function* repeatAndConflict() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              for (const command of [start, secondStart]) {
                yield* api.start({
                  payload: {
                    ...command,
                    issue: issues.reference,
                  },
                });
              }

              const secondSource = api.runSource({
                params: executionOf(secondStart),
              });

              const shown = yield* secondSource;

              const payload = removalOf(firstExecution, "REQUEST-removal");

              const receipt = yield* api.removeSource({
                payload,
              });

              expectEqual(
                yield* api.removeSource({
                  payload,
                }),
                receipt,
              );

              yield* refused(
                api.removeSource({
                  payload: removalOf(firstExecution, "REQUEST-removal-again"),
                }),
                "Conflict",
              );

              yield* refused(
                api.removeSource({
                  payload: removalOf(executionOf(secondStart), "REQUEST-removal"),
                }),
                "Conflict",
              );

              expectEqual(yield* secondSource, shown);

              expectFields(yield* removalRows("allowed"), [
                allowedRemoval(firstExecution, "REQUEST-removal", "write"),
                allowedRemoval(firstExecution, "REQUEST-removal", "replay"),
                allowedRemoval(firstExecution, "REQUEST-removal-again", "conflict"),
                allowedRemoval(executionOf(secondStart), "REQUEST-removal", "conflict"),
              ]);

              expectWithout(yield* Effect.gen(auditRows), [removalReason]);
            },
          ),
        );
      },
    );

    test.each(lateLosses)(
      "remove nothing when $loss while the audit row of a removal is written",
      /** The refusal is recorded once, and a session with the grant removes the text later. */
      function guardLateRemoval({ open }) {
        return run(
          Effect.gen(
            /** Lose the grant during the audit, then repeat the request with a grant. */
            function* loseDuringRemoval() {
              const { session, issues } = yield* openIssueSession("github");

              const reader = open(session);

              const api = yield* listen(session);

              const losing = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const payload = removalOf(firstExecution, "REQUEST-removal");

              yield* refused(
                changeDuringInsert(
                  losing.removeSource({
                    payload,
                  }),
                  Effect.sync(reader.end),
                  "tessera_audit",
                ),
                "Forbidden",
              );

              expectEqual(
                yield* api.runSource({
                  params: firstExecution,
                }),
                shown,
              );

              expectEqual(yield* removalRows("allowed"), []);

              const refusals = yield* removalRows("denied");

              expectFields(refusals, [refusedRemoval]);

              expectWithout(refusals, [start.runId, start.executionId, "REQUEST-removal"]);

              yield* api.removeSource({
                payload,
              });

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "NotFound",
              );
            },
          ),
        );
      },
    );

    test(
      "refuse a removal that names another project and keep the text",
      /** The refusal names neither run nor request, and the own project removes the text. */
      function guardForeignRemoval() {
        return run(
          Effect.gen(
            /** Ask under a foreign project, then under the own one. */
            function* removeAcrossProjects() {
              const { session, issues } = yield* openIssueSession("github");

              // The host of the fixture knows one project. Without its refusal only the project
              // of the session can stop the request.
              Object.assign(session.guided, {
                /** Grant every action on every execution. */
                allow: () => true,
              });

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const payload = removalOf(firstExecution, "REQUEST-removal");

              yield* refused(
                api.removeSource({
                  payload: underOtherProject(payload),
                }),
                "Forbidden",
              );

              const refusals = yield* removalRows("denied");

              expectFields(refusals, [refusedRemoval]);

              expectWithout(refusals, [start.runId, start.executionId, "REQUEST-removal"]);

              expectEqual(yield* removalRows("allowed"), []);

              expectEqual(
                yield* api.runSource({
                  params: firstExecution,
                }),
                shown,
              );

              yield* api.removeSource({
                payload,
              });

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "NotFound",
              );
            },
          ),
        );
      },
    );

    /** Name what a removal of a text with an unreadable issue left behind. */
    type UnaskedRemoval = {
      /** Supply the receipt of the removal. */
      readonly receipt: unknown;

      /** Supply the content version that the source showed before the removal. */
      readonly version: unknown;

      /** Count the requests to the host before the removal. */
      readonly askedBefore: number;

      /** Count the requests to the host after the removal. */
      readonly askedAfter: number;

      /** Supply the stored text of the run. */
      readonly text: unknown;

      /** Supply the allowed audit rows. */
      readonly rows: unknown;
    };

    /** Require a removal that emptied the text, audited it and asked the host nothing. */
    function expectRemovedUnasked({
      receipt,
      version,
      askedBefore,
      askedAfter,
      text,
      rows,
    }: UnaskedRemoval) {
      expectFields(receipt, {
        runId: start.runId,
        executionId: start.executionId,
        contentVersion: version,
      });

      expectEqual(askedAfter, askedBefore);

      expectEqual(text, [
        {
          source: null,
        },
      ]);

      expectFields(rows, [allowedRemoval(firstExecution, "REQUEST-removal", "write")]);
    }

    test.each(unreadableRemovals)(
      "remove the text of an issue of $host while $state",
      /** A removal needs no answer about the issue, so it asks the host nothing. */
      function removeUnreadable({ host, lose }) {
        return run(
          Effect.gen(
            /** Start, lose the issue, then remove its captured text. */
            function* removeWithoutIssue() {
              const { session, servers, issues } = yield* openIssueSession(host);

              const api = yield* listen(session);

              yield* startIssueRun(api, issues);

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              lose({
                host,
                servers,
                issues,
              });

              const askedBefore = servers[host].requests().length;

              const receipt = yield* api.removeSource({
                payload: removalOf(firstExecution, "REQUEST-removal"),
              });

              const removed = {
                receipt,
                version: shown.version,
                askedBefore,
                askedAfter: servers[host].requests().length,
                text: yield* storedText(firstExecution),
                rows: yield* removalRows("allowed"),
              };

              expectRemovedUnasked(removed);
            },
          ),
        );
      },
    );

    /** Send one removal and keep its outcome beside all allowed audit rows after it. */
    const observeRemoval = Effect.fn(
      /** Read the rows after the answer. */
      function* sendAndReadRows<A, E, R>(removal: Effect.Effect<A, E, R>) {
        return {
          outcome: yield* Effect.result(removal),
          allowed: yield* removalRows("allowed"),
        };
      },
    );

    /** Name what two removals of a lost record showed. */
    type LostAnswers = {
      /** Supply the outcome and the rows of the first removal. */
      readonly first: Effect.Success<ReturnType<typeof observeRemoval>>;

      /** Supply the outcome and the rows of the repeat. */
      readonly second: Effect.Success<ReturnType<typeof observeRemoval>>;

      /** Supply the denied audit rows after both removals. */
      readonly denied: unknown;
    };

    /** Require two unavailable answers, each audited as the removal of a lost record. */
    function expectAuditedAsLost({ first, second, denied }: LostAnswers, lost: object) {
      expectRefused(first.outcome, "ServiceUnavailable");

      expectFields(first.allowed, [lost]);

      expectRefused(second.outcome, "ServiceUnavailable");

      expectFields(second.allowed, [lost, lost]);

      expectEqual(denied, []);
    }

    /** Require that the removal of the other run added its own row after the lost ones. */
    function expectWrittenBeside(observed: unknown, lost: object, written: object) {
      expectFields(observed, [lost, lost, written]);
    }

    test(
      "answer a removal of a lost source record as unavailable and audit it as lost",
      /** A run that named an issue is not reported as one without a text. */
      function guardLostRecordRemoval() {
        return run(
          Effect.gen(
            /** Delete the first record, then remove the text of both runs. */
            function* removeLostRecord() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              for (const command of [start, secondStart]) {
                yield* api.start({
                  payload: {
                    ...command,
                    issue: issues.reference,
                  },
                });
              }

              yield* loseFirstRecord();

              const removeLost = api.removeSource({
                payload: removalOf(firstExecution, "REQUEST-removal"),
              });

              const lost = allowedRemoval(firstExecution, "REQUEST-removal", "lost");

              const answers = {
                first: yield* observeRemoval(removeLost),
                second: yield* observeRemoval(removeLost),
                denied: yield* removalRows("denied"),
              };

              yield* api.removeSource({
                payload: removalOf(executionOf(secondStart), "REQUEST-removal"),
              });

              const rows = yield* removalRows("allowed");

              expectAuditedAsLost(answers, lost);

              expectWrittenBeside(
                rows,
                lost,
                allowedRemoval(executionOf(secondStart), "REQUEST-removal", "write"),
              );
            },
          ),
        );
      },
    );

    /** Name what a removal that the database could not make left behind. */
    type FailedRemoval = {
      /** Supply the answer to the removal. */
      readonly outcome: Result.Result<unknown, unknown>;

      /** Supply the allowed audit rows. */
      readonly allowed: unknown;

      /** Supply the denied audit rows. */
      readonly denied: unknown;

      /** Supply the source as it reads afterwards. */
      readonly source: unknown;
    };

    /** Require an unavailable answer that audited nothing and left the source as it was. */
    function expectUnauditedFailure(
      { outcome, allowed, denied, source }: FailedRemoval,
      shown: unknown,
    ) {
      expectRefused(outcome, "ServiceUnavailable");

      expectEqual(allowed, []);

      expectEqual(denied, []);

      expectEqual(source, shown);
    }

    /** Require that the repeat removed the text of the first run and audited it once. */
    function expectRemovedOnRepeat(receipt: unknown, rows: unknown, version: unknown) {
      expectFields(receipt, {
        runId: start.runId,
        executionId: start.executionId,
        contentVersion: version,
      });

      expectFields(rows, [allowedRemoval(firstExecution, "REQUEST-removal", "write")]);
    }

    test(
      "audit no removal that the database could not make, and make it on a repeat",
      /** Such a failure says nothing about the run, so the record must not be reported as lost. */
      function guardFailedUpdate() {
        return run(
          Effect.gen(
            /** Ask while every update of a record fails, then ask again after the repair. */
            function* removeAcrossFailure() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              yield* startIssueRun(api, issues);

              const readSource = api.runSource({
                params: firstExecution,
              });

              const removeSource = api.removeSource({
                payload: removalOf(firstExecution, "REQUEST-removal"),
              });

              const shown = yield* readSource;

              const repair = yield* breakRecordUpdates();

              const failed = {
                outcome: yield* Effect.result(removeSource),
                allowed: yield* removalRows("allowed"),
                denied: yield* removalRows("denied"),
                source: yield* readSource,
              };

              yield* repair;

              const receipt = yield* removeSource;

              const rows = yield* removalRows("allowed");

              expectUnauditedFailure(failed, shown);

              expectRemovedOnRepeat(receipt, rows, shown.version);
            },
          ),
        );
      },
    );

    test(
      "remove nothing when the session grant is missing once after the audit",
      /** A grant that is back after the rollback does not turn the refusal into an answer. */
      function guardInterruptedGrant() {
        return run(
          Effect.gen(
            /** Ask while the grant is missing at its second question, then ask again. */
            function* removeAcrossGap() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(missingSecondRemovalGrant(session));

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const payload = removalOf(firstExecution, "REQUEST-removal");

              yield* refused(
                api.removeSource({
                  payload,
                }),
                "Forbidden",
              );

              expectEqual(
                yield* api.runSource({
                  params: firstExecution,
                }),
                shown,
              );

              expectEqual(yield* removalRows("allowed"), []);

              expectFields(yield* removalRows("denied"), [refusedRemoval]);

              const receipt = yield* api.removeSource({
                payload,
              });

              expectFields(receipt, {
                runId: start.runId,
                executionId: start.executionId,
                contentVersion: shown.version,
              });
            },
          ),
        );
      },
    );

    test.each(lateAnswers)(
      "answer as forbidden when the grant ends before $answer is released",
      /** What the store committed stays, and the same request is answered with the grant. */
      function guardLateAnswer({ earlier, payload, events, later, source }) {
        return run(
          Effect.gen(
            /** End the grant while the commit waits, then ask again with a grant. */
            function* loseDuringCommit() {
              const { session, issues } = yield* openIssueSession("github");

              const grant = sessionGrant();

              const api = yield* listen(session);

              const losing = yield* listen({
                ...session,
                allow: grant.allow,
              });

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              for (const removal of earlier) {
                yield* api.removeSource({
                  payload: removal,
                });
              }

              yield* Effect.gen(holdRemovalCommits);

              yield* refused(
                changeBeforeCommit(
                  losing.removeSource({
                    payload,
                  }),
                  Effect.sync(grant.revoke),
                ),
                "Forbidden",
              );

              const refusals = yield* removalRows("denied");

              expectFields(refusals, [refusedRemoval]);

              expectWithout(refusals, [payload.runId, payload.executionId, payload.requestId]);

              const repeated = yield* Effect.result(
                api.removeSource({
                  payload,
                }),
              );

              expectFields(repeated, later);

              expectFields(
                yield* Effect.result(
                  api.runSource({
                    params: firstExecution,
                  }),
                ),
                source,
              );

              expectFields(yield* removalRows("allowed"), events.map(removalWithEvent));
            },
          ),
        );
      },
    );

    test.each(unstorableReasons)(
      "refuse a removal reason with $flaw as invalid input and keep the text",
      /** The server refuses it, not only the typed client, and stores nothing of it. */
      function guardRemovalReason({ reason }) {
        return run(
          Effect.gen(
            /** Send the reason as raw JSON, then remove with a reason that can be stored. */
            function* sendReason() {
              const { session, issues } = yield* openIssueSession("github");

              const api = yield* listen(session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const payload = removalOf(firstExecution, "REQUEST-removal");

              const status = yield* Effect.promise(
                /** Post the body past the schema of the typed client. */
                function postRemoval() {
                  return postRaw(api.server, "/v1/source-removals", {
                    ...payload,
                    reason,
                  });
                },
              );

              expectEqual(status, 400);

              expectEqual(
                yield* api.runSource({
                  params: firstExecution,
                }),
                shown,
              );

              expectEqual(yield* removalRows("allowed"), []);

              const stored = yield* Effect.promise(
                /** Post the same body with a reason that can be stored. */
                function postStorable() {
                  return postRaw(api.server, "/v1/source-removals", payload);
                },
              );

              expectEqual(stored, 200);
            },
          ),
        );
      },
    );

    test.each(storedChanges)(
      "withhold a source when $change while the host confirms its access",
      /** An unchanged record is released after the same wait. */
      function guardHeldSource({ apply, refusal }) {
        return run(
          Effect.gen(
            /** Hold the confirmation twice, the second time around the change. */
            function* changeDuringRead() {
              const { session, issues } = yield* openIssueSession("github");

              const held = holdingConfirm(session);

              const api = yield* listen(held.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const read = api.runSource({
                params: firstExecution,
              });

              const unchanged = yield* changeDuringConfirmation(held, read, Effect.void);

              expectFields(unchanged, succeeded);

              const changed = yield* changeDuringConfirmation(held, read, apply(api));

              expectRefused(changed, refusal);

              expectEqual(yield* auditedReads("read.runSource"), refusedAfterAudit("unavailable"));
            },
          ),
        );
      },
    );

    test.each(storedChanges)(
      "withhold the issue of a plan when $change while the host confirms it",
      /** The rest of the plan is released, and an unchanged record shows its issue. */
      function guardHeldPlan({ apply }) {
        return run(
          Effect.gen(
            /** Hold the confirmation twice, the second time around the change. */
            function* changeDuringPlan() {
              const { session, issues } = yield* openIssueSession("github");

              const held = holdingConfirm(session);

              const api = yield* listen(held.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              const read = api.plan({
                params: firstExecution,
              });

              const unchanged = yield* changeDuringConfirmation(held, read, Effect.void);

              expectFields(unchanged, {
                success: {
                  issue: {
                    ready: true,
                  },
                },
              });

              const changed = yield* changeDuringConfirmation(held, read, apply(api));

              expectFields(changed, {
                success: {
                  issue: "withheld",
                },
              });
            },
          ),
        );
      },
    );

    test(
      "answer a version conflict of a new start after the issue host falls silent",
      /** A start without a conflict needs the host again and is withheld. */
      function guardConflictingStart() {
        return run(
          Effect.gen(
            /** Start against a taken run, then start a new run, each with a silenced host. */
            function* startSilenced() {
              const { servers, session, issues } = yield* openIssueSession("github");

              const reader = silencedAfterCapture(session, servers, "github");

              const api = yield* listen(reader.session);

              yield* api.start({
                payload: {
                  ...start,
                  issue: issues.reference,
                },
              });

              reader.arm();

              const conflicted = yield* Effect.result(
                api.start({
                  payload: {
                    ...staleStart,
                    issue: issues.reference,
                  },
                }),
              );

              expectFields(conflicted, {
                failure: {
                  _tag: "Conflict",
                  reason: "version",
                },
              });

              answerRepository(servers, "github");

              reader.arm();

              yield* refused(
                api.start({
                  payload: {
                    ...secondStart,
                    issue: issues.reference,
                  },
                }),
                "ServiceUnavailable",
              );
            },
          ),
        );
      },
    );

    test.each(racingChanges)(
      "store no approval when $change after the judgement and before the lock",
      /** The refused command leaves its key free, and the run keeps its phase. */
      function guardRacingApproval({ apply, later }) {
        return run(
          Effect.gen(
            /** Approve while the record changes, then send the same approval again. */
            function* approveDuringChange() {
              const world = yield* openDecisions("github");

              const reader = changingAfterRecheck(world.approving);

              const lead = yield* listen(reader.session);

              const ticket = yield* startFromSample(world, start);

              const sql = yield* SqlClient.SqlClient;

              const payload = answer(ticket, "approve");

              const phase = yield* phaseOf(world.session, ticket);

              reader.arm(Effect.orDie(apply(world.api, sql)));

              yield* refused(
                lead.decide({
                  payload,
                }),
                "ServiceUnavailable",
              );

              expectEqual(yield* recordedDigest(payload.requestId), []);

              expectEqual(yield* phaseOf(world.session, ticket), phase);

              expectFields(
                yield* Effect.result(
                  lead.decide({
                    payload,
                  }),
                ),
                later,
              );
            },
          ),
        );
      },
    );

    test(
      "block every step that relies on removed text and let another run go on",
      /** Plan, status and list stay, and no answer or audit row holds the removed text. */
      function guardRemovedText() {
        return run(
          Effect.gen(
            /** Remove the text of three runs, then use each reader and each command. */
            function* useAfterRemoval() {
              const world = yield* prepareFourRuns();

              const { api, lead, session, issues, waiting, paused, ready, kept } = world;

              const list = api.issueRuns({
                params: {
                  projectId: start.projectId,
                },
                query: {
                  issue: issues.reference,
                },
              });

              const repeatedStart = api.start({
                payload: {
                  ...secondStart,
                  issue: issues.reference,
                },
              });

              const shown = yield* api.runSource({
                params: firstExecution,
              });

              const texts = [originals.github.title, ...protectedTexts(shown)];

              const planned = yield* api.plan({
                params: firstExecution,
              });

              const state = yield* api.status({
                params: firstExecution,
              });

              const runs = yield* list;

              // The receipt of the start is repeated while the text is stored.
              yield* repeatedStart;

              yield* removeTextsOf(api, [start, secondStart, thirdStart]);

              yield* refused(
                api.runSource({
                  params: firstExecution,
                }),
                "NotFound",
              );

              const plannedAfter = yield* api.plan({
                params: firstExecution,
              });

              expectEqual(plannedAfter, {
                ...planned,
                issue: "withheld",
              });

              const stateAfter = yield* api.status({
                params: firstExecution,
              });

              expectEqual(stateAfter, state);

              const runsAfter = yield* list;

              expectEqual(runsAfter, runs);

              const blockedAnswers = yield* refuseCommandsWithoutText(world, repeatedStart);

              const rejected = yield* lead.decide({
                payload: S.decodeUnknownSync(Decision)({
                  ...answer(waiting, "reject"),
                  requestId: "REQUEST-answer-reject",
                }),
              });

              const held = yield* api.control({
                payload: pauseUnder(ready, "REQUEST-pause-ready"),
              });

              const cancelled = yield* api.control({
                payload: control(paused, "cancel"),
              });

              expectWithout(
                [
                  plannedAfter,
                  stateAfter,
                  runsAfter,
                  ...blockedAnswers,
                  rejected,
                  held,
                  cancelled,
                  yield* Effect.gen(auditRows),
                ],
                texts,
              );

              const next = yield* stepGuided(session.guided, kept);

              expectEqual(yield* phaseOf(session, next), "open");

              const other = yield* api.runSource({
                params: executionOf(fourthStart),
              });

              expectEqual(other.brief.statements, shown.brief.statements);
            },
          ),
        );
      },
    );
  },
);
