import { readFileSync } from "node:fs";
import { Result } from "effect";
import { parse, type ParseError } from "jsonc-parser";
import { expect, test } from "vitest";
import { editorSchema } from "../core/configuration.ts";
import { resolveConfiguration } from "./configuration.ts";

/** Inspect the shared layer before merging a local override. */
type ResponseLength =
  /** Requested response length for this layer. */
  | string
  /** The layer or its response length is absent. */
  | undefined;

const entry = "tessera.jsonc";

const root = `{"version":1,"imports":["parts/main.jsonc"]}`;

/** Resolve project configuration from entry text and optional in-memory imports. */
function load(text: string, files: Record<string, string> = {}) {
  return resolveConfiguration(new Map([[entry, text], ...Object.entries(files)]));
}

test(
  "resolve relative imports once in dependency order and preserve value locations",
  /** Resolution loads relative imports once in dependency order and preserves value locations. */
  function resolveRelativeImportsOnce() {
    const layers = Result.getOrThrow(
      load(
        `{// project
 "version":1,"imports":["parts/main.jsonc","shared.jsonc"],}`,
        {
          "parts/main.jsonc": `{"version":1,"imports":["../shared.jsonc"]}`,
          "shared.jsonc": `{"version":1,\r\n "output":{"responseLength":"short"}}`,
        },
      ),
    );

    /** Return the source file path for this configuration layer. */
    function layerSourcePath(layer: NonNullable<typeof layers>[number]) {
      return layer.file;
    }

    /** Preserve the source path for every layer. */
    function declaredSources() {
      return layers.map(layerSourcePath);
    }

    expectSharedDependencyFirst(declaredSources(), ["shared.jsonc", "parts/main.jsonc", entry]);

    expectShortResponseLength(layers[0]?.config.output?.responseLength, "short");

    expectResponseLengthLocation(layers[0]?.locate(["output", "responseLength"]), {
      file: "shared.jsonc",
      line: 2,
      column: 29,
    });
  },
);

/** Resolution lists shared.jsonc once, followed by parts/main.jsonc and tessera.jsonc. */
function expectSharedDependencyFirst(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** The shared configuration layer requests short responses. */
function expectShortResponseLength(observed: ResponseLength, expected: string) {
  expect(observed).toBe(expected);
}

/** The response length value starts at line 2, column 29 in shared.jsonc. */
function expectResponseLengthLocation(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "reject the partial value returned for a malformed import before producing setup inputs",
  /** Resolution rejects partial data from malformed imports before producing setup inputs. */
  function rejectPartialImport() {
    const broken = '{\n  "version": 1,\n  "output":\n}';

    const errors: ParseError[] = [];

    expectVersionOnlyRecovery(parse(broken, errors), {
      version: 1,
    });

    expectImportSyntaxErrors(errors.length, 0);

    const result = load(root, {
      "parts/main.jsonc": broken,
    });

    expectMissingValueLocation(result, {
      failure: {
        file: "parts/main.jsonc",
        line: 4,
        column: 1,
        reason: "ValueExpected",
      },
    });
  },
);

/** The parser recovers only version 1 from the malformed import. */
function expectVersionOnlyRecovery(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The parser reports at least one error alongside the partial value. */
function expectImportSyntaxErrors(observed: number, expected: number) {
  expect(observed).toBeGreaterThan(expected);
}

/** Resolution reports a missing value in parts/main.jsonc at line 4, column 1. */
function expectMissingValueLocation(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test.each([
  ['{"version":1,"imports":["../tessera.jsonc"]}', "Cycle"],
  ['{"version":1,"imports":["../../outside.jsonc"]}', "UnsafeImport"],
  ['{"version":1,"imports":["missing.jsonc"]}', "MissingImport"],
  [
    '{"version":1,"output":{"responseLength":"short","responseLengt\\u0068":"detailed"}}',
    "DuplicateKey",
  ],
  ['{"version":1,"output":{"unknown":true}}', "InvalidSetting"],
  ['{"version":1,"output":{"responseLength":"verbose"}}', "InvalidSetting"],
  ['{"version":2}', "InvalidSetting"],
  ['{"version":1,"aliases":{"__proto__":"bad"}}', "UnsafeKey"],
])(
  "reject %s at the declaring module",
  /** Resolution rejects cyclic, unsafe, or missing imports, duplicate or unsafe keys, and invalid settings. */
  function rejectInvalidModuleDeclarations(source, reason) {
    expectDeclaringFileFailure(
      load(root, {
        "parts/main.jsonc": source,
      }),
      {
        failure: {
          file: "parts/main.jsonc",
          reason,
        },
      },
    );
  },
);

/** Each diagnostic names parts/main.jsonc and identifies the specific rejection reason. */
function expectDeclaringFileFailure(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "report nested invalid values without their content",
  /** Diagnostics locate invalid nested settings without exposing their values. */
  function redactInvalidNestedValues() {
    const result = load('{"version":1,\n"output":{"responseLength":"private-value"}}');

    expectInvalidSettingLocation(result, {
      failure: {
        line: 2,
        column: 28,
        reason: "InvalidSetting",
      },
    });

    expectPrivateValueOmitted(JSON.stringify(result), "private-value");
  },
);

/** Resolution flags the invalid response length at line 2, column 28. */
function expectInvalidSettingLocation(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The serialized failure omits the private response length value. */
function expectPrivateValueOmitted(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

test(
  "derive strict editor objects and response choices from the runtime model",
  /** The editor inherits runtime restrictions on root properties, output settings, and response lengths. */
  function deriveStrictEditorSchema() {
    expectStrictEditorChoices(editorSchema, {
      additionalProperties: false,
      required: ["version"],
      properties: {
        output: {
          additionalProperties: false,
          properties: {
            responseLength: {
              enum: ["short", "standard", "detailed"],
            },
          },
        },
      },
    });
  },
);

/** The schema requires version, forbids extras, and allows only short, standard, or detailed responses. */
function expectStrictEditorChoices(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "ship the current editor schema and accept the documented project",
  /** The shipped schema matches the runtime model, and resolution accepts the documented project. */
  function verifyPublishedConfiguration() {
    /** Read and parse a UTF-8 JSON file relative to the test module. */
    const read = (name: string) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

    expectCurrentEditorSchema(read("../core/tessera.schema.json"), editorSchema);

    const example = read("../docs/specs/configuration.json").design.example;

    expectDocumentedProjectUnchanged(
      Result.getOrThrow(load(JSON.stringify(example)))[0]?.config,
      example,
    );
  },
);

/** The shipped JSON schema matches the runtime model's editor schema exactly. */
function expectCurrentEditorSchema(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Resolution accepts the documented project and preserves its configuration unchanged. */
function expectDocumentedProjectUnchanged(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "reject deeply nested malformed input as a diagnostic",
  /** Resolution returns a diagnostic for malformed input with excessive nesting. */
  function rejectExcessiveNesting() {
    expectEntryNestingLimit(load("[".repeat(50000)), {
      failure: {
        file: entry,
        reason: "NestingLimit",
      },
    });
  },
);

/** Resolution reports excessive nesting in tessera.jsonc for 50,000 unmatched opening brackets. */
function expectEntryNestingLimit(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}
