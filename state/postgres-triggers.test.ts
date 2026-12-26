import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { decodeReviewReceipt, type ReviewReceipt } from "../core/review-request.ts";
import type {
  IssueRule,
  TriggerDecision,
  TriggerDeferred,
  TriggerIgnored,
  WorkflowFacts,
} from "../core/trigger.ts";
import { sha256 } from "../digest.ts";
import type { StoreStep } from "./host-receipts.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { recordReview } from "./postgres-review-requests.ts";
import {
  claimStart,
  linkedChanges,
  linkedRuns,
  nextRead,
  readDecisions,
  readEvidence,
  recordDecision,
  recordEvidence,
  runExecutions,
  settleClaim,
  type Claim,
  type NewClaim,
  type NewDecision,
  type ObjectKey,
  type StartCommand,
} from "./postgres-triggers.ts";
import { holdRestore } from "./restore-hold.ts";

const apiRoot = "https://git.example.test/api/v3";

const otherApiRoot = "https://other.example.test/api/v3";

const repositoryId = "100";

const ruleDigest = sha256("rule-1");

const otherDigest = sha256("rule-2");

const head = "a".repeat(40);

const newerHead = "b".repeat(40);

// Synthetic text that stands for the content of a host.
const marker = "SECRET-trigger-text";

const firstKey: ObjectKey = {
  projectId: "PROJECT-a",
  ruleId: "issue-start",
  apiRoot,
  repositoryId,
  object: "issue/7",
};

const changeKey: ObjectKey = {
  ...firstKey,
  ruleId: "ci-refresh",
  object: "change/7",
};

const evidenceKey = {
  ...changeKey,
  runId: "RUN-a",
};

// Limits that no case reaches by accident.
const wideLimits: IssueRule["limits"] = {
  active: 10,
  starts: 20,
  windowSeconds: 3600,
  attempts: 3,
};

/** Receive the evidence that a refresh saves. */
type Evidence = Extract<
  TriggerDecision,
  {
    /** Only a refresh supplies evidence. */
    readonly _tag: "refresh";
  }
>["evidence"];

const workflowRun: WorkflowFacts = {
  workflow: ".github/workflows/ci.yml",
  runId: "5001",
  sha: head,
  attempt: 1,
  progress: "completed",
  conclusion: "success",
};

const firstEvidence: Evidence = {
  head,
  state: "open",
  runs: [workflowRun],
};

const newerEvidence: Evidence = {
  head: newerHead,
  state: "open",
  runs: [],
};

const atLimit = {
  _tag: "limit",
};

const exhausted = {
  _tag: "attempts",
};

/** Name the key of one issue of the first rule, with some parts replaced. */
function keyFor(number: number, changes: Partial<ObjectKey> = {}): ObjectKey {
  return {
    ...firstKey,
    object: `issue/${number}`,
    ...changes,
  };
}

/** Build the flat fields of one start command. */
function commandFor(suffix: string): StartCommand {
  return {
    projectId: "PROJECT-a",
    requestId: `REQUEST-trigger-${suffix}`,
    runId: `RUN-trigger-${suffix}`,
    executionId: `EXEC-trigger-${suffix}`,
    taskId: "TASK-a",
  };
}

/** Build the claim of the owner for one start, with some parts replaced. */
function claimFor(suffix = "7", changes: Partial<NewClaim> = {}): NewClaim {
  return {
    actorId: "ACTOR-owner",
    ruleDigest,
    limits: wideLimits,
    runId: `RUN-trigger-${suffix}`,
    executionId: `EXEC-trigger-${suffix}`,
    command: commandFor(suffix),
    ...changes,
  };
}

/** Expect the stored form of a new claim, with some parts replaced. */
function storedClaim(claim: NewClaim, changes: Partial<Claim> = {}): Claim {
  return {
    actorId: claim.actorId,
    ruleDigest: claim.ruleDigest,
    command: claim.command,
    state: "pending",
    runId: claim.runId,
    executionId: claim.executionId,
    attempts: 1,
    ...changes,
  };
}

/** Expect that the caller has to submit the command of this claim. */
function claimed(claim: Claim) {
  return {
    _tag: "claimed",
    claim,
  };
}

/** Expect that the claim is already there. */
function existing(claim: Claim) {
  return {
    _tag: "existing",
    claim,
  };
}

/** Expect the whole stored row of one claim without its two times. */
function claimRow(key: ObjectKey, claim: Claim) {
  return {
    fields: {
      project_id: key.projectId,
      rule_id: key.ruleId,
      api_root: key.apiRoot,
      repository_id: key.repositoryId,
      object: key.object,
      actor_id: claim.actorId,
      rule_digest: claim.ruleDigest,
      command: claim.command,
      state: claim.state,
      run_id: claim.runId,
      execution_id: claim.executionId,
      attempts: claim.attempts,
    },
    settled: claim.state !== "pending",
  };
}

/** Describe one stored claim as the database returns it. */
type ClaimRow = {
  /** Receive every column except the two times. */
  readonly fields: Readonly<Record<string, unknown>>;

  /** Learn whether the claim has a time of its settlement. */
  readonly settled: boolean;
};

/** Join the key columns of one row. */
function identityOf({ fields }: ClaimRow) {
  return [
    fields.project_id,
    fields.rule_id,
    fields.api_root,
    fields.repository_id,
    fields.object,
  ].join(" ");
}

/** Order claim rows by their keys, whatever collation the database has. */
function byIdentity(left: ClaimRow, right: ClaimRow) {
  return identityOf(left).localeCompare(identityOf(right));
}

/** Read every stored claim. */
function* selectClaims() {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<ClaimRow>`select to_jsonb(claim)-'created_at'-'settled_at' as fields,
      settled_at is not null as settled
    from tessera_trigger_claims claim`;

  return rows.toSorted(byIdentity);
}

/** Store a run as the submission of a start would. */
function* insertRun(projectId: string, runId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_runs(project_id,run_id,version)
    values(${projectId},${runId},1)`;
}

/** Store one execution of a stored run. */
function* insertExecution(projectId: string, runId: string, executionId: string, status: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_executions(project_id,run_id,execution_id,status)
    values(${projectId},${runId},${executionId},${status})`;
}

/** Remove a run that has no execution. */
function* deleteRun(runId: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_runs where run_id=${runId}`;
}

/** Move the creation of every claim into the past, instead of waiting. */
function* ageClaims(seconds: number) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_claims
    set created_at=created_at-make_interval(secs => ${seconds}::float8)`;
}

/** Move the observation of the evidence of one object into the past. */
function* ageEvidence(object: string, hours: number) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_evidence
    set observed_at=observed_at-make_interval(hours => ${hours}::int)
    where object=${object}`;
}

/** Move the last accepted write of the evidence of one object into the past. */
function* ageReading(object: string, hours: number) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_evidence
    set read_at=read_at-make_interval(hours => ${hours}::int)
    where object=${object}`;
}

/** Move every decision about one object into the past. */
function* ageDecisions(object: string, hours: number) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_trigger_decisions
    set recorded_at=recorded_at-make_interval(hours => ${hours}::int)
    where object=${object}`;
}

/** Read every stored evidence row, with its read number apart and without the time of its read. */
function* selectEvidenceRows() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive every column except the read number. */
    fields: Readonly<Record<string, unknown>>;

    /** Receive the number of the read that wrote the row last. */
    sequence: number;
  }>`select to_jsonb(evidence)-'sequence'-'read_at' as fields,sequence::int as sequence
    from tessera_trigger_evidence evidence order by rule_id,run_id`;
}

/** Read the database clock in milliseconds since the Unix epoch. */
function* selectClock() {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* sql<{
    /** Receive the database time in milliseconds, with a fraction. */
    at: number;
  }>`select (extract(epoch from clock_timestamp())*1000)::float8 as at`;

  if (!clock) {
    return yield* Effect.die(Error("Missing database clock"));
  }

  return clock.at;
}

/** Save the evidence of one read, with the digest of its content. */
function writeEvidence(key: typeof evidenceKey, sequence: number, evidence: Evidence) {
  return recordEvidence(key, {
    sequence,
    digest: sha256(JSON.stringify(evidence)),
    evidence,
  });
}

/** Expect what a reader receives for one saved evidence. */
function shownEvidence(key: typeof evidenceKey, evidence: Evidence) {
  return {
    ruleId: key.ruleId,
    apiRoot: key.apiRoot,
    repositoryId: key.repositoryId,
    object: key.object,
    runId: key.runId,
    head: evidence.head,
    runs: evidence.runs,
    observedAt: expect.any(Number),
  };
}

/** Build a complete receipt of a published review with one number, with some fields replaced. */
function receiptFor(number = 7, changes: object = {}): ReviewReceipt {
  const receipt = decodeReviewReceipt({
    // The changes of the caller replace these fields.
    kind: "open",
    result: "published",
    reason: null,
    operationId: "OP-1",
    source: {
      apiRoot,
      repositoryId: "200",
    },
    destination: {
      apiRoot,
      repositoryId,
    },
    approved: {
      source: head,
      target: newerHead,
    },
    effect: {
      effectId: `PR_${number}/${number}`,
      revision: `${head}:${newerHead}`,
    },
    observed: observationFor(number),
    ...changes,
  });

  return Result.getOrThrow(receipt);
}

/** Build what was read about one review after its write. */
function observationFor(number: number) {
  return {
    review: {
      id: `PR_${number}`,
      number,
      url: `https://git.example.test/owner/widgets/pull/${number}`,
      state: "open",
      draft: false,
      sourceRef: "feature/x",
      targetRef: "main",
      head,
      version: "d".repeat(64),
    },
    tips: {
      source: head,
      target: newerHead,
    },
    stale: [],
    others: [],
  };
}

/** Store the receipt of a review that belongs to one run. */
function link(runId: string, receipt = receiptFor(), projectId = "PROJECT-a") {
  return recordReview(
    {
      projectId,
      actorId: "ACTOR-owner",
      requestId: `REQUEST-${runId}`,
      runId,
    },
    receipt,
  );
}

/** Build one decision about the first issue, with some parts replaced. */
function decisionFor(changes: Partial<NewDecision> = {}): NewDecision {
  return {
    projectId: "PROJECT-a",
    ruleId: "issue-start",
    apiRoot,
    repositoryId,
    object: "issue/7",
    outcome: "start",
    reason: null,
    runId: "RUN-a",
    ...changes,
  };
}

/** Expect what a reader receives for one recorded decision. */
function shownDecision({ projectId: _projectId, ...decision }: NewDecision) {
  return {
    ...decision,
    recordedAt: expect.any(Number),
  };
}

/** Add an undeclared field that holds the marker text. */
function marked<T extends object>(value: T): T {
  return Object.assign({}, value, {
    title: marker,
  });
}

/** Read the tag of an answer or of a refusal. */
function tagOf({
  _tag,
}: {
  /** Name the kind of the value. */
  readonly _tag: string;
}) {
  return _tag;
}

/** Call a store step while the caller holds a transaction. */
function inOuterTransaction<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
  /** Wrap the step as a careless caller would. */
  function* callInside() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(step);
  }

  return Effect.gen(callInside);
}

/** Read everything that the three tables and the read numbers hold. */
function* selectStorage() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select
    (select jsonb_agg(to_jsonb(c) order by c.object) from tessera_trigger_claims c) as claims,
    (select jsonb_agg(to_jsonb(e)) from tessera_trigger_evidence e) as evidence,
    (select jsonb_agg(to_jsonb(d) order by d.id) from tessera_trigger_decisions d) as decisions,
    (select last_value::int from tessera_trigger_reads) as reads,
    (select is_called from tessera_trigger_reads) as called`;
}

/** Name one step that writes, with its answer on the prepared rows. */
type WritingStep = {
  /** Name the step in the case title. */
  readonly name: string;

  /** Build the call. */
  readonly step: () => StoreStep<unknown>;

  /** Supply the answer of the call where nothing blocks it. */
  readonly sound: unknown;
};

const writingSteps: readonly WritingStep[] = [
  {
    name: "a new claim",
    /** Claim the start for a second issue. */
    step: function claimSecondIssue() {
      return claimStart(keyFor(8), claimFor("8"));
    },
    sound: claimed(storedClaim(claimFor("8"))),
  },
  {
    name: "the settlement of a claim",
    /** Settle the prepared claim, whose run does not exist. */
    step: function settlePrepared() {
      return settleClaim(firstKey);
    },
    sound: "cancelled",
  },
  {
    name: "a read number",
    /** Take the next read number. */
    step: function takeNumber() {
      return nextRead();
    },
    sound: expect.any(Number),
  },
  {
    name: "evidence",
    /** Save the evidence of a first read. */
    step: function saveEvidence() {
      return writeEvidence(evidenceKey, 1000, firstEvidence);
    },
    sound: "recorded",
  },
  {
    name: "a decision",
    /** Record one decision. */
    step: function saveDecision() {
      return recordDecision(decisionFor());
    },
    sound: undefined,
  },
];

postgresSuite(
  "trigger store",
  /** One object has one claim, older reads change nothing and no project sees another. */
  function verifyTriggerStore({ database, reconnect }) {
    beforeEach(
      /** Install the schema in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);
      },
    );

    /** Claim one start. */
    function claim(key = firstKey, next = claimFor()) {
      return database().runPromise(claimStart(key, next));
    }

    /** Settle one claim. */
    function settle(key = firstKey) {
      return database().runPromise(settleClaim(key));
    }

    /** Read every stored claim. */
    function claims() {
      return database().runPromise(Effect.gen(selectClaims));
    }

    /** Store one run. */
    function addRun(runId: string, projectId = "PROJECT-a") {
      return database().runPromise(Effect.fn(insertRun)(projectId, runId));
    }

    /** Store one execution. */
    function addExecution(
      runId: string,
      executionId: string,
      status = "running",
      projectId = "PROJECT-a",
    ) {
      return database().runPromise(
        Effect.fn(insertExecution)(projectId, runId, executionId, status),
      );
    }

    /** Let every claim be this many seconds older. */
    function age(seconds: number) {
      return database().runPromise(Effect.fn(ageClaims)(seconds));
    }

    /** Take the next read number. */
    function number() {
      return database().runPromise(nextRead());
    }

    /** Save the evidence of one read. */
    function save(sequence: number, evidence: Evidence, key = evidenceKey) {
      return database().runPromise(writeEvidence(key, sequence, evidence));
    }

    /** Read the evidence of one run. */
    function evidenceOf(runId = "RUN-a", projectId = "PROJECT-a") {
      return database().runPromise(readEvidence(projectId, runId));
    }

    /** Read every stored evidence row. */
    function evidenceRows() {
      return database().runPromise(Effect.gen(selectEvidenceRows));
    }

    /** Read the database clock. */
    function clock() {
      return database().runPromise(Effect.gen(selectClock));
    }

    /** Read the runs that are linked to change 7. */
    function runsOfChange(projectId = "PROJECT-a") {
      return database().runPromise(
        linkedRuns(projectId, {
          apiRoot,
          repositoryId,
          number: 7,
        }),
      );
    }

    /** Read the linked changes of the repository. */
    function changes(count = 20, projectId = "PROJECT-a") {
      return database().runPromise(
        linkedChanges(
          projectId,
          {
            apiRoot,
            repositoryId,
          },
          count,
        ),
      );
    }

    test(
      "give the saved command again until the attempts are used up",
      /** A repeated call never replaces the command, and a used up claim stays as it is. */
      async function repeatClaim() {
        const first = await claim();

        const second = await claim();

        const third = await claim(
          firstKey,
          claimFor("7", {
            command: commandFor("other"),
          }),
        );

        const before = await claims();

        const fourth = await claim();

        expect({
          first,
          second,
          third,
          fourth,
          before,
          after: await claims(),
        }).toEqual({
          first: claimed(storedClaim(claimFor())),
          second: claimed(
            storedClaim(claimFor(), {
              attempts: 2,
            }),
          ),
          third: claimed(
            storedClaim(claimFor(), {
              attempts: 3,
            }),
          ),
          fourth: exhausted,
          before: [
            claimRow(
              firstKey,
              storedClaim(claimFor(), {
                attempts: 3,
              }),
            ),
          ],
          after: before,
        });
      },
    );

    test.each([
      {
        name: "another actor",
        other: claimFor("7", {
          actorId: "ACTOR-second",
          command: commandFor("other"),
        }),
      },
      {
        name: "another rule digest",
        other: claimFor("7", {
          ruleDigest: otherDigest,
          command: commandFor("other"),
        }),
      },
    ])(
      "answer $name with the first pending claim",
      /** Nothing changes, and the first actor can still repeat the call. */
      async function keepFirstClaim({ other }) {
        await claim();

        const before = await claims();

        const answer = await claim(firstKey, other);

        const after = await claims();

        const sound = await claim();

        expect({
          answer,
          after,
          sound,
        }).toEqual({
          answer: existing(storedClaim(claimFor())),
          after: before,
          sound: claimed(
            storedClaim(claimFor(), {
              attempts: 2,
            }),
          ),
        });
      },
    );

    test(
      "keep one claim for each project, rule, installation, repository and object",
      /** Each part of the key separates two claims. */
      async function separateKeys() {
        const keys = [
          keyFor(7, {
            projectId: "PROJECT-b",
          }),
          keyFor(7, {
            ruleId: "issue-other",
          }),
          keyFor(7, {
            apiRoot: otherApiRoot,
          }),
          keyFor(7, {
            repositoryId: "101",
          }),
          keyFor(8),
        ];

        await claim();

        /** Claim the start of one further key with its own run. */
        function claimFurther(key: ObjectKey, index: number) {
          return claim(key, claimFor(`further-${index}`));
        }

        /** Expect a new claim for one further key. */
        function expectedAnswer(_key: ObjectKey, index: number) {
          return claimed(storedClaim(claimFor(`further-${index}`)));
        }

        /** Expect the stored row of one further key. */
        function expectedRow(key: ObjectKey, index: number) {
          return claimRow(key, storedClaim(claimFor(`further-${index}`)));
        }

        const answers = await Promise.all(keys.map(claimFurther));

        const expected = [claimRow(firstKey, storedClaim(claimFor())), ...keys.map(expectedRow)];

        expect({
          answers,
          rows: await claims(),
        }).toEqual({
          answers: keys.map(expectedAnswer),
          rows: expected.toSorted(byIdentity),
        });
      },
    );

    test(
      "give one of ten actors the claim of one object",
      /** The nine others receive the claim of the winner, and one row exists. */
      async function raceOneKey() {
        /** Build the claim of one actor. */
        function claimOfActor(index: number) {
          return claimFor("7", {
            actorId: `ACTOR-${index}`,
          });
        }

        /** Claim the same key as one actor. */
        function claimAs(index: number) {
          return claim(firstKey, claimOfActor(index));
        }

        const answers = await Promise.all(Array.from(Array(10).keys(), claimAs));

        /** Find the answer that asks its caller to submit. */
        function isClaimed(answer: (typeof answers)[number]) {
          return answer._tag === "claimed";
        }

        const winner = claimOfActor(answers.findIndex(isClaimed));

        /** Expect the answer of each actor, all with the claim of the winner. */
        function expectedAnswer(answer: (typeof answers)[number]) {
          return isClaimed(answer) ? claimed(storedClaim(winner)) : existing(storedClaim(winner));
        }

        expect({
          tags: answers.map(tagOf).toSorted(),
          answers,
          rows: await claims(),
        }).toEqual({
          tags: ["claimed", ...Array<string>(9).fill("existing")],
          answers: answers.map(expectedAnswer),
          rows: [claimRow(firstKey, storedClaim(winner))],
        });
      },
    );

    test(
      "give one of two objects of a rule the only active place",
      /** The limit holds when both claims arrive at once. */
      async function raceActiveLimit() {
        const limits = {
          ...wideLimits,
          active: 1,
        };

        const answers = await Promise.all(
          [7, 8].map(
            /** Claim the start for one issue. */
            function claimIssue(issue) {
              return claim(
                keyFor(issue),
                claimFor(String(issue), {
                  limits,
                }),
              );
            },
          ),
        );

        expect({
          tags: answers.map(tagOf).toSorted(),
          rows: (await claims()).length,
        }).toEqual({
          tags: ["claimed", "limit"],
          rows: 1,
        });
      },
    );

    test.each([
      {
        name: "a pending claim",
        cancel: false,
        actorId: "ACTOR-owner",
      },
      {
        name: "a pending claim of another actor",
        cancel: false,
        actorId: "ACTOR-second",
      },
      {
        name: "a cancelled claim",
        cancel: true,
        actorId: "ACTOR-owner",
      },
    ])(
      "answer started for $name whose run exists",
      /** Nothing is submitted again, and the claim keeps its first content. */
      async function findExistingRun({ cancel, actorId }) {
        await claim();

        if (cancel) {
          await settle();
        }

        await addRun(claimFor().runId);

        const answer = await claim(
          firstKey,
          claimFor("7", {
            actorId,
          }),
        );

        const started = storedClaim(claimFor(), {
          state: "started",
        });

        expect({
          answer,
          rows: await claims(),
        }).toEqual({
          answer: existing(started),
          rows: [claimRow(firstKey, started)],
        });
      },
    );

    test(
      "look for the run of a claim in its own project only",
      /** A run with the same ID elsewhere starts nothing. */
      async function ignoreForeignRun() {
        await claim();

        await addRun(claimFor().runId, "PROJECT-b");

        const foreign = await claim();

        await addRun(claimFor().runId);

        const own = await claim();

        expect({
          foreign,
          own,
        }).toEqual({
          foreign: claimed(
            storedClaim(claimFor(), {
              attempts: 2,
            }),
          ),
          own: existing(
            storedClaim(claimFor(), {
              attempts: 2,
              state: "started",
            }),
          ),
        });
      },
    );

    /** Claim the start for one issue under these limits. */
    function claimLimited(issue: number, limits: IssueRule["limits"]) {
      return claim(
        keyFor(issue),
        claimFor(String(issue), {
          limits,
        }),
      );
    }

    /** Expect the new claim of one issue. */
    function claimedIssue(issue: number) {
      return claimed(storedClaim(claimFor(String(issue))));
    }

    test(
      "count the starts inside the window and forget them after it",
      /** A pending claim and a started one both count, and a refused claim writes nothing. */
      async function limitStarts() {
        const limits = {
          ...wideLimits,
          starts: 2,
        };

        await claimLimited(7, limits);

        await addRun(claimFor().runId);

        await settle();

        await claimLimited(8, limits);

        const full = await claimLimited(9, limits);

        const rows = (await claims()).length;

        await age(3000);

        const stillFull = await claimLimited(9, limits);

        await age(700);

        const later = await claimLimited(9, limits);

        expect({
          full,
          rows,
          stillFull,
          later,
        }).toEqual({
          full: atLimit,
          rows: 2,
          stillFull: atLimit,
          later: claimedIssue(9),
        });
      },
    );

    test(
      "count no cancelled claim as a start",
      /** The claim that replaces the cancelled one counts. */
      async function skipCancelledStart() {
        const limits = {
          ...wideLimits,
          starts: 1,
        };

        await claimLimited(7, limits);

        await settle();

        const free = await claimLimited(8, limits);

        const full = await claimLimited(9, limits);

        expect({
          free,
          full,
        }).toEqual({
          free: claimedIssue(8),
          full: atLimit,
        });
      },
    );

    test(
      "count a replaced claim from its new creation",
      /** The age of the cancelled claim does not move to the new one. */
      async function renewCreation() {
        const limits = {
          ...wideLimits,
          starts: 1,
        };

        await claimLimited(7, limits);

        await settle();

        await age(7200);

        const renewed = await claimLimited(7, limits);

        const full = await claimLimited(8, limits);

        expect({
          renewed,
          full,
        }).toEqual({
          renewed: claimedIssue(7),
          full: atLimit,
        });
      },
    );

    test.each([
      {
        status: "running",
        next: atLimit,
      },
      {
        status: "waiting",
        next: atLimit,
      },
      {
        status: "approved",
        next: atLimit,
      },
      {
        status: "succeeded",
        next: claimedIssue(8),
      },
      {
        status: "failed",
        next: claimedIssue(8),
      },
      {
        status: "cancelled",
        next: claimedIssue(8),
      },
    ])(
      "judge the active place of a started claim with a $status execution",
      /** A pending claim holds the place, and only a finished execution frees it. */
      async function limitActive({ status, next }) {
        const limits = {
          ...wideLimits,
          active: 1,
        };

        await claimLimited(7, limits);

        const pending = await claimLimited(8, limits);

        await addRun(claimFor().runId);

        await addExecution(claimFor().runId, claimFor().executionId, status);

        await settle();

        const settled = await claimLimited(8, limits);

        expect({
          pending,
          settled,
        }).toEqual({
          pending: atLimit,
          settled: next,
        });
      },
    );

    test(
      "share no limit between two rules or two projects",
      /** Each pair of project and rule counts its own claims. */
      async function separateLimits() {
        const limits = {
          ...wideLimits,
          active: 1,
          starts: 1,
        };

        const next = claimFor("8", {
          limits,
        });

        await claimLimited(7, limits);

        const answers = [
          await claim(keyFor(8), next),
          await claim(
            keyFor(8, {
              ruleId: "issue-other",
            }),
            next,
          ),
          await claim(
            keyFor(8, {
              projectId: "PROJECT-b",
            }),
            next,
          ),
        ];

        expect(answers).toEqual([atLimit, claimedIssue(8), claimedIssue(8)]);
      },
    );

    test(
      "settle a claim as its run shows and keep that answer",
      /** No claim gives null, and a settled claim does not change with its run. */
      async function settleClaims() {
        const none = await settle();

        await claim();

        const cancelled = await settle();

        await addRun(claimFor().runId);

        const stillCancelled = await settle();

        await claim(keyFor(8), claimFor("8"));

        await addRun(claimFor("8").runId);

        const started = await settle(keyFor(8));

        await database().runPromise(Effect.fn(deleteRun)(claimFor("8").runId));

        const stillStarted = await settle(keyFor(8));

        expect({
          answers: [none, cancelled, stillCancelled, started, stillStarted],
          rows: await claims(),
        }).toEqual({
          answers: [null, "cancelled", "cancelled", "started", "started"],
          rows: [
            claimRow(
              firstKey,
              storedClaim(claimFor(), {
                state: "cancelled",
              }),
            ),
            claimRow(
              keyFor(8),
              storedClaim(claimFor("8"), {
                state: "started",
              }),
            ),
          ],
        });
      },
    );

    test(
      "replace a cancelled claim with the new one",
      /** Actor, digest and command are the new ones, and the attempts start again. */
      async function replaceCancelled() {
        const next = claimFor("7", {
          actorId: "ACTOR-second",
          ruleDigest: otherDigest,
          command: commandFor("again"),
        });

        await claim();

        await claim();

        await settle();

        const answer = await claim(firstKey, next);

        expect({
          answer,
          rows: await claims(),
        }).toEqual({
          answer: claimed(storedClaim(next)),
          rows: [claimRow(firstKey, storedClaim(next))],
        });
      },
    );

    test(
      "take a greater number for each read",
      /** A later read always has the higher number. */
      async function growNumbers() {
        const first = await number();

        const second = await number();

        const third = await number();

        expect([first < second, second < third]).toEqual([true, true]);
      },
    );

    test(
      "judge a write by its read number and its digest",
      /** The same evidence moves the number only, and a late write changes nothing. */
      async function judgeWrites() {
        const older = await number();

        const recorded = await save(older, firstEvidence);

        await database().runPromise(Effect.fn(ageEvidence)(evidenceKey.object, 1));

        const [before] = await evidenceRows();

        const newer = await number();

        const same = await save(newer, firstEvidence);

        const afterSame = await evidenceRows();

        const late = [
          await save(older, newerEvidence),
          await save(newer, newerEvidence),
          await save(older, firstEvidence),
        ];

        const afterLate = await evidenceRows();

        const replaced = await save(await number(), newerEvidence);

        expect({
          recorded,
          same,
          afterSame,
          late,
          afterLate,
          replaced,
          shown: await evidenceOf(),
        }).toEqual({
          recorded: "recorded",
          same: "same",
          afterSame: [
            {
              fields: before?.fields,
              sequence: newer,
            },
          ],
          late: ["late", "late", "late"],
          afterLate: afterSame,
          replaced: "recorded",
          shown: [shownEvidence(evidenceKey, newerEvidence)],
        });
      },
    );

    test.each([
      {
        answer: "recorded",
        stored: false,
      },
      {
        answer: "same",
        stored: true,
      },
    ])(
      "refuse an older read after a newer one was $answer",
      /** The order of the numbers decides, not the order of the writes. */
      async function refuseSlowRead({ answer, stored }) {
        if (stored) {
          await save(await number(), firstEvidence);
        }

        const slow = await number();

        const fast = await number();

        const fastAnswer = await save(fast, firstEvidence);

        const slowAnswer = await save(slow, newerEvidence);

        const shown = await evidenceOf();

        const sound = await save(await number(), newerEvidence);

        expect({
          fastAnswer,
          slowAnswer,
          shown,
          sound,
        }).toEqual({
          fastAnswer: answer,
          slowAnswer: "late",
          shown: [shownEvidence(evidenceKey, firstEvidence)],
          sound: "recorded",
        });
      },
    );

    test(
      "show the last evidence of a run from each rule of its project",
      /** Another run and another project stay out, and the database sets the time. */
      async function readRunEvidence() {
        const changeRuleKey = {
          ...evidenceKey,
          ruleId: "change-refresh",
        };

        const before = await clock();

        await save(await number(), firstEvidence);

        await save(await number(), newerEvidence);

        await save(await number(), firstEvidence, changeRuleKey);

        await save(await number(), firstEvidence, {
          ...evidenceKey,
          runId: "RUN-b",
        });

        await save(await number(), firstEvidence, {
          ...evidenceKey,
          projectId: "PROJECT-b",
        });

        const shown = await evidenceOf();

        const after = await clock();

        /** Order the entries by their rule, since the store promises no order. */
        function byRule(left: (typeof shown)[number], right: (typeof shown)[number]) {
          return left.ruleId.localeCompare(right.ruleId);
        }

        /** Detect a time of this test in whole or fractional milliseconds. */
        function isRecent({ observedAt }: (typeof shown)[number]) {
          return observedAt >= Math.floor(before) && observedAt <= after + 1;
        }

        expect({
          shown: shown.toSorted(byRule),
          recent: shown.map(isRecent),
          unknown: await evidenceOf("RUN-unknown"),
        }).toEqual({
          shown: [
            shownEvidence(changeRuleKey, firstEvidence),
            shownEvidence(evidenceKey, newerEvidence),
          ],
          recent: [true, true],
          unknown: [],
        });
      },
    );

    test(
      "link the published reviews of a run once, ordered by run ID",
      /** An opening and a change both link, whatever repository holds the source. */
      async function linkPublished() {
        await database().runPromise(link("RUN-z"));

        await database().runPromise(
          link(
            "RUN-m",
            receiptFor(7, {
              kind: "update",
              approved: null,
            }),
          ),
        );

        await database().runPromise(link("RUN-z"));

        expect({
          runs: await runsOfChange(),
          changes: await changes(),
        }).toEqual({
          runs: ["RUN-m", "RUN-z"],
          changes: [7],
        });
      },
    );

    test.each([
      {
        name: "a refused receipt",
        receipt: receiptFor(7, {
          result: "refused",
          reason: "head-moved",
          operationId: null,
          effect: null,
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "an uncertain receipt",
        receipt: receiptFor(7, {
          result: "uncertain",
          operationId: null,
          effect: null,
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "a receipt without an observation",
        receipt: receiptFor(7, {
          observed: null,
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "an observation without a review",
        receipt: receiptFor(7, {
          observed: {
            ...observationFor(7),
            review: null,
          },
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "another number",
        receipt: receiptFor(8),
        projectId: "PROJECT-a",
        numbers: [8],
      },
      {
        name: "another destination with this repository as its source",
        receipt: receiptFor(7, {
          source: {
            apiRoot,
            repositoryId,
          },
          destination: {
            apiRoot,
            repositoryId: "101",
          },
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "another installation",
        receipt: receiptFor(7, {
          destination: {
            apiRoot: otherApiRoot,
            repositoryId,
          },
        }),
        projectId: "PROJECT-a",
        numbers: [],
      },
      {
        name: "another project",
        receipt: receiptFor(),
        projectId: "PROJECT-b",
        numbers: [],
      },
    ])(
      "link no run through $name",
      /** A published receipt of the same run links it afterwards. */
      async function linkNothing({ receipt, projectId, numbers }) {
        await database().runPromise(link("RUN-a", receipt, projectId));

        const refused = {
          runs: await runsOfChange(),
          changes: await changes(),
        };

        await database().runPromise(link("RUN-a"));

        expect({
          refused,
          sound: await runsOfChange(),
        }).toEqual({
          refused: {
            runs: [],
            changes: numbers,
          },
          sound: ["RUN-a"],
        });
      },
    );

    /** Publish a review for each change, so that the change is linked. */
    async function publish(numbers: readonly number[]) {
      for (const change of numbers) {
        await database().runPromise(link(`RUN-${change}`, receiptFor(change)));
      }
    }

    /** Save the evidence of one change under a new read number, or under the given one. */
    async function readChange(
      change: number,
      evidence = firstEvidence,
      sequence?: number,
      ruleId = evidenceKey.ruleId,
    ) {
      return save(sequence ?? (await number()), evidence, {
        ...evidenceKey,
        ruleId,
        object: `change/${change}`,
      });
    }

    /** Let the last read of one change be this many hours older. */
    function ageRead(change: number, hours: number) {
      return database().runPromise(Effect.fn(ageReading)(`change/${change}`, hours));
    }

    /** Record a decision about one change without evidence. */
    function decideChange(change: number, changed: Partial<NewDecision> = {}) {
      return decide(
        decisionFor({
          ruleId: "ci-refresh",
          object: `change/${change}`,
          outcome: "ignore",
          reason: "closed",
          runId: null,
          ...changed,
        }),
      );
    }

    /** Let every decision about one change be this many hours older. */
    function ageDecided(change: number, hours: number) {
      return database().runPromise(Effect.fn(ageDecisions)(`change/${change}`, hours));
    }

    test(
      "list the changes that nobody looked at first, then the longest unseen",
      /** Each number appears once, and foreign evidence does not count. */
      async function orderChanges() {
        await publish([9, 8, 10, 7, 8]);

        await readChange(8);

        await ageRead(8, 2);

        await readChange(9);

        await ageRead(9, 1);

        // An old observation does not count, only the last read does.
        await database().runPromise(Effect.fn(ageEvidence)("change/9", 10));

        await decideChange(10);

        await ageDecided(10, 3);

        const foreignKeys = [
          {
            ...evidenceKey,
            projectId: "PROJECT-b",
          },
          {
            ...evidenceKey,
            repositoryId: "101",
          },
          {
            ...evidenceKey,
            apiRoot: otherApiRoot,
          },
        ];

        for (const key of foreignKeys) {
          await save(await number(), firstEvidence, key);
        }

        expect({
          all: await changes(),
          two: await changes(2),
          foreign: await changes(20, "PROJECT-b"),
        }).toEqual({
          all: [7, 10, 8, 9],
          two: [7, 10],
          foreign: [],
        });
      },
    );

    test.each([
      {
        answer: "same",
        evidence: firstEvidence,
        isOlderRead: false,
        order: [8, 9, 7],
      },
      {
        answer: "recorded",
        evidence: newerEvidence,
        isOlderRead: false,
        order: [8, 9, 7],
      },
      {
        answer: "late",
        evidence: newerEvidence,
        isOlderRead: true,
        order: [7, 8, 9],
      },
    ])(
      "give a change its turn after a write that is $answer",
      /** An accepted write moves the change to the back, also when its observation stays. */
      async function moveAfterWrite({ answer, evidence, isOlderRead, order }) {
        await publish([7, 8, 9]);

        const older = await number();

        for (const [change, hours] of [
          [7, 3],
          [8, 2],
          [9, 1],
        ] as const) {
          await readChange(change);

          await ageRead(change, hours);
        }

        /** Detect the evidence of change 7. */
        function isSeventh({
          object,
        }: {
          /** Name the object of one entry. */
          readonly object: string;
        }) {
          return object === "change/7";
        }

        const before = await changes();

        const [stored] = (await evidenceOf()).filter(isSeventh);

        const written = await readChange(7, evidence, isOlderRead ? older : undefined);

        const [shown] = (await evidenceOf()).filter(isSeventh);

        expect({
          before,
          written,
          after: await changes(),
          observationStays: shown?.observedAt === stored?.observedAt,
        }).toEqual({
          before: [7, 8, 9],
          written: answer,
          after: order,
          observationStays: answer !== "recorded",
        });
      },
    );

    test.each([
      {
        outcome: "ignore",
        reason: "closed",
      },
      {
        outcome: "defer",
        reason: "unreadable",
      },
    ] as const)(
      "put a change with a decision to $outcome behind one that nobody looked at",
      /** The change has no evidence, and the decision alone shows that it was looked at. */
      async function moveAfterDecision({ outcome, reason }) {
        await publish([7, 8]);

        const before = await changes();

        await decideChange(7, {
          outcome,
          reason,
        });

        expect({
          before,
          after: await changes(),
        }).toEqual({
          before: [7, 8],
          after: [8, 7],
        });
      },
    );

    test(
      "order the changes by the later of their last read and their newest decision",
      /** Older rows of another rule and older decisions hold no change in front. */
      async function orderByLatestLook() {
        await publish([7, 8, 9, 10]);

        // Change 7 was read long ago and decided recently.
        await readChange(7);

        await ageRead(7, 5);

        await decideChange(7);

        await ageDecided(7, 1);

        // Change 8 was decided long ago and read later. Another rule read it even earlier.
        await readChange(8, firstEvidence, undefined, "change-refresh");

        await ageRead(8, 4);

        await readChange(8);

        await ageRead(8, 3);

        await decideChange(8);

        await ageDecided(8, 8);

        // Change 9 has two decisions, from six and from two hours ago.
        await decideChange(9);

        await ageDecided(9, 4);

        await decideChange(9);

        await ageDecided(9, 2);

        expect({
          all: await changes(),
          two: await changes(2),
        }).toEqual({
          all: [10, 8, 9, 7],
          two: [10, 8],
        });
      },
    );

    test.each([
      {
        name: "another project",
        changed: {
          projectId: "PROJECT-b",
        },
      },
      {
        name: "another repository",
        changed: {
          repositoryId: "101",
        },
      },
      {
        name: "another installation",
        changed: {
          apiRoot: otherApiRoot,
        },
      },
      {
        name: "the issue with the same number",
        changed: {
          object: "issue/7",
        },
      },
    ])(
      "keep the turn of a change after a decision of $name",
      /** A decision of this change moves it afterwards. */
      async function ignoreForeignDecision({ changed }) {
        await publish([7, 8]);

        await readChange(7);

        await ageRead(7, 2);

        await readChange(8);

        await ageRead(8, 1);

        await decideChange(7, changed);

        const foreign = await changes();

        await decideChange(7);

        expect({
          foreign,
          own: await changes(),
        }).toEqual({
          foreign: [7, 8],
          own: [8, 7],
        });
      },
    );

    /** Record one decision. */
    function decide(decision: NewDecision) {
      return database().runPromise(recordDecision(decision));
    }

    /** Read the newest decisions of one project. */
    function decisions(count = 10, projectId = "PROJECT-a") {
      return database().runPromise(readDecisions(projectId, count));
    }

    test(
      "give the newest decisions of one project first, up to the asked count",
      /** Every field returns as recorded, also an absent rule, object or run. */
      async function readNewest() {
        const started = decisionFor();

        const unmatched = decisionFor({
          ruleId: null,
          outcome: "ignore",
          reason: "no-rule",
          runId: null,
        });

        const unlinked = decisionFor({
          object: null,
          outcome: "ignore",
          reason: "unlinked",
          runId: null,
        });

        const foreign = decisionFor({
          projectId: "PROJECT-b",
        });

        const before = await clock();

        for (const decision of [started, unmatched, unlinked, foreign]) {
          await decide(decision);
        }

        const all = await decisions();

        const after = await clock();

        /** Detect a time of this test. */
        function isRecent({ recordedAt }: (typeof all)[number]) {
          return recordedAt >= Math.floor(before) && recordedAt <= after + 1;
        }

        expect({
          all,
          recent: all.map(isRecent),
          two: await decisions(2),
          other: await decisions(10, "PROJECT-b"),
          nobody: await decisions(10, "PROJECT-c"),
        }).toEqual({
          all: [unlinked, unmatched, started].map(shownDecision),
          recent: [true, true, true],
          two: [unlinked, unmatched].map(shownDecision),
          other: [shownDecision(foreign)],
          nobody: [],
        });
      },
    );

    test(
      "record every reason of the fixed lists",
      /** The table refuses no reason that the flow can give. */
      async function recordEveryReason() {
        const ignored: readonly TriggerIgnored[] = [
          "no-rule",
          "disabled",
          "unproven-reader",
          "repository",
          "own",
          "actor",
          "closed",
          "untrusted-fork",
          "workflow",
          "unlinked",
          "rule-changed",
        ];

        const deferred: readonly TriggerDeferred[] = [
          "unreadable",
          "denied",
          "limit",
          "claimed",
          "attempts",
        ];

        /** Build the decision that ignores an object for one reason. */
        function ignoredFor(reason: TriggerIgnored) {
          return decisionFor({
            outcome: "ignore",
            reason,
            runId: null,
          });
        }

        /** Build the decision that defers an object for one reason. */
        function deferredFor(reason: TriggerDeferred) {
          return decisionFor({
            outcome: "defer",
            reason,
            runId: null,
          });
        }

        const recorded = [
          decisionFor({
            outcome: "refresh",
          }),
          ...ignored.map(ignoredFor),
          ...deferred.map(deferredFor),
        ];

        for (const decision of recorded) {
          await decide(decision);
        }

        const shown = await decisions(50);

        expect(shown).toEqual(recorded.toReversed().map(shownDecision));
      },
    );

    /** Write one decision row without the store, which the types would not let pass. */
    function* insertDecision(outcome: string, reason: string | null) {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`insert into tessera_trigger_decisions(
          project_id,rule_id,api_root,repository_id,object,outcome,reason,run_id,recorded_at)
        values('PROJECT-a',null,${apiRoot},${repositoryId},null,${outcome},${reason},null,
          clock_timestamp())`;
    }

    test.each([
      {
        name: "an unknown reason",
        outcome: "ignore",
        reason: "because",
      },
      {
        name: "an unknown outcome",
        outcome: "restart",
        reason: "closed",
      },
    ])(
      "refuse $name in the table",
      /** The same row with listed words is stored. */
      async function refuseUnknownWord({ outcome, reason }) {
        const refused = await database().runPromise(
          Effect.flip(Effect.fn(insertDecision)(outcome, reason)),
        );

        await database().runPromise(Effect.fn(insertDecision)("ignore", "closed"));

        expect({
          refused: tagOf(refused),
          rows: (await decisions()).length,
        }).toEqual({
          refused: "SqlError",
          rows: 1,
        });
      },
    );

    /** Read the executions of some runs of one project. */
    function executions(runIds: readonly string[], projectId = "PROJECT-a") {
      return database().runPromise(runExecutions(projectId, runIds));
    }

    test(
      "give every execution of the asked runs in the order of run and execution",
      /** Another project, another run and an unknown run add nothing. */
      async function listExecutions() {
        await addRun("RUN-b");

        await addRun("RUN-a");

        await addRun("RUN-c");

        await addRun("RUN-a", "PROJECT-b");

        await addExecution("RUN-b", "EXEC-2");

        await addExecution("RUN-b", "EXEC-1", "succeeded");

        await addExecution("RUN-a", "EXEC-3", "failed");

        await addExecution("RUN-c", "EXEC-4");

        await addExecution("RUN-a", "EXEC-foreign", "running", "PROJECT-b");

        expect({
          asked: await executions(["RUN-b", "RUN-a", "RUN-unknown"]),
          unknown: await executions(["RUN-unknown"]),
          none: await executions([]),
        }).toEqual({
          asked: [
            {
              runId: "RUN-a",
              executionId: "EXEC-3",
            },
            {
              runId: "RUN-b",
              executionId: "EXEC-1",
            },
            {
              runId: "RUN-b",
              executionId: "EXEC-2",
            },
          ],
          unknown: [],
          none: [],
        });
      },
    );

    /** Count the rows of the three tables and look for the marker in every column. */
    function* selectLeak() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select
        (select count(*)::int from tessera_trigger_claims) as claims,
        (select count(*)::int from tessera_trigger_evidence) as evidence,
        (select count(*)::int from tessera_trigger_decisions) as decisions,
        position(${marker} in concat(
          (select jsonb_agg(to_jsonb(c))::text from tessera_trigger_claims c),
          (select jsonb_agg(to_jsonb(e))::text from tessera_trigger_evidence e),
          (select jsonb_agg(to_jsonb(d))::text from tessera_trigger_decisions d)))>0 as leaked`;
    }

    test(
      "store no undeclared field of any value",
      /** Each call succeeds with the declared fields, and no column holds the marker. */
      async function dropUndeclared() {
        const next = claimFor("7", {
          limits: marked(wideLimits),
        });

        const answer = await claim(marked(firstKey), marked(next));

        await addRun(next.runId);

        const settled = await settle(marked(firstKey));

        const evidence: Evidence = marked({
          ...firstEvidence,
          runs: [marked(workflowRun)],
        });

        const saved = await database().runPromise(
          recordEvidence(
            marked(evidenceKey),
            marked({
              sequence: await number(),
              digest: sha256("evidence"),
              evidence,
            }),
          ),
        );

        await decide(marked(decisionFor()));

        const runs = await database().runPromise(
          linkedRuns(
            "PROJECT-a",
            marked({
              apiRoot,
              repositoryId,
              number: 7,
            }),
          ),
        );

        const linked = await database().runPromise(
          linkedChanges(
            "PROJECT-a",
            marked({
              apiRoot,
              repositoryId,
            }),
            20,
          ),
        );

        expect({
          answer,
          settled,
          saved,
          shown: await evidenceOf(),
          runs,
          linked,
          stored: await database().runPromise(Effect.gen(selectLeak)),
        }).toEqual({
          answer: claimed(storedClaim(claimFor())),
          settled: "started",
          saved: "recorded",
          shown: [shownEvidence(evidenceKey, firstEvidence)],
          runs: [],
          linked: [],
          stored: [
            {
              claims: 1,
              evidence: 1,
              decisions: 1,
              leaked: false,
            },
          ],
        });
      },
    );

    /** Read everything that the store holds. */
    function storage() {
      return database().runPromise(Effect.gen(selectStorage));
    }

    test.each(writingSteps)(
      "block $name inside a transaction of the caller",
      /** An answer must follow a commit. Outside of the transaction the same call succeeds. */
      async function blockInsideTransaction({ step, sound }) {
        await claim();

        const before = await storage();

        const blocked = await database().runPromise(Effect.flip(inOuterTransaction(step())));

        const left = await storage();

        const answer = await database().runPromise(step());

        expect({
          blocked: tagOf(blocked),
          left,
          answer,
        }).toEqual({
          blocked: "GuidedBlocked",
          left: before,
          answer: sound,
        });
      },
    );

    test(
      "block every writing step on a restored copy",
      /** The mark keeps every row and every read number. */
      async function blockRestoredCopy() {
        await claim();

        const before = await storage();

        await database().runPromise(holdRestore);

        /** Catch the refusal of one step. */
        function refusalOf({ step }: WritingStep) {
          return database().runPromise(Effect.flip(step()));
        }

        const refusals = await Promise.all(writingSteps.map(refusalOf));

        expect({
          refusals: refusals.map(tagOf),
          after: await storage(),
        }).toEqual({
          refusals: Array<string>(writingSteps.length).fill("GuidedBlocked"),
          after: before,
        });
      },
    );

    test(
      "keep a pending claim across a reconnection",
      /** The same call gives the saved command again. */
      async function recoverClaim() {
        await claim();

        await reconnect();

        const answer = await claim();

        expect(answer).toEqual(
          claimed(
            storedClaim(claimFor(), {
              attempts: 2,
            }),
          ),
        );
      },
    );
  },
);
