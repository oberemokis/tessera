import { Result, Schema as S } from "effect";
import { getNodeValue, parseTree, type Node, type ParseError } from "jsonc-parser";

/** Supply a list of names, each a nonempty string. */
const names = S.Array(S.NonEmptyString);

/** Supply source-qualified skill identifiers using letters, digits, underscores, or hyphens in names. */
const ids = S.Array(S.String.check(S.isPattern(/^[\w-]+:skill\/[\w-]+$/u)));

/** Supply a relative Markdown file path beneath the skill's references directory. */
const reference = S.String.check(S.isPattern(/^references\/(?:[\w-]+\/)*[\w-][\w.-]*\.md$/u));

/** Callers may omit any manifest property marked optional. */
const optional = S.optionalKey;

/** Supply optional skill settings for activation, dependencies, compatibility, options, and role-specific guidance. */
const Manifest = S.Struct({
  /** Optionally supply a nonempty string identifying the skill version. */
  version: optional(S.NonEmptyString),

  /** Choose required, automatic, recommended, on-demand, manual, or disabled activation, or omit this setting. */
  activation: optional(
    S.Literals([
      /** Require selection of this skill even when the request omits it. */
      "required",
      /** Let matching stage conditions activate this skill without an explicit request. */
      "automatic",
      /** Recommend the skill without activating it until the caller requests it. */
      "recommended",
      /** Activate this skill on request rather than automatically. */
      "onDemand",
      /** Require explicit manual selection even when another skill depends on this one. */
      "manual",
      /** Block skill activation even when the caller requires it. */
      "disabled",
    ]),
  ),

  /** Optionally list identifiers of skills to resolve before this one. */
  dependencies: optional(ids),

  /** Optionally map declared dependency identifiers to exact, nonempty version strings. */
  versions: optional(S.Record(S.NonEmptyString, S.NonEmptyString)),

  /** Optionally list skill identifiers that cannot accompany this skill. */
  conflicts: optional(ids),

  /** Optionally list nonempty names of tools this skill requires. */
  tools: optional(names),

  /** Optionally list role names that qualify for automatic activation. */
  roles: optional(names),

  /** Optionally list stage names that allow automatic skill activation. */
  stages: optional(names),

  /** Optionally list harness names that permit automatic skill activation. */
  harnesses: optional(names),

  /** Optionally list task names that qualify for automatic activation. */
  tasks: optional(names),

  /** Optionally list path prefixes for automatic activation, respecting directory boundaries. */
  paths: optional(names),

  /** Optionally list import names to match for automatic activation. */
  imports: optional(names),

  /** Optionally map nonempty package names to nonnegative integer major versions. */
  majors: optional(S.Record(S.NonEmptyString, S.Int.check(S.isGreaterThanOrEqualTo(0)))),

  /** Optionally map nonempty shared option names to nonempty string values. */
  options: optional(S.Record(S.NonEmptyString, S.NonEmptyString)),

  /** Optionally map nonempty role names to lists of Markdown reference paths. */
  references: optional(S.Record(S.NonEmptyString, S.Array(reference))),
});

/** Return a validation failure for an invalid manifest or an undeclared skill field. */
const decode = S.decodeUnknownResult(Manifest, {
  onExcessProperty: "error",
});

/** Supply a read-only mapping from file paths to text contents. */
type Files = ReadonlyMap<string, string>;

/** Each requested path occupies one slot in its role's reference list. */
type ReferenceText =
  /** The catalog contains the requested file. */
  | string
  /** No file is available at the requested path. */
  | undefined;

/** Only the selected role can request reference text through this catalog entry. */
export type Skill = {
  /** Receive the skill identifier combining its source and directory name. */
  id: string;

  /** Receive the main instruction text from the skill's Markdown file. */
  body: string;

  /** Receive validated skill settings or an empty manifest when none exists. */
  manifest: typeof Manifest.Type;

  /** Supply a role to retrieve a read-only list of reference texts or missing entries. */
  references: (role: string) => readonly ReferenceText[];
};

/** Reject duplicate, nonstring, or reserved prototype keys anywhere in the manifest. */
function uniqueKeys(node: Node): boolean {
  const seen = new Set<string>();

  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const name: unknown = child.children?.[0]?.value;

      if (typeof name !== "string") {
        return false;
      }

      /** Each property must be safe to assign and unique within this object. */
      function isInvalidProperty(key: string) {
        return key === "__proto__" || seen.has(key);
      }

      if (isInvalidProperty(name)) {
        return false;
      }

      seen.add(name);
    }

    if (!uniqueKeys(child)) {
      return false;
    }
  }

  return true;
}

/** Decode manifests with comments and trailing commas, returning undefined for invalid input. */
function readManifest(text: string):
  /** Receive validated skill settings after parsing and decoding succeed. */
  | typeof Manifest.Type
  /** Receive no manifest for malformed input, invalid settings, or range errors. */
  | undefined {
  const errors: ParseError[] = [];

  try {
    const tree = parseTree(text, errors, {
      allowTrailingComma: true,
    });

    if (!tree) {
      return undefined;
    }

    if (errors.length !== 0) {
      return undefined;
    }

    if (!uniqueKeys(tree)) {
      return undefined;
    }

    const result = decode(getNodeValue(tree));

    return Result.isSuccess(result) ? result.success : undefined;
  } catch (error) {
    if (error instanceof RangeError) {
      return undefined;
    }

    throw error;
  }
}

/** Build a skill with role-specific reference lookup, rejecting invalid metadata or blank instructions. */
function entry(
  id: string,
  folder: string,
  body: string,
  files: Files,
):
  /** Receive a catalog entry with its identifier, instructions, manifest, and role-specific reference lookup. */
  | Skill
  /** Receive no skill for invalid manifests, blank instructions, or versions targeting undeclared dependencies. */
  | undefined {
  const manifest = readManifest(files.get(`${folder}/skill.jsonc`) ?? "{}");

  if (!manifest) {
    return undefined;
  }

  if (!body.trim()) {
    return undefined;
  }

  /** Flag a version key that names no declared dependency. */
  function namesUndeclaredDependency(key: string) {
    return !manifest?.dependencies?.includes(key);
  }

  /** Require each version constraint to name a declared dependency. */
  function hasUnlistedVersionConstraint(current: NonNullable<typeof manifest>) {
    return Object.keys(current.versions ?? {}).some(namesUndeclaredDependency);
  }

  if (hasUnlistedVersionConstraint(manifest)) {
    return undefined;
  }

  /** Return reference text once per distinct role path, preserving missing entries. */
  function references(role: string) {
    const paths = manifest?.references;

    if (!paths) {
      return [];
    }

    if (!Object.hasOwn(paths, role)) {
      return [];
    }

    /** Retrieve reference text relative to the skill folder, returning undefined when missing. */
    function lookupReferenceText(path: string) {
      return files.get(`${folder}/${path}`);
    }

    return [...new Set(paths[role])].map(lookupReferenceText);
  }

  return {
    id,
    body,
    manifest,
    references,
  };
}

/** Report an unreadable or malformed skill source by its directory. */
function invalidSource(id: string) {
  return {
    id,
    reason: "InvalidSource",
  };
}

/** Attribute an invalid manifest to the discovered skill ID. */
function invalidManifest(id: string) {
  return {
    id,
    reason: "InvalidManifest",
  };
}

/** Add only immediate skill directories, stopping at the first unreadable manifest. */
function registerSkills(source: string, files: Files, catalog: Map<string, Skill>) {
  for (const [path, body] of files) {
    const folder = /^([\w-]+)\/SKILL\.md$/u.exec(path)?.[1];
    if (!folder) {
      continue;
    }

    const id = `${source}:skill/${folder}`;

    const skill = entry(id, folder, body, files);
    if (!skill) {
      return invalidManifest(id);
    }

    catalog.set(id, skill);
  }

  return undefined;
}

/** Discover immediate skill directories in approved, immutable root-relative snapshots. */
export function discoverSkills(sources: ReadonlyMap<string, Files>) {
  const catalog = new Map<string, Skill>();

  for (const [source, files] of sources) {
    if (!/^[\w-]+$/u.test(source)) {
      return Result.fail(invalidSource(source));
    }

    const failure = registerSkills(source, files, catalog);
    if (failure) {
      return Result.fail(failure);
    }
  }

  return Result.succeed(catalog);
}
