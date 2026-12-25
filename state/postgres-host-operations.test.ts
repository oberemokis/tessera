import { inspect } from "node:util";
import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, describe, expect, test } from "vitest";
import {
  decodeHostIntent,
  type HostConflict,
  type HostDenialEvent,
  type HostDenialReason,
  type HostDenied,
  type Ticket,
} from "../core/host-operation.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import { AccessDenied } from "../policies/access.ts";
import { type Approval, decodeApproval } from "../policies/approval.ts";
import type { HostAuthority, HostChecks } from "../policies/host-write.ts";
import { migrate } from "./migrations.ts";
import { decideApproval } from "./postgres-approvals.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import {
  auditHostDenial,
  confirmDispatched,
  markDispatched,
  readRunOperations,
  reserveOperation,
  settleOperation,
} from "./postgres-host-operations.ts";

// The store receives the digest, so these tests do not depend on the policy that computes it.
const inputDigest = "a".repeat(64);

const changedDigest = "b".repeat(64);

const minute = 60_000;

const receipt = {
  effectId: "effect-1",
  revision: "rev-new",
};

const destination = {
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId: "PROJECT-a",
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "900001",
  principalId: "900002",
};

const source = {
  ...destination,
  alias: "gadgets",
  repositoryId: "900003",
};

/** Decode the write of one request key, with some fields replaced. */
function intentFor(key: string, changes: object = {}) {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId: "PROJECT-a",
      actorId: "ACTOR-owner",
      requestId: `REQUEST-${key}`,
      runId: "RUN-a",
      action: "ref.update",
      source,
      sourceRevision: "rev-source",
      destination,
      locator: "refs/heads/main",
      expected: "rev-old",
      candidate: "rev-new",
      payloadDigest: "f".repeat(64),
      ...changes,
    }),
  );
}

/** Decode the terms of the approval of one request key, with some terms replaced. */
function scopeFor(key: string, changes: object = {}) {
  const command = Effect.runSync(
    decodeApproval({
      event: "request",
      scope: {
        projectId: "PROJECT-a",
        requestId: `REQUEST-${key}`,
        approvalId: `APPROVAL-${key}`,
        actorId: "ACTOR-owner",
        approverId: "ACTOR-lead",
        action: "repository.write",
        stageId: "STAGE-publish",
        environment: "preview",
        target: "widgets",
        candidate: "rev-new",
        policy: "policy-1",
        inputDigest,
        expiresAt: Date.UTC(2099, 0, 1),
        ...changes,
      },
    }),
  );

  return command.scope;
}

/** Name the role of the actor's only grant. */
type Role =
  /** The role may write to the repository. */
  | "implementer"
  /** The role may only read, so a write loses its grant. */
  | "reviewer";

/** Resolve current facts that match the terms, as seen by the operator or the approver. */
function factsFor(
  scope: Approval["scope"],
  callerRole:
    /** The actor of the approval asks. */
    | "operator"
    /** The assigned approver answers. */
    | "approver" = "operator",
  role: Role = "implementer",
  live: Approval["scope"] = scope,
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** Supply the authority that the store checks inside its transaction. */
function writeFor(
  scope: Approval["scope"],
  role: Role = "implementer",
  live: Approval["scope"] = scope,
) {
  return Effect.succeed(factsFor(scope, "operator", role, live));
}

/** Require the grant that a consumed approval creates. */
function requireGrant(
  operationId:
    /** The approval was consumed. */
    | string
    /** The decision created no operation. */
    | undefined,
) {
  if (operationId === undefined) {
    throw Error("The approval was not consumed");
  }

  return operationId;
}

/** Narrow a reservation to its ticket. */
function ticketOf(result: Ticket | HostConflict) {
  if ("conflict" in result) {
    throw Error("Unexpected conflict");
  }

  return result;
}

/** Narrow a mark to the ticket that may send. */
function sendingTicket(result: Ticket | "unsafe") {
  if (result === "unsafe") {
    throw Error("Unexpected unsafe mark");
  }

  return result;
}

/** Hold what names the repository of a binding. */
type RepositoryNames = Pick<
  RepositoryBinding,
  /** Select the name in the configuration. */
  | "alias"
  /** Select the repository at the host. */
  | "repositoryId"
>;

/** Select what names the repository of a binding. */
function namesOf({ alias, repositoryId }: RepositoryNames) {
  return {
    alias,
    repositoryId,
  };
}

/** List the repositories of a conflict in their stored order, and keep a ticket as it is. */
function conflictRepositories(result: Ticket | HostConflict) {
  if ("conflict" in result) {
    return result.conflict.map(namesOf);
  }

  return result;
}

/** Describe the first ticket of a reserved command. */
function recordedTicket({ intent, grant }: HostAuthority) {
  return {
    operationId: grant,
    projectId: intent.projectId,
    actorId: intent.actorId,
    requestId: intent.requestId,
    fence: 0,
    state: "recorded",
    receipt: null,
  };
}

/** Describe the stored row of a command that was never dispatched. */
function recordedRow({ intent, scope, grant }: HostAuthority) {
  return {
    project_id: intent.projectId,
    actor_id: intent.actorId,
    request_id: intent.requestId,
    approval_id: scope.approvalId,
    operation_id: grant,
    intent,
    input_digest: inputDigest,
    state: "recorded",
    fence: 0,
    first_dispatched_at: null,
    receipt: null,
  };
}

/** Read every column of every stored operation. */
function* selectOperations() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select * from tessera_host_operations order by request_id`;
}

/** Read the database clock in full precision. */
function* selectClock() {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* sql<{
    /** Receive the database time as text, which keeps its microseconds. */
    at: string;
  }>`select clock_timestamp()::text as at`;

  if (!clock) {
    return yield* Effect.die(Error("Missing database clock"));
  }

  return clock.at;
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

/** The store returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The stored records include these fields. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** One of the records has these fields. */
function expectEntry(observed: readonly SqlConnection.Row[], expected: object) {
  expect(observed).toContainEqual(expect.objectContaining(expected));
}

/** The step refuses with this typed reason. */
async function expectDenied(observed: Promise<unknown>, reason: HostDenied["reason"]) {
  await expect(observed).rejects.toMatchObject({
    _tag: "HostDenied",
    reason,
  });
}

/** The step refuses to run inside the caller's transaction. */
async function expectBlocked(observed: Promise<unknown>) {
  await expect(observed).rejects.toMatchObject({
    _tag: "GuidedBlocked",
    reason: "Uncertain",
  });
}

/** The terminated connection fails the call. */
async function expectInterrupted(observed: Promise<unknown>) {
  await expect(observed).rejects.toThrow(Error);
}

/** The same call succeeds. */
async function expectAccepted(observed: Promise<unknown>) {
  await expect(observed).resolves.not.toBe("unsafe");
}

/** Fail a scenario whose call resolves although it has to reject. */
function rejectResolved(): never {
  throw Error("The call did not reject");
}

/** Print a rejection with all its causes and fields. */
function printRejection(rejection: unknown) {
  return inspect(rejection, {
    depth: null,
  });
}

/** Print the defect of a call, and fail if the call resolves. */
function printedRejection(call: Promise<unknown>) {
  return call.then(rejectResolved, printRejection);
}

/** Serialize PostgreSQL bigint columns as text. JSON has no such type. */
function printable(_key: string, value: unknown) {
  return typeof value === "bigint" ? String(value) : value;
}

/** The serialized records contain none of the markers. */
function expectOmitted(observed: unknown, markers: readonly string[]) {
  const text = JSON.stringify(observed, printable);

  for (const marker of markers) {
    expect(text).not.toContain(marker);
  }
}

postgresSuite(
  "host operation store",
  /** Intents, approvals, fences and receipts stay consistent across refusals and restarts. */
  function verifyHostOperationStore({ database, reconnect }) {
    beforeEach(
      /** Install the schema in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);
      },
    );

    /** Submit one approval event with facts that match its terms. */
    function decide(
      event: "request" | "approve" | "reject" | "retry",
      scope: Approval["scope"],
      role: Role = "implementer",
    ) {
      const callerRole = ["approve", "reject"].includes(event) ? "approver" : "operator";

      return database().runPromise(
        decideApproval(
          {
            event,
            scope,
          },
          Effect.succeed(factsFor(scope, callerRole, role)),
        ),
      );
    }

    /** Consume an approval for one request key and pair it with the write. */
    async function approve(
      key: string,
      terms: object = {},
      changes: object = {},
    ): Promise<HostAuthority> {
      const scope = scopeFor(key, terms);

      await decide("request", scope);

      const decision = await decide("approve", scope);

      return {
        intent: intentFor(key, changes),
        scope,
        grant: requireGrant(decision.operationId),
      };
    }

    /** Reserve the command under current authority. */
    function reserve(
      command: HostAuthority,
      digest = inputDigest,
      write = writeFor(command.scope),
    ) {
      return database().runPromise(reserveOperation(command, digest, write));
    }

    /** Approve and reserve one request key. */
    async function reserved(key: string) {
      const command = await approve(key);

      const ticket = ticketOf(await reserve(command));

      return {
        command,
        ticket,
      };
    }

    /** Mark the operation as about to be sent. */
    function mark(
      ticket: Ticket,
      command: HostAuthority,
      idempotencyMs:
        /** The host recognizes the operation ID for this long. */
        | number
        /** The host treats every request as a new one. */
        | null = null,
      write = writeFor(command.scope),
      read: HostChecks["read"] = Effect.void,
    ) {
      const checks = {
        read,
        write,
      };

      return database().runPromise(markDispatched(ticket, command, checks, idempotencyMs));
    }

    /** Check a marked request again, as its sender does directly before the write. */
    function confirm(
      ticket: Ticket,
      command: HostAuthority,
      write = writeFor(command.scope),
      read: HostChecks["read"] = Effect.void,
    ) {
      const checks = {
        read,
        write,
      };

      return database().runPromise(confirmDispatched(ticket, command, checks));
    }

    /** Reserve and mark one request key. */
    async function marked(key: string) {
      const held = await reserved(key);

      const sent = sendingTicket(await mark(held.ticket, held.command));

      return {
        command: held.command,
        ticket: sent,
      };
    }

    /** Store an outcome. */
    function settle(ticket: Ticket, outcome: Parameters<typeof settleOperation>[1]) {
      return database().runPromise(settleOperation(ticket, outcome));
    }

    /** Read the stored operations. */
    function operations() {
      return database().runPromise(Effect.gen(selectOperations));
    }

    /** Read the status of the approval of one request key. */
    async function approvalStatus(key: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select status from tessera_approvals where approval_id=${`APPROVAL-${key}`}`,
      );
    }

    /** Read the audit trail of one request key. */
    async function auditTrail(key: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select * from tessera_audit where request_id=${`REQUEST-${key}`} order by id`,
      );
    }

    /** Read the audit trail of every project and request. */
    async function everyAuditEntry() {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(sql`select * from tessera_audit order by id`);
    }

    /** Read how the later checks of the approval of one request key ended. */
    async function retries(key: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select result,reason from tessera_audit
          where request_id=${`REQUEST-${key}`} and event='retry' order by id`,
      );
    }

    /** Read the refused writes and outcomes of one request key. */
    async function hostRefusals(key: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select actor_id,event,result,reason from tessera_audit
          where request_id=${`REQUEST-${key}`} and event in ('write','result') order by id`,
      );
    }

    /** Move the stored expiry into the past, so that no test waits for it. */
    async function expire(command: HostAuthority): Promise<HostAuthority> {
      const sql = await database().runPromise(SqlClient.SqlClient);

      await database().runPromise(
        sql`update tessera_approvals set scope=jsonb_set(scope,'{expiresAt}','1')
          where approval_id=${command.scope.approvalId}`,
      );

      return {
        ...command,
        scope: {
          ...command.scope,
          expiresAt: 1,
        },
      };
    }

    /** Move the stored time of the first dispatch into the past. */
    async function ageDispatch(seconds: number) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      await database().runPromise(
        sql`update tessera_host_operations
          set first_dispatched_at=clock_timestamp()-${seconds}*interval '1 second'`,
      );
    }

    test(
      "a reservation stores the whole intent and links the consumed approval without the payload",
      /** The row holds safe metadata only, even if the caller's command carries the content. */
      async function storeIntentBeforeDispatch() {
        const authority = await approve("first");

        const command = {
          ...authority,
          payload: new TextEncoder().encode("private-payload-marker"),
        };

        const ticket = await reserve(command);

        expectValue(ticket, recordedTicket(authority));

        const rows = await operations();

        expectValue(rows, [recordedRow(authority)]);

        expectOmitted(rows, ["private-payload-marker"]);

        const sql = await database().runPromise(SqlClient.SqlClient);

        const linked = await database().runPromise(
          sql`select i.operation_id from tessera_intents i
            join tessera_host_operations h using(project_id,approval_id,operation_id)`,
        );

        expectValue(linked, [
          {
            operation_id: authority.grant,
          },
        ]);
      },
    );

    test(
      "an identical replay returns the same operation, and changed input gives a conflict",
      /** A conflict names the stored repositories and changes neither the row nor the approval. */
      async function compareRepeatedCommands() {
        const { command, ticket } = await reserved("first");

        expectValue(await reserve(command), ticket);

        const before = await operations();

        const changed = {
          ...command,
          intent: intentFor("first", {
            locator: "refs/heads/other",
            destination: {
              ...destination,
              alias: "sprockets",
            },
          }),
        };

        const conflict = await reserve(changed, changedDigest);

        expectValue(conflictRepositories(conflict), [namesOf(source), namesOf(destination)]);

        expectValue(await operations(), before);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);
      },
    );

    /** The step fails, whatever the failure is. */
    async function expectFailed(observed: Promise<unknown>) {
      await expect(observed).rejects.toBeDefined();
    }

    test(
      "an intent with an undeclared field is never stored",
      /** A value of a wider type cannot carry content into the row. */
      async function refuseUndeclaredField() {
        const command = await approve("first");

        const intent = {
          ...command.intent,
          body: "private-comment-marker",
        };

        const undeclared = {
          ...command,
          intent,
        };

        const printed = await printedRejection(reserve(undeclared));

        expectOmitted(printed, [intent.body]);

        expectValue(await operations(), []);

        expectValue(await reserve(command), recordedTicket(command));

        expectValue(await operations(), [recordedRow(command)]);
      },
    );

    test(
      "a conflict carries both stored bindings if the source and the destination are equal",
      /** Each role keeps its binding, and the replay with equal input is no conflict. */
      async function keepEqualBindings() {
        const command = await approve(
          "first",
          {},
          {
            source: destination,
          },
        );

        const ticket = await reserve(command);

        expectValue(await reserve(command), ticket);

        const conflict = await reserve(command, changedDigest);

        expectValue(conflictRepositories(conflict), [namesOf(destination), namesOf(destination)]);
      },
    );

    test(
      "a grant that is not the approval's reserves nothing and is audited as a mismatch",
      /** The consumed approval stays usable for its own grant. */
      async function refuseOtherGrant() {
        const command = await approve("first");

        const forged = {
          ...command,
          grant: "OP-forged",
        };

        await expectDenied(reserve(forged), "approval");

        expectValue(await operations(), []);

        expectValue(await retries("first"), [
          {
            result: "denied",
            reason: "mismatch",
          },
        ]);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await reserve(command), recordedTicket(command));

        expectValue(await operations(), [recordedRow(command)]);
      },
    );

    test(
      "one approval cannot serve two request keys",
      /** Neither the original terms nor terms rewritten for the second key reserve it. */
      async function refuseSecondKey() {
        const { command } = await reserved("first");

        const second = {
          ...command,
          intent: intentFor("second"),
        };

        await expectDenied(reserve(second), "approval");

        const rewritten = {
          ...second,
          scope: {
            ...command.scope,
            requestId: second.intent.requestId,
          },
        };

        await expectDenied(reserve(rewritten), "approval");

        expectValue(await operations(), [recordedRow(command)]);

        const own = await approve("second");

        expectValue(await reserve(own), recordedTicket(own));
      },
    );

    /** Name one way in which a consumed approval ends before its reservation. */
    type EndedApproval = {
      /** Name the case in the title. */
      readonly name: string;

      /** Name the reason that the audit entry records. */
      readonly reason: string;

      /** End the approval and supply the command and authority of the next call. */
      readonly end: (command: HostAuthority) => Promise<Attempt>;
    };

    /** Pair a command with the authority of one call. */
    type Attempt = {
      /** Supply the command. */
      readonly command: HostAuthority;

      /** Resolve the current facts. */
      readonly write: ReturnType<typeof writeFor>;
    };

    /** Let the approval expire. */
    async function endByExpiry(command: HostAuthority) {
      const expired = await expire(command);

      return {
        command: expired,
        write: writeFor(expired.scope),
      };
    }

    /** Take the writing role from the actor. */
    async function endByLostGrant(command: HostAuthority) {
      return {
        command,
        write: writeFor(command.scope, "reviewer"),
      };
    }

    /** Change the policy that governs the write. */
    async function endByPolicyChange(command: HostAuthority) {
      const live = {
        ...command.scope,
        policy: "policy-2",
      };

      return {
        command,
        write: writeFor(command.scope, "implementer", live),
      };
    }

    const endedApprovals: readonly EndedApproval[] = [
      {
        name: "an expired approval",
        reason: "expired",
        end: endByExpiry,
      },
      {
        name: "a revoked grant",
        reason: "grant",
        end: endByLostGrant,
      },
      {
        name: "a changed policy",
        reason: "stale",
        end: endByPolicyChange,
      },
    ];

    test.each(endedApprovals)(
      "$name reserves nothing and commits the revocation with its audit entry",
      /** The refusal leaves no operation, and the revoked approval stays revoked. */
      async function refuseEndedApproval({ reason, end }) {
        const control = await reserved("control");

        const approved = await approve("ended");

        const { command, write } = await end(approved);

        await expectDenied(reserve(command, inputDigest, write), "approval");

        expectValue(await operations(), [recordedRow(control.command)]);

        expectValue(await approvalStatus("ended"), [
          {
            status: "revoked",
          },
        ]);

        expectEntry(await auditTrail("ended"), {
          event: "retry",
          result: "denied",
          reason,
          operation_id: approved.grant,
        });
      },
    );

    test(
      "a rejected approval and an already revoked one reserve nothing",
      /** A negative answer and an earlier revocation survive current authority. */
      async function refuseNegativeDecisions() {
        const control = await reserved("control");

        const rejected = scopeFor("rejected");

        await decide("request", rejected);

        await decide("reject", rejected);

        const forged = {
          intent: intentFor("rejected"),
          scope: rejected,
          grant: "OP-forged",
        };

        await expectDenied(reserve(forged), "approval");

        const revoked = await approve("revoked");

        await decide("retry", revoked.scope, "reviewer");

        await expectDenied(reserve(revoked), "approval");

        expectValue(await operations(), [recordedRow(control.command)]);

        expectEntry(await auditTrail("rejected"), {
          event: "retry",
          result: "denied",
        });

        expectValue(await approvalStatus("revoked"), [
          {
            status: "revoked",
          },
        ]);
      },
    );

    test.each<[string, object]>([
      [
        "action",
        {
          action: "repository.read",
        },
      ],
      [
        "candidate",
        {
          candidate: "rev-other",
        },
      ],
      [
        "target",
        {
          target: "sprockets",
        },
      ],
    ])(
      "an approval for another %s reserves nothing and is audited",
      /** The consumed approval is valid for its own terms only. */
      async function refuseOtherTerms(_name, terms) {
        const control = await reserved("control");

        const command = await approve("other", terms);

        await expectDenied(reserve(command), "approval");

        expectValue(await operations(), [recordedRow(control.command)]);

        expectValue(await approvalStatus("other"), [
          {
            status: "consumed",
          },
        ]);

        expectEntry(await auditTrail("other"), {
          result: "denied",
          reason: "approval",
        });
      },
    );

    test(
      "an interrupted reservation leaves an unused approval and no row for the next call",
      /** A connection lost before commit keeps the decision, and the retry records it once. */
      async function recoverInterruptedReservation() {
        const control = await reserved("control");

        const command = await approve("interrupted");

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database()
          .runPromise(sql`create function stop_operation() returns trigger language plpgsql as $$
            begin perform pg_terminate_backend(pg_backend_pid()); return new; end $$`);

        await database().runPromise(
          sql`create trigger stop before insert on tessera_host_operations
            for each row execute function stop_operation()`,
        );

        await expectInterrupted(reserve(command));

        await reconnect();

        const recovered = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(recovered`drop trigger stop on tessera_host_operations`);

        expectValue(await operations(), [recordedRow(control.command)]);

        expectValue(await approvalStatus("interrupted"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await reserve(command), recordedTicket(command));

        expectValue(await operations(), [recordedRow(control.command), recordedRow(command)]);
      },
    );

    test(
      "two concurrent reservations of one key give one row and one ticket identity",
      /** Both callers receive the same stored operation. */
      async function raceReservations() {
        const command = await approve("first");

        const tickets = await Promise.all([reserve(command), reserve(command)]);

        expectValue(tickets, [recordedTicket(command), recordedTicket(command)]);

        expectValue(await operations(), [recordedRow(command)]);
      },
    );

    test(
      "markDispatched moves a recorded operation once and stores the database time",
      /** A second mark and an old ticket leave the stored time and version unchanged. */
      async function dispatchOnce() {
        const { command, ticket } = await reserved("first");

        const before = await database().runPromise(Effect.gen(selectClock));

        const sent = sendingTicket(await mark(ticket, command));

        expectValue(sent, {
          ...ticket,
          fence: 1,
          state: "dispatched",
        });

        const sql = await database().runPromise(SqlClient.SqlClient);

        const timing = await database().runPromise(
          sql`select first_dispatched_at between ${before}::timestamptz and clock_timestamp()
            as within from tessera_host_operations`,
        );

        expectValue(timing, [
          {
            within: true,
          },
        ]);

        const stored = await operations();

        expectValue(await mark(sent, command), "unsafe");

        await expectDenied(mark(ticket, command), "stale");

        expectValue(await operations(), stored);
      },
    );

    test.each(endedApprovals)(
      "$name between reservation and dispatch refuses the mark",
      /** The operation stays recorded, while an untouched one is dispatched. */
      async function refuseMarkWithoutAuthority({ reason, end }) {
        const control = await reserved("control");

        expectFields(await mark(control.ticket, control.command), {
          state: "dispatched",
        });

        const held = await reserved("ended");

        const { command, write } = await end(held.command);

        await expectDenied(mark(held.ticket, command, null, write), "approval");

        expectFields(await operations(), [
          {
            request_id: "REQUEST-control",
            state: "dispatched",
          },
          {
            request_id: "REQUEST-ended",
            state: "recorded",
            fence: 0,
            first_dispatched_at: null,
          },
        ]);

        expectValue(await approvalStatus("ended"), [
          {
            status: "revoked",
          },
        ]);

        expectEntry(await auditTrail("ended"), {
          event: "retry",
          result: "denied",
          reason,
        });
      },
    );

    test(
      "a ticket from before an accepted change can neither mark nor settle",
      /** Each mark and each outcome hands the operation to the holder of the new ticket. */
      async function fenceStaleParticipant() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command, minute));

        await expectDenied(mark(ticket, command, minute), "stale");

        await expectDenied(settle(ticket, receipt), "stale");

        const repeated = sendingTicket(await mark(sent, command, minute));

        await expectDenied(mark(sent, command, minute), "stale");

        await expectDenied(settle(sent, receipt), "stale");

        const absent = await settle(repeated, "absent");

        await expectDenied(mark(repeated, command, minute), "stale");

        await expectDenied(settle(repeated, receipt), "stale");

        const resent = sendingTicket(await mark(absent, command, minute));

        expectValue(await settle(resent, receipt), {
          ...ticket,
          fence: 5,
          state: "observed",
          receipt,
        });
      },
    );

    test(
      "a mark without read access is forbidden and keeps the operation and the approval",
      /** The same ticket is marked once the read check passes. */
      async function refuseMarkWithoutRead() {
        const { command, ticket } = await reserved("first");

        const unreadable = Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );

        const refused = mark(ticket, command, null, writeFor(command.scope), unreadable);

        await expectDenied(refused, "forbidden");

        expectValue(await operations(), [recordedRow(command)]);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await hostRefusals("first"), [
          {
            actor_id: "unresolved",
            event: "write",
            result: "denied",
            reason: "forbidden",
          },
        ]);

        expectValue(await mark(ticket, command), {
          ...ticket,
          fence: 1,
          state: "dispatched",
        });
      },
    );

    test.each<[string, object]>([
      [
        "request",
        {
          requestId: "private scope text",
        },
      ],
      [
        "project",
        {
          projectId: "PROJECT-other",
        },
      ],
      [
        "candidate",
        {
          candidate: "rev-other",
        },
      ],
    ])(
      "a mark under terms for another %s gives approval and keeps the operation",
      /** The refusal is audited under the stored write, whose own terms then mark it. */
      async function refuseMarkWithOtherTerms(_name, terms) {
        const { command, ticket } = await reserved("first");

        const changed = {
          ...command,
          scope: {
            ...command.scope,
            ...terms,
          },
        };

        // The facts follow the changed terms, so an unchecked term would reach the audit trail.
        await expectDenied(mark(ticket, changed), "approval");

        expectValue(await operations(), [recordedRow(command)]);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectOmitted(await everyAuditEntry(), ["private scope text", "PROJECT-other"]);

        expectValue(await hostRefusals("first"), [
          {
            actor_id: "ACTOR-owner",
            event: "write",
            result: "denied",
            reason: "approval",
          },
        ]);

        expectValue(await mark(ticket, command), {
          ...ticket,
          fence: 1,
          state: "dispatched",
        });
      },
    );

    test.each<[string, object]>([
      [
        "locator",
        {
          locator: "refs/heads/other",
        },
      ],
      [
        "payload digest",
        {
          payloadDigest: "e".repeat(64),
        },
      ],
      [
        "expected revision",
        {
          expected: "rev-other",
        },
      ],
    ])(
      "a mark of a write with another %s gives approval and keeps the operation",
      /** The refusal is audited under the stored request, whose own command then marks it. */
      async function refuseMarkOfOtherWrite(_name, changes) {
        const { command, ticket } = await reserved("first");

        const changed = {
          ...command,
          intent: intentFor("first", changes),
        };

        await expectDenied(mark(ticket, changed), "approval");

        expectValue(await operations(), [recordedRow(command)]);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await hostRefusals("first"), [
          {
            actor_id: "ACTOR-owner",
            event: "write",
            result: "denied",
            reason: "approval",
          },
        ]);

        expectValue(await mark(ticket, command), {
          ...ticket,
          fence: 1,
          state: "dispatched",
        });
      },
    );

    test(
      "a mark of a write with another release of the destination is accepted",
      /** The release is no input of the write, so both intents have one input digest. */
      async function markOtherRelease() {
        const { command, ticket } = await reserved("first");

        const changed = {
          ...command,
          intent: intentFor("first", {
            destination: {
              ...destination,
              release: "19.0.0",
            },
          }),
        };

        expectValue(await mark(ticket, changed), {
          ...ticket,
          fence: 1,
          state: "dispatched",
        });
      },
    );

    test(
      "confirmDispatched accepts a marked request with present authority and changes nothing",
      /** This is the control of every refusal of the confirmation. */
      async function confirmMarkedRequest() {
        const { command, ticket } = await marked("first");

        const stored = await operations();

        expectValue(await confirm(ticket, command), true);

        expectValue(await operations(), stored);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);
      },
    );

    test.each(endedApprovals)(
      "$name after the mark refuses the confirmation and commits the revocation",
      /** The request stays marked, and the revoked approval stays revoked. */
      async function refuseConfirmationWithoutAuthority({ reason, end }) {
        const held = await marked("ended");

        const stored = await operations();

        const { command, write } = await end(held.command);

        expectValue(await confirm(held.ticket, command, write), false);

        expectValue(await operations(), stored);

        expectValue(await approvalStatus("ended"), [
          {
            status: "revoked",
          },
        ]);

        expectEntry(await auditTrail("ended"), {
          event: "retry",
          result: "denied",
          reason,
          operation_id: held.command.grant,
        });
      },
    );

    test(
      "a confirmation without read access is refused, audited and keeps the approval",
      /** The same ticket is confirmed once the read check passes. */
      async function refuseConfirmationWithoutRead() {
        const { command, ticket } = await marked("first");

        const stored = await operations();

        const unreadable = Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );

        const refused = await confirm(ticket, command, writeFor(command.scope), unreadable);

        expectValue(refused, false);

        expectValue(await operations(), stored);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await hostRefusals("first"), [
          {
            actor_id: "unresolved",
            event: "write",
            result: "denied",
            reason: "forbidden",
          },
        ]);

        expectValue(await confirm(ticket, command), true);
      },
    );

    test(
      "a confirmation of another write is refused, audited and keeps the approval",
      /** The command of the stored write is then confirmed. */
      async function refuseConfirmationOfOtherWrite() {
        const { command, ticket } = await marked("first");

        const stored = await operations();

        const changed = {
          ...command,
          intent: intentFor("first", {
            locator: "refs/heads/other",
          }),
        };

        expectValue(await confirm(ticket, changed), false);

        expectValue(await operations(), stored);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);

        expectValue(await hostRefusals("first"), [
          {
            actor_id: "ACTOR-owner",
            event: "write",
            result: "denied",
            reason: "approval",
          },
        ]);

        expectValue(await confirm(ticket, command), true);
      },
    );

    /** Hold a ticket that no longer names a marked request. */
    type OutdatedTicket = {
      /** Name the case in the title. */
      readonly name: string;

      /** Bring a fresh operation to the point where the ticket is outdated. */
      readonly outdate: () => Promise<{
        /** Supply the command. */
        readonly command: HostAuthority;

        /** Supply the outdated ticket. */
        readonly ticket: Ticket;
      }>;
    };

    /** Keep the ticket from before the mark. */
    async function keepUnmarked() {
      const held = await reserved("first");

      await mark(held.ticket, held.command);

      return held;
    }

    /** Keep the ticket that a second mark replaces. */
    async function keepReplaced() {
      const held = await reserved("first");

      const sent = sendingTicket(await mark(held.ticket, held.command, minute));

      await mark(sent, held.command, minute);

      return {
        command: held.command,
        ticket: sent,
      };
    }

    /** Keep the ticket of a request whose outcome is stored. */
    async function keepSettled() {
      const held = await marked("first");

      const settled = await settle(held.ticket, receipt);

      return {
        command: held.command,
        ticket: settled,
      };
    }

    test.each<OutdatedTicket>([
      {
        name: "from before the mark",
        outdate: keepUnmarked,
      },
      {
        name: "that a second mark replaced",
        outdate: keepReplaced,
      },
      {
        name: "after a settlement",
        outdate: keepSettled,
      },
    ])(
      "a confirmation of a ticket $name is refused without an audit entry",
      /** A stale ticket or another state is no decision about the authority. */
      async function refuseOutdatedConfirmation({ outdate }) {
        const { command, ticket } = await outdate();

        const stored = await operations();

        const trail = await auditTrail("first");

        expectValue(await confirm(ticket, command), false);

        expectValue(await operations(), stored);

        expectValue(await auditTrail("first"), trail);

        expectValue(await approvalStatus("first"), [
          {
            status: "consumed",
          },
        ]);
      },
    );

    test(
      "settleOperation rejects an effect ID outside its form and keeps the request open",
      /** The same ticket then accepts a valid receipt. */
      async function refuseInvalidReceipt() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command));

        const stored = await operations();

        const invalid = {
          ...receipt,
          effectId: "effect#1",
        };

        await expectFailed(settle(sent, invalid));

        expectValue(await operations(), stored);

        expectFields(stored, [
          {
            state: "dispatched",
            receipt: null,
          },
        ]);

        expectValue(await settle(sent, receipt), {
          ...ticket,
          fence: 2,
          state: "observed",
          receipt,
        });
      },
    );

    test(
      "settleOperation stores the receipt and accepts no other outcome afterwards",
      /** An observed row keeps its first receipt. */
      async function closeObservedOperation() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command));

        const observed = await settle(sent, receipt);

        expectValue(observed, {
          ...ticket,
          fence: 2,
          state: "observed",
          receipt,
        });

        const stored = await operations();

        expectFields(stored, [
          {
            state: "observed",
            receipt,
          },
        ]);

        const other = {
          effectId: "effect-2",
          revision: "rev-other",
        };

        await expectDenied(settle(observed, other), "stale");

        await expectDenied(settle(observed, "absent"), "stale");

        expectValue(await operations(), stored);
      },
    );

    test(
      "an absent outcome allows another dispatch that keeps the first time",
      /** Proven absence reopens the operation without rewriting when it was first sent. */
      async function dispatchAfterAbsence() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command));

        const absent = await settle(sent, "absent");

        expectValue(absent, {
          ...ticket,
          fence: 2,
          state: "absent",
        });

        await ageDispatch(120);

        const [aged] = await operations();

        expectValue(await mark(absent, command), {
          ...ticket,
          fence: 3,
          state: "dispatched",
        });

        expectFields(await operations(), [
          {
            first_dispatched_at: aged?.first_dispatched_at,
          },
        ]);
      },
    );

    test(
      "a dispatched operation without idempotency is unsafe to send again",
      /** Only the host's guarantee allows the same ticket to move once more. */
      async function refuseRepeatWithoutIdempotency() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command));

        const stored = await operations();

        expectValue(await mark(sent, command, null), "unsafe");

        expectValue(await operations(), stored);

        expectValue(await mark(sent, command, minute), {
          ...sent,
          fence: 2,
        });
      },
    );

    test(
      "a dispatched operation with idempotency is sent again only within the lifetime",
      /** The stored time of the first dispatch decides, not the latest one. */
      async function limitRepeatByLifetime() {
        const { command, ticket } = await reserved("first");

        const sent = sendingTicket(await mark(ticket, command, minute));

        await ageDispatch(30);

        const [aged] = await operations();

        const repeated = sendingTicket(await mark(sent, command, minute));

        expectValue(repeated, {
          ...sent,
          fence: 2,
        });

        expectFields(await operations(), [
          {
            first_dispatched_at: aged?.first_dispatched_at,
          },
        ]);

        await ageDispatch(120);

        const stored = await operations();

        expectValue(await mark(repeated, command, minute), "unsafe");

        expectValue(await operations(), stored);
      },
    );

    /** Prepare one store step that can succeed once. */
    type StoreCall = {
      /** Name the state function in the title. */
      readonly name: string;

      /** Create what the step needs and return the step without running it. */
      readonly prepare: () => Promise<Effect.Effect<unknown, unknown, SqlClient.SqlClient>>;
    };

    /** Prepare a reservation of an approved command. */
    async function prepareReservation() {
      const command = await approve("first");

      return reserveOperation(command, inputDigest, writeFor(command.scope));
    }

    /** Prepare the mark of a recorded operation. */
    async function prepareMark() {
      const { command, ticket } = await reserved("first");

      const checks = {
        read: Effect.void,
        write: writeFor(command.scope),
      };

      return markDispatched(ticket, command, checks, null);
    }

    /** Prepare the confirmation of a marked operation. */
    async function prepareConfirmation() {
      const { command, ticket } = await marked("first");

      const checks = {
        read: Effect.void,
        write: writeFor(command.scope),
      };

      return confirmDispatched(ticket, command, checks);
    }

    /** Prepare the settlement of a dispatched operation. */
    async function prepareSettlement() {
      const { command, ticket } = await reserved("first");

      const sent = sendingTicket(await mark(ticket, command));

      return settleOperation(sent, receipt);
    }

    /** Prepare the audit of a refusal. */
    async function prepareAudit() {
      return auditHostDenial(intentFor("first"), "forbidden", "write");
    }

    test.each<StoreCall>([
      {
        name: "reserveOperation",
        prepare: prepareReservation,
      },
      {
        name: "markDispatched",
        prepare: prepareMark,
      },
      {
        name: "confirmDispatched",
        prepare: prepareConfirmation,
      },
      {
        name: "settleOperation",
        prepare: prepareSettlement,
      },
      {
        name: "auditHostDenial",
        prepare: prepareAudit,
      },
    ])(
      "$name refuses a call inside an outer transaction and works outside it",
      /** A caller cannot roll back a step that must commit on its own. */
      async function refuseNestedCall({ prepare }) {
        const step = await prepare();

        await expectBlocked(database().runPromise(inOuterTransaction(step)));

        await expectAccepted(database().runPromise(step));
      },
    );

    test.each<HostDenialEvent>(["write", "result"])(
      "auditHostDenial writes each reason of the event %s with safe fields only",
      /** A forbidden caller stays unnamed, since no read check confirms that identity. */
      async function auditEveryReason(event) {
        const reasons: readonly HostDenialReason[] = [
          "forbidden",
          "approval",
          "conflict",
          "repository",
        ];

        const intent = intentFor("first");

        for (const reason of reasons) {
          await database().runPromise(auditHostDenial(intent, reason, event));
        }

        const entries = await auditTrail("first");

        /** Describe the entry of one reason. */
        function entryOf(reason: HostDenialReason) {
          return {
            project_id: intent.projectId,
            actor_id: reason === "forbidden" ? "unresolved" : intent.actorId,
            target: intent.destination.alias,
            event,
            result: "denied",
            reason,
          };
        }

        /** List the entries in the order of the calls. */
        function expectedEntries() {
          return reasons.map(entryOf);
        }

        expectFields(entries, expectedEntries());

        expectOmitted(entries, [
          intent.payloadDigest,
          intent.destination.apiRoot,
          intent.destination.repositoryId,
          intent.destination.principalId,
          intent.source.repositoryId,
          "rev-source",
          "rev-old",
        ]);
      },
    );

    describe("readRunOperations(projectId, runId)", declareRunReads);

    /** Declare the cases of the list of CI operations of one run. */
    function declareRunReads() {
      /** Reserve one operation with one action, in one repository on both sides. */
      async function reserveAction(
        key: string,
        action: string,
        locator: string,
        owner: object = {},
        intentOwner: object = owner,
      ) {
        const command = await approve(
          key,
          {
            action,
            ...owner,
          },
          {
            action: action === "repository.write" ? "ref.update" : action,
            source: destination,
            locator,
            ...intentOwner,
          },
        );

        return {
          command,
          ticket: ticketOf(await reserve(command)),
        };
      }

      /** List the CI operations of one run. */
      function runOperations(projectId: string, runId: string) {
        return database().runPromise(readRunOperations(projectId, runId));
      }

      test("list the CI operations of one run in the order of their creation", listOwnOperations);

      /** Create operations of three owners and read one of them. */
      async function listOwnOperations() {
        // The request keys are out of order, so that sorting by them cannot pass.
        const start = await reserveAction("c", "ci.run", "ci/workflow/466375730");

        const cancel = await reserveAction("a", "ci.cancel", "ci/run/1/attempt/1");

        await reserveAction("d", "repository.write", "refs/heads/main");

        const retry = await reserveAction("b", "ci.retry", "ci/run/1/attempt/2");

        await reserveAction(
          "e",
          "ci.run",
          "ci/workflow/2",
          {},
          {
            runId: "RUN-b",
          },
        );

        const elsewhere = {
          ...destination,
          projectId: "PROJECT-b",
        };

        await reserveAction(
          "f",
          "ci.run",
          "ci/workflow/3",
          {
            projectId: "PROJECT-b",
          },
          {
            projectId: "PROJECT-b",
            source: elsewhere,
            destination: elsewhere,
          },
        );

        const sent = sendingTicket(await mark(start.ticket, start.command));

        await settle(sent, receipt);

        const listed = await runOperations("PROJECT-a", "RUN-a");

        const rows = await operations();

        expectRunList(listed, [
          storedEntry(rows, start.command),
          storedEntry(rows, cancel.command),
          storedEntry(rows, retry.command),
        ]);

        expectFields(listed, [
          {
            ticket: {
              receipt,
            },
          },
          {
            ticket: {
              state: "recorded",
              receipt: null,
            },
          },
          {
            ticket: {
              state: "recorded",
              receipt: null,
            },
          },
        ]);
      }

      test("give an empty list for a run without a CI operation", listNothing);

      /** Read a run with one operation, a run with a repository write only and an unknown run. */
      async function listNothing() {
        await reserveAction("a", "ci.run", "ci/workflow/466375730");

        await reserveAction(
          "b",
          "repository.write",
          "refs/heads/main",
          {},
          {
            runId: "RUN-b",
          },
        );

        expectLength(await runOperations("PROJECT-a", "RUN-a"), 1);

        expectValue(await runOperations("PROJECT-a", "RUN-b"), []);

        expectValue(await runOperations("PROJECT-a", "RUN-c"), []);

        expectValue(await runOperations("PROJECT-b", "RUN-a"), []);
      }

      test("refuse to read inside the caller's transaction", blockInOuterTransaction);

      /** Read alone, then inside a transaction. */
      async function blockInOuterTransaction() {
        await reserveAction("a", "ci.run", "ci/workflow/466375730");

        expectLength(await runOperations("PROJECT-a", "RUN-a"), 1);

        await expectBlocked(
          database().runPromise(inOuterTransaction(readRunOperations("PROJECT-a", "RUN-a"))),
        );
      }
    }
  },
);

/** Describe what the list must show of one command, from its stored row. */
function storedEntry(rows: readonly SqlConnection.Row[], { grant, intent }: HostAuthority) {
  /** Match the row of the operation. */
  function isOwnRow(row: SqlConnection.Row) {
    return row["operation_id"] === grant;
  }

  const row = rows.find(isOwnRow);

  return {
    ticket: {
      operationId: grant,
      requestId: intent.requestId,
      state: row?.["state"],
    },
    intent: {
      action: intent.action,
      requestId: intent.requestId,
    },
  };
}

/** The list holds exactly these operations in this order. */
function expectRunList(observed: unknown, expected: readonly object[]) {
  expect(observed).toMatchObject(expected);
}

/** The list has this many operations. */
function expectLength(observed: readonly unknown[], length: number) {
  expect(observed).toHaveLength(length);
}
