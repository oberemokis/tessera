import { Result } from "effect";
import type { Skill } from "./skills.ts";

/** Supply a read-only list of names as strings. */
type Names = readonly string[];

/** Receive a skill ID and the reason for its selection, exclusion, or failure. */
type Decision = {
  /** Identify the skill that the selection decision concerns. */
  id: string;
  /** Receive the reason for selecting, excluding, or rejecting the skill. */
  reason: string;
};

/** Current stage facts, explicit selections and confirmed native instruction bodies. */
export type Request = {
  /** Name the current stage for compatibility rules and failure reports. */
  stage: string;

  /** Supply the current role for skill matching and role-specific references. */
  role: string;

  /** Name the current task for matching skill restrictions. */
  task: string;

  /** Identify the current harness for matching skill restrictions. */
  harness: string;

  /** List the paths the current stage touches. */
  paths: Names;

  /** List the imports present in the current stage. */
  imports: Names;

  /** List the tools available to satisfy skill requirements. */
  tools: Names;

  /** Supply a read-only mapping from names to current major version numbers. */
  majors: ReadonlyMap<string, number>;

  /** List mandatory skill IDs for consideration before all other candidates. */
  required: Names;

  /** Supply ordered groups of candidate skill IDs without forcing activation. */
  packs: readonly Names[];

  /** List skill IDs the caller explicitly enables, including manual dependencies. */
  manual: Names;

  /** List requested skill IDs without overriding manual activation requirements. */
  requested: Names;

  /** Map native skill IDs to their confirmed instruction bodies. */
  native: ReadonlyMap<string, string>;

  /** Set the UTF-8 byte limit for instructions, including native bodies and separators. */
  budget: number;
};

/** A missing constraint is unrestricted; an empty allowlist matches nothing. */
function excludes(
  allowed:
    /** Supply allowed names; an empty list excludes every value. */
    | Names
    /** Leave the allowlist unspecified to permit every value. */
    | undefined,
  current: string,
) {
  return allowed !== undefined && !allowed.includes(current);
}

/** Match a path segment or its descendants, never another segment with the same prefix. */
function matchesPrefix(paths: Names, prefix: string) {
  /** Accept the exact segment as well as a file beneath it. */
  function covers(path: string) {
    return path === prefix || path.startsWith(prefix + "/");
  }

  return paths.some(covers);
}

/** Bind the request facts once while evaluating each candidate and its dependencies. */
function createCompatibility(request: Request) {
  /** Match only imports actually present in this stage. */
  function imported(name: string) {
    return request.imports.includes(name);
  }

  /** Match declared roots against the current set of touched paths. */
  function touches(prefix: string) {
    return matchesPrefix(request.paths, prefix);
  }

  /** A missing major is incompatible with a required version. */
  function wrongMajor(manifest: Skill["manifest"]) {
    for (const [name, major] of Object.entries(manifest.majors ?? {})) {
      if (request.majors.get(name) !== major) {
        return true;
      }
    }

    return false;
  }

  /** An import selector requires at least one match. */
  function missingImport(
    imports:
      /** Supply import names; the stage must contain at least one. */
      | Names
      /** Leave imports unspecified to impose no import requirement. */
      | undefined,
  ) {
    return imports !== undefined && !imports.some(imported);
  }

  /** A path selector requires at least one matching segment. */
  function outsidePaths(
    paths:
      /** Supply path roots; the stage must touch one or a descendant. */
      | Names
      /** Leave paths unspecified to impose no path restriction. */
      | undefined,
  ) {
    return paths !== undefined && !paths.some(touches);
  }

  /** Preserve the first rejection reason even when several constraints fail. */
  function incompatible({ manifest }: Skill) {
    if (manifest.activation === "disabled") {
      return "Disabled";
    }

    if (wrongMajor(manifest)) {
      return "IncompatibleMajor";
    }

    if (excludes(manifest.roles, request.role)) {
      return "Role";
    }

    if (excludes(manifest.stages, request.stage)) {
      return "Stage";
    }

    if (excludes(manifest.tasks, request.task)) {
      return "Task";
    }

    if (excludes(manifest.harnesses, request.harness)) {
      return "Harness";
    }

    if (missingImport(manifest.imports)) {
      return "Import";
    }

    if (outsidePaths(manifest.paths)) {
      return "Path";
    }

    return undefined;
  }

  /** A skill cannot activate without every tool it declares. */
  function missingTool(tool: string) {
    return !request.tools.includes(tool);
  }

  /** A manual dependency still requires explicit opt-in. */
  function needsOptIn(id: string, { manifest }: Skill) {
    return manifest.activation === "manual" && !request.manual.includes(id);
  }

  return {
    incompatible,
    missingTool,
    needsOptIn,
  };
}

/** Required activation takes precedence over explicit and automatic selection. */
function required({ id, manifest }: Skill, request: Request) {
  return request.required.includes(id) || manifest.activation === "required";
}

/** Prefer required, manual, requested, then automatic activation, returning nothing when none applies. */
function activation(skill: Skill, request: Request) {
  const { id, manifest } = skill;
  if (required(skill, request)) {
    return "required";
  }

  if (request.manual.includes(id)) {
    return "manual";
  }

  if (manifest.activation === "manual") {
    return undefined;
  }

  if (request.requested.includes(id)) {
    return "requested";
  }

  return manifest.activation === "automatic" ? "automatic" : undefined;
}

/** Ignore incompatible automatic candidates; explicit requests must fail closed. */
function skipCandidate(
  reason: string,
  mismatch:
    /** Supply a nonempty incompatibility reason to skip an automatic candidate. */
    | string
    /** Supply no mismatch reason to keep automatic candidates under consideration. */
    | undefined,
) {
  return reason === "automatic" && !!mismatch;
}

/** Identify the dependency whose installed major cannot satisfy the request. */
function incompatibleVersion(id: string): Decision {
  return {
    id,
    reason: "VersionConflict",
  };
}

/** Report the dependency that closes the current path. */
function cyclicDependency(id: string): Decision {
  return {
    id,
    reason: "Cycle",
  };
}

/** Name the first skill beyond the dependency depth limit. */
function excessiveDepth(id: string): Decision {
  return {
    id,
    reason: "DepthLimit",
  };
}

/** Keep the requested ID when no matching skill can be selected. */
function missingSkill(id: string): Decision {
  return {
    id,
    reason: "MissingSkill",
  };
}

/** Attribute missing tools to the skill that requires them. */
function skillWithoutTool(id: string): Decision {
  return {
    id,
    reason: "MissingTool",
  };
}

/** Identify the skill that needs explicit activation. */
function manualRequired(id: string): Decision {
  return {
    id,
    reason: "ManualRequired",
  };
}

/**
 * Pair a skill with the policy decision that selected or rejected it.
 * @param id - Identifier used to resolve the skill.
 * @param reason - Activation source or first failed requirement.
 * @returns The decision attributed to this skill.
 */
function skillDecision(id: string, reason: string): Decision {
  return {
    id,
    reason,
  };
}

/** Resolve each dependency before its parent, retaining the first reason for selection. */
function createResolver(catalog: ReadonlyMap<string, Skill>, request: Request) {
  const { incompatible, missingTool, needsOptIn } = createCompatibility(request);

  const selected = new Map<string, Decision>();

  const excluded = new Map<string, Decision>();

  const visiting = new Set<string>();

  /** Check a pinned version only after the referenced skill has been selected. */
  function wrongVersion(
    dependency: string,
    expected:
      /** Supply the exact version the selected dependency must match. */
      | string
      /** Leave the dependency version unspecified to accept any version. */
      | undefined,
  ) {
    return expected !== undefined && catalog.get(dependency)?.manifest.version !== expected;
  }

  /** Stop traversal at the first missing, incompatible or cyclic dependency. */
  function dependencies(
    id: string,
    { manifest }: Skill,
  ):
    /** Receive the first failing dependency's ID and reason, including version conflicts. */
    | Decision
    /** Receive no issue when all dependencies resolve and satisfy version requirements. */
    | undefined {
    for (const dependency of manifest.dependencies ?? []) {
      const issue = visit(dependency, `dependency:${id}`);
      if (issue) {
        return issue;
      }

      if (wrongVersion(dependency, manifest.versions?.[dependency])) {
        return incompatibleVersion(dependency);
      }
    }

    return undefined;
  }

  /** Detect a tool dependency unavailable to this skill. */
  function needsMissingTool(skill: Skill) {
    return skill.manifest.tools?.some(missingTool);
  }

  /** Reject incompatible skills before looking at any of their dependencies. */
  function eligibilityIssue(id: string, skill: Skill) {
    const mismatch = incompatible(skill);
    if (mismatch) {
      return skillDecision(id, mismatch);
    }

    if (needsMissingTool(skill)) {
      return skillWithoutTool(id);
    }

    if (needsOptIn(id, skill)) {
      return manualRequired(id);
    }

    return undefined;
  }

  /** Record a resolved parent only once its dependencies have been selected. */
  function select(id: string, reason: string) {
    visiting.delete(id);

    // Reaching a skill as a dependency can promote an earlier exclusion.
    excluded.delete(id);

    selected.set(id, skillDecision(id, reason));
  }

  /** Track only the active recursion path; a shared dependency is not a cycle. */
  function visit(
    id: string,
    reason: string,
  ):
    /** Receive the first blocking skill's ID and the reason selection failed. */
    | Decision
    /** Receive no issue for an already selected or newly resolved skill. */
    | undefined {
    if (selected.has(id)) {
      return undefined;
    }

    if (visiting.has(id)) {
      return cyclicDependency(id);
    }

    if (visiting.size >= 128) {
      return excessiveDepth(id);
    }

    const skill = catalog.get(id);
    if (!skill) {
      return missingSkill(id);
    }

    const refusal = eligibilityIssue(id, skill);
    if (refusal) {
      return refusal;
    }

    visiting.add(id);

    const issue = dependencies(id, skill);
    if (issue) {
      return issue;
    }

    select(id, reason);

    return undefined;
  }

  /** Record an exclusion or require a complete closure for this root. */
  function consider(id: string):
    /** Receive the skill ID and reason that block candidate resolution. */
    | Decision
    /** Receive no issue for successful selection, prior selection, or exclusion. */
    | undefined {
    if (selected.has(id)) {
      return undefined;
    }

    const skill = catalog.get(id);
    if (!skill) {
      return missingSkill(id);
    }

    const reason = activation(skill, request);

    const mismatch = incompatible(skill);

    if (reason) {
      if (!skipCandidate(reason, mismatch)) {
        return visit(id, reason);
      }
    }

    excluded.set(id, {
      id,
      reason: mismatch ?? skill.manifest.activation ?? "onDemand",
    });

    return undefined;
  }

  return {
    consider,
    selected,
    excluded,
  };
}

/** Refuse to substitute a native instruction with a different body. */
function nativeMismatch(id: string): Decision {
  return {
    id,
    reason: "NativeMismatch",
  };
}

/** Keep explicit selection order and refuse native instructions outside the closure. */
function resolve(catalog: ReadonlyMap<string, Skill>, request: Request) {
  const { consider, selected, excluded } = createResolver(catalog, request);

  const available = new Set([
    ...request.required,
    ...request.packs.flat(),
    ...request.manual,
    ...request.requested,
  ]);

  for (const id of available) {
    const issue = consider(id);
    if (issue) {
      return Result.fail(issue);
    }
  }

  for (const id of request.native.keys()) {
    if (!selected.has(id)) {
      return Result.fail(nativeMismatch(id));
    }
  }

  return Result.succeed({
    selected,
    excluded: [...excluded.values()],
  });
}

/** A previously bound option may only be repeated with the same value. */
function optionConflict(options: Map<string, string>, key: string, value: string) {
  return options.has(key) && options.get(key) !== value;
}

/** Flag conflicts with selected skills or prior option values, recording compatible options. */
function conflicts(
  skill: Skill,
  selected: ReadonlyMap<string, Decision>,
  options: Map<string, string>,
) {
  /** Search the complete closure, including dependencies selected later. */
  function active(id: string) {
    return selected.has(id);
  }

  /** Check declared conflicts against the active skills. */
  function hasActiveConflict() {
    return skill.manifest.conflicts?.some(active);
  }

  if (hasActiveConflict()) {
    return true;
  }

  for (const [key, value] of Object.entries(skill.manifest.options ?? {})) {
    if (optionConflict(options, key, value)) {
      return true;
    }

    options.set(key, value);
  }

  return false;
}

/** A confirmed native body counts against the budget but must not be sent twice. */
function includeText(index: number, native: boolean) {
  return index !== 0 || !native;
}

/** Measure UTF-8 bytes including separators across both native and transmitted bodies. */
function createInstructions(budget: number) {
  const parts: string[] = [];

  let bytes = 0;

  /** Check a whole skill in declaration order, failing at the first invalid reference. */
  function append(skill: Skill, role: string, native: boolean) {
    const texts = [skill.body, ...skill.references(role)];

    for (const [index, text] of texts.entries()) {
      if (!text?.trim()) {
        return "MissingReference";
      }

      bytes += Buffer.byteLength(text) + (bytes ? 2 : 0);
      if (bytes > budget) {
        return "Budget";
      }

      if (includeText(index, native)) {
        parts.push(text);
      }
    }

    return undefined;
  }

  /** Only the non-native text is transmitted to the client. */
  function finish() {
    return {
      instructions: parts.join("\n\n"),
      bytes,
    };
  }

  return {
    append,
    finish,
  };
}

/** Refuse a different body under an already installed native skill ID. */
function differentBody(native: boolean, request: Request, id: string, body: string) {
  return native && request.native.get(id) !== body;
}

/** A budget must be an exact count of zero or more bytes. */
function isInvalidBudget(budget: number) {
  return !Number.isSafeInteger(budget) || budget < 0;
}

/** Attribute an invalid limit to the stage before selecting any skill. */
function invalidBudget(stage: string) {
  return Result.fail({
    stage,
    id: stage,
    reason: "Budget",
  });
}

/** Reject a conflicting skill without emitting partial instructions. */
function conflictingSkill(id: string): Decision {
  return {
    id,
    reason: "Conflict",
  };
}

/** Return instructions and total bytes, or identify the first failing skill and reason. */
function compose(
  skills: ReadonlyMap<string, Skill>,
  selected: ReadonlyMap<string, Decision>,
  request: Request,
) {
  const options = new Map<string, string>();

  const instructions = createInstructions(request.budget);

  /** Reject conflicts and native drift before charging this skill to the byte budget. */
  function appendSelected(id: string) {
    const skill = skills.get(id);
    if (!skill) {
      return missingSkill(id);
    }

    if (conflicts(skill, selected, options)) {
      return conflictingSkill(id);
    }

    const native = request.native.has(id);
    if (differentBody(native, request, id, skill.body)) {
      return nativeMismatch(id);
    }

    const reason = instructions.append(skill, request.role, native);

    return reason ? skillDecision(id, reason) : undefined;
  }

  for (const id of selected.keys()) {
    const failure = appendSelected(id);
    if (failure) {
      return Result.fail(failure);
    }
  }

  return Result.succeed(instructions.finish());
}

/** Attach the failing stage without returning a partial dependency closure. */
function selectionFailure(stage: string, failure: Decision) {
  return Result.fail({
    stage,
    ...failure,
  });
}

/** Publish composed instructions and the final inclusion decisions in selection order. */
function completeSelection(
  instructions: string,
  bytes: number,
  selected: ReadonlyMap<string, Decision>,
  excluded: Decision[],
) {
  return Result.succeed({
    instructions,
    bytes,
    selected: [...selected.values()],
    excluded,
  });
}

/** Select a complete dependency closure or block this stage without partial instructions. */
export function selectSkills(catalog: ReadonlyMap<string, Skill>, request: Request) {
  const stage = request.stage;

  if (isInvalidBudget(request.budget)) {
    return invalidBudget(stage);
  }

  const plan = resolve(catalog, request);
  if (Result.isFailure(plan)) {
    return selectionFailure(stage, plan.failure);
  }

  const { selected, excluded } = plan.success;

  const context = compose(catalog, selected, request);
  if (Result.isFailure(context)) {
    return selectionFailure(stage, context.failure);
  }

  const { instructions, bytes } = context.success;

  return completeSelection(instructions, bytes, selected, excluded);
}
