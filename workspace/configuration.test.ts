import { readFileSync } from "node:fs";
import { Result } from "effect";
import { parse, type ParseError } from "jsonc-parser";
import { expect, test } from "vitest";
import { editorSchema } from "../core/configuration.ts";
import { resolveConfiguration } from "./configuration.ts";

const entry = "tessera.jsonc";
const root = `{"version":1,"imports":["parts/main.jsonc"]}`;
function load(text: string, files: Record<string, string> = {}) {
  return resolveConfiguration(new Map([[entry, text], ...Object.entries(files)]));
}

test("resolve relative imports once in dependency order and preserve value locations", () => {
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

  expect(layers.map((layer) => layer.file)).toEqual(["shared.jsonc", "parts/main.jsonc", entry]);
  expect(layers[0]?.config.output?.responseLength).toBe("short");
  expect(layers[0]?.locate(["output", "responseLength"])).toEqual({
    file: "shared.jsonc",
    line: 2,
    column: 29,
  });
});

test("reject the partial value returned for a malformed import before producing setup inputs", () => {
  const broken = '{\n  "version": 1,\n  "output":\n}';
  const errors: ParseError[] = [];
  expect(parse(broken, errors)).toEqual({ version: 1 });
  expect(errors.length).toBeGreaterThan(0);

  const result = load(root, { "parts/main.jsonc": broken });
  expect(result).toMatchObject({
    failure: { file: "parts/main.jsonc", line: 4, column: 1, reason: "ValueExpected" },
  });
});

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
])("reject %s at the declaring module", (source, reason) => {
  expect(load(root, { "parts/main.jsonc": source })).toMatchObject({
    failure: { file: "parts/main.jsonc", reason },
  });
});

test("report nested invalid values without their content", () => {
  const result = load('{"version":1,\n"output":{"responseLength":"private-value"}}');
  expect(result).toMatchObject({ failure: { line: 2, column: 28, reason: "InvalidSetting" } });
  expect(JSON.stringify(result)).not.toContain("private-value");
});

test("derive strict editor objects and response choices from the runtime model", () => {
  expect(editorSchema).toMatchObject({
    additionalProperties: false,
    required: ["version"],
    properties: {
      output: {
        additionalProperties: false,
        properties: { responseLength: { enum: ["short", "standard", "detailed"] } },
      },
    },
  });
});

test("ship the current editor schema and accept the documented project", () => {
  const read = (name: string) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
  expect(read("../core/tessera.schema.json")).toEqual(editorSchema);

  const example = read("../docs/specs/configuration.json").design.example;
  expect(Result.getOrThrow(load(JSON.stringify(example)))[0]?.config).toEqual(example);
});

test("reject deeply nested malformed input as a diagnostic", () => {
  expect(load("[".repeat(50000))).toMatchObject({
    failure: { file: entry, reason: "NestingLimit" },
  });
});
