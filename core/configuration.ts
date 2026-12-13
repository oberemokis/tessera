import { Schema as S } from "effect";
import { groups, Profile } from "./settings.ts";

const text = S.NonEmptyString;
const names = S.Array(text);
const paths = S.Struct({
  skills: S.optionalKey(names),
  agents: S.optionalKey(names),
  specifications: S.optionalKey(text),
  local: S.optionalKey(text),
});

const source = S.Struct({ type: S.Literal("directory"), path: text });
const harness = S.Struct({
  use: S.optionalKey(text),
  profile: S.optionalKey(text),
  bindings: S.optionalKey(S.Struct({ skills: S.optionalKey(S.Record(S.String, text)) })),
  options: S.optionalKey(
    S.Struct({
      requireLocation: S.optionalKey(S.Boolean),
      deduplicateFindings: S.optionalKey(S.Boolean),
    }),
  ),
});

/** Declarative v1 file shape. Dependency and policy checks follow composition. */
export const Configuration = S.Struct({
  version: S.Literal(1),
  imports: S.optionalKey(names),
  ...groups,
  defaultProfile: S.optionalKey(text),
  byTaskType: S.optionalKey(S.Record(text, text)),
  profiles: S.optionalKey(S.Record(text, Profile)),
  denials: S.optionalKey(names),
  aliases: S.optionalKey(S.Record(S.String, text)),
  paths: S.optionalKey(paths),
  sources: S.optionalKey(S.Record(S.String, source)),
  harnesses: S.optionalKey(S.Record(S.String, harness)),
});

const strict = { onExcessProperty: "error" } as const;

/** Validate a single parsed file, rejecting unknown settings at every level. */
export const decodeConfiguration = S.decodeUnknownResult(Configuration, strict);

const document = S.toJsonSchemaDocument(Configuration, strict);

/** Standalone editor schema generated from the same strict file contract. */
export const editorSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...document.schema,
  $defs: document.definitions,
};
