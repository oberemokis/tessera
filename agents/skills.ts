import { Result, Schema as S } from "effect";
import { getNodeValue, parseTree, type Node, type ParseError } from "jsonc-parser";

const names = S.Array(S.NonEmptyString);
const ids = S.Array(S.String.check(S.isPattern(/^[\w-]+:skill\/[\w-]+$/u)));
const reference = S.String.check(S.isPattern(/^references\/(?:[\w-]+\/)*[\w-][\w.-]*\.md$/u));
const optional = S.optionalKey;

const Manifest = S.Struct({
  version: optional(S.NonEmptyString),
  activation: optional(
    S.Literals(["required", "automatic", "recommended", "onDemand", "manual", "disabled"]),
  ),
  dependencies: optional(ids),
  versions: optional(S.Record(S.NonEmptyString, S.NonEmptyString)),
  conflicts: optional(ids),
  tools: optional(names),
  roles: optional(names),
  stages: optional(names),
  harnesses: optional(names),
  tasks: optional(names),
  paths: optional(names),
  imports: optional(names),
  majors: optional(S.Record(S.NonEmptyString, S.Int.check(S.isGreaterThanOrEqualTo(0)))),
  options: optional(S.Record(S.NonEmptyString, S.NonEmptyString)),
  references: optional(S.Record(S.NonEmptyString, S.Array(reference))),
});

const decode = S.decodeUnknownResult(Manifest, { onExcessProperty: "error" });
type Files = ReadonlyMap<string, string>;

/** Only the selected role can request reference text through this catalog entry. */
export type Skill = {
  id: string;
  body: string;
  manifest: typeof Manifest.Type;
  references: (role: string) => readonly (string | undefined)[];
};

function uniqueKeys(node: Node): boolean {
  const seen = new Set<string>();

  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const name: unknown = child.children?.[0]?.value;
      if (typeof name !== "string" || name === "__proto__" || seen.has(name)) return false;

      seen.add(name);
    }

    if (!uniqueKeys(child)) return false;
  }

  return true;
}

function readManifest(text: string): typeof Manifest.Type | undefined {
  const errors: ParseError[] = [];

  try {
    const tree = parseTree(text, errors, { allowTrailingComma: true });
    if (!tree || errors.length || !uniqueKeys(tree)) return undefined;

    const result = decode(getNodeValue(tree));

    return Result.isSuccess(result) ? result.success : undefined;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function entry(id: string, folder: string, body: string, files: Files): Skill | undefined {
  const manifest = readManifest(files.get(`${folder}/skill.jsonc`) ?? "{}");
  if (!manifest || !body.trim()) return undefined;

  if (Object.keys(manifest.versions ?? {}).some((key) => !manifest.dependencies?.includes(key)))
    return undefined;

  function references(role: string) {
    const paths = manifest?.references;
    if (!paths || !Object.hasOwn(paths, role)) return [];

    return [...new Set(paths[role])].map((path) => files.get(`${folder}/${path}`));
  }

  return { id, body, manifest, references };
}

/** Discover immediate skill directories in approved, immutable root-relative snapshots. */
export function discoverSkills(sources: ReadonlyMap<string, Files>) {
  const catalog = new Map<string, Skill>();

  for (const [source, files] of sources) {
    if (!/^[\w-]+$/u.test(source)) return Result.fail({ id: source, reason: "InvalidSource" });

    for (const [path, body] of files) {
      const folder = /^([\w-]+)\/SKILL\.md$/u.exec(path)?.[1];
      if (!folder) continue;

      const id = `${source}:skill/${folder}`;
      const skill = entry(id, folder, body, files);
      if (!skill) return Result.fail({ id, reason: "InvalidManifest" });

      catalog.set(id, skill);
    }
  }

  return Result.succeed(catalog);
}
