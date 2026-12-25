import { Cause, Effect, Exit, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  Subscription,
  type DeliveryRefusal,
  type InboxEntry,
  type ReceivedEvent,
} from "../policies/subscription.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import {
  acceptEntry,
  closeGap,
  countRefusal,
  markServed,
  openReceiver,
  readInbox,
  settleEntry,
  type InboxAccess,
  type RescanReference,
} from "./postgres-inbox.ts";
import { holdRestore } from "./restore-hold.ts";

const firstSubscription = "a".repeat(32);

const secondSubscription = "b".repeat(32);

const apiRoot = "https://git.example.test/api/v3";

const commit = "c".repeat(40);

// No row has this ID, whatever the store uses as one.
const missingId = "999999999";

// The pause that the receiver tolerates, in milliseconds.
const toleratedMs = 60_000;

const references: readonly RescanReference[] = [
  {
    kind: "change",
    object: "change/8",
    revision: "d".repeat(40),
  },
  {
    kind: "issue",
    object: "issue/9",
    revision: commit,
  },
];

const receivedEvent: ReceivedEvent = {
  deliveryId: "DELIVERY-1",
  kind: "issue",
  repositoryId: "100",
  object: "issue/7",
  revision: commit,
  action: "opened",
  signedAt: null,
};

/** Build an adopted subscription with some fields replaced. */
function subscriptionWith(changes: object = {}): Subscription {
  return S.decodeUnknownSync(Subscription)({
    id: firstSubscription,
    projectId: "PROJECT-a",
    provider: "github",
    apiRoot,
    repositoryId: "100",
    kinds: ["issue", "change", "push", "ci"],
    secrets: [
      {
        secret: {
          owner: "harness",
          id: "webhook-widgets",
        },
        until: null,
      },
    ],
    revoked: false,
    limits: {
      bodyBytes: 1_048_576,
      backlog: 100,
      retentionMs: 86_400_000,
      freshnessMs: 300_000,
    },
    ...changes,
  });
}

/** Build a subscription that holds only so many unhandled entries. */
function limitedTo(backlog: number) {
  return subscriptionWith({
    limits: {
      ...subscriptionWith().limits,
      backlog,
    },
  });
}

/** Build the admitted entry of one content under one delivery ID. */
function entryFor(
  content = "content-1",
  deliveryId = "DELIVERY-1",
  subscription = subscriptionWith(),
): InboxEntry {
  return {
    subscription,
    event: {
      ...receivedEvent,
      deliveryId,
    },
    digest: sha256(content),
  };
}

/** Build the current facts that allow the owner to read the repository of one project. */
function factsFor(projectId = "PROJECT-a") {
  const context = {
    actorId: "ACTOR-owner",
    projectId,
    stageId: "STAGE-review",
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId,
      target: "widgets",
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: "widgets",
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Build the access of the owner, with some parts replaced. */
function accessFor(changes: Partial<InboxAccess> = {}): InboxAccess {
  return {
    actorId: "ACTOR-owner",
    mapping: {
      alias: "widgets",
      binding: {
        apiRoot,
        repositoryId: "100",
      },
    },
    facts: Effect.succeed(factsFor()),
    ...changes,
  };
}

/** Complete a rescan that found these objects. */
function rescanOf(found: readonly RescanReference[] = references) {
  return Effect.succeed({
    complete: true,
    references: found,
  });
}

/** Read the tag of a refusal. */
function tagOf({
  _tag,
}: {
  /** Name the kind of the failure. */
  readonly _tag: string;
}) {
  return _tag;
}

/** Say how a call that closes a gap ended. */
function endingOf(exit: Exit.Exit<boolean, unknown>) {
  if (Exit.isSuccess(exit)) {
    return exit.value ? "closed" : "left open";
  }

  return Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed";
}

/** Read the content and the state of every entry. */
function* selectEntries() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select subscription_id,delivery_id,content_digest,state
    from tessera_webhook_inbox order by subscription_id,delivery_id,state,received_at`;
}

/** Read only the states of the entries. */
function* selectStates() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select state from tessera_webhook_inbox order by state`;
}

/** Read every gap with its reason and whether it is open. */
function* selectGaps() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select reason,closed_at is null as open
    from tessera_webhook_gaps order by reason,since`;
}

/** Read every gap with its length in minutes and whether it ends within the last minute. */
function* selectPauses() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select reason,closed_at is null as open,
      round(extract(epoch from until-since)/60)::int as minutes,
      until>clock_timestamp()-interval '1 minute' as recent
    from tessera_webhook_gaps order by since`;
}

/** Move the expiry of every entry into the past. */
function* expireEntries() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_webhook_inbox set received_at=received_at-interval '2 days',
    expires_at=clock_timestamp()-interval '1 second'`;
}

/** Move the last served time into the past. */
function* ageMark(seconds: number) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_webhook_receivers
    set served_at=served_at-make_interval(secs => ${seconds}::float8)`;
}

/** Move every gap three hours into the past. */
function* ageGaps() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_webhook_gaps
    set since=since-interval '3 hours',until=until-interval '3 hours'`;
}

/** The store holds or returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

postgresSuite(
  "webhook inbox store",
  /** One content has one durable entry, a loss leaves a gap and no project sees another. */
  function verifyInboxStore({ database, reconnect }) {
    beforeEach(
      /** Install the schema in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);
      },
    );

    /** Store one entry. */
    function accept(entry: InboxEntry) {
      return database().runPromise(acceptEntry(entry));
    }

    /** Count one refusal. */
    function refuse(subscriptionId: string | null, reason: DeliveryRefusal) {
      return database().runPromise(countRefusal(subscriptionId, reason));
    }

    /** Open the receiver of the first subscription. */
    function open() {
      return database().runPromise(openReceiver(subscriptionWith(), toleratedMs));
    }

    /** Read the rows and the gaps as one reader. */
    function read(subscription = subscriptionWith(), access = accessFor()) {
      return database().runPromise(readInbox(subscription, access));
    }

    /** Mark one row as handled. */
    function settle(entryId: string, subscription = subscriptionWith(), access = accessFor()) {
      return database().runPromise(settleEntry(subscription, entryId, access));
    }

    /** Close one gap with a rescan. */
    function close(
      gapId: string,
      rescan = rescanOf(),
      subscription = subscriptionWith(),
      access = accessFor(),
    ) {
      return database().runPromise(closeGap(subscription, gapId, access, rescan));
    }

    /** Read the content and the state of every entry. */
    function entries() {
      return database().runPromise(Effect.gen(selectEntries));
    }

    /** Read the states of the entries. */
    function states() {
      return database().runPromise(Effect.gen(selectStates));
    }

    /** Read every gap. */
    function gaps() {
      return database().runPromise(Effect.gen(selectGaps));
    }

    /** Read every gap with its length. */
    function pauses() {
      return database().runPromise(Effect.gen(selectPauses));
    }

    /** Let every stored entry expire. */
    function expire() {
      return database().runPromise(Effect.gen(expireEntries));
    }

    /** Let the last served time lie this many seconds back. */
    function age(seconds: number) {
      return database().runPromise(Effect.fn(ageMark)(seconds));
    }

    /** Find the ID of the first row that the owner can read. */
    async function firstEntryId() {
      const { entries: rows } = await read();

      return rows[0]?.id ?? missingId;
    }

    /** Find the ID of the first gap that the owner can read. */
    async function firstGapId() {
      const { gaps: open } = await read();

      return open[0]?.id ?? missingId;
    }

    /** Leave an offline gap of one hour and return its ID. */
    async function pause() {
      await open();

      await age(3600);

      await open();

      return firstGapId();
    }

    test(
      "store one row with exactly the fields of the entry",
      /** No column holds anything else of the delivery or of the subscription. */
      async function storeExactFields() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const verdict = await accept(entryFor());

        const stored = await database().runPromise(
          sql`select to_jsonb(entry)-'id'-'received_at'-'expires_at' as fields
            from tessera_webhook_inbox entry`,
        );

        expectValue(
          {
            verdict,
            stored,
          },
          {
            verdict: "accepted",
            stored: [
              {
                fields: {
                  subscription_id: firstSubscription,
                  project_id: "PROJECT-a",
                  delivery_id: "DELIVERY-1",
                  content_digest: sha256("content-1"),
                  kind: "issue",
                  object: "issue/7",
                  revision: commit,
                  action: "opened",
                  state: "accepted",
                },
              },
            ],
          },
        );
      },
    );

    test(
      "keep an entry for the retention of its subscription",
      /** The database sets both times. */
      async function setExpiry() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        await accept(entryFor());

        const kept = await database().runPromise(
          sql`select round(extract(epoch from expires_at-received_at))::int as seconds
            from tessera_webhook_inbox`,
        );

        expectValue(kept, [
          {
            seconds: 86_400,
          },
        ]);
      },
    );

    test.each([
      {
        name: "the same delivery ID",
        deliveryId: "DELIVERY-1",
      },
      {
        name: "another delivery ID",
        deliveryId: "DELIVERY-2",
      },
    ])(
      "answer duplicate for the same content under $name",
      /** The ID of GitHub is not signed, so the content decides. */
      async function recognizeContent({ deliveryId }) {
        await accept(entryFor());

        const verdict = await accept(entryFor("content-1", deliveryId));

        expectValue(
          {
            verdict,
            rows: await entries(),
          },
          {
            verdict: "duplicate",
            rows: [
              {
                subscription_id: firstSubscription,
                delivery_id: "DELIVERY-1",
                content_digest: sha256("content-1"),
                state: "accepted",
              },
            ],
          },
        );
      },
    );

    /** Handle the only stored entry. */
    async function handleEntry() {
      await settle(await firstEntryId());
    }

    /** Let the only stored entry expire and have the inbox notice it with another content. */
    async function expireEntry() {
      await expire();

      await accept(entryFor("content-other", "DELIVERY-other"));
    }

    const endings = [
      {
        name: "handled",
        end: handleEntry,
      },
      {
        name: "expired",
        end: expireEntry,
      },
    ];

    test.each(endings)(
      "answer duplicate for content whose entry was $name",
      /** A repeated delivery neither fails nor makes a second entry. */
      async function recognizeEndedContent({ end }) {
        await accept(entryFor());

        await end();

        const verdict = await accept(entryFor());

        expectValue(verdict, "duplicate");
      },
    );

    test.each(endings)(
      "quarantine another content under the ID of an entry that was $name",
      /** The end of an entry does not free its delivery ID. */
      async function keepEndedId({ end }) {
        await accept(entryFor());

        await end();

        const verdict = await accept(entryFor("content-2"));

        expectValue(verdict, "conflict");
      },
    );

    test(
      "quarantine another content under a used ID once",
      /** The accepted row stays, and the repeated conflict adds nothing. */
      async function quarantineConflict() {
        const sound = await accept(entryFor());

        const first = await accept(entryFor("content-2"));

        const again = await accept(entryFor("content-2"));

        expectValue(
          {
            sound,
            first,
            again,
            rows: await entries(),
          },
          {
            sound: "accepted",
            first: "conflict",
            again: "conflict",
            rows: [
              {
                subscription_id: firstSubscription,
                delivery_id: "DELIVERY-1",
                content_digest: sha256("content-1"),
                state: "accepted",
              },
              {
                subscription_id: firstSubscription,
                delivery_id: "DELIVERY-1",
                content_digest: sha256("content-2"),
                state: "quarantined",
              },
            ],
          },
        );
      },
    );

    test(
      "keep equal IDs and contents of two subscriptions apart",
      /** Neither delivery is a duplicate of the other. */
      async function separateSubscriptions() {
        const other = subscriptionWith({
          id: secondSubscription,
        });

        const verdicts = [
          await accept(entryFor()),
          await accept(entryFor("content-1", "DELIVERY-1", other)),
        ];

        expectValue(
          {
            verdicts,
            states: await states(),
          },
          {
            verdicts: ["accepted", "accepted"],
            states: [
              {
                state: "accepted",
              },
              {
                state: "accepted",
              },
            ],
          },
        );
      },
    );

    test(
      "accept one of ten equal deliveries at once",
      /** The nine others are duplicates, and one row exists. */
      async function raceEqualDeliveries() {
        /** Deliver the same entry. */
        function deliver() {
          return accept(entryFor());
        }

        const verdicts = await Promise.all(
          Array.from(
            {
              length: 10,
            },
            deliver,
          ),
        );

        expectValue(
          {
            verdicts: verdicts.toSorted(),
            states: await states(),
          },
          {
            verdicts: ["accepted", ...Array<string>(9).fill("duplicate")],
            states: [
              {
                state: "accepted",
              },
            ],
          },
        );
      },
    );

    test(
      "accept one of two contents that arrive at once under one ID",
      /** The other one is quarantined. */
      async function raceContents() {
        const verdicts = await Promise.all([accept(entryFor()), accept(entryFor("content-2"))]);

        expectValue(
          {
            verdicts: verdicts.toSorted(),
            states: await states(),
          },
          {
            verdicts: ["accepted", "conflict"],
            states: [
              {
                state: "accepted",
              },
              {
                state: "quarantined",
              },
            ],
          },
        );
      },
    );

    test(
      "store nothing when the connection ends before the commit",
      /** The same delivery is accepted once afterwards. */
      async function loseBeforeCommit() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        await database()
          .runPromise(sql`create function stop_commit() returns trigger language plpgsql as $$
            begin perform pg_terminate_backend(pg_backend_pid()); return null; end $$`);

        // A deferred trigger runs at the commit, after every write of the step.
        await database().runPromise(
          sql`create constraint trigger stop_commit after insert on tessera_webhook_inbox
            deferrable initially deferred for each row execute function stop_commit()`,
        );

        const lost = await database().runPromiseExit(acceptEntry(entryFor()));

        await reconnect();

        const left = await entries();

        const recovered = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(recovered`drop trigger stop_commit on tessera_webhook_inbox`);

        const retried = [await accept(entryFor()), await accept(entryFor())];

        expectValue(
          {
            failed: Exit.isFailure(lost),
            left,
            retried,
          },
          {
            failed: true,
            left: [],
            retried: ["accepted", "duplicate"],
          },
        );
      },
    );

    test(
      "answer duplicate when the process ended after the commit",
      /** The first answer never reached the host, and the entry survives. */
      async function loseAfterCommit() {
        await accept(entryFor());

        await reconnect();

        const verdict = await accept(entryFor());

        expectValue(
          {
            verdict,
            states: await states(),
          },
          {
            verdict: "duplicate",
            states: [
              {
                state: "accepted",
              },
            ],
          },
        );
      },
    );

    test(
      "block an entry inside a transaction of the caller",
      /** An answer must follow a commit. Outside of the transaction the same call succeeds. */
      async function blockInsideTransaction() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const blocked = await database().runPromise(
          Effect.flip(sql.withTransaction(acceptEntry(entryFor()))),
        );

        const left = await entries();

        const sound = await accept(entryFor());

        expectValue(
          {
            blocked: tagOf(blocked),
            left,
            sound,
          },
          {
            blocked: "GuidedBlocked",
            left: [],
            sound: "accepted",
          },
        );
      },
    );

    test(
      "refuse at the limit and open one gap",
      /** No refused delivery makes a row, and one gap stands for all of them. */
      async function refuseFullBacklog() {
        const subscription = limitedTo(2);

        await accept(entryFor("content-1", "DELIVERY-1", subscription));

        await accept(entryFor("content-2", "DELIVERY-2", subscription));

        const refused = [
          await accept(entryFor("content-3", "DELIVERY-3", subscription)),
          await accept(entryFor("content-4", "DELIVERY-4", subscription)),
          await accept(entryFor("content-3", "DELIVERY-3", subscription)),
        ];

        expectValue(
          {
            refused,
            states: await states(),
            gaps: await gaps(),
          },
          {
            refused: ["backlog", "backlog", "backlog"],
            states: [
              {
                state: "accepted",
              },
              {
                state: "accepted",
              },
            ],
            gaps: [
              {
                reason: "backlog",
                open: true,
              },
            ],
          },
        );
      },
    );

    test.each([
      {
        verdict: "duplicate",
        content: "content-1",
      },
      {
        verdict: "conflict",
        content: "content-2",
      },
    ])(
      "still answer $verdict at the limit",
      /** A known content and a used ID are judged before the backlog. */
      async function judgeBeforeBacklog({ verdict, content }) {
        const subscription = limitedTo(1);

        await accept(entryFor("content-1", "DELIVERY-1", subscription));

        const observed = await accept(entryFor(content, "DELIVERY-1", subscription));

        expectValue(observed, verdict);
      },
    );

    test(
      "make room with a handled row",
      /** The refused delivery is accepted afterwards. */
      async function settleMakesRoom() {
        const subscription = limitedTo(1);

        const second = entryFor("content-2", "DELIVERY-2", subscription);

        await accept(entryFor("content-1", "DELIVERY-1", subscription));

        const full = await accept(second);

        const entryId = await firstEntryId();

        const settled = [await settle(entryId), await settle(entryId)];

        const sound = await accept(second);

        expectValue(
          {
            full,
            settled,
            sound,
            states: await states(),
          },
          {
            full: "backlog",
            settled: [true, false],
            sound: "accepted",
            states: [
              {
                state: "accepted",
              },
              {
                state: "handled",
              },
            ],
          },
        );
      },
    );

    test(
      "make room with expired rows and leave one gap",
      /** Nobody handled them, so the loss is named. */
      async function expiryMakesRoom() {
        const subscription = limitedTo(2);

        await accept(entryFor("content-1", "DELIVERY-1", subscription));

        await accept(entryFor("content-2", "DELIVERY-2", subscription));

        await expire();

        const verdict = await accept(entryFor("content-3", "DELIVERY-3", subscription));

        expectValue(
          {
            verdict,
            states: await states(),
            gaps: await gaps(),
          },
          {
            verdict: "accepted",
            states: [
              {
                state: "accepted",
              },
              {
                state: "expired",
              },
              {
                state: "expired",
              },
            ],
            gaps: [
              {
                reason: "expired",
                open: true,
              },
            ],
          },
        );
      },
    );

    test(
      "open no gap for a handled row that reaches its end",
      /** Nothing was lost, so nothing asks for a rescan. */
      async function endHandledRow() {
        await accept(entryFor());

        await handleEntry();

        await expireEntry();

        expectValue(
          {
            states: await states(),
            gaps: await gaps(),
          },
          {
            states: [
              {
                state: "accepted",
              },
              {
                state: "handled",
              },
            ],
            gaps: [],
          },
        );
      },
    );

    /** Add up the counts of each subscription and reason. */
    function* selectCounts() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select subscription_id,reason,sum(count)::int as total
        from tessera_webhook_refusals group by 1,2 order by 1,2`;
    }

    test(
      "count refusals by subscription and reason",
      /** Each pair has its own count. */
      async function countByReason() {
        await refuse(firstSubscription, "kind");

        await refuse(firstSubscription, "kind");

        await refuse(firstSubscription, "repository");

        await refuse(secondSubscription, "kind");

        expectValue(await database().runPromise(Effect.gen(selectCounts)), [
          {
            subscription_id: firstSubscription,
            reason: "kind",
            total: 2,
          },
          {
            subscription_id: firstSubscription,
            reason: "repository",
            total: 1,
          },
          {
            subscription_id: secondSubscription,
            reason: "kind",
            total: 1,
          },
        ]);
      },
    );

    test(
      "count refusals by the hour",
      /** A refusal of an earlier hour keeps its own row. */
      async function countByHour() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        await refuse(firstSubscription, "kind");

        await database().runPromise(
          sql`update tessera_webhook_refusals set hour=hour-interval '2 hours'`,
        );

        await refuse(firstSubscription, "kind");

        const counts = await database().runPromise(
          sql`select count from tessera_webhook_refusals order by hour`,
        );

        expectValue(counts, [
          {
            count: 1,
          },
          {
            count: 1,
          },
        ]);
      },
    );

    test(
      "count an unknown subscription under one fixed name",
      /** No text of a caller reaches the row. */
      async function countUnknown() {
        await refuse(null, "unauthenticated");

        await refuse(null, "unauthenticated");

        expectValue(await database().runPromise(Effect.gen(selectCounts)), [
          {
            subscription_id: "unknown",
            reason: "unauthenticated",
            total: 2,
          },
        ]);
      },
    );

    test(
      "keep one row for a thousand refusals",
      /** A stranger cannot fill the database. A second row appears only across an hour. */
      async function boundRefusals() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        /** Refuse one more delivery of a stranger. */
        function refusal() {
          return countRefusal(null, "unauthenticated");
        }

        await database().runPromise(
          Effect.all(
            Array.from(
              {
                length: 1000,
              },
              refusal,
            ),
            {
              concurrency: 8,
              discard: true,
            },
          ),
        );

        const stored = await database().runPromise(
          sql`select sum(count)::int as total,count(*)<=2 as bounded
            from tessera_webhook_refusals`,
        );

        expectValue(stored, [
          {
            total: 1000,
            bounded: true,
          },
        ]);
      },
      60_000,
    );

    test(
      "open no gap at the first opening",
      /** Nothing was served before, so nothing can be missing since then. */
      async function firstOpening() {
        await open();

        expectValue(await gaps(), []);
      },
    );

    test.each([
      {
        name: "a long pause",
        seconds: 3600,
        expected: [
          {
            reason: "offline",
            open: true,
            minutes: 60,
            recent: true,
          },
        ],
      },
      {
        name: "a pause within the tolerance",
        seconds: 30,
        expected: [],
      },
    ])(
      "record the gap of $name",
      /** A gap has both ends, because the receiver serves again. */
      async function openAfterPause({ seconds, expected }) {
        await open();

        await age(seconds);

        await open();

        expectValue(await pauses(), expected);
      },
    );

    test(
      "measure a pause from the last served mark",
      /** A served subscription was not offline. */
      async function measureFromMark() {
        await open();

        await age(3600);

        await database().runPromise(markServed(subscriptionWith()));

        await open();

        expectValue(await gaps(), []);
      },
    );

    test(
      "open no second gap for the same pause",
      /** The opening moves the mark, so a closed gap does not return. */
      async function openTwice() {
        const gapId = await pause();

        await close(gapId, rescanOf([]));

        await open();

        expectValue(await gaps(), [
          {
            reason: "offline",
            open: false,
          },
        ]);
      },
    );

    test(
      "extend the open gap over a later pause",
      /** One open gap reaches from the first loss to the latest return. */
      async function extendOpenGap() {
        await pause();

        await database().runPromise(Effect.gen(ageGaps));

        await age(3600);

        await open();

        expectValue(await pauses(), [
          {
            reason: "offline",
            open: true,
            minutes: 240,
            recent: true,
          },
        ]);
      },
    );

    /** Read the rows of the rescan. */
    function* selectFound() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select kind,object,revision,action,state
        from tessera_webhook_inbox order by object`;
    }

    /** Read the rows of the rescan. */
    function found() {
      return database().runPromise(Effect.gen(selectFound));
    }

    const foundRows = [
      {
        kind: "change",
        object: "change/8",
        revision: "d".repeat(40),
        action: null,
        state: "accepted",
      },
      {
        kind: "issue",
        object: "issue/9",
        revision: commit,
        action: null,
        state: "accepted",
      },
    ];

    test(
      "close a gap with a complete rescan and add its references once",
      /** A second call adds nothing, and a closed gap is no longer shown. */
      async function closeOnce() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const gapId = await pause();

        const first = await close(gapId);

        const second = await close(
          gapId,
          rescanOf([
            {
              kind: "issue",
              object: "issue/10",
              revision: commit,
            },
          ]),
        );

        const closed = await database().runPromise(
          sql`select closed_by,closed_at is not null as closed from tessera_webhook_gaps`,
        );

        expectValue(
          {
            first,
            second,
            rows: await found(),
            closed,
            shown: (await read()).gaps,
          },
          {
            first: true,
            second: false,
            rows: foundRows,
            closed: [
              {
                closed_by: "ACTOR-owner",
                closed: true,
              },
            ],
            shown: [],
          },
        );
      },
    );

    test(
      "name the delivery of a rescan row after its gap, object and revision",
      /** The ID cannot meet an ID of a host. */
      async function nameRescanRows() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const gapId = await pause();

        await close(gapId);

        const names = await database().runPromise(
          sql`select delivery_id from tessera_webhook_inbox order by object`,
        );

        expectValue(names, [
          {
            delivery_id: `rescan/${gapId}/change/8/${"d".repeat(40)}`,
          },
          {
            delivery_id: `rescan/${gapId}/issue/9/${commit}`,
          },
        ]);
      },
    );

    test(
      "close a gap once when two calls run at once",
      /** One call writes the rows and the end of the gap. */
      async function raceClosings() {
        const gapId = await pause();

        const closed = await Promise.all([close(gapId), close(gapId)]);

        expectValue(
          {
            closed: closed.toSorted(),
            rows: await found(),
          },
          {
            closed: [false, true],
            rows: foundRows,
          },
        );
      },
    );

    test(
      "add rescan rows beyond the backlog limit, which then refuses deliveries",
      /** The rescan loses nothing, and the limit holds afterwards. */
      async function rescanBeyondLimit() {
        const subscription = limitedTo(1);

        const gapId = await pause();

        await accept(entryFor("content-1", "DELIVERY-1", subscription));

        const closed = await close(gapId, rescanOf(), subscription);

        const next = await accept(entryFor("content-2", "DELIVERY-2", subscription));

        expectValue(
          {
            closed,
            next,
            states: await states(),
          },
          {
            closed: true,
            next: "backlog",
            states: [
              {
                state: "accepted",
              },
              {
                state: "accepted",
              },
              {
                state: "accepted",
              },
            ],
          },
        );
      },
    );

    /** Pair a rescan that does not finish its work with the way the call ends. */
    type UnfinishedCase = {
      /** Name the rescan in the case title. */
      readonly name: string;

      /** Say how the call ends. */
      readonly ending: string;

      /** Supply the rescan. */
      readonly rescan: Effect.Effect<
        {
          /** Say whether the host was read completely. */
          readonly complete: boolean;

          /** List the objects that were found. */
          readonly references: readonly RescanReference[];
        },
        string
      >;
    };

    test.each<UnfinishedCase>([
      {
        name: "an incomplete",
        ending: "left open",
        rescan: Effect.succeed({
          complete: false,
          references,
        }),
      },
      {
        name: "a failed",
        ending: "failed",
        rescan: Effect.fail("unreachable"),
      },
      {
        name: "an interrupted",
        ending: "interrupted",
        rescan: Effect.interrupt,
      },
    ])(
      "leave the gap open after $name rescan",
      /** Nothing is added, and a complete rescan closes the same gap afterwards. */
      async function keepGapOpen({ ending, rescan }) {
        const gapId = await pause();

        const exit = await database().runPromiseExit(
          closeGap(subscriptionWith(), gapId, accessFor(), rescan),
        );

        const left = {
          rows: await found(),
          gaps: await gaps(),
        };

        const sound = await close(gapId);

        expectValue(
          {
            ending: endingOf(exit),
            left,
            sound,
          },
          {
            ending,
            left: {
              rows: [],
              gaps: [
                {
                  reason: "offline",
                  open: true,
                },
              ],
            },
            sound: true,
          },
        );
      },
    );

    test(
      "write nothing when the grant is withdrawn during the rescan",
      /** The facts are resolved again before the write. */
      async function withdrawDuringRescan() {
        const gapId = await pause();

        let withdrawn = false;

        /** Resolve the grant as it is at this moment. */
        function resolveFacts() {
          return withdrawn
            ? Effect.fail(
                new AccessDenied({
                  reason: "grant",
                }),
              )
            : Effect.succeed(factsFor());
        }

        /** Withdraw the grant while the host is read. */
        function withdrawAndReport() {
          withdrawn = true;

          return {
            complete: true,
            references,
          };
        }

        const access = accessFor({
          facts: Effect.suspend(resolveFacts),
        });

        const refused = await database().runPromise(
          Effect.flip(closeGap(subscriptionWith(), gapId, access, Effect.sync(withdrawAndReport))),
        );

        const left = {
          rows: await found(),
          gaps: await gaps(),
        };

        const sound = await close(gapId);

        expectValue(
          {
            refused: tagOf(refused),
            left,
            sound,
          },
          {
            refused: "AccessDenied",
            left: {
              rows: [],
              gaps: [
                {
                  reason: "offline",
                  open: true,
                },
              ],
            },
            sound: true,
          },
        );
      },
    );

    /** Leave one offline gap and one accepted entry, and return their IDs. */
    async function prepareRows() {
      const gapId = await pause();

      await accept(entryFor());

      return {
        gapId,
        entryId: await firstEntryId(),
      };
    }

    /** Use every call of an authorized reader on the prepared rows. */
    async function useRows(entryId: string, gapId: string) {
      const seen = await read();

      return {
        entries: seen.entries.length,
        gaps: seen.gaps.length,
        settled: await settle(entryId),
        closed: await close(gapId),
      };
    }

    const soundUse = {
      entries: 1,
      gaps: 1,
      settled: true,
      closed: true,
    };

    test(
      "give an authorized reader the rows and the gaps with their fields only",
      /** A row carries no content, digest or delivery ID. */
      async function readRows() {
        await prepareRows();

        expectValue(await read(), {
          entries: [
            {
              id: expect.any(String),
              kind: "issue",
              object: "issue/7",
              revision: commit,
              action: "opened",
              state: "accepted",
              receivedAt: expect.any(Number),
            },
          ],
          gaps: [
            {
              id: expect.any(String),
              reason: "offline",
              since: expect.any(Number),
              until: expect.any(Number),
            },
          ],
        });
      },
    );

    test(
      "show a revoked subscription its own rows",
      /** A revocation stops deliveries, not the reading of what arrived. */
      async function readRevoked() {
        await prepareRows();

        const seen = await read(
          subscriptionWith({
            revoked: true,
          }),
        );

        expectValue(seen.entries.length, 1);
      },
    );

    test.each([
      {
        name: "another actor",
        access: accessFor({
          actorId: "ACTOR-stranger",
        }),
      },
      {
        name: "an actor without a grant",
        access: accessFor({
          facts: Effect.fail(
            new AccessDenied({
              reason: "grant",
            }),
          ),
        }),
      },
      {
        name: "the facts of another project",
        access: accessFor({
          facts: Effect.succeed(factsFor("PROJECT-b")),
        }),
      },
      {
        name: "another alias",
        access: accessFor({
          mapping: {
            ...accessFor().mapping,
            alias: "gadgets",
          },
        }),
      },
      {
        name: "a mapping of another repository",
        access: accessFor({
          mapping: {
            alias: "widgets",
            binding: {
              apiRoot,
              repositoryId: "101",
            },
          },
        }),
      },
      {
        name: "a mapping of another host",
        access: accessFor({
          mapping: {
            alias: "widgets",
            binding: {
              apiRoot: "https://other.example.test/api/v3",
              repositoryId: "100",
            },
          },
        }),
      },
    ])(
      "refuse $name without telling whether a row exists",
      /** Nothing changes, no host is read, and the owner can use the same rows. */
      async function refuseOutsider({ access }) {
        const { entryId, gapId } = await prepareRows();

        const subscription = subscriptionWith();

        let rescans = 0;

        /** Count each read of the host. */
        function countRescan() {
          rescans += 1;

          return {
            complete: true,
            references,
          };
        }

        /** Catch the refusal of one call. */
        function refusalOf<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
          return database().runPromise(Effect.flip(step));
        }

        /** Try to close one gap. */
        function closing(id: string) {
          return closeGap(subscription, id, access, Effect.sync(countRescan));
        }

        const reading = await refusalOf(readInbox(subscription, access));

        const settling = await refusalOf(settleEntry(subscription, entryId, access));

        const settlingMissing = await refusalOf(settleEntry(subscription, missingId, access));

        const closingKnown = await refusalOf(closing(gapId));

        const closingMissing = await refusalOf(closing(missingId));

        expectValue(
          {
            refusals: [reading, settling, settlingMissing, closingKnown, closingMissing].map(tagOf),
            sameSettling: JSON.stringify(settling) === JSON.stringify(settlingMissing),
            sameClosing: JSON.stringify(closingKnown) === JSON.stringify(closingMissing),
            rescans,
            sound: await useRows(entryId, gapId),
          },
          {
            refusals: Array<string>(5).fill("AccessDenied"),
            sameSettling: true,
            sameClosing: true,
            rescans: 0,
            sound: soundUse,
          },
        );
      },
    );

    test.each([
      {
        name: "another project",
        subscription: subscriptionWith({
          projectId: "PROJECT-b",
        }),
        access: accessFor({
          facts: Effect.succeed(factsFor("PROJECT-b")),
        }),
      },
      {
        name: "another subscription",
        subscription: subscriptionWith({
          id: secondSubscription,
        }),
        access: accessFor(),
      },
    ])(
      "show and change no row for $name",
      /** An authorized reader elsewhere finds nothing, and the owner can use the same rows. */
      async function hideForeignRows({ subscription, access }) {
        const { entryId, gapId } = await prepareRows();

        const seen = await read(subscription, access);

        const settled = await settle(entryId, subscription, access);

        const closed = await close(gapId, rescanOf(), subscription, access);

        expectValue(
          {
            seen,
            settled,
            closed,
            sound: await useRows(entryId, gapId),
          },
          {
            seen: {
              entries: [],
              gaps: [],
            },
            settled: false,
            closed: false,
            sound: soundUse,
          },
        );
      },
    );

    test(
      "audit a settled entry and a closed gap without text of the host",
      /** Each row names the project, the actor and the alias. */
      async function auditChanges() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const { entryId, gapId } = await prepareRows();

        await settle(entryId);

        await close(gapId);

        const rows = await database().runPromise(
          sql`select project_id,actor_id,target from tessera_audit order by id`,
        );

        const dump = await database().runPromise(
          sql`select jsonb_agg(to_jsonb(audit))::text as text from tessera_audit audit`,
        );

        const audited = {
          project_id: "PROJECT-a",
          actor_id: "ACTOR-owner",
          target: "widgets",
        };

        expectValue(
          {
            rows,
            leaked: /DELIVERY|issue\/|change\/|opened|git\.example|cccc|dddd/u.test(
              JSON.stringify(dump),
            ),
          },
          {
            rows: [audited, audited],
            leaked: false,
          },
        );
      },
    );

    /** Read everything that the inbox stores, and count the audit rows. */
    function* selectStorage() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select
        (select jsonb_agg(to_jsonb(i)) from tessera_webhook_inbox i) as inbox,
        (select jsonb_agg(to_jsonb(r)) from tessera_webhook_refusals r) as refusals,
        (select jsonb_agg(to_jsonb(g)) from tessera_webhook_gaps g) as gaps,
        (select jsonb_agg(to_jsonb(m)) from tessera_webhook_receivers m) as receivers,
        (select count(*)::int from tessera_audit) as audit`;
    }

    test(
      "block every write on a restored copy",
      /** The same calls succeed before the copy is marked, and the mark keeps every row. */
      async function blockRestoredCopy() {
        const { entryId, gapId } = await prepareRows();

        const subscription = subscriptionWith();

        await refuse(firstSubscription, "kind");

        await database().runPromise(markServed(subscription));

        const before = await database().runPromise(Effect.gen(selectStorage));

        await database().runPromise(holdRestore);

        /** Catch the refusal of one write. */
        function refusalOf<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
          return database().runPromise(Effect.flip(step));
        }

        const refusals = [
          await refusalOf(acceptEntry(entryFor("content-2", "DELIVERY-2"))),
          await refusalOf(countRefusal(firstSubscription, "kind")),
          await refusalOf(openReceiver(subscription, toleratedMs)),
          await refusalOf(markServed(subscription)),
          await refusalOf(settleEntry(subscription, entryId, accessFor())),
          await refusalOf(closeGap(subscription, gapId, accessFor(), rescanOf())),
        ];

        expectValue(
          {
            refusals: refusals.map(tagOf),
            after: await database().runPromise(Effect.gen(selectStorage)),
          },
          {
            refusals: Array<string>(6).fill("GuidedBlocked"),
            after: before,
          },
        );
      },
    );
  },
);
