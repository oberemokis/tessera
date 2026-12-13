import { Result } from "effect";
import type { Skill } from "./skills.ts";

type Names = readonly string[];
type Decision = { id: string; reason: string };

/** Current stage facts, explicit selections and confirmed native instruction bodies. */
export type Request = {
  stage: string;
  role: string;
  task: string;
  harness: string;
  paths: Names;
  imports: Names;
  tools: Names;
  majors: ReadonlyMap<string, number>;
  required: Names;
  packs: readonly Names[];
  manual: Names;
  requested: Names;
  native: ReadonlyMap<string, string>;
  budget: number;
};

function incompatible({ manifest: m }: Skill, r: Request) {
  if (m.activation === "disabled") return "Disabled";

  for (const [name, major] of Object.entries(m.majors ?? {})) {
    if (r.majors.get(name) !== major) return "IncompatibleMajor";
  }

  if (m.roles && !m.roles.includes(r.role)) return "Role";
  if (m.stages && !m.stages.includes(r.stage)) return "Stage";
  if (m.tasks && !m.tasks.includes(r.task)) return "Task";
  if (m.harnesses && !m.harnesses.includes(r.harness)) return "Harness";
  if (m.imports && !m.imports.some((name) => r.imports.includes(name))) return "Import";
  if (
    m.paths &&
    !m.paths.some((prefix) =>
      r.paths.some((path) => path === prefix || path.startsWith(prefix + "/")),
    )
  )
    return "Path";

  return undefined;
}

function activation(skill: Skill, r: Request) {
  const { id, manifest } = skill;
  if (r.required.includes(id) || manifest.activation === "required") return "required";
  if (r.manual.includes(id)) return "manual";
  if (manifest.activation === "manual") return undefined;
  if (r.requested.includes(id)) return "requested";

  return manifest.activation === "automatic" ? "automatic" : undefined;
}

function resolve(catalog: ReadonlyMap<string, Skill>, r: Request) {
  const selected = new Map<string, Decision>();
  const excluded = new Map<string, Decision>();
  const visiting = new Set<string>();

  function visit(id: string, reason: string): Decision | undefined {
    if (selected.has(id)) return undefined;
    if (visiting.has(id)) return { id, reason: "Cycle" };
    if (visiting.size >= 128) return { id, reason: "DepthLimit" };

    const skill = catalog.get(id);
    if (!skill) return { id, reason: "MissingSkill" };

    const mismatch = incompatible(skill, r);
    if (mismatch) return { id, reason: mismatch };
    if (skill.manifest.tools?.some((tool) => !r.tools.includes(tool)))
      return { id, reason: "MissingTool" };

    if (skill.manifest.activation === "manual" && !r.manual.includes(id))
      return { id, reason: "ManualRequired" };

    visiting.add(id);

    for (const dependency of skill.manifest.dependencies ?? []) {
      const issue = visit(dependency, `dependency:${id}`);
      if (issue) return issue;

      const expected = skill.manifest.versions?.[dependency];
      if (expected !== undefined && catalog.get(dependency)?.manifest.version !== expected) {
        return { id: dependency, reason: "VersionConflict" };
      }
    }

    visiting.delete(id);
    excluded.delete(id);
    selected.set(id, { id, reason });

    return undefined;
  }

  const available = new Set([...r.required, ...r.packs.flat(), ...r.manual, ...r.requested]);

  for (const id of available) {
    if (selected.has(id)) continue;

    const skill = catalog.get(id);
    if (!skill) return Result.fail({ id, reason: "MissingSkill" });

    const reason = activation(skill, r);
    const mismatch = incompatible(skill, r);
    if (!reason || (reason === "automatic" && mismatch)) {
      excluded.set(id, { id, reason: mismatch ?? skill.manifest.activation ?? "onDemand" });
      continue;
    }

    const issue = visit(id, reason);
    if (issue) return Result.fail(issue);
  }

  for (const id of r.native.keys()) {
    if (!selected.has(id)) return Result.fail({ id, reason: "NativeMismatch" });
  }

  return Result.succeed({ selected, excluded: [...excluded.values()] });
}

function conflicts(
  skill: Skill,
  selected: ReadonlyMap<string, Decision>,
  options: Map<string, string>,
) {
  if (skill.manifest.conflicts?.some((id) => selected.has(id))) return true;

  for (const [key, value] of Object.entries(skill.manifest.options ?? {})) {
    if (options.has(key) && options.get(key) !== value) return true;

    options.set(key, value);
  }

  return false;
}

function compose(
  skills: ReadonlyMap<string, Skill>,
  selected: ReadonlyMap<string, Decision>,
  r: Request,
) {
  const options = new Map<string, string>();
  const parts: string[] = [];
  let bytes = 0;

  for (const id of selected.keys()) {
    const skill = skills.get(id);
    if (!skill) return Result.fail({ id, reason: "MissingSkill" });
    if (conflicts(skill, selected, options)) return Result.fail({ id, reason: "Conflict" });

    const native = r.native.has(id);
    if (native && r.native.get(id) !== skill.body)
      return Result.fail({ id, reason: "NativeMismatch" });

    const texts = [skill.body, ...skill.references(r.role)];
    for (const [index, text] of texts.entries()) {
      if (!text?.trim()) return Result.fail({ id, reason: "MissingReference" });

      bytes += Buffer.byteLength(text) + (bytes ? 2 : 0);
      if (bytes > r.budget) return Result.fail({ id, reason: "Budget" });

      if (index !== 0 || !native) parts.push(text);
    }
  }

  return Result.succeed({ instructions: parts.join("\n\n"), bytes });
}

/** Select a complete dependency closure or block this stage without partial instructions. */
export function selectSkills(catalog: ReadonlyMap<string, Skill>, request: Request) {
  const stage = request.stage;
  if (!Number.isSafeInteger(request.budget) || request.budget < 0)
    return Result.fail({ stage, id: stage, reason: "Budget" });

  const plan = resolve(catalog, request);
  if (Result.isFailure(plan)) return Result.fail({ stage, ...plan.failure });

  const { selected, excluded } = plan.success;
  const context = compose(catalog, selected, request);
  if (Result.isFailure(context)) return Result.fail({ stage, ...context.failure });

  return Result.succeed({ ...context.success, selected: [...selected.values()], excluded });
}
