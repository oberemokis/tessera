import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { Effect, Redacted, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, onTestFinished, test, vi } from "vitest";
import { migrate } from "../state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { agentContract, type Lifecycle, type Place } from "./adapters.ts";
import { type ClaudeBehavior, type ClaudeStart, claudeInstallation } from "./claude-fixture.ts";
import { childArguments } from "./claude-process.ts";
import { claudeStore } from "./claude-store.ts";
import type { WorkerInput } from "./claude-worker.ts";
import { type ClaudeOptions, claudeExecutor } from "./claude.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  type RuntimeFailure,
  Sessions,
  type SubmissionGuard,
  Target,
} from "./runtime.ts";

/** How long a case waits for a state of a process or a file, and how often it looks. */
const patience = {
  timeout: 10_000,
  interval: 50,
};

/** Give one case with a database and several processes enough time. */
const caseTimeout = 60_000;

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-one",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const start = startExecution(
  {
    projectId: target.projectId,
    actorId: "ACTOR-owner",
    runId: target.runId,
    executionId: target.executionId,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  },

  allowTestStart,
);

/** The lifecycle that every registration of the adapter declares. */
const capabilities = ["loadSession", "dispatch", "observe", "requestCancellation"];

/** What a usable probe at entry gives: no hard limit and no observation. */
const usableOffer = {
  target,
  phase: "entry",
  capabilities,
  hard: {},
  estimates: {},
};

/** A prompt whose bytes a lossy transfer would change. */
const payload = 'prompt canary\n  línea ✓ "quoted" $HOME\n';

/** The mail address that the stand-in reports for its account. */
const accountMail = "canary@example.invalid";

/** Allow every action on every target. */
function allowAll() {
  return true;
}

/** Refuse every action on every target. */
function denyAll() {
  return false;
}

/** Allow the first question and refuse every later one, as access that ends during a read. */
function allowOnce() {
  let questions = 0;

  /** Count the question and allow only the first one. */
  function allow() {
    questions += 1;

    return questions === 1;
  }

  return allow;
}

/** Configure the adapter with paths that no case has to reach. */
function options(changes: Partial<ClaudeOptions> = {}): ClaudeOptions {
  return {
    executable: "/opt/claude",
    model: "haiku",
    tools: ["Read", "Write"],
    stateDirectory: "/private/claude-state",
    allow: allowAll,
    ...changes,
  };
}

/** The observed facts equal the expected ones. */
function expectFacts(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "register the Claude adapter with the lifecycle of the agent contract",
  /** Selection reads the declaration without contacting the program. */
  function declareSupport() {
    const { adapter, contract, support } = claudeExecutor(options());

    expectFacts(
      {
        adapter,
        contract,
        support,
      },
      {
        adapter: "claude",
        contract: agentContract,
        support: {
          capabilities,
          unverified: [],
          preparation: "isolated",
        },
      },
    );
  },
);

test(
  "identify the configured service without a version",
  /** Claude Code updates itself, so only the configuration is part of the identity. */
  function identifyConfiguration() {
    const first = claudeExecutor(options());
    const other = claudeExecutor(
      options({
        model: "sonnet",
      }),
    );

    const identities = [first.identity(), other.identity()];

    expectFacts(identities, [
      ["claude", "/opt/claude", "haiku", "Read", "Write", "/private/claude-state"],
      ["claude", "/opt/claude", "sonnet", "Read", "Write", "/private/claude-state"],
    ]);
  },
);

/** Keep a successful answer, or name a failure by its reason and keep all that it shows. */
function answerOf<Answer, Services>(
  call: Effect.Effect<Answer, RuntimeFailure, Services>,
  failures: string[],
) {
  /** Save everything that the failure carries and answer with its stable reason. */
  function reasonOf(failure: RuntimeFailure) {
    const shown = inspect(failure, {
      depth: null,
      showHidden: true,
    });

    failures.push(shown);

    return failure.reason;
  }

  /** Keep a successful answer as it is. */
  function keepAnswer(answer: Answer) {
    return answer;
  }

  return Effect.match(call, {
    onFailure: reasonOf,
    onSuccess: keepAnswer,
  });
}

/** Tell whether an error says that no process has this ID. */
function isMissingProcess(cause: unknown) {
  return cause instanceof Error && "code" in cause && cause.code === "ESRCH";
}

/** Kill every process that names this program, also one that never reached the ledger. */
function killPrograms(executable: string) {
  const list = execFileSync("ps", ["-ww", "-Ao", "pid=,command="], {
    encoding: "utf8",
  });

  /** Tell whether a line of the process list names the program. */
  function namesProgram(line: string) {
    return line.includes(executable);
  }

  /** Kill the process of one line, which begins with its ID. A process can have ended by now. */
  function killLine(line: string) {
    try {
      process.kill(Number.parseInt(line, 10), "SIGKILL");
    } catch (cause) {
      if (!isMissingProcess(cause)) {
        throw cause;
      }
    }
  }

  list.split("\n").filter(namesProgram).forEach(killLine);
}

/** Install a stand-in that ends with the case, together with every process it started. */
function installed(changes: Partial<ClaudeBehavior>) {
  const installation = claudeInstallation(changes);

  /** Stop what still runs, then remove the files. */
  function removeInstallation() {
    killPrograms(installation.executable);

    installation.dispose();
  }

  onTestFinished(removeInstallation);

  return installation;
}

/** One installed stand-in with its controls. */
type Installation = ReturnType<typeof claudeInstallation>;

/** Make the leased directory of an installation and return its real path, as a child sees it. */
function leasedPlace({ executable }: Installation): Place {
  const directory = join(dirname(executable), "work");

  mkdirSync(directory, {
    recursive: true,
  });

  return {
    directory: realpathSync(directory),
    workspace: target.workspace,
  };
}

/** Locate the event file of a session. */
function eventFile({ stateDirectory }: Installation, session: string) {
  return join(stateDirectory, `${session}.out`);
}

/** Wait until the event file of a session holds its first event. */
async function awaitFirstEvent(installation: Installation, session: string) {
  /** Look for the first event in the event file. */
  function seeFirstEvent() {
    expect(readFileSync(eventFile(installation, session), "utf8")).toContain('"subtype":"init"');
  }

  await vi.waitFor(seeFirstEvent, patience);
}

/** Wait until the ledger holds this number of starts. */
function awaitStarts(installation: Installation, count: number) {
  /** Read the ledger and refuse any other number. */
  function readStarts(): readonly ClaudeStart[] {
    const starts = installation.starts();

    expect(starts).toHaveLength(count);

    return starts;
  }

  return vi.waitFor(readStarts, patience);
}

/** Read only the keys of an event that name the result. */
const decodeEvent = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive the type of the event. */
      type: S.String,

      /** Receive the UUID of the event, which a result has. */
      uuid: S.optionalKey(S.String),
    }),
  ),
);

/** Build the completed observation that the result event of a session proves. */
function completedOf(installation: Installation, session: string) {
  const lines = readFileSync(eventFile(installation, session), "utf8").split("\n").slice(0, -1);

  /** Tell whether an event is the result. */
  function isResult({ type }: ReturnType<typeof decodeEvent>) {
    return type === "result";
  }

  /** Decode one line without the options that `map` would pass. */
  function eventOf(line: string) {
    return decodeEvent(line);
  }

  const result = lines.map(eventOf).find(isResult);

  return {
    state: "completed",
    reference: `${session}:${result?.uuid}`,
  };
}

/** Change one submission of the usual prompt. */
type SubmissionChanges = Partial<Parameters<typeof Dispatch.Service.submit>[0]>;

/** Name one setting that differs from the one a session was saved with. */
type OtherSetting = {
  /** Name the setting for the title of the case. */
  readonly setting: string;

  /** Supply the options of the second client. */
  readonly changes: Partial<ClaudeOptions>;

  /** Name the directory beside the leased one, or the leased one itself. */
  readonly directory: string;
};

/** Name one submission that asks for more than the adapter declares. */
type UnsupportedRequest = {
  /** Describe the request for the title of the case. */
  readonly request: string;

  /** Supply what differs from a usual submission. */
  readonly changes: SubmissionChanges;
};

/** Name one session that ends without a success. */
type UnsuccessfulSession = {
  /** Describe the session for the title of the case. */
  readonly session: string;

  /** Supply how the stand-in differs from a usual one. */
  readonly behavior: Partial<ClaudeBehavior>;

  /** Name the state that the adapter has to report. */
  readonly state:
    /** The session reports no success. */
    | "failed"
    /** Nothing shows how the session ended. */
    | "unknown";
};

/** Name one program that a submission cannot use. */
type UnusableProgram = {
  /** Describe the program for the title of the case. */
  readonly program: string;

  /** Supply how the stand-in differs from a usual one. */
  readonly behavior: Partial<ClaudeBehavior>;
};

/** Name one read of the state of submitted work. */
type StateRead = {
  /** Name the method of the client. */
  readonly read:
    /** Read through the observation service. */
    | "observe"
    /** Read through the reconciliation service. */
    | "reconcile";
};

postgresSuite(
  "the Claude adapter",
  /** The stand-in takes the place of Claude Code, and PostgreSQL keeps the operations. */
  function runClaudeAdapter({ database, connection }: DatabaseFixture) {
    /** Give one case the execution, the table, a stand-in and a leased directory. */
    async function prepare(behavior: Partial<ClaudeBehavior> = {}) {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(claudeStore.migrate);

      const installation = installed(behavior);

      return {
        installation,
        place: leasedPlace(installation),
      };
    }

    /** One installation with its leased directory. */
    type Prepared = Awaited<ReturnType<typeof prepare>>;

    /** Bind a new client to the installation and the place, changed only where stated. */
    function connect(
      { installation, place }: Prepared,
      changes: Partial<ClaudeOptions> = {},
      permit: SubmissionGuard = Effect.succeed(true),
    ) {
      const registration = claudeExecutor(
        options({
          executable: installation.executable,
          stateDirectory: installation.stateDirectory,
          ...changes,
        }),
      );

      const layer = registration.implementation.bind(place, permit);

      const failures: string[] = [];

      /** Run one call against the bound services. */
      function run<Answer>(call: Effect.Effect<Answer, RuntimeFailure, Lifecycle>) {
        return database().runPromise(answerOf(call.pipe(Effect.provide(layer)), failures));
      }

      /** Probe the target at entry. */
      function probe() {
        return run(
          AgentRuntime.use(
            /** Ask for the current support. */
            function probeEntry(runtime) {
              return runtime.probe(target, "entry");
            },
          ),
        );
      }

      /** Create the session of the target. */
      function create() {
        return run(
          Sessions.use(
            /** Ask for a new session. */
            function createSession(sessions) {
              return sessions.create(target);
            },
          ),
        );
      }

      /** Look for the session of the target. */
      function locate() {
        return run(
          Sessions.use(
            /** Ask for the saved session. */
            function locateSession(sessions) {
              return sessions.locate(target);
            },
          ),
        );
      }

      /** Submit the usual prompt to a session and answer `done` if it was accepted. */
      function submit(session: string, request: SubmissionChanges = {}) {
        return run(
          Dispatch.use(
            /** Send one authorized submission. */
            function submitPrompt(dispatch) {
              const sent = dispatch.submit({
                target,
                session,
                payload,
                hard: {},
                enabled: [],
                ...request,
              });

              return Effect.as(sent, "done");
            },
          ),
        );
      }

      /** Read the state of the work of a session. */
      function observe(session: string) {
        return run(
          Observation.use(
            /** Ask for the state without changing it. */
            function observeSession(observation) {
              return observation.observe({
                target,
                session,
              });
            },
          ),
        );
      }

      /** Resolve the outcome of the work of a session. */
      function reconcile(session: string) {
        return run(
          Reconciliation.use(
            /** Ask for the authoritative state. */
            function reconcileSession(reconciliation) {
              return reconciliation.reconcile({
                target,
                session,
              });
            },
          ),
        );
      }

      /** Ask to stop the work of a session. */
      function cancel(session: string) {
        return run(
          Cancellation.use(
            /** Ask for the stop without assuming that the work ends. */
            function cancelSession(cancellation) {
              return cancellation.cancel({
                target,
                session,
              });
            },
          ),
        );
      }

      return {
        failures,
        probe,
        create,
        locate,
        submit,
        observe,
        reconcile,
        cancel,
      };
    }

    /** One bound client of an installation. */
    type Client = ReturnType<typeof connect>;

    /** Create the session and submit the usual prompt. */
    async function submitted(client: Client) {
      const session = await client.create();

      expectFacts(await client.submit(session), "done");

      return session;
    }

    /** Wait until the work is no longer running and return what it is then. */
    function awaitSettled(client: Client, session: string) {
      /** Observe and refuse work that still runs. */
      async function readSettled() {
        const observed = await client.observe(session);

        expect(observed).not.toEqual({
          state: "running",
        });

        return observed;
      }

      return vi.waitFor(readSettled, patience);
    }

    /** Read every saved row without its binding. */
    function readRows() {
      return database().runPromise(
        Effect.gen(
          /** Select the columns that a case can predict. */
          function* selectRows() {
            const sql = yield* SqlClient.SqlClient;

            return yield* sql`select operation_id,session_id,submitted,stopping from tessera_claude`;
          },
        ),
      );
    }

    /** Read every saved row with all of its columns as one text. */
    async function rowText() {
      const rows = await database().runPromise(
        Effect.gen(
          /** Select whole rows, so that a new column is searched as well. */
          function* selectWholeRows() {
            const sql = yield* SqlClient.SqlClient;

            return yield* sql`select * from tessera_claude`;
          },
        ),
      );

      return JSON.stringify(rows);
    }

    /** Describe the only row of a case. */
    function row(session: string, isSubmitted: boolean) {
      return {
        operation_id: target.operationId,
        session_id: session,
        submitted: isSubmitted,
        stopping: false,
      };
    }

    // 2. Probe

    test.each([
      {
        version: "2.1.355",
      },
      {
        version: "2.1.358",
      },
    ])(
      "offer a logged-in program of version $version without hard limits",
      /** A probe creates no row and starts no session. */
      async function probeUsableProgram({ version }) {
        const prepared = await prepare({
          version,
        });

        const offer = await connect(prepared).probe();

        expectFacts(
          {
            offer,
            rows: await readRows(),
            starts: prepared.installation.starts(),
          },
          {
            offer: usableOffer,
            rows: [],
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test.each<UnusableProgram>([
      {
        program: "of version 2.1.354",
        behavior: {
          version: "2.1.354",
        },
      },
      {
        program: "of version 3.0.0",
        behavior: {
          version: "3.0.0",
        },
      },
      {
        program: "whose version has no number",
        behavior: {
          version: "unknown",
        },
      },
      {
        program: "without a login",
        behavior: {
          loggedIn: false,
        },
      },
    ])(
      "report a program $program as unavailable",
      /** The failure does not show the account. */
      async function probeUnusableProgram({ behavior }) {
        const client = connect(await prepare(behavior));

        const answer = await client.probe();

        expectFacts(
          {
            answer,
            leaks: client.failures.join().includes(accountMail),
          },
          {
            answer: "Unavailable",
            leaks: false,
          },
        );
      },
      caseTimeout,
    );

    test(
      "report a missing program as unavailable",
      /** Nothing can be sent without the program. */
      async function probeMissingProgram() {
        const prepared = await prepare();
        const client = connect(prepared, {
          executable: join(prepared.installation.stateDirectory, "absent"),
        });

        const answer = await client.probe();

        expectFacts(answer, "Unavailable");
      },
      caseTimeout,
    );

    test(
      "deny a probe without access",
      /** The refused probe starts nothing and does not show the account. */
      async function denyProbe() {
        const prepared = await prepare();
        const client = connect(prepared, {
          allow: denyAll,
        });

        const answer = await client.probe();

        expectFacts(
          {
            answer,
            starts: prepared.installation.starts(),
            rows: await readRows(),
            leaks: client.failures.join().includes(accountMail),
          },
          {
            answer: "Denied",
            starts: [],
            rows: [],
            leaks: false,
          },
        );
      },
      caseTimeout,
    );

    test(
      "save nothing of the account",
      /** A probe and a whole submission leave no mail address in any answer or row. */
      async function keepAccountOut() {
        const prepared = await prepare();
        const client = connect(prepared);

        const offer = await client.probe();
        const session = await submitted(client);
        const observed = await awaitSettled(client, session);
        const rows = await rowText();

        expectFacts(
          {
            leaks: [JSON.stringify([offer, observed]), rows].join().includes(accountMail),
            hasRow: rows.includes(session),
          },
          {
            leaks: false,
            hasRow: true,
          },
        );
      },
      caseTimeout,
    );

    test(
      "offer a submitted operation also with a missing program",
      /** Nothing more will be sent, so the offer needs no program. */
      async function probeSubmittedOperation() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await submitted(client);
        await awaitSettled(client, session);
        rmSync(prepared.installation.executable);

        const offer = await client.probe();

        expectFacts(offer, usableOffer);
      },
      caseTimeout,
    );

    // 3. Create and locate

    test(
      "create a session that only a row knows",
      /** A second client finds the same session, and nothing was started. */
      async function createSessionRow() {
        const prepared = await prepare();
        const client = connect(prepared);

        const before = await client.locate();
        const session = await client.create();
        const found = await connect(prepared).locate();

        expectFacts(
          {
            before,
            isUuid: /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/u.test(session),
            found,
            rows: await readRows(),
            starts: prepared.installation.starts(),
          },
          {
            before: undefined,
            isUuid: true,
            found: session,
            rows: [row(session, false)],
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test.each<OtherSetting>([
      {
        setting: "model",
        changes: {
          model: "sonnet",
        },
        directory: "work",
      },
      {
        setting: "tool list",
        changes: {
          tools: ["Read"],
        },
        directory: "work",
      },
      {
        setting: "directory",
        changes: {},
        directory: "state",
      },
    ])(
      "refuse to locate a session of another $setting",
      /** The row stays findable with its own settings. */
      async function refuseOtherSettings({ changes, directory }) {
        const prepared = await prepare();
        const session = await connect(prepared).create();
        const elsewhere = {
          ...prepared,
          place: {
            ...prepared.place,
            directory: join(dirname(prepared.place.directory), directory),
          },
        };

        const changed = await connect(elsewhere, changes).locate();
        const unchanged = await connect(prepared).locate();

        expectFacts(
          {
            changed,
            unchanged,
          },
          {
            changed: "UnknownOutcome",
            unchanged: session,
          },
        );
      },
      caseTimeout,
    );

    test(
      "refuse a second session of one operation",
      /** The first session stays. */
      async function refuseSecondCreate() {
        const client = connect(await prepare());
        const session = await client.create();

        const second = await client.create();
        const found = await client.locate();

        expectFacts(
          {
            second,
            found,
            rows: await readRows(),
          },
          {
            second: "UnknownOutcome",
            found: session,
            rows: [row(session, false)],
          },
        );
      },
      caseTimeout,
    );

    // 4. Submit

    /** Keep what a start received, without the values that only the system knows. */
    function received({ args, directory, prompt }: ClaudeStart) {
      return {
        args,
        directory,
        prompt,
      };
    }

    test(
      "start the session of the row once",
      /** The prompt arrives unchanged in the leased directory, and a repetition starts nothing. */
      async function submitOnce() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await client.create();
        const { executable, stateDirectory } = prepared.installation;
        const { directory } = prepared.place;

        const first = await client.submit(session, {
          inputs: [],
          enabled: ["observe"],
        });
        await awaitStarts(prepared.installation, 1);
        const second = await client.submit(session);

        expectFacts(
          {
            first,
            second,
            starts: prepared.installation.starts().map(received),
            rows: await readRows(),
          },
          {
            first: "done",
            second: "UnknownOutcome",
            starts: [
              {
                args: childArguments({
                  executable,
                  stateDirectory,
                  directory,
                  session,
                  model: "haiku",
                  tools: ["Read", "Write"],
                }),
                directory,
                prompt: payload,
              },
            ],
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "start nothing if the permit refuses",
      /** The operation stays unsubmitted. */
      async function refuseUnpermittedSubmission() {
        const prepared = await prepare();
        const client = connect(prepared, {}, Effect.succeed(false));
        const session = await client.create();

        const answer = await client.submit(session);

        expectFacts(
          {
            answer,
            // A start creates the event file before the program runs, so its absence is proof.
            hasEvents: existsSync(eventFile(prepared.installation, session)),
            starts: prepared.installation.starts(),
            rows: await readRows(),
          },
          {
            answer: "Denied",
            hasEvents: false,
            starts: [],
            rows: [row(session, false)],
          },
        );
      },
      caseTimeout,
    );

    const imageBytes = new TextEncoder().encode("image");

    test.each<UnsupportedRequest>([
      {
        request: "an input",
        changes: {
          inputs: [
            {
              digest: createHash("sha256").update(imageBytes).digest("hex"),
              type: "image/png",
              bytes: imageBytes,
            },
          ],
        },
      },
      {
        request: "a hard limit",
        changes: {
          hard: {
            calls: 4,
          },
        },
      },
      {
        request: "an undeclared capability",
        changes: {
          enabled: ["observe", "claude/usage-report"],
        },
      },
    ])(
      "refuse a submission with $request before the claim",
      /** The refusal does not spend the operation. */
      async function refuseUnsupportedSubmission({ changes }) {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await client.create();

        const answer = await client.submit(session, changes);

        expectFacts(
          {
            answer,
            hasEvents: existsSync(eventFile(prepared.installation, session)),
            starts: prepared.installation.starts(),
            rows: await readRows(),
          },
          {
            answer: "Denied",
            hasEvents: false,
            starts: [],
            rows: [row(session, false)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "refuse to submit to another session than the one of the row",
      /** Neither session is started. */
      async function refuseOtherSession() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await client.create();
        const otherSession = randomUUID();

        const answer = await client.submit(otherSession);

        expectFacts(
          {
            answer,
            hasEvents: existsSync(eventFile(prepared.installation, otherSession)),
            starts: prepared.installation.starts(),
            rows: await readRows(),
          },
          {
            answer: "UnknownOutcome",
            hasEvents: false,
            starts: [],
            rows: [row(session, false)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "refuse to submit without a row",
      /** A submission never creates the session. */
      async function refuseUnsavedSession() {
        const prepared = await prepare();
        const session = randomUUID();

        const answer = await connect(prepared).submit(session);

        expectFacts(
          {
            answer,
            hasEvents: existsSync(eventFile(prepared.installation, session)),
            starts: prepared.installation.starts(),
            rows: await readRows(),
          },
          {
            answer: "UnknownOutcome",
            hasEvents: false,
            starts: [],
            rows: [],
          },
        );
      },
      caseTimeout,
    );

    // 5. Observe, with 6. Reconcile in the same states

    test(
      "observe a held session as running and then as completed",
      /** The reference names the session and its result event, without the prompt or the answer. */
      async function observeCompletion() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await submitted(client);

        const running = await client.observe(session);
        const reconciledRunning = await client.reconcile(session);
        prepared.installation.release();
        const ended = await awaitSettled(client, session);
        const reconciledEnd = await client.reconcile(session);

        const completed = completedOf(prepared.installation, session);
        expectFacts(
          {
            running,
            reconciledRunning,
            ended,
            reconciledEnd,
          },
          {
            running: {
              state: "running",
            },
            reconciledRunning: {
              state: "running",
            },
            ended: completed,
            reconciledEnd: completed,
          },
        );
      },
      caseTimeout,
    );

    test.each<UnsuccessfulSession>([
      {
        session: "with a failed ending",
        behavior: {
          ending: "failed",
        },
        state: "failed",
      },
      {
        session: "with an extra tool",
        behavior: {
          extraTool: "Bash",
        },
        state: "failed",
      },
      {
        session: "without a result",
        behavior: {
          ending: "silent",
        },
        state: "unknown",
      },
    ])(
      "keep reporting a session $session as $state",
      /** A second read and a reconciliation agree, and nothing is sent again. */
      async function observeUnsuccessfulEnd({ behavior, state }) {
        const prepared = await prepare(behavior);
        const client = connect(prepared);
        const session = await submitted(client);
        await awaitStarts(prepared.installation, 1);

        const first = await awaitSettled(client, session);
        const second = await client.observe(session);
        const reconciled = await client.reconcile(session);

        const expected = {
          state,
        };
        expectFacts(
          {
            first,
            second,
            reconciled,
            starts: prepared.installation.starts().length,
          },
          {
            first: expected,
            second: expected,
            reconciled: expected,
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    test(
      "report a session with an extra tool as running while its process lives",
      /** A failed attempt releases the workspace, which the child could still change. */
      async function awaitExtraToolEnd() {
        const prepared = await prepare({
          holds: true,
          extraTool: "Bash",
        });
        const client = connect(prepared);
        const session = await submitted(client);
        await awaitFirstEvent(prepared.installation, session);

        const running = await client.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(client, session);

        expectFacts(
          {
            running,
            ended,
          },
          {
            running: {
              state: "running",
            },
            ended: {
              state: "failed",
            },
          },
        );
      },
      caseTimeout,
    );

    test(
      "refuse an event file above 32 MiB",
      /** A file of this size is no evidence, although it begins with a success. */
      async function refuseLargeEvents() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await submitted(client);
        const before = await awaitSettled(client, session);
        const completed = completedOf(prepared.installation, session);
        // The added bytes are a sparse, unfinished line, so only the size can refuse the file.
        truncateSync(eventFile(prepared.installation, session), 32 * 1024 * 1024 + 1);

        const after = await client.observe(session);

        expectFacts(
          {
            before,
            after,
          },
          {
            before: completed,
            after: "InvalidReport",
          },
        );
      },
      caseTimeout,
    );

    /** Interrupt a started process as somebody outside of Tessera would. */
    function interrupt({ pid }: ClaudeStart) {
      process.kill(pid, "SIGINT");
    }

    test(
      "report an interrupt without a cancellation as failed",
      /** Only a saved wish to stop makes an aborted session a cancelled one. */
      async function observeForeignInterrupt() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await submitted(client);
        await awaitFirstEvent(prepared.installation, session);
        const starts = await awaitStarts(prepared.installation, 1);

        starts.forEach(interrupt);
        const ended = await awaitSettled(client, session);

        expectFacts(ended, {
          state: "failed",
        });
      },
      caseTimeout,
    );

    // 6. Reconcile

    test(
      "reconcile an operation that was never submitted as absent",
      /** Without a row and with an unclaimed row nothing was sent. */
      async function reconcileUnsubmitted() {
        const client = connect(await prepare());

        const unsaved = await client.reconcile(randomUUID());
        const reserved = await client.reconcile(await client.create());

        const absent = {
          state: "absent",
        };
        expectFacts(
          {
            unsaved,
            reserved,
          },
          {
            unsaved: absent,
            reserved: absent,
          },
        );
      },
      caseTimeout,
    );

    test.each<StateRead>([
      {
        read: "observe",
      },
      {
        read: "reconcile",
      },
    ])(
      "say nothing of another session during $read",
      /** Another session is unknown, never absent. The session of the row stays running. */
      async function refuseOtherSessionRead({ read }) {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await submitted(client);

        const other = await client[read](randomUUID());
        const own = await client[read](session);

        expectFacts(
          {
            other,
            own,
          },
          {
            other: "UnknownOutcome",
            own: {
              state: "running",
            },
          },
        );
      },
      caseTimeout,
    );

    test(
      "spend the operation without a start if an earlier start left its event file",
      /** The child of the earlier start may exist, so neither submission starts another. */
      async function refuseEarlierStart() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await client.create();
        const events = eventFile(prepared.installation, session);
        writeFileSync(events, "", {
          flag: "wx",
          mode: 0o600,
        });

        const first = await client.submit(session);
        const second = await client.submit(session);

        expectFacts(
          {
            first,
            second,
            events: readFileSync(events, "utf8"),
            starts: prepared.installation.starts(),
            rows: await readRows(),
          },
          {
            first: "UnknownOutcome",
            second: "UnknownOutcome",
            events: "",
            starts: [],
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    // 7. Access

    test.each<StateRead>([
      {
        read: "observe",
      },
      {
        read: "reconcile",
      },
    ])(
      "show no state if access ends during $read",
      /** The same read with access shows the running session. */
      async function denyEndedAccess({ read }) {
        const prepared = await prepare({
          holds: true,
        });
        const permitted = connect(prepared);
        const session = await submitted(permitted);
        const revoked = connect(prepared, {
          allow: allowOnce(),
        });

        const denied = await revoked[read](session);
        const shown = await permitted[read](session);

        expectFacts(
          {
            denied,
            shown,
          },
          {
            denied: "Denied",
            shown: {
              state: "running",
            },
          },
        );
      },
      caseTimeout,
    );

    // 8. Two clients

    test(
      "show one session to a second client without starting it again",
      /** The second client sees the running session and its end. */
      async function shareSession() {
        const prepared = await prepare({
          holds: true,
        });
        const first = connect(prepared);
        const session = await submitted(first);
        await awaitStarts(prepared.installation, 1);
        const second = connect(prepared);

        const found = await second.locate();
        const running = await second.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(second, session);

        expectFacts(
          {
            found,
            running,
            ended,
            starts: prepared.installation.starts().length,
          },
          {
            found: session,
            running: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    // 9. Cancel

    /** Submit the usual prompt and wait until the child is at work and can take a signal. */
    async function atWork(prepared: Prepared, client: Client) {
      const session = await submitted(client);

      await awaitFirstEvent(prepared.installation, session);

      return session;
    }

    /** Describe the only row of a case after somebody asked to stop its submitted session. */
    function stoppingRow(session: string) {
      return {
        ...row(session, true),
        stopping: true,
      };
    }

    /** Put the saved row into a state that a case cannot reach through a client. */
    function forceRow(change: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>) {
      return database().runPromise(
        Effect.gen(
          /** Run the one statement of the case. */
          function* changeSavedRow() {
            const sql = yield* SqlClient.SqlClient;

            yield* change(sql);
          },
        ),
      );
    }

    /** Remove the identity, as a host leaves the row that dies right after the start. */
    function removeIdentity(sql: SqlClient.SqlClient) {
      return sql`update tessera_claude set pid=null,pid_started=null`;
    }

    /** Claim the submission, as a host leaves the row that dies before the start. */
    function claimOnly(sql: SqlClient.SqlClient) {
      return sql`update tessera_claude set submitted=true`;
    }

    /** Save the wish to stop, as a host leaves the row that dies before the signal. */
    function saveStop(sql: SqlClient.SqlClient) {
      return sql`update tessera_claude set stopping=true`;
    }

    /** Remove every row, so that the next round can reserve the same operation. */
    function removeRows(sql: SqlClient.SqlClient) {
      return sql`delete from tessera_claude`;
    }

    /** End a started child without giving it a chance to write a result. */
    function killChild({ pid }: ClaudeStart) {
      process.kill(pid, "SIGKILL");
    }

    test(
      "confirm a cancellation that the session obeys",
      /** Every later read, also of a second client, shows the cancelled session. */
      async function confirmCancellation() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);

        const answer = await client.cancel(session);
        const observed = await client.observe(session);
        const reconciled = await client.reconcile(session);
        const second = connect(prepared);
        const observedElsewhere = await second.observe(session);
        const reconciledElsewhere = await second.reconcile(session);

        const cancelled = {
          state: "cancelled",
        };
        expectFacts(
          {
            answer,
            observed,
            reconciled,
            observedElsewhere,
            reconciledElsewhere,
            rows: await readRows(),
            starts: prepared.installation.starts().length,
          },
          {
            answer: "confirmed",
            observed: cancelled,
            reconciled: cancelled,
            observedElsewhere: cancelled,
            reconciledElsewhere: cancelled,
            rows: [stoppingRow(session)],
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    test(
      "only request the cancellation of a session that ignores the interrupt",
      /** The session runs on, and its own result counts although a stop was asked for. */
      async function requestIgnoredCancellation() {
        const prepared = await prepare({
          holds: true,
          stops: false,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);

        const answer = await client.cancel(session);
        const afterRequest = await client.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(client, session);

        expectFacts(
          {
            answer,
            afterRequest,
            ended,
            rows: await readRows(),
          },
          {
            answer: "requested",
            afterRequest: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            rows: [stoppingRow(session)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "stop a session whose event file grew above 32 MiB without confirming it",
      /** The file is no evidence, but the stop is saved and the child is signalled. */
      async function cancelWithLargeEvents() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);
        const starts = await awaitStarts(prepared.installation, 1);
        // The added bytes are a sparse, unfinished line, so only the size can refuse the file.
        truncateSync(eventFile(prepared.installation, session), 33 * 1024 * 1024);

        /** Tell whether the child of a start still runs. */
        function isChildRunning({ pid }: ClaudeStart) {
          return isRunning(pid);
        }

        const observed = await client.observe(session);
        const aliveBefore = starts.map(isChildRunning);
        const answer = await client.cancel(session);

        /** Look for the end of the signalled child. */
        function seeChildGone() {
          expect(starts.map(isChildRunning)).toEqual([false]);
        }

        expectFacts(
          {
            observed,
            aliveBefore,
            answer,
            rows: await readRows(),
          },
          {
            observed: "InvalidReport",
            aliveBefore: [true],
            answer: "UnknownOutcome",
            rows: [stoppingRow(session)],
          },
        );
        await vi.waitFor(seeChildGone, patience);
      },
      caseTimeout,
    );

    test(
      "keep a completed session when asked to cancel it",
      /** An ended session gets no saved stop. */
      async function cancelCompletedSession() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await submitted(client);
        const before = await awaitSettled(client, session);
        const completed = completedOf(prepared.installation, session);

        const answer = await client.cancel(session);
        const after = await client.observe(session);

        expectFacts(
          {
            before,
            answer,
            after,
            rows: await readRows(),
          },
          {
            before: completed,
            answer: "requested",
            after: completed,
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "keep a session that somebody else interrupted as failed when asked to cancel it",
      /** A later cancellation does not claim the foreign interrupt. */
      async function cancelInterruptedSession() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);
        const starts = await awaitStarts(prepared.installation, 1);
        starts.forEach(interrupt);
        const before = await awaitSettled(client, session);

        const answer = await client.cancel(session);
        const after = await client.observe(session);

        const failed = {
          state: "failed",
        };
        expectFacts(
          {
            before,
            answer,
            after,
            rows: await readRows(),
          },
          {
            before: failed,
            answer: "requested",
            after: failed,
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "interrupt a session whose identity was never saved",
      /** The arguments of the session are enough to find its process. */
      async function cancelWithoutIdentity() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);
        await forceRow(removeIdentity);

        const answer = await client.cancel(session);
        const observed = await client.observe(session);

        expectFacts(
          {
            answer,
            observed,
            rows: await readRows(),
          },
          {
            answer: "confirmed",
            observed: {
              state: "cancelled",
            },
            rows: [stoppingRow(session)],
          },
        );
      },
      caseTimeout,
    );

    /** Start a harmless process that leads its own group and ends with the case. */
    function startBystander() {
      const bystander = spawn("sleep", ["60"], {
        detached: true,
        stdio: "ignore",
      });

      /** End the process, also after a failed case. */
      function endBystander() {
        bystander.kill("SIGKILL");
      }

      onTestFinished(endBystander);

      const { pid } = bystander;

      if (pid === undefined) {
        throw new Error("The bystander did not start");
      }

      return pid;
    }

    /** Read the start time of a process in the form that the adapter saves. */
    function startTimeOf(pid: number) {
      const printed = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          LC_ALL: "C",
          TZ: "UTC",
        },
      });

      return printed.trim().replaceAll(/ +/gu, " ");
    }

    /** Tell whether a process runs. An ended one that nobody has collected does not. */
    function isRunning(pid: number) {
      const list = execFileSync("ps", ["-Ao", "pid=,stat="], {
        encoding: "utf8",
      });

      /** Tell whether a line shows the running process. */
      function showsProcess(line: string) {
        const [listed, state = ""] = line.trim().split(/ +/u);

        return listed === String(pid) && !state.startsWith("Z");
      }

      return list.split("\n").some(showsProcess);
    }

    test(
      "signal no process that took over the ID of the child",
      /** The identified child is gone, so nothing works any more. */
      async function cancelReusedProcessId() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);
        const starts = await awaitStarts(prepared.installation, 1);
        starts.forEach(killChild);
        const lost = await awaitSettled(client, session);
        const pid = startBystander();
        const startedAt = startTimeOf(pid);

        /** Name the live bystander as the child of the session. */
        function nameBystander(sql: SqlClient.SqlClient) {
          return sql`update tessera_claude set pid=${pid},pid_started=${startedAt}`;
        }

        await forceRow(nameBystander);

        const answer = await client.cancel(session);
        const isSpared = isRunning(pid);
        const observed = await client.observe(session);

        expectFacts(
          {
            lost,
            answer,
            isSpared,
            observed,
            rows: await readRows(),
          },
          {
            lost: {
              state: "unknown",
            },
            answer: "confirmed",
            isSpared: true,
            observed: {
              state: "cancelled",
            },
            rows: [stoppingRow(session)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "deny a cancellation without access",
      /** No stop is saved and no signal is sent, so the session completes by itself. */
      async function denyCancellation() {
        const prepared = await prepare({
          holds: true,
        });
        const permitted = connect(prepared);
        const session = await atWork(prepared, permitted);
        const revoked = connect(prepared, {
          allow: denyAll,
        });

        const answer = await revoked.cancel(session);
        const running = await permitted.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(permitted, session);

        expectFacts(
          {
            answer,
            running,
            ended,
            rows: await readRows(),
          },
          {
            answer: "Denied",
            running: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "cancel nothing without a row",
      /** A cancellation never creates a session. */
      async function cancelUnsavedSession() {
        const prepared = await prepare();

        const answer = await connect(prepared).cancel(randomUUID());

        expectFacts(
          {
            answer,
            rows: await readRows(),
            starts: prepared.installation.starts(),
          },
          {
            answer: "UnknownOutcome",
            rows: [],
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test(
      "cancel nothing before a submission",
      /** The unclaimed row stays as it was. */
      async function cancelUnsubmittedSession() {
        const prepared = await prepare();
        const client = connect(prepared);
        const session = await client.create();

        const answer = await client.cancel(session);

        expectFacts(
          {
            answer,
            rows: await readRows(),
            starts: prepared.installation.starts(),
          },
          {
            answer: "UnknownOutcome",
            rows: [row(session, false)],
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test(
      "cancel nothing for another session than the one of the row",
      /** The session of the row lives on. */
      async function cancelOtherSession() {
        const prepared = await prepare({
          holds: true,
        });
        const client = connect(prepared);
        const session = await atWork(prepared, client);

        const answer = await client.cancel(randomUUID());
        const running = await client.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(client, session);

        expectFacts(
          {
            answer,
            running,
            ended,
            rows: await readRows(),
            starts: prepared.installation.starts().length,
          },
          {
            answer: "UnknownOutcome",
            running: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            rows: [row(session, true)],
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    // 10. Two hosts

    /** A prompt large enough that a second writer could cut it. */
    const longPayload = payload.repeat(20_000);

    /** Name the private files that one started session has. */
    function filesOf(session: string) {
      return [`${session}.err`, `${session}.in`, `${session}.out`];
    }

    /** Let two clients submit one new operation at once and keep what came of it. */
    async function raceRound(prepared: Prepared, round: number) {
      const first = connect(prepared);
      const second = connect(prepared);
      const session = await first.create();
      const request = {
        payload: longPayload,
      };

      const answers = await Promise.all([
        first.submit(session, request),
        second.submit(session, request),
      ]);

      // Each round has to add exactly one start to the ledger.
      const starts = await awaitStarts(prepared.installation, round);

      await awaitSettled(first, session);
      await forceRow(removeRows);

      return {
        session,
        answers: answers.toSorted(),
        isWhole: starts.at(-1)?.prompt === longPayload,
      };
    }

    test(
      "start once if two hosts submit at the same moment",
      /** Several rounds, because one could miss the race. Only the session files remain. */
      async function raceTwoHosts() {
        const prepared = await prepare();
        const rounds = [];

        for (let round = 1; round <= 5; round += 1) {
          rounds.push(await raceRound(prepared, round));
        }

        /** Describe a round in which one call won and the child read the whole prompt. */
        function wonOnce({ session }: Awaited<ReturnType<typeof raceRound>>) {
          return {
            session,
            answers: ["UnknownOutcome", "done"],
            isWhole: true,
          };
        }

        /** Name the files of the session of a round. */
        function roundFiles({ session }: Awaited<ReturnType<typeof raceRound>>) {
          return filesOf(session);
        }

        expectFacts(
          {
            rounds,
            files: readdirSync(prepared.installation.stateDirectory).toSorted(),
            starts: prepared.installation.starts().length,
          },
          {
            rounds: rounds.map(wonOnce),
            files: rounds.flatMap(roundFiles).toSorted(),
            starts: 5,
          },
        );
      },
      caseTimeout,
    );

    // 11. Crashes, each followed by a new client

    /** Read the prompt that a start received. */
    function promptOf({ prompt }: ClaudeStart) {
      return prompt;
    }

    test(
      "start once after a crash that left only the row",
      /** Nothing was claimed, so the submission is still free. */
      async function submitAfterRow() {
        const prepared = await prepare();
        const session = await connect(prepared).create();
        const later = connect(prepared);

        const answer = await later.submit(session);
        const starts = await awaitStarts(prepared.installation, 1);

        expectFacts(
          {
            answer,
            prompts: starts.map(promptOf),
            rows: await readRows(),
          },
          {
            answer: "done",
            prompts: [payload],
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "replace the prompt file of a crash before the claim",
      /** The old file starts nothing and does not reach the child. */
      async function submitAfterPromptFile() {
        const prepared = await prepare();
        const session = await connect(prepared).create();
        const promptFile = join(prepared.installation.stateDirectory, `${session}.in`);
        writeFileSync(promptFile, "prompt of the crashed host", {
          flag: "wx",
          mode: 0o600,
        });
        const later = connect(prepared);

        const answer = await later.submit(session);
        const starts = await awaitStarts(prepared.installation, 1);

        expectFacts(
          {
            answer,
            prompts: starts.map(promptOf),
            saved: readFileSync(promptFile, "utf8"),
            rows: await readRows(),
          },
          {
            answer: "done",
            prompts: [payload],
            saved: payload,
            rows: [row(session, true)],
          },
        );
      },
      caseTimeout,
    );

    test(
      "keep a claim without a start unknown and never start it",
      /** The start cannot be excluded, so nothing is sent again. */
      async function recoverClaimWithoutStart() {
        const prepared = await prepare();
        const session = await connect(prepared).create();
        await forceRow(claimOnly);
        const later = connect(prepared);

        const observed = await later.observe(session);
        const reconciled = await later.reconcile(session);
        const repeated = await later.submit(session);

        const unknown = {
          state: "unknown",
        };
        expectFacts(
          {
            observed,
            reconciled,
            repeated,
            hasEvents: existsSync(eventFile(prepared.installation, session)),
            starts: prepared.installation.starts(),
          },
          {
            observed: unknown,
            reconciled: unknown,
            repeated: "UnknownOutcome",
            hasEvents: false,
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test(
      "only request the cancellation of a claim without a start",
      /** No child was ever identified, so nothing confirms that none works. */
      async function cancelClaimWithoutStart() {
        const prepared = await prepare();
        const session = await connect(prepared).create();
        await forceRow(claimOnly);
        const later = connect(prepared);

        const answer = await later.cancel(session);
        const observed = await later.observe(session);

        expectFacts(
          {
            answer,
            observed,
            rows: await readRows(),
            starts: prepared.installation.starts(),
          },
          {
            answer: "requested",
            observed: {
              state: "unknown",
            },
            rows: [stoppingRow(session)],
            starts: [],
          },
        );
      },
      caseTimeout,
    );

    test(
      "find a started session whose identity was never saved",
      /** The new client sees it running and then completed, without another start. */
      async function recoverWithoutIdentity() {
        const prepared = await prepare({
          holds: true,
        });
        const session = await atWork(prepared, connect(prepared));
        await forceRow(removeIdentity);
        const later = connect(prepared);

        const running = await later.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(later, session);

        expectFacts(
          {
            running,
            ended,
            starts: prepared.installation.starts().length,
          },
          {
            running: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    /** Name what is left of a killed child and the state that follows. */
    type KilledChild = {
      /** Say whether a stop was saved, for the title of the case. */
      readonly stop: string;

      /** Tell whether a stop was saved before the child ended. */
      readonly isStopping: boolean;

      /** Name the state that the adapter has to report. */
      readonly state:
        /** Nothing shows how the session ended. */
        | "unknown"
        /** The identified child is gone and a stop was asked for. */
        | "cancelled";
    };

    test.each<KilledChild>([
      {
        stop: "without",
        isStopping: false,
        state: "unknown",
      },
      {
        stop: "with",
        isStopping: true,
        state: "cancelled",
      },
    ])(
      "report a killed child $stop a saved stop as $state",
      /** A new client reads the same state twice and sends nothing again. */
      async function recoverKilledChild({ isStopping, state }) {
        const prepared = await prepare({
          holds: true,
        });
        const session = await atWork(prepared, connect(prepared));
        const starts = await awaitStarts(prepared.installation, 1);

        if (isStopping) {
          await forceRow(saveStop);
        }

        starts.forEach(killChild);
        const later = connect(prepared);

        const observed = await awaitSettled(later, session);
        const reconciled = await later.reconcile(session);
        const repeated = await later.submit(session);

        const expected = {
          state,
        };
        expectFacts(
          {
            observed,
            reconciled,
            repeated,
            starts: prepared.installation.starts().length,
          },
          {
            observed: expected,
            reconciled: expected,
            repeated: "UnknownOutcome",
            starts: 1,
          },
        );
      },
      caseTimeout,
    );

    // 12. The host dies

    /** Submit the saved operation from a host in another process, which ends with the case. */
    async function startHost(input: WorkerInput) {
      const worker = join(import.meta.dirname, "claude-worker.ts");

      const host = spawn(process.execPath, [worker], {
        stdio: ["pipe", "pipe", "ignore"],
      });

      const exited = once(host, "exit");

      /** Kill the host, wait for its end and name the signal that ended it. */
      async function killHost() {
        host.kill("SIGKILL");

        await exited;

        return host.signalCode;
      }

      /** End the host also after a failed case. */
      async function endHost() {
        await killHost();
      }

      onTestFinished(endHost);

      let printed = "";

      /** Keep one part of what the host says. */
      function keep(part: string) {
        printed += part;
      }

      host.stdout.setEncoding("utf8").on("data", keep);

      host.stdin.end(JSON.stringify(input));

      /** Look for the report of the accepted submission. */
      function seeSubmission() {
        expect(printed).toBe("submitted\n");
      }

      await vi.waitFor(seeSubmission, patience);

      return killHost;
    }

    test(
      "keep a session working when its host is killed",
      /** A new client sees the same child running and then completed. */
      async function surviveHostDeath() {
        const prepared = await prepare({
          holds: true,
        });
        const session = await connect(prepared).create();
        const killHost = await startHost({
          url: Redacted.value(connection()),
          executable: prepared.installation.executable,
          stateDirectory: prepared.installation.stateDirectory,
          directory: prepared.place.directory,
          target,
          session,
          payload,
        });
        await awaitFirstEvent(prepared.installation, session);

        const signal = await killHost();
        const later = connect(prepared);
        const running = await later.observe(session);
        prepared.installation.release();
        const ended = await awaitSettled(later, session);

        expectFacts(
          {
            signal,
            running,
            ended,
            starts: prepared.installation.starts().length,
          },
          {
            signal: "SIGKILL",
            running: {
              state: "running",
            },
            ended: completedOf(prepared.installation, session),
            starts: 1,
          },
        );
      },
      caseTimeout,
    );
  },
);
