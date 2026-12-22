import { Effect } from "effect";
import {
  authorizeHistory,
  createHistoryReader,
  type restore,
  type Authority,
} from "./continuity.ts";
import { current } from "./handoff.ts";
import { assemble, blocked, type Plan } from "./packet.ts";
import { revokedArtifacts, type Access, type Provider } from "./retrieval.ts";

/** Supply an authorization scope and plan settings without pins or evidence requests. */
type Resume = Omit<
  Plan,
  /** The recovery authority determines which scope the caller can supply. */
  | "scope"
  /** Recovery rebuilds instruction and handoff pins instead of accepting caller pins. */
  | "pins"
  /** Recovery derives mandatory artifact requests from current records instead of caller input. */
  | "needs"
> & {
  /** Supply the scope the authority accepts for restoring session state. */
  scope: Parameters<Authority>[0];
};

/** Use the durable context's operation and revision brands throughout recovery. */
type Restored = Effect.Success<ReturnType<typeof restore>>;

/** Return outstanding work and rebuild pins and artifact requests from restored state. */
function project(plan: Resume, state: Restored) {
  const { outstanding, records } = current(state);

  const { instruction, decisions, work, criteria } = state.input;

  /** Return this record's operation, criterion, and outcome for the handoff. */
  function handoffOperationSummary({
    operation,
    criterion,
    outcome,
  }: NonNullable<typeof records>[number]) {
    return {
      operation,
      criterion,
      outcome,
    };
  }

  /** Collect operations, criteria, and outcomes from current records for the handoff. */
  function summarizeHandoffOutcomes() {
    return records.map(handoffOperationSummary);
  }

  const results = summarizeHandoffOutcomes();

  const pins = [
    {
      id: "instruction",
      text: instruction,
    },
    {
      id: "handoff",
      text: JSON.stringify({
        decisions,
        work,
        criteria,
        outstanding,
        results,
      }),
    },
  ];

  /** Use the operation as the mandatory artifact request's identifier and retain its reference. */
  function requiredArtifactRequest({ operation, ref }: NonNullable<typeof records>[number]) {
    return {
      kind: "artifact" as const,
      id: operation,
      ref,
      required: true,
    };
  }

  /** Create mandatory artifact requests for all current operation records. */
  function collectRequiredArtifactRequests() {
    return records.map(requiredArtifactRequest);
  }

  const needs = collectRequiredArtifactRequests();

  return {
    outstanding,
    plan: {
      ...plan,
      /** Return the instruction and handoff pins from restored state. */
      pins: () => pins,
      needs,
    },
  };
}

/** Keep the version fence and operation to reconcile before dispatch. */
function pendingOperation(
  version: number,
  operation: NonNullable<Restored["pending"]>["operation"],
) {
  return {
    ready: false as const,
    version,
    reason: "Reconcile",
    operation,
  };
}

/** A version change invalidates both the dispatch fence and any operation to reconcile. */
type StalePacket = {
  /** A packet from an earlier version cannot be dispatched. */
  ready: false;
  /** Report why the assembled packet was discarded. */
  reason: string;
  /** Supply no operation from stale context. */
  operation?: never;
  /** Withhold the unusable version fence. */
  version?: never;
};

/** Discard a packet assembled across different context versions. */
function stalePacket(): StalePacket {
  return {
    ready: false,
    reason: "Stale",
  };
}

/** A complete packet that fits its authorized budget. */
type AssembledPacket = Extract<
  Effect.Success<ReturnType<typeof assemble>>,
  {
    /** Exclude assembly failures and missing evidence. */
    ready: true;
  }
>;

/** Bind the rebuilt packet to durable state that the dispatcher must recheck. */
type RecoveredContext = AssembledPacket & {
  /** Fence the next dispatch against concurrent context changes. */
  version: number;
  /** Identify the source revision used to build the packet. */
  revision: Restored["revision"];
  /** Retain unsatisfied work from the current handoff. */
  outstanding: ReturnType<typeof project>["outstanding"];
  /** A dispatchable packet has no blocking reason. */
  reason?: never;
  /** Reconciliation has already finished for this version. */
  operation?: never;
};

/** Keep the dispatch fence and outstanding work with the authorized context. */
function recoveredContext(
  result: AssembledPacket,
  version: number,
  revision: Restored["revision"],
  outstanding: ReturnType<typeof project>["outstanding"],
): RecoveredContext {
  return {
    ...result,
    version,
    revision,
    outstanding,
  };
}

/** Rebuild from durable inputs. The dispatcher must fence the returned context version. */
export function recover<R>(plan: Resume, allow: Authority, access: Access<R>, provider?: Provider) {
  const read = createHistoryReader(allow);

  /** Rebuild the session unless work awaits reconciliation, assembly fails or the version changes. */
  const rebuild = Effect.gen(function* () {
    const state = yield* read(plan.scope);

    const { version, revision, pending } = state;
    if (pending) {
      return pendingOperation(version, pending.operation);
    }

    const packet = project(plan, state);

    const result = yield* assemble(packet.plan, access, provider);
    if (!result.ready) {
      return result;
    }

    // A correction or a revoked role during assembly makes the earlier packet unsafe to dispatch.
    const latest = yield* read(plan.scope);
    if (latest.version !== version) {
      return stalePacket();
    }

    // An artifact grant can end during the history read above, after assembly asked about it.
    const revoked = yield* revokedArtifacts(plan.scope, packet.plan.needs, access);
    if (revoked.length > 0) {
      return blocked(revoked);
    }

    return recoveredContext(result, version, revision, packet.outstanding);
  });

  /** Fail unless the caller may still read the history. */
  function confirmHistory() {
    return authorizeHistory(allow, plan.scope, "restore");
  }

  // A packet, its gaps and an unfinished operation all quote the private history, so ask before
  // releasing any outcome. This answer is synchronous and last.
  return Effect.tap(rebuild, confirmHistory);
}
