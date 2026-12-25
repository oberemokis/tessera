import { createHash } from "node:crypto";
import { Result, Schema as S } from "effect";
import { describe, expect, it } from "vitest";
import {
  InputReference,
  InputReferences,
  Manifest,
  matchesParts,
  parseReference,
} from "./input.ts";

/** 20 MiB, the most that the inputs of one manifest may weigh together. */
const totalLimit = 20_971_520;

/** 10 MiB, the size of the largest PDF. */
const pdfLimit = 10_485_760;

/** Name synthetic content by its SHA-256 digest. */
function digestOf(name: string) {
  return createHash("sha256").update(name).digest("hex");
}

/** Write the wire form of one input. */
function reference(name: string, mode = "required", owner = "ACTOR-dev") {
  return `${owner}/${digestOf(name)}:${mode}`;
}

/** Write the given number of references to distinct content. */
function references(count: number) {
  /** Name each reference after its position. */
  function referenceAt(_: unknown, index: number) {
    return reference(`input-${index}`);
  }

  return Array.from(
    {
      length: count,
    },
    referenceAt,
  );
}

/** Decode one value as an input reference. */
function decodeReference(value: unknown) {
  return S.decodeUnknownResult(InputReference)(value);
}

/** Decode one value as the inputs of a start. */
function decodeReferences(value: unknown) {
  return S.decodeUnknownResult(InputReferences)(value);
}

/** The schema took or refused the value as the row says. */
function expectAcceptance(observed: Result.Result<unknown, unknown>, expected: boolean) {
  expect(Result.isSuccess(observed)).toBe(expected);
}

/** The decoded or parsed value equals the expected one in full. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

describe(
  "InputReference and parseReference",
  /** Check the wire form of one input. */
  function describeReference() {
    it.each([
      {
        mode: "required",
        required: true,
      },
      {
        mode: "optional",
        required: false,
      },
    ])(
      "parses a $mode reference into its three fields",
      /** The owner, digest and requirement come from the text alone. */
      function parsesReference({ mode, required }) {
        const text = reference("photo", mode);

        const decoded = decodeReference(text);

        const parsed = parseReference(text);

        expectAcceptance(decoded, true);

        expectValue(parsed, {
          ownerId: "ACTOR-dev",
          digest: digestOf("photo"),
          required,
        });
      },
    );

    it.each([
      {
        input: "no owner",
        value: `${digestOf("photo")}:required`,
      },
      {
        input: "an empty owner",
        value: `/${digestOf("photo")}:required`,
      },
      {
        input: "an owner without the prefix ACTOR-",
        value: reference("photo", "required", "dev"),
      },
      {
        input: "an upper case digest",
        value: `ACTOR-dev/${digestOf("photo").toUpperCase()}:required`,
      },
      {
        input: "a short digest",
        value: `ACTOR-dev/${digestOf("photo").slice(1)}:required`,
      },
      {
        input: "a long digest",
        value: `ACTOR-dev/${digestOf("photo")}a:required`,
      },
      {
        input: "no suffix",
        value: `ACTOR-dev/${digestOf("photo")}`,
      },
      {
        input: "another suffix",
        value: reference("photo", "mandatory"),
      },
      {
        input: "a path",
        value: "../a.png:required",
      },
      {
        input: "leading white space",
        value: ` ${reference("photo")}`,
      },
      {
        input: "trailing white space",
        value: `${reference("photo")} `,
      },
      {
        input: "a trailing line break",
        value: `${reference("photo")}\n`,
      },
    ])(
      "refuses $input",
      /** Only the exact wire form is a reference. */
      function refusesReference({ value }) {
        const decoded = decodeReference(value);

        expectAcceptance(decoded, false);
      },
    );
  },
);

describe(
  "InputReferences",
  /** Check the list of a start. */
  function describeReferences() {
    it.each([1, 8])(
      "accepts %i references",
      /** Both ends of the allowed count pass. */
      function acceptsCount(count) {
        const decoded = decodeReferences(references(count));

        expectAcceptance(decoded, true);
      },
    );

    it.each([
      {
        input: "an empty list",
        value: [],
      },
      {
        input: "nine references",
        value: references(9),
      },
      {
        input: "one reference twice",
        value: [reference("photo"), reference("photo")],
      },
      {
        input: "one digest under two owners",
        value: [reference("photo"), reference("photo", "required", "ACTOR-other")],
      },
      {
        input: "one digest required and optional",
        value: [reference("photo"), reference("photo", "optional")],
      },
    ])(
      "refuses $input",
      /** The count is bounded and each digest appears once. */
      function refusesList({ value }) {
        const decoded = decodeReferences(value);

        expectAcceptance(decoded, false);
      },
    );

    it(
      "keeps the order",
      /** The list is not sorted. */
      function keepsOrder() {
        const value = [reference("c"), reference("a", "optional"), reference("b")];

        const decoded = decodeReferences(value);

        expectValue(Result.getOrThrow(decoded), value);
      },
    );
  },
);

/** Build one manifest entry for a small PDF unless the row says otherwise. */
function entry(name: string, overrides: object = {}) {
  return {
    ownerId: "ACTOR-dev",
    digest: digestOf(name),
    required: true,
    type: "application/pdf",
    size: 1,
    ...overrides,
  };
}

/** Build the given number of distinct entries. */
function entries(count: number) {
  /** Name each entry after its position. */
  function entryAt(_: unknown, index: number) {
    return entry(`input-${index}`);
  }

  return Array.from(
    {
      length: count,
    },
    entryAt,
  );
}

/** Decode one value as a frozen manifest. */
function decodeManifest(value: unknown) {
  return S.decodeUnknownResult(Manifest)(value);
}

/** Two PDFs that together weigh exactly the total limit. */
const fullManifest = [
  entry("first", {
    size: pdfLimit,
  }),
  entry("second", {
    size: totalLimit - pdfLimit,
  }),
];

describe(
  "Manifest",
  /** Check the frozen list of inputs. */
  function describeManifest() {
    it.each([
      {
        input: "20 MiB together",
        value: fullManifest,
        accepted: true,
      },
      {
        input: "one byte over 20 MiB together",
        value: [...fullManifest, entry("third")],
        accepted: false,
      },
      {
        input: "eight entries",
        value: entries(8),
        accepted: true,
      },
      {
        input: "nine entries",
        value: entries(9),
        accepted: false,
      },
      {
        input: "no entry",
        value: [],
        accepted: false,
      },
      {
        input: "an unknown type",
        value: [
          entry("photo", {
            type: "image/gif",
          }),
        ],
        accepted: false,
      },
      {
        input: "one digest twice",
        value: [
          entry("photo"),
          entry("photo", {
            ownerId: "ACTOR-other",
            required: false,
          }),
        ],
        accepted: false,
      },
    ])(
      "decides $input",
      /** The total size, count, types and digests bound a manifest. */
      function decidesManifest({ value, accepted }) {
        const decoded = decodeManifest(value);

        expectAcceptance(decoded, accepted);
      },
    );

    it(
      "keeps the facts and the order of its entries",
      /** Nothing of an inspected entry is dropped. */
      function keepsEntries() {
        const value = [
          entry("photo", {
            type: "image/png",
            width: 20,
            height: 10,
          }),
          entry("report", {
            required: false,
            pages: 2,
          }),
        ];

        const decoded = decodeManifest(value);

        expectValue(Result.getOrThrow(decoded), value);
      },
    );
  },
);

const photo = {
  digest: digestOf("photo"),
  type: "image/png",
};

const report = {
  digest: digestOf("report"),
  type: "application/pdf",
};

describe(
  "matchesParts",
  /** Compare what was expected with what a service kept. */
  function describeMatchesParts() {
    it.each([
      {
        input: "equal lists",
        expected: [photo, report],
        kept: [
          {
            ...photo,
          },
          {
            ...report,
          },
        ],
        matches: true,
      },
      {
        input: "two empty lists",
        expected: [],
        kept: [],
        matches: true,
      },
      {
        input: "another order",
        expected: [photo, report],
        kept: [report, photo],
        matches: false,
      },
      {
        input: "one part missing",
        expected: [photo, report],
        kept: [photo],
        matches: false,
      },
      {
        input: "one part more",
        expected: [photo],
        kept: [photo, report],
        matches: false,
      },
      {
        input: "another digest",
        expected: [photo],
        kept: [
          {
            ...photo,
            digest: digestOf("other"),
          },
        ],
        matches: false,
      },
      {
        input: "another type",
        expected: [photo],
        kept: [
          {
            ...photo,
            type: "image/jpeg",
          },
        ],
        matches: false,
      },
      {
        input: "an empty list against a filled one",
        expected: [photo],
        kept: [],
        matches: false,
      },
      {
        input: "a filled list against an empty one",
        expected: [],
        kept: [photo],
        matches: false,
      },
    ])(
      "decides $input",
      /** Only the same types and digests in the same order match. */
      function decidesParts({ expected, kept, matches }) {
        const observed = matchesParts(expected, kept);

        expectValue(observed, matches);
      },
    );
  },
);
