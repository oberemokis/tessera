import { Schema as S } from "effect";
import { groups, Profile } from "./settings.ts";
import { Triggers } from "./trigger.ts";

/** Configuration text must contain at least one character. */
const text = S.NonEmptyString;

/** A name list may contain zero or more nonempty strings. */
const names = S.Array(text);

/** Callers may supply skill and agent path lists plus specification and local paths. */
const paths = S.Struct({
  /** Callers may list nonempty paths for skills. */
  skills: S.optionalKey(names),

  /** Callers may list nonempty paths for agents. */
  agents: S.optionalKey(names),

  /** Callers may supply one nonempty path for specifications. */
  specifications: S.optionalKey(text),

  /** Callers may supply a single nonempty local path. */
  local: S.optionalKey(text),
});

/** Each source must declare a directory and provide a nonempty path. */
const source = S.Struct({
  /** Callers must identify the source as a directory. */
  type: S.Literal("directory"),
  /** The directory path must contain at least one character. */
  path: text,
});

/** Harness settings may specify a reference, profile, skill bindings, and options. */
const harness = S.Struct({
  /** Callers may supply a nonempty reference for the harness to use. */
  use: S.optionalKey(text),

  /** The harness may name a profile using a nonempty string. */
  profile: S.optionalKey(text),

  /** Callers may supply harness bindings with or without skill assignments. */
  bindings: S.optionalKey(
    S.Struct({
      /** Skill bindings may map any string to a nonempty string. */
      skills: S.optionalKey(S.Record(S.String, text)),
    }),
  ),

  /** Callers may configure location requirements and duplicate finding removal independently. */
  options: S.optionalKey(
    S.Struct({
      /** Callers may specify whether the harness requires a location. */
      requireLocation: S.optionalKey(S.Boolean),

      /** Callers may choose whether the harness removes duplicate findings. */
      deduplicateFindings: S.optionalKey(S.Boolean),
    }),
  ),
});

/** Declarative v1 file shape. Dependency and policy checks follow composition. */
export const Configuration = S.Struct({
  /** The configuration must declare version 1. */
  version: S.Literal(1),

  /** Callers may list imports using nonempty strings. */
  imports: S.optionalKey(names),

  /** The configuration accepts shared setting groups at the top level. */
  ...groups,

  /** Callers may name a default profile using a nonempty string. */
  defaultProfile: S.optionalKey(text),

  /** Task type mappings require nonempty strings for both keys and values. */
  byTaskType: S.optionalKey(S.Record(text, text)),

  /** Callers may associate nonempty profile names with profile definitions. */
  profiles: S.optionalKey(S.Record(text, Profile)),

  /** Callers may list denials using nonempty strings. */
  denials: S.optionalKey(names),

  /** Aliases may map any string to a nonempty target. */
  aliases: S.optionalKey(S.Record(S.String, text)),

  /** Callers may configure paths for skills, agents, specifications, and local use. */
  paths: S.optionalKey(paths),

  /** Callers may map arbitrary source names to directory definitions. */
  sources: S.optionalKey(S.Record(S.String, source)),

  /** Callers may map arbitrary harness names to harness settings. */
  harnesses: S.optionalKey(S.Record(S.String, harness)),

  /**
   * Callers may declare rules for the events of a repository host. Loading them activates none, and
   * layers never merge them.
   */
  triggers: S.optionalKey(Triggers),
});

const strict = {
  onExcessProperty: "error",
} as const;

/** Validate a single parsed file, rejecting unknown settings at every level. */
export const decodeConfiguration = S.decodeUnknownResult(Configuration, strict);

const document = S.toJsonSchemaDocument(Configuration, strict);

/** Standalone editor schema generated from the same strict file contract. */
export const editorSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...document.schema,
  $defs: document.definitions,
};
