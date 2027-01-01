import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import {
  type ApprovedDelivery,
  type Change,
  type DeliveryWrite,
  type Installation,
  type Kept,
  type Receipt,
  type ReviewAnswer,
  type Steps,
  acceptRoute,
  inspectDelivery,
} from "./acceptance.ts";
import { isPlanDecision, requestKey, type SentCommand } from "./acceptance-clients.ts";
import {
  expectNothingDelivered,
  expectOperatorUnmoved,
  expectStopped,
  expectStoppedUnasked,
  expectTargetUnmoved,
  refuseDelivery,
  revocable,
} from "./acceptance-checks-fixture.ts";
import { deliverChange } from "./acceptance-delivery.ts";
import {
  type ClientRefused,
  type CommandLine,
  type OpenTerminal,
  type Site,
  childTerminal,
  layout,
  openAcceptance,
  orcaWindow,
} from "./acceptance-fixture.ts";
import {
  deliveryState,
  isDeliveryRecord,
  isStart,
  keptExecutions,
  kindOf,
  observeSteps,
  readEvidence,
  referencedDigest,
  reopen,
  reportOf,
  requireIntegrated,
  requireRejected,
  requireStart,
  reservedDelivery,
  ROUTE_TIMEOUT_MS,
  scenarioRunner,
  type Start,
  storedTexts,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { trackedCheck } from "./acceptance-site.ts";
import type { Run } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import { readGuided } from "./guided.ts";
import { initial, owner } from "./local-api-fixture.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { appendStage } from "./workflows/engineering-fixture.ts";
import { EngineeringPlan, type EngineeringSnapshot, StageArtifact } from "./workflows/artifacts.ts";
import { engineeringRoute } from "./workflows/engineering.ts";
import { deliveryPlan } from "./workspace/delivery-plan.ts";
import { integrate, type VerifiedWork } from "./workspace/delivery.ts";

/** List the stages that follow the guided run, in the order of the route. */
const stageNames = ["requirements", "development", "testing", "review"] as const;

/** Describe the artifact of one stage. */
type Stage<Tag extends StageArtifact["_tag"]> = Extract<
  StageArtifact,
  {
    /** Select the stage. */
    _tag: Tag;
  }
>;

/** Require one commit on the base that holds the change of the agent and nothing else. */
function expectOneCommit({ git, base }: Site, commit: string) {
  expect(git("rev-parse", layout.target)).toBe(commit);

  expect(git("rev-list", "--parents", "-n", "1", commit)).toBe(`${commit} ${base}`);

  expect(git("diff", "--name-only", base, commit)).toBe(layout.tracked);

  expect(git("show", `${commit}:${layout.tracked}`)).toBe("approved");
}

/**
 * Require an approval by the approver that names the issue record which `source` shows.
 * No public function tells who approved which record, so this reads the two tables.
 */
const expectSourceApproval = Effect.fn(function* (runId: string) {
  const sql = yield* SqlClient.SqlClient;

  const request = requestKey("approve", {
    runId,
  });

  const approvals = yield* sql`select actor_id, source_digest from tessera_client_commands
    where run_id=${runId} and request_id=${request}`;

  const [shown] = yield* sql<{ source_digest: string }>`select source_digest
    from tessera_run_sources where run_id=${runId}`;

  expect(approvals).toEqual([
    {
      actor_id: initial.approverId,
      source_digest: shown?.source_digest,
    },
  ]);
});

/** Name the client that starts a run, the one that decides on its plan and what both read. */
type Division = {
  /** Name the client of the operator, which starts from the issue. */
  readonly starting: SentCommand["client"];

  /** Name the client of the approver, which approves the plan. */
  readonly deciding: SentCommand["client"];

  /** Count the references of the outcome, which both clients have to read. */
  readonly references: number;
};

/** List who sent one command, each client and account once, in the order of their first use. */
function sendersOf(sent: readonly SentCommand[], name: string) {
  /** Recognize the command by its name. */
  function isNamed({ command }: SentCommand) {
    return command === name;
  }

  /** Write the client and the account as one line. */
  function senderOf({ client, actorId }: SentCommand) {
    return `${client} of ${actorId}`;
  }

  return [...new Set(sent.filter(isNamed).map(senderOf))];
}

/** Recognize the reading of stored evidence. */
function isEvidenceRead({ command }: SentCommand) {
  return command === "evidence";
}

/** Require which client started from the issue, which approved the plan and that both read all. */
function expectDivision(
  sent: readonly SentCommand[],
  { starting, deciding, references }: Division,
) {
  const operator = `${starting} of ${owner.actorId}`;

  const approver = `${deciding} of ${initial.approverId}`;

  expect(sendersOf(sent, "start")).toEqual([operator]);

  expect(sendersOf(sent, "approve")).toEqual([approver]);

  expect(sendersOf(sent, "evidence")).toEqual([operator, approver]);

  expect(sent.filter(isEvidenceRead)).toHaveLength(2 * references);
}

/** Require that the route read each reference of its outcome once, in their order. */
function expectEachReadOnce(read: readonly Reference[], references: readonly Reference[]) {
  expect(read).toEqual(references);
}

/** Open a terminal and keep the name of every command that its command line runs. */
function countedTerminal(openTerminal: OpenTerminal) {
  const ran: string[] = [];

  /** Put the count in front of a command line. */
  function counting(call: CommandLine) {
    /** Keep the first argument, which names the command, then run all of them. */
    const counted: CommandLine = (server, args) => {
      ran.push(args[0] ?? "");

      return call(server, args);
    };

    return counted;
  }

  /** Open the given terminal and count what runs in it. */
  const opened: OpenTerminal = (directory) => Effect.map(openTerminal(directory), counting);

  return {
    ran,
    openTerminal: opened,
  };
}

/** Recognize a command that the command line sent. */
function isFromTerminal({ client }: SentCommand) {
  return client === "terminal";
}

/** Name a command as the command line runs it. */
function commandLineName({ command }: SentCommand) {
  return isPlanDecision(command) ? "decide" : command;
}

/** Name the commands that the command line sent, as it runs them. */
function commandLineNamesOf(sent: readonly SentCommand[]) {
  return sent.filter(isFromTerminal).map(commandLineName);
}

/**
 * Require that every command of the command line ran in the terminal that the installation was
 * opened with.
 */
function expectTerminalUsed(sent: readonly SentCommand[], ran: readonly string[]) {
  expect(ran.toSorted()).toEqual(commandLineNamesOf(sent).toSorted());
}

/** Recognize the stored text of an engineering plan. */
const decodePlanText = S.decodeUnknownOption(S.fromJsonString(EngineeringPlan));

/** Read the engineering plan from its stored text. */
const decodePlan = S.decodeUnknownSync(S.fromJsonString(EngineeringPlan));

/** Recognize the stored text of a stage artifact. */
const decodeStageText = S.decodeUnknownOption(S.fromJsonString(StageArtifact));

/** Recognize a text that decodes as the engineering plan. */
function isPlanText(text: string) {
  return decodePlanText(text)._tag === "Some";
}

/** Keep the texts that decode as the engineering plan. */
function plansIn(texts: readonly string[]) {
  return texts.filter(isPlanText);
}

/** Decode one text, which adds nothing if it is no stage artifact. */
function artifactIn(text: string) {
  const decoded = decodeStageText(text);

  return decoded._tag === "Some" ? [decoded.value] : [];
}

/** Decode the texts that are stage artifacts, in their order. */
function artifactsIn(texts: readonly string[]) {
  return texts.flatMap(artifactIn);
}

/** Name the stage of an artifact. */
function tagOf({ _tag }: StageArtifact) {
  return _tag;
}

/** Require that the guided plan quotes the digest of the one stored engineering plan. */
function expectFrozenPlan({ plan }: Start, texts: readonly string[]) {
  const plans = plansIn(texts);

  expect(plans).toHaveLength(1);

  expect(plan).toContain(sha256(plans[0] ?? ""));
}

/** Compute from Git alone the change that the reviewer has to receive. */
function changeFromGit({ git, base }: Site, commit: string): Change {
  // Git ends every line of a diff, so exactly one line break follows the last one.
  const diff = `${git("diff", "--binary", "--full-index", base, commit).trimEnd()}\n`;

  // The names are already in sorted order, which is the order that the digest covers.
  const digest = sha256(
    JSON.stringify({
      base,
      commit,
      diff,
    }),
  );

  return {
    base,
    commit,
    digest,
    diff,
  };
}

/** Name what a delivered route left about its commit. */
type Delivered = {
  /** List the references of the outcome. */
  readonly references: readonly Reference[];

  /** List their texts, in the same order. */
  readonly texts: readonly string[];

  /** Supply the run as the journal has it. */
  readonly run: Run;

  /** Supply the change as Git tells it. */
  readonly change: Change;
};

/** Take the digest of each reference, in their order. */
function digestsOf(references: readonly Reference[]) {
  return references.map(referencedDigest);
}

/**
 * Require that the references hold the report of the guided run and the inputs of the candidate, and
 * that the inputs name the command, the environment and the checks of the run.
 */
function expectBoundEvidence({ base }: Site, { references, texts, run, change }: Delivered) {
  const digests = digestsOf(references);

  expect(digests).toContain(reportOf(run));

  const { candidate } = artifactOf(artifactsIn(texts), "development");

  expect(digests).toContain(candidate.inputs);

  const { checks } = decodePlan(plansIn(texts)[0]);

  expect(checks).toMatchObject([
    {
      id: trackedCheck.criterion,
      tool: trackedCheck.tool,
      command: [...trackedCheck.command],
    },
  ]);

  expect(JSON.parse(texts[digests.indexOf(candidate.inputs)] ?? "")).toEqual({
    base,
    commit: change.commit,
    diff: change.digest,
    checkpoint: expect.any(String),
    checks,
    environment: {
      node: process.version,
    },
  });
}

/** Require that the stored review names the digest of the change that the reviewer judged. */
function expectJudgedChange(texts: readonly string[], { digest }: Change) {
  expect(artifactOf(artifactsIn(texts), "review").findings).toContainEqual({
    description: "The reviewer judged the change with this SHA-256 digest.",
    evidence: digest,
    blocking: false,
  });
}

/** Receive the ID and the definition of one stored execution. */
type ExecutionRow = {
  /** Receive the ID of the execution. */
  readonly execution_id: string;

  /** Receive its definition as JSON text. */
  readonly definition: string;
};

/** Take the ID of a stored execution. */
function executionOf({ execution_id }: Pick<ExecutionRow, "execution_id">) {
  return execution_id;
}

/** Name the stages whose storing tool the definition of an execution holds. */
function stagesNamedBy({ definition }: ExecutionRow) {
  /** Recognize the tool of this stage. */
  function isStored(name: (typeof stageNames)[number]) {
    return definition.includes(`"acceptance-${name}"`);
  }

  return stageNames.filter(isStored);
}

/** Expect one execution to store the artifact of this stage alone. */
function onlyStage(name: (typeof stageNames)[number]) {
  return [name];
}

/**
 * Require an own execution in the run of the start for each stage, in the order of the route, and
 * that the host kept exactly these. No public function lists the executions of a run, so this reads
 * their tables.
 */
const expectStageExecutions = Effect.fn(function* (start: Start, kept: readonly Kept[]) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<ExecutionRow>`
    select h.execution_id, h.definition from tessera_harness h where h.run_id=${start.runId}
    order by (select min(j.sequence) from tessera_journal j where j.project_id=h.project_id
      and j.run_id=h.run_id and j.execution_id=h.execution_id)`;

  // The tool that stores the artifact tells which stage an execution ran.
  expect(rows.map(stagesNamedBy)).toEqual(stageNames.map(onlyStage));

  expect(rows.map(executionOf)).not.toContain(start.executionId);

  expect(keptExecutions(kept)).toEqual(rows.map(executionOf));
});

/** Read every file that the delivery keeps, with its name. */
function deliveryRecords(site: Site) {
  const state = deliveryState(site);

  /** Recognize a file of a delivery, not a directory. */
  function isRecordFile(name: string) {
    return isDeliveryRecord(name) && statSync(join(state, name)).isFile();
  }

  /** Pair a record with its content. */
  function withContent(name: string) {
    return [name, readFileSync(join(state, name), "utf8")];
  }

  const names = readdirSync(state, {
    recursive: true,
    encoding: "utf8",
  });

  return names.filter(isRecordFile).toSorted().map(withContent);
}

/** Keep what the cancel of a delivered run met. */
type Cancelled = {
  /** Supply the refusal of the command line. */
  readonly refusal: ClientRefused;

  /** Supply the records of the delivery before the cancel. */
  readonly records: ReturnType<typeof deliveryRecords>;

  /** Name the delivered commit. */
  readonly commit: string;
};

/**
 * Require that the server refused the cancel and that the delivery is as it was. The pause case shows
 * that the server accepts a control of this command line before the end.
 */
function expectCancelRefused(site: Site, { refusal, records, commit }: Cancelled) {
  expect(records).not.toEqual([]);

  // The cursor is fresh, so this conflict means that the phase of the run allows no cancel.
  expect(refusal.reply).toMatchObject({
    error: "version",
  });

  expect(site.git("rev-parse", layout.target)).toBe(commit);

  expect(deliveryRecords(site)).toEqual(records);
}

/** Keep which items the host had when a client was asked to start the run. */
function watchingStart({ steps, kept }: World) {
  let before: readonly Kept[] = [];

  const watched: Steps = {
    ...steps,

    /** Read the kept items at the start, then let the client take the step. */
    client: (step) => {
      if (isStart(step)) {
        before = kept();
      }

      return steps.client(step);
    },
  };

  return {
    steps: watched,

    /** List what the host had kept at the start. */
    keptBeforeStart: () => before,
  };
}

/** Take the approved delivery that the route handed over before its dispatch. */
function keptDelivery(items: readonly Kept[]): ApprovedDelivery {
  for (const item of items) {
    if (item._tag === "Delivery") {
      return item.delivery;
    }
  }

  throw Error("The route kept no delivery");
}

/** Expect one kept harness for a stage. */
function harnessOfStage(_name: (typeof stageNames)[number]) {
  return "Harness";
}

/**
 * Require the run before its start, then the checkout, one harness for each stage and the delivery
 * with the terms that the approver answered.
 */
function expectKeptRoute(
  {
    projectId,
    kept,
    keptBeforeStart,
    observed,
  }: Pick<CommandLineRoute, "projectId" | "kept" | "keptBeforeStart" | "observed">,
  { runId, executionId }: Start,
) {
  const run = {
    _tag: "Run",
    key: {
      projectId,
      runId,
      executionId,
    },
  };

  expect(keptBeforeStart).toEqual([run]);

  expect(kept[0]).toEqual(run);

  expect(kept.map(kindOf)).toEqual([
    "Run",
    "Checkout",
    ...stageNames.map(harnessOfStage),
    "Delivery",
  ]);

  expect([keptDelivery(kept).scope]).toEqual(observed.asked);
}

/** Name everything that the delivery from the command line start left. */
type CommandLineRoute = {
  /** Supply the project. */
  readonly site: Site;

  /** Name the project of the installation. */
  readonly projectId: string;

  /** Supply what the route asked of clients, reviewer and approver. */
  readonly observed: ReturnType<typeof observeSteps>;

  /** List what the host had kept at the start of the run. */
  readonly keptBeforeStart: readonly Kept[];

  /** List what the host had kept at the end of the route. */
  readonly kept: readonly Kept[];

  /** List the commands of both clients up to the end of the route. */
  readonly sent: readonly SentCommand[];

  /** List the commands that ran in the terminal up to the end of the route. */
  readonly ran: readonly string[];

  /** Supply what the cancel after the end met. */
  readonly cancelled: Cancelled;

  /** Supply the references, their texts, the run and the change of the delivered commit. */
  readonly delivered: Delivered;
};

/** Require every record of the delivery from the command line start. */
const expectCommandLineRoute = Effect.fn(function* (route: CommandLineRoute) {
  const { site, observed, kept, sent, cancelled, delivered } = route;
  const { texts, change, references } = delivered;

  const start = requireStart(observed.taken);

  // The cases that require no reservation rest on this name and place of the record.
  expect(reservedDelivery(site)).toBe(true);

  expectOneCommit(site, change.commit);

  expectEachReadOnce(observed.read, references);

  expectOperatorUnmoved(site);

  expectCancelRefused(site, cancelled);

  expect(observed.asked).toMatchObject([
    {
      target: layout.target,
      candidate: change.commit,
    },
  ]);

  // An empty or another diff would give the reviewer something else than the commit.
  expect(observed.reviewed).toEqual([change]);

  expectDivision(sent, {
    starting: "terminal",
    deciding: "plugin",
    references: references.length,
  });

  expectTerminalUsed(sent, route.ran);

  expectKeptRoute(route, start);

  yield* expectSourceApproval(start.runId);

  yield* expectStageExecutions(start, kept);

  expect(artifactsIn(texts).map(tagOf)).toEqual(stageNames);

  expectJudgedChange(texts, change);

  expectFrozenPlan(start, texts);

  expectBoundEvidence(site, delivered);
});

/** Cancel the delivered run, and keep what the delivery had recorded before. */
const cancelAfterEnd = Effect.fn(function* (
  { site, control }: World,
  start: Start,
  commit: string,
) {
  const records = deliveryRecords(site);

  const refusal = yield* Effect.flip(control("cancel", start));

  return {
    refusal,
    records,
    commit,
  };
});

/** Read the references and the run through a new connection, whose database client it returns too. */
const readAfterReconnect = Effect.fn(function* (
  fixture: DatabaseFixture,
  { site }: World,
  { runId, executionId }: Start,
  references: readonly Reference[],
) {
  const again = yield* reopen(site, "terminal", fixture);

  /** Read one reference through the clients of the new connection. */
  function readAgain(reference: Reference) {
    return readEvidence(again.steps, reference);
  }

  const texts = yield* Effect.forEach(references, readAgain);

  // The reconnect closed the first database client.
  const run = yield* readGuided(again.installation.guided, {
    projectId: again.installation.accounts.projectId,
    runId,
    executionId,
  }).pipe(Effect.provideService(SqlClient.SqlClient, again.sql));

  return {
    texts,
    run,
    sql: again.sql,
  };
});

/** Deliver from the command line start and check every record that the delivery leaves. */
const deliverFromCommandLine = Effect.fn(function* (fixture: DatabaseFixture) {
  const terminal = countedTerminal(childTerminal);

  const world = yield* openAcceptance("terminal", terminal.openTerminal);

  const watched = watchingStart(world);

  const observed = observeSteps(watched.steps);

  const outcome = requireIntegrated(yield* acceptRoute(world.installation, observed.steps));

  const { revision } = outcome.receipt;

  const kept = world.kept();

  // The cancel below sends a command of its own, which the division does not cover.
  const sent = [...world.sentCommands()];

  const ran = [...terminal.ran];

  const start = requireStart(observed.taken);

  const cancelled = yield* cancelAfterEnd(world, start, revision);

  const { texts, run, sql } = yield* readAfterReconnect(fixture, world, start, outcome.references);

  yield* expectCommandLineRoute({
    site: world.site,
    projectId: world.installation.accounts.projectId,
    observed,
    keptBeforeStart: watched.keptBeforeStart(),
    kept,
    sent,
    ran,
    cancelled,
    delivered: {
      references: outcome.references,
      texts,
      run,
      change: changeFromGit(world.site, revision),
    },
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
});

/** Require the delivered commit and the division of the clients after a start through the plugin. */
const expectPluginRoute = Effect.fn(function* (
  { site, sentCommands }: World,
  { taken, read }: ReturnType<typeof observeSteps>,
  { receipt, references }: ReturnType<typeof requireIntegrated>,
  ran: readonly string[],
) {
  expectOneCommit(site, receipt.revision);

  expectEachReadOnce(read, references);

  expectOperatorUnmoved(site);

  expectDivision(sentCommands(), {
    starting: "plugin",
    deciding: "terminal",
    references: references.length,
  });

  expectTerminalUsed(sentCommands(), ran);

  yield* expectSourceApproval(requireStart(taken).runId);
});

/** Start through the plugin, approve on the command line and check the delivered change. */
const deliverFromPlugin = Effect.fn(function* (openTerminal: OpenTerminal) {
  const terminal = countedTerminal(openTerminal);

  const world = yield* openAcceptance("plugin", terminal.openTerminal);

  const observed = observeSteps(world.steps);

  const outcome = requireIntegrated(yield* acceptRoute(world.installation, observed.steps));

  yield* expectPluginRoute(world, observed, outcome, terminal.ran);
});

/** Refuse the shown change. */
function rejectChange({ digest }: Change): ReviewAnswer {
  return {
    digest,
    decision: "reject",
    findings: [],
  };
}

/** Approve a change that was not shown. */
function approveAnotherChange(): ReviewAnswer {
  return {
    digest: "0".repeat(64),
    decision: "approve",
    findings: [],
  };
}

/** Find the stored artifact of one stage. */
function artifactOf<Tag extends StageArtifact["_tag"]>(artifacts: StageArtifact[], tag: Tag) {
  /** Recognize the artifact of this stage. */
  function isOfStage(artifact: StageArtifact): artifact is Stage<Tag> {
    return artifact._tag === tag;
  }

  const found = artifacts.find(isOfStage);
  if (!found) {
    throw Error(`No stored ${tag} artifact`);
  }

  return found;
}

/** Record one stored artifact as the answer to the stage that the route requests next. */
function appendNext(snapshot: EngineeringSnapshot, artifact: StageArtifact) {
  const request = engineeringRoute(snapshot);
  if (request.status !== "ready") {
    throw Error("The stored artifacts do not follow the engineering route");
  }

  return appendStage(snapshot, request, artifact);
}

/** Answer the stages of the route with the stored artifacts, in their order. */
function replayStages(artifacts: readonly StageArtifact[], empty: EngineeringSnapshot) {
  return artifacts.reduce<EngineeringSnapshot>(appendNext, empty);
}

/** Take the report of one record, which not every record has. */
function reportIn({ report }: Stage<"testing">["records"][number]) {
  return report ? [report] : [];
}

/** Name the check reports that the testing artifact rests on. */
function reportPathsOf({ records }: Stage<"testing">) {
  return records.flatMap(reportIn);
}

/** Rebuild the delivery input of the run, with the given verdict of its reviewer. */
function deliveryInput(
  { git, base }: Site,
  texts: readonly string[],
  decision: ReviewAnswer["decision"],
) {
  const artifacts = artifactsIn(texts);

  const development = artifactOf(artifacts, "development");

  const testing = artifactOf(artifacts, "testing");

  const review = {
    ...artifactOf(artifacts, "review"),
    decision,
  };

  const empty: EngineeringSnapshot = {
    plan: decodePlan(plansIn(texts)[0]),
    history: [],
    current: null,
    verified: reportPathsOf(testing),
  };

  const stages = [artifactOf(artifacts, "requirements"), development, testing, review];

  const engineering = replayStages(stages, empty);

  const specification = {
    path: layout.specification,
    before: git("rev-parse", `${base}:${layout.specification}`),
    after: git("rev-parse", `${development.candidate.revision}:${layout.specification}`),
  };

  return {
    approvalId: "APPROVAL-direct",
    target: layout.target,
    source: layout.source,
    specification,
    engineering,
  };
}

/** Fail the case if the delivery asks for any authority. */
function refuseAuthorization() {
  return Effect.die(Error("Planning must refuse before any authorization"));
}

/** Keep what a refused change left. */
type RefusedChange = {
  /** Supply the stored review. */
  readonly answer: string;

  /** List what the approver was asked. */
  readonly asked: ReturnType<typeof observeSteps>["asked"];

  /** Supply how `integrate` answered the rejected run. */
  readonly refusal: unknown;
};

/** Require a stored refusal, no question to the approver and inputs that cannot be integrated. */
function expectRefusedChange(site: Site, { answer, asked, refusal }: RefusedChange) {
  expect(artifactsIn([answer])).toMatchObject([
    {
      _tag: "review",
      decision: "reject",
    },
  ]);

  expect(asked).toEqual([]);

  expect(refusal).toMatchObject({
    _tag: "InvalidDelivery",
  });

  expectTargetUnmoved(site);
}

/** Let the reviewer refuse the change and follow what remains. */
const rejectedReview = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.answerReview(rejectChange);

  const outcome = requireRejected(yield* acceptRoute(world.installation, observed.steps));

  const answer = yield* readEvidence(world.steps, outcome.reference);

  const texts = yield* storedTexts();

  const { project } = world.installation;

  const approved = deliveryInput(world.site, texts, "approve");

  /** Plan the approved variant of the input. */
  function planApproved() {
    return deliveryPlan(project, approved);
  }

  // Without this a malformed input would explain the refusal.
  expect(planApproved).not.toThrow();

  // Planning refuses first, so neither the authority nor the checked work is ever used.
  const unread = {} as VerifiedWork;

  const refused = deliveryInput(world.site, texts, "reject");

  const refusal = yield* Effect.flip(integrate(project, refused, refuseAuthorization, unread));

  expectRefusedChange(world.site, {
    answer,
    asked: observed.asked,
    refusal,
  });
});

/** Let the reviewer answer for a change that the route did not show. */
const reviewOfAnotherChange = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(world.steps);

  world.answerReview(approveAnotherChange);

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectStoppedUnasked(world, observed, stopped, {
    at: "review",
    reason: "ReviewedOther",
  });
});

/** Require that the approver was asked once and that the refusal reserved no delivery. */
function expectRefusedApproval(
  { site }: World,
  { asked }: ReturnType<typeof observeSteps>,
  stopped: unknown,
) {
  expect(asked).toHaveLength(1);

  expectStopped(stopped, "approval", "NotAccepted");

  expectNothingDelivered(site);
}

/** Let the approver refuse the write. */
const refusedApproval = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const observed = observeSteps(refuseDelivery(world.steps));

  const stopped = yield* Effect.flip(acceptRoute(world.installation, observed.steps));

  expectRefusedApproval(world, observed, stopped);
});

/** Withdraw the right to write as soon as the delivery has reserved its operation. */
function revokingAfterReservation(world: World): Installation {
  const { installation, revoke } = revocable(world);

  return {
    ...installation,

    /** Answer like the host, without the right to write once a dispatch is prepared. */
    facts(write: DeliveryWrite) {
      // The reservation follows the inspection, so only the authority of the dispatch changes.
      if (reservedDelivery(world.site)) {
        revoke();
      }

      return installation.facts(write);
    },
  };
}

/** Require that the dispatch, and not the inspection, was denied. */
function expectDeniedDispatch({ site }: World, denied: unknown) {
  expect(denied).toMatchObject({
    _tag: "DeliveryDenied",
  });

  // The reservation shows that the denial came from the dispatch and not from the inspection.
  expect(reservedDelivery(site)).toBe(true);

  expectTargetUnmoved(site);
}

/**
 * Withdraw the right to write once the delivery is inspected.
 * `workspace/delivery.test.ts` shows the replay after the access returns.
 */
const revokedBeforeDispatch = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const installation = revokingAfterReservation(world);

  const denied = yield* Effect.flip(acceptRoute(installation, world.steps));

  expectDeniedDispatch(world, denied);
});

/** Keep what the questions about one delivered change answered. */
type Inspections = {
  /** Supply the delivery as the host kept it. */
  readonly delivery: ApprovedDelivery;

  /** Supply the receipt that the route returned. */
  readonly receipt: Receipt;

  /** Supply what `inspectDelivery` told with the right to write. */
  readonly told: Receipt;

  /** Supply how `inspectDelivery` ended without the right to write. */
  readonly unknown: unknown;

  /** Supply how `deliverChange` ended without the right to write. */
  readonly denied: unknown;

  /** Supply how `inspectDelivery` ended after the right had returned. */
  readonly later: unknown;
};

/**
 * Require that the inspection tells the end with the right and cannot tell it without, although the
 * target has moved. The ledger revokes the approval at the first denied question, so the end stays
 * unknown after the right has returned. No question dispatches anything again.
 */
function expectUnknownEnd(
  { site }: World,
  { delivery, receipt, told, unknown, denied, later }: Inspections,
) {
  const unknownEnd = {
    _tag: "RouteStopped",
    at: "delivery",
    reason: "Uncertain",
    delivery,
    cause: {
      _tag: "DeliveryDenied",
    },
  };

  expect(told.revision).toBe(receipt.revision);

  expect(unknown).toMatchObject(unknownEnd);

  expect(later).toMatchObject(unknownEnd);

  expect(denied).toMatchObject({
    _tag: "DeliveryDenied",
  });

  expectOneCommit(site, receipt.revision);
}

/** Ask for the end of a delivered change with the right to write, without it and after its return. */
const inspectedWithoutRight = Effect.fn(function* () {
  const world = yield* openAcceptance("terminal");

  const { receipt } = requireIntegrated(yield* acceptRoute(world.installation, world.steps));

  const delivery = keptDelivery(world.kept());

  const told = yield* inspectDelivery(world.installation, delivery);

  const { installation, revoke } = revocable(world);

  revoke();

  const unknown = yield* Effect.flip(inspectDelivery(installation, delivery));

  const denied = yield* Effect.flip(deliverChange(installation, delivery));

  const later = yield* Effect.flip(inspectDelivery(world.installation, delivery));

  expectUnknownEnd(world, {
    delivery,
    receipt,
    told,
    unknown,
    denied,
    later,
  });
});

postgresSuite("Final route acceptance", (fixture) => {
  const run = scenarioRunner(fixture);

  test(
    "the route delivers one commit when the plugin approves a run started from the command line",
    ({ signal }) => run(deliverFromCommandLine(fixture), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "the route delivers one commit when the command line approves a run started through the plugin",
    ({ signal }) => run(deliverFromPlugin(childTerminal), signal),
    ROUTE_TIMEOUT_MS,
  );

  test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
    "the route delivers one commit when an Orca terminal approves the plugin's run",
    ({ signal }) => run(deliverFromPlugin(orcaWindow), signal),
    ROUTE_TIMEOUT_MS,
  );

  // The delivery from the command line start is the allowed path of every refusal below.
  test(
    "a rejected review leaves the target unmoved and its inputs cannot be integrated",
    ({ signal }) => run(rejectedReview(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a review of another change stops the route before delivery",
    ({ signal }) => run(reviewOfAnotherChange(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "a refused delivery approval leaves the target branch unmoved",
    ({ signal }) => run(refusedApproval(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "access revoked after inspection denies the dispatch",
    ({ signal }) => run(revokedBeforeDispatch(), signal),
    ROUTE_TIMEOUT_MS,
  );

  test(
    "an inspection without the right to write cannot tell the end of a delivery",
    ({ signal }) => run(inspectedWithoutRight(), signal),
    ROUTE_TIMEOUT_MS,
  );
});
