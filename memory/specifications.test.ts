import { Result } from "effect";
import { expect, test } from "vitest";
import { openSpecifications, type Authorize } from "./specifications.ts";

const requirement = {
  schemaVersion: 1,
  id: "REQ-001",
  kind: "requirement",
  title: "Resume",
  status: "proposed",
  acceptanceCriteria: [
    {
      id: "REQ-001.AC-01",
      description: "Reconcile first",
    },
  ],
  relations: [
    {
      type: "verified-by",
      target: "TEST-001",
      pointer: "/title",
    },
  ],
  data: {
    "a/b": {
      "~key": false,
    },
    "~1": 42,
    "": null,
    "01": "key",
    "%20": "literal",
    nested: [0],
  },
};

const scenario = {
  schemaVersion: 2,
  id: "TEST-001",
  kind: "scenario",
  title: "Lost reply",
  summary: "Retry",
  status: "accepted",
  relations: [],
};

const entries = [
  {
    id: requirement.id,
    path: "requirements/resume.json",
  },
  {
    id: scenario.id,
    path: "test.json",
  },
];

const manifest = {
  schemaVersion: 1,
  documents: entries,
};

/** Build JSON test files with a configurable manifest, requirement document, and file path. */
function files(
  doc: unknown = requirement,
  index: unknown = manifest,
  path = "requirements/resume.json",
) {
  return new Map([
    ["manifest.json", JSON.stringify(index)],
    [path, JSON.stringify(doc)],
    ["test.json", JSON.stringify(scenario)],
  ]);
}

/** Allow every specification read regardless of document or pointer. */
const allow: Authorize = () => true;

/** Open the specification reader with unrestricted access by default, throwing on failure. */
function open(source = files(), authorize = allow) {
  return Result.getOrThrow(openSpecifications(source, authorize));
}

/** Opening must fail with the specified catalog error rather than accepting a partial index. */
function expectOpeningFailure(observed: ReturnType<typeof openSpecifications>, expected: string) {
  const reason = Result.isFailure(observed) ? observed.failure.reason : undefined;

  expect(reason).toBe(expected);
}

test(
  "keep exact reads stable across a file move and object migration",
  /** The reader preserves exact ID and pointer lookups across file moves and migrations. */
  function preserveReadsAcrossMigration() {
    const path = "archive/moved.json";

    const moved = {
      ...manifest,
      documents: [
        {
          id: requirement.id,
          path,
        },
        ...entries.slice(1),
      ],
    };

    const migrated = {
      ...requirement,
      schemaVersion: 2,
      summary: "",
    };

    for (const source of [files(), files(requirement, moved, path), files(migrated, moved, path)]) {
      const read = open(source);

      expectStableCriterionDescription(
        Result.getOrThrow(read("REQ-001", "/acceptanceCriteria/0/description")),
        "Reconcile first",
      );

      expectMigratedRequirement(Result.getOrThrow(read("REQ-001", "")), migrated);

      expectLowercaseIdRejected(Result.isFailure(read("req-001", "")), true);

      expectPathLookupRejected(Result.isFailure(read(path, "")), true);
    }
  },
);

/** The first acceptance criterion still instructs readers to reconcile first. */
function expectStableCriterionDescription(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

/** Whole-document reads return the version 2 requirement with an empty summary. */
function expectMigratedRequirement(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The reader rejects the lowercase version of the requirement ID. */
function expectLowercaseIdRejected(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The reader rejects the moved file path as a document ID. */
function expectPathLookupRejected(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

test(
  "check the requested subtree on every read without exposing denied IDs",
  /** The reader checks permission for every subtree read and conceals denied document identities. */
  function authorizeEachSubtreeRead() {
    let granted = true;

    const read = open(
      files(),

      /** Allow only REQ-001's title at the specified file path while the grant holds. */
      function allowGrantedRequirementTitle({ id, path, pointer }) {
        return (
          granted && id === "REQ-001" && path === "requirements/resume.json" && pointer === "/title"
        );
      },
    );

    expectAuthorizedTitle(Result.getOrThrow(read("REQ-001", "/title")), "Resume");

    const whole = read("REQ-001", "");

    expectReadFailure(whole, "Unavailable");

    const relations = read("REQ-001", "/relations");

    expectReadFailure(relations, "Unavailable");

    granted = false;

    const revoked = read("REQ-001", "/title");

    const unknown = read("unknown", "/title");

    expectRevokedIdHidden(revoked, unknown);

    expectReadFailure(revoked, "Unavailable");
  },
);

/** The authorized reader retrieves Resume as the requirement title. */
function expectAuthorizedTitle(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

/** After revocation, title reads cannot distinguish the requirement from an unknown ID. */
function expectRevokedIdHidden(
  observed: Result.Result<unknown, unknown>,
  expected: Result.Result<unknown, unknown>,
) {
  expect(observed).toEqual(expected);
}

/**
 * Distinguish a hidden document from a bad address in an authorized document.
 * @param observed - The outcome of one subtree read.
 * @param expected - The public reason permitted for this request.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReadFailure(observed: ReturnType<ReturnType<typeof open>>, expected: string) {
  const reason = Result.isFailure(observed) ? observed.failure.reason : undefined;

  expect(reason).toBe(expected);
}

test(
  "returned objects and later source edits cannot alter snapshot reads",
  /** Clearing source files and modifying returned data leave later snapshot reads unchanged. */
  function isolateSpecificationSnapshot() {
    const source = files();

    const read = open(source);

    const output = Result.getOrThrow(read("REQ-001", "/data"));

    source.clear();

    /** Only attempt the mutation on non-null object output. */
    function isMutableTestObject(
      candidate: typeof output,
    ): candidate is Extract<typeof output, object> {
      return !!candidate && typeof candidate === "object";
    }

    if (isMutableTestObject(output)) {
      Reflect.set(output, "01", "changed");
    }

    expectSnapshotKeyPreserved(Result.getOrThrow(read("REQ-001", "/data/01")), "key");
  },
);

/** The snapshot preserves the original value for key 01 after both edits. */
function expectSnapshotKeyPreserved(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "resolve RFC 6901 tokens exactly once without URI decoding",
  /** The reader decodes JSON Pointer escapes once and leaves percent escapes intact. */
  function decodePointerTokensOnce() {
    const read = open();

    const cases = [
      ["/data/a~1b/~0key", false],
      ["/data/~01", 42],
      ["/data/", null],
      ["/data/%20", "literal"],
      ["/data/nested/0", 0],
    ] as const;

    for (const [pointer, value] of cases) {
      expectExactPointerValues(Result.getOrThrow(read("REQ-001", pointer)), value);
    }
  },
);

/** Each pointer selects its intended value without repeated unescaping or percent decoding. */
function expectExactPointerValues(observed: unknown, expected: unknown) {
  expect(observed).toBe(expected);
}

test(
  "reject malformed escapes, inherited keys and invalid array indices",
  /** The reader rejects malformed escapes, inherited properties, scalar traversal, and invalid array indices. */
  function rejectInvalidPointerTraversal() {
    const read = open();

    for (const pointer of [
      "title",
      "#/title",
      "/data/~",
      "/data/~2",
      "/constructor",
      "/data/toString",
      "/data//x",
      "/title/length",
    ]) {
      const result = read("REQ-001", pointer);

      expectReadFailure(result, "Pointer");
    }

    for (const token of [
      "",
      "-",
      "+0",
      "-1",
      "00",
      "1",
      "length",
      "1.0",
      "1e0",
      "9007199254740993",
    ]) {
      const result = read("REQ-001", "/data/nested/" + token);

      expectReadFailure(result, "Pointer");
    }
  },
);

test(
  "validate the entire graph before exposing a reader",
  /** Unknown relation types, missing targets, and unresolved target pointers prevent opening a reader. */
  function validateRelationsBeforeOpening() {
    for (const relation of [
      {
        type: "unknown",
        target: "TEST-001",
      },
      {
        type: "affects",
        target: "missing",
      },
      {
        type: "verified-by",
        target: "TEST-001",
        pointer: "/unknown",
      },
    ]) {
      expectOpeningFailure(
        openSpecifications(
          files({
            ...requirement,
            relations: [relation],
          }),
          allow,
        ),
        relation.type === "unknown" ? "Document" : "Reference",
      );
    }
  },
);

test(
  "reject duplicate identities, mismatched mappings and unknown versions",
  /** Duplicate document or criterion IDs, mismatched identities, and unsupported versions prevent opening. */
  function rejectIdentityAndVersionErrors() {
    expectOpeningFailure(
      openSpecifications(
        files(requirement, {
          ...manifest,
          documents: [
            ...entries,
            {
              id: "REQ-001",
              path: "other.json",
            },
          ],
        }),
        allow,
      ),
      "Duplicate",
    );

    expectOpeningFailure(
      openSpecifications(
        files({
          ...requirement,
          id: "OTHER",
        }),
        allow,
      ),
      "Identity",
    );

    expectOpeningFailure(
      openSpecifications(
        files({
          ...requirement,
          schemaVersion: 3,
        }),
        allow,
      ),
      "Document",
    );

    expectOpeningFailure(
      openSpecifications(
        files(requirement, {
          ...manifest,
          schemaVersion: 0,
        }),
        allow,
      ),
      "Manifest",
    );

    expectOpeningFailure(
      openSpecifications(
        files({
          ...requirement,
          acceptanceCriteria: [
            ...requirement.acceptanceCriteria,
            ...requirement.acceptanceCriteria,
          ],
        }),
        allow,
      ),
      "Duplicate",
    );
  },
);

test(
  "reject missing files, noncanonical paths and ambiguous JSON keys",
  /** Missing files, noncanonical paths, duplicate JSON keys, and JSON comments prevent opening. */
  function rejectInvalidSpecificationFiles() {
    const source = files();

    source.delete("test.json");

    expectOpeningFailure(openSpecifications(source, allow), "Missing");

    for (const path of ["../out.json", "/root.json", "a//b.json", "a/./b.json", "C:\\file.json"]) {
      expectOpeningFailure(
        openSpecifications(
          files(
            requirement,
            {
              ...manifest,
              documents: [
                {
                  id: "REQ-001",
                  path,
                },
              ],
            },
            path,
          ),
          allow,
        ),
        "Path",
      );
    }

    expectOpeningFailure(
      openSpecifications(
        files().set("test.json", JSON.stringify(scenario).replace("{", '{"\\u0069d":"other",')),
        allow,
      ),
      "Json",
    );

    expectOpeningFailure(
      openSpecifications(files().set("test.json", "{} // comment"), allow),
      "Json",
    );
  },
);

test(
  "bound nesting before decoding extension data",
  /** The reader rejects 130 nested arrays in extension data as invalid JSON. */
  function limitExtensionDataNesting() {
    const nested = "[".repeat(130) + "0" + "]".repeat(130);

    /** Embed the nested extension as raw JSON rather than a quoted string. */
    function deeplyNestedSpecification() {
      return JSON.stringify({
        ...scenario,
        data: "deep",
      }).replace('"deep"', nested);
    }

    const opened = openSpecifications(files().set("test.json", deeplyNestedSpecification()), allow);

    expectOpeningFailure(opened, "Json");
  },
);

test(
  "validate forward links to null values and reject malformed target pointers",
  /** The reader accepts links to null values but rejects malformed target pointers. */
  function validateForwardRelationPointers() {
    const relation = {
      type: "affects",
      target: requirement.id,
      pointer: "/data/",
    };

    /** Build test files linking the scenario to the requirement through the supplied pointer. */
    function references(pointer: string) {
      return files().set(
        "test.json",
        JSON.stringify({
          ...scenario,
          relations: [
            {
              ...relation,
              pointer,
            },
          ],
        }),
      );
    }

    expectNullTargetLinkPreserved(
      Result.getOrThrow(open(references(relation.pointer))("TEST-001", "/relations/0/target")),
      "REQ-001",
    );

    expectOpeningFailure(openSpecifications(references("/data/~3"), allow), "Reference");
  },
);

/** The scenario retains REQ-001 as its target when the pointer resolves to null. */
function expectNullTargetLinkPreserved(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}
