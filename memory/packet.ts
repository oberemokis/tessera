import { Effect, Result } from "effect";
import { selectSkills, type Request } from "../agents/selection.ts";
import type { Skill } from "../agents/skills.ts";
import { replyInstructions, type Preferences } from "./reply.ts";
import { retrieve, type Access, type ContextScope, type Need, type Provider } from "./retrieval.ts";

type Part = { readonly id: string; readonly text: string };
type Omission = { id: string; reason: string };

/** Trusted plan for a clean session. All limits and the wire meter use the same units. */
export type Plan = {
  scope: ContextScope;
  model: string;
  window: number;
  output: number;
  tools: number;
  measure: (payload: string) => number;
  settings: (role: string) => Preferences;
  pins: (scope: ContextScope) => readonly Part[];
  needs: readonly Need[];
  skills: {
    catalog: ReadonlyMap<string, Skill>;
    request: Omit<Request, "role" | "stage" | "native">;
  };
};

function blocked<T>(gaps: readonly T[]) {
  return { ready: false as const, gaps };
}

function valid(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function capacity(plan: Plan) {
  const { window, output, tools } = plan;
  if (![window, output, tools].every(valid)) return -1;

  return window - output - tools;
}

function invalidInputs(pins: readonly Part[], needs: readonly Need[]) {
  const ids = new Set<string>();
  for (const { id } of [...pins, ...needs]) {
    if (!id.trim() || ids.has(id)) return true;

    ids.add(id);
  }

  return pins.some((pin) => !pin.text.trim());
}

function select(plan: Plan) {
  const { catalog, request } = plan.skills;
  const { role, stage } = plan.scope;

  return selectSkills(catalog, { ...request, role, stage, native: new Map() });
}

type Wire = { reply: string; skills: string; pins: readonly Part[] };
type Item = Part & { required: boolean };

function encode(wire: Wire, evidence: readonly Part[], plan: Plan) {
  const payload = JSON.stringify({
    ...wire,
    evidence: evidence.map(({ id, text }) => ({ id, text })),
  });
  const used = plan.measure(payload);
  if (!valid(used) || used > capacity(plan)) return undefined;

  return { payload, used };
}

function pack(wire: Wire, items: readonly Item[], plan: Plan) {
  const included = items.filter((item) => item.required);
  const omitted: Omission[] = [];
  let packet = encode(wire, included, plan);
  if (!packet) return undefined;

  const seen = new Set([...wire.pins, ...included].map((item) => item.text));
  for (const item of items) {
    if (item.required) continue;
    if (seen.has(item.text)) {
      omitted.push({ id: item.id, reason: "Duplicate" });
      continue;
    }

    const next = encode(wire, [...included, item], plan);
    if (!next) {
      omitted.push({ id: item.id, reason: "Budget" });
      continue;
    }

    included.push(item);
    seen.add(item.text);
    packet = next;
  }

  return { ...packet, omitted, included: new Set(included.map((item) => item.id)) };
}

/** Reauthorize sources and rebuild all instructions. A blocked result has no dispatch payload. */
export function assemble<R>(plan: Plan, access: Access<R>, provider?: Provider, turn?: string) {
  return Effect.gen(function* () {
    const { scope, model } = plan;
    const pins = plan.pins(scope).map(({ id, text }) => ({ id, text }));
    if (invalidInputs(pins, plan.needs)) return blocked([{ reason: "InvalidInput" }]);
    const preference = replyInstructions(plan.settings(scope.role), turn);
    if (Result.isFailure(preference)) return blocked([preference.failure]);

    const selected = select(plan);
    if (Result.isFailure(selected)) return blocked([selected.failure]);

    const reply = preference.success;
    const skills = selected.success;
    const wire = { pins, reply: reply.instructions, skills: skills.instructions };

    if (!encode(wire, [], plan)) return blocked([{ reason: "Budget" }]);

    const sources = yield* retrieve(scope, plan.needs, access, provider);
    if (!sources.ready) return blocked(sources.gaps);

    const packet = pack(wire, sources.items, plan);
    if (!packet) return blocked([{ reason: "Budget" }]);

    const manifest = {
      version: 1,
      scope,
      model,
      used: packet.used,
      pins: pins.map((pin) => pin.id),
      skills: skills.selected,
      excludedSkills: skills.excluded,
      references: sources.items
        .filter((item) => packet.included.has(item.id))
        .map(({ text: _text, ...reference }) => reference),
      omitted: [...sources.gaps, ...packet.omitted],
    };

    return {
      ready: true as const,
      session: "fresh" as const,
      payload: packet.payload,
      manifest,
      reply,
    };
  });
}
