import { Effect } from "effect";
import { restore, type Authority } from "./continuity.ts";
import { current } from "./handoff.ts";
import { assemble, type Plan } from "./packet.ts";
import type { Access, Provider } from "./retrieval.ts";

type Resume = Omit<Plan, "scope" | "pins" | "needs"> & { scope: Parameters<Authority>[0] };

function project(plan: Resume, state: Effect.Success<ReturnType<typeof restore>>) {
  const { outstanding, records } = current(state);
  const { instruction, decisions, work, criteria } = state.input;
  const results = records.map(({ operation, criterion, outcome }) => ({
    operation,
    criterion,
    outcome,
  }));
  const pins = [
    { id: "instruction", text: instruction },
    { id: "handoff", text: JSON.stringify({ decisions, work, criteria, outstanding, results }) },
  ];
  const needs = records.map(({ operation, ref }) => ({
    kind: "artifact" as const,
    id: operation,
    ref,
    required: true,
  }));

  return { outstanding, plan: { ...plan, pins: () => pins, needs } };
}

/** Rebuild from durable inputs. The dispatcher must fence the returned context version. */
export function recover<R>(plan: Resume, allow: Authority, access: Access<R>, provider?: Provider) {
  return Effect.gen(function* () {
    const state = yield* restore(plan.scope, allow);
    const { version, revision, pending } = state;
    if (pending)
      return { ready: false as const, version, reason: "Reconcile", operation: pending.operation };

    const packet = project(plan, state);
    const result = yield* assemble(packet.plan, access, provider);
    if (!result.ready) return result;

    const latest = yield* restore(plan.scope, allow);
    if (latest.version !== version) return { ready: false as const, reason: "Stale" };

    return { ...result, version, revision, outstanding: packet.outstanding };
  });
}
