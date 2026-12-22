import { Result } from "effect";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { applyPatch } from "./patch.ts";
import { propose, publish } from "./changes.ts";

const base = {
  schemaVersion: 1,
  status: "accepted",
  relations: [],
};

const req = {
  ...base,
  id: "REQ",
  title: "Resume",
  kind: "requirement",
  acceptanceCriteria: [
    {
      id: "AC",
      description: "Reconcile",
    },
  ],
};

const decision = {
  ...base,
  id: "ADR",
  title: "Journal",
  kind: "decision",
};

const manifest = {
  schemaVersion: 1,
  documents: [
    {
      id: "REQ",
      path: "req.json",
    },
    {
      id: "ADR",
      path: "adr.json",
    },
  ],
};

const files = new Map([
  ["manifest.json", JSON.stringify(manifest)],
  ["req.json", JSON.stringify(req)],
  ["adr.json", JSON.stringify(decision)],
]);

const plan = {
  project: "p",
  revision: "code-1",
  inputs: "a".repeat(64),
  links: [
    {
      requirement: "REQ",
      criterion: "AC",
      decision: "ADR",
      symbol: "runtime.resume",
      test: "resume.test",
      command: ["vitest", "resume.test"],
      tool: "vitest",
      trials: ["unit"],
    },
  ],
};

const observed = {
  exports: ["runtime.resume"],
  tests: ["resume.test"],
};

const report = {
  ownerId: "ci",
  digest: "b".repeat(64),
};

/** Prepare a title replacement requiring the original text's SHA-256 digest. */
function edit(id: string, text: string, title: string) {
  const expected = createHash("sha256").update(text).digest("hex");

  return {
    id,
    expected,
    patch: [
      {
        op: "replace",
        path: "/title",
        value: title,
      },
    ],
  };
}

const edits = [
  edit("REQ", JSON.stringify(req), "Recover"),
  edit("ADR", JSON.stringify(decision), "Log"),
];

/** Prepare candidate approval, fresh passing test evidence, a verified report, and implementation observations. */
function evidence(candidate: ReturnType<typeof propose>["candidate"]) {
  const record = {
    candidate,
    criterion: "AC",
    tool: "vitest",
    trial: "unit",
    observation: "run-1",
    source: "fresh",
    command: ["vitest", "resume.test"],
    operation: "completed",
    check: "passed",
    failures: [],
    measurement: null,
    report,
  };

  return {
    records: [record],
    verified: [report],
    ...observed,
    observedAt: candidate,
    approval: candidate,
  };
}

it(
  "apply all six operations in sequence with escaped names and array insertion",
  /** Apply all six operations sequentially using escaped names and array insertion. */
  function applySixPatchOperations() {
    const original = {
      "a/b": [1, 2],
      "~": false,
    };

    const result = applyPatch(original, [
      {
        op: "test",
        path: "/~0",
        value: false,
      },
      {
        op: "add",
        path: "/a~1b/1",
        value: 3,
      },
      {
        op: "move",
        from: "/a~1b/0",
        path: "/a~1b/-",
      },
      {
        op: "copy",
        from: "/a~1b",
        path: "/copy",
      },
      {
        op: "remove",
        path: "/copy/0",
      },
      {
        op: "replace",
        path: "/copy/0",
        value: null,
      },
    ]);

    expectImmutablePatch(
      result,
      original,
      {
        "a/b": [3, 2, 1],
        "~": false,
        copy: [null, 1],
      },
      [1, 2],
    );

    /** Applying a patch must preserve the original document. */
    function expectImmutablePatch(
      observedResult: typeof result,
      observedOriginal: typeof original,
      expectedUpdated: unknown,
      expectedInitial: readonly number[],
    ) {
      expect(observedResult).toEqual(expectedUpdated);
      expect(observedOriginal["a/b"]).toEqual(expectedInitial);
    }
  },
);

it(
  "reject invalid pointers, inherited properties, recursive moves and failed preconditions",
  /** Reject invalid paths, inherited properties, recursive moves, failed tests, and copies without sources. */
  function rejectInvalidPatchOperations() {
    for (const op of [
      {
        op: "remove",
        path: "/constructor",
      },
      {
        op: "replace",
        path: "/missing",
        value: true,
      },
      {
        op: "add",
        path: "/list/01",
        value: 2,
      },
      {
        op: "add",
        path: "/list/2",
        value: 2,
      },
      {
        op: "add",
        path: "/~2",
        value: 2,
      },
      {
        op: "move",
        from: "/list",
        path: "/list/0",
      },
      {
        op: "test",
        path: "/list",
        value: [],
      },
      {
        op: "copy",
        path: "/copy",
      },
    ]) {
      /** Apply one invalid operation to a document whose list contains only 1. */
      function applyInvalidPatch() {
        return applyPatch(
          {
            list: [1],
          },
          [op],
        );
      }

      expectEachInvalidOperationRejected(Result.try(applyInvalidPatch), "Failure");
    }
  },
);

/** Each invalid operation raises an error when applied individually. */
function expectEachInvalidOperationRejected(
  observed: Result.Result<unknown, unknown>,
  expected: "Failure",
) {
  expect(observed._tag).toBe(expected);
}

it(
  "publish a complete batch only with explicit approval and fresh evidence",
  /** Publish the entire batch only with explicit approval and fresh verified evidence. */
  function requireApprovalAndFreshEvidence() {
    const proposal = propose(files, edits, plan);

    const proof = evidence(proposal.candidate);

    expectProposalPreservesRequirement(files.get("req.json"), JSON.stringify(req));

    expectMissingApprovalBlocksPublication(
      publish(files, edits, plan, {
        ...proof,
        approval: null,
      }).published,
      false,
    );

    expectUnverifiedEvidenceBlocksPublication(
      publish(files, edits, plan, {
        ...proof,
        verified: [],
      }).published,
      false,
    );

    const result = publish(files, edits, plan, proof);
    if (!result.published) {
      throw Error("Expected publication");
    }

    expectRequirementTitleChange(JSON.parse(result.files.get("req.json") ?? ""), {
      title: "Recover",
    });

    expectDecisionTitleChange(JSON.parse(result.files.get("adr.json") ?? ""), {
      title: "Log",
    });

    expectTraceLinksRun(result.trace[0], {
      ...plan.links[0],
      samples: ["run-1"],
    });
  },
);

/** Creating the proposal leaves the original requirement file unchanged. */
function expectProposalPreservesRequirement(
  observed: ReturnType<typeof files.get>,
  expected: string,
) {
  expect(observed).toBe(expected);
}

/** Missing approval blocks publication despite otherwise complete evidence. */
function expectMissingApprovalBlocksPublication(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Publication fails without a verified report, even with approval. */
function expectUnverifiedEvidenceBlocksPublication(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The published requirement uses the title Recover. */
function expectRequirementTitleChange(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The published decision uses the title Log. */
function expectDecisionTitleChange(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The first trace entry retains the planned link and cites only run-1. */
function expectTraceLinksRun(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

it(
  "invalidate historical approval and observations even for an unpatched documentation edit",
  /** A newline in an unpatched document invalidates earlier approval and observations. */
  function invalidateProofAfterDocumentationChange() {
    const one = edits.slice(0, 1);

    const first = propose(files, one, plan);

    const proof = evidence(first.candidate);

    const current = new Map(files).set("adr.json", JSON.stringify(decision) + "\n");

    const next = propose(current, one, plan);

    expectNewCandidateIdentity(next.candidate, first.candidate);

    expectHistoricalProofRejected(publish(current, one, plan, proof).published, false);

    expectStaleObservationsBlockPublication(
      publish(current, one, plan, {
        ...proof,
        approval: next.candidate,
      }).published,
      false,
    );

    expectOriginalCandidatePublished(publish(files, one, plan, proof).published, true);
  },
);

/** Adding a newline to the unpatched decision changes the candidate's identity. */
function expectNewCandidateIdentity(observed: unknown, expected: unknown) {
  expect(observed).not.toEqual(expected);
}

/** The documentation change prevents publication with the original approval and evidence. */
function expectHistoricalProofRejected(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Renewing approval cannot compensate for observations from the previous candidate. */
function expectStaleObservationsBlockPublication(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The original approval and evidence still allow publication against unchanged files. */
function expectOriginalCandidatePublished(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "reject a stale second edit and dangling links without changing any source",
  /** Reject stale edits and dangling links without changing any source files. */
  function rejectStaleOrDanglingEdits() {
    const newer = new Map(files).set(
      "adr.json",
      JSON.stringify({
        ...decision,
        title: "Newer",
      }),
    );

    const before = new Map(newer);

    /** Propose both title edits against files containing a newer decision. */
    function proposeAgainstNewerDecision() {
      return propose(newer, edits, plan);
    }

    expectChangeError(Result.try(proposeAgainstNewerDecision), "Stale");

    expectAllSourcesUnchanged(newer, before);

    const broken = {
      ...edits[0],
      patch: [
        {
          op: "add",
          path: "/relations/-",
          value: {
            type: "affects",
            target: "missing",
          },
        },
      ],
    };

    /** Propose a requirement change that links to a missing target. */
    function proposeDanglingRelation() {
      return propose(files, [broken], plan);
    }

    expectChangeError(Result.try(proposeDanglingRelation), "Graph");

    expectBrokenLinkPreservesRequirement(files.get("req.json"), JSON.stringify(req));
  },
);

/**
 * Check the failure and the diagnostic that identifies the invalid change.
 * @param observed - Attempt to apply the change.
 * @param expected - Required fragment of the error message.
 * @returns Nothing; a mismatch fails the test.
 */
function expectChangeError(observed: Result.Result<unknown, unknown>, expected: string) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      message: expect.stringContaining(expected),
    },
  });
}

/** Rejecting the second edit leaves every source file unchanged. */
function expectAllSourcesUnchanged(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Rejecting the dangling link leaves the original requirement file unchanged. */
function expectBrokenLinkPreservesRequirement(
  observed: ReturnType<typeof files.get>,
  expected: string,
) {
  expect(observed).toBe(expected);
}

it(
  "report missing decisions, exports, tests and unmapped criteria instead of accepting drift",
  /** Report missing decisions, exports, tests, and unmapped acceptance criteria. */
  function reportPlanDrift() {
    const proposal = propose(files, edits, plan);

    const proof = evidence(proposal.candidate);

    const result = publish(files, edits, plan, {
      ...proof,
      exports: [],
      tests: [],
    });

    expectMissingInventoryBlocksPublication(result.published, false);

    expectMissingExportAndTest(
      result.drift,
      expect.arrayContaining(["Export:runtime.resume", "Test:resume.test"]),
    );

    /** Change this link's decision and criterion while preserving its other details. */
    function alterDecisionAndCriterion(link: NonNullable<typeof plan.links>[number]) {
      return {
        ...link,
        decision: "absent",
        criterion: "other",
      };
    }

    /** Retarget all plan links to a missing decision and a different criterion. */
    function redirectPlanLinks() {
      return plan.links.map(alterDecisionAndCriterion);
    }

    const changed = {
      ...plan,
      links: redirectPlanLinks(),
    };

    expectDecisionAndMappingGaps(
      publish(files, edits, changed, proof).drift,
      expect.arrayContaining(["Decision:absent", "Unmapped:AC"]),
    );
  },
);

/** Missing exports and tests block publication despite approval and passing evidence. */
function expectMissingInventoryBlocksPublication(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The report lists runtime.resume and resume.test as the missing export and test. */
function expectMissingExportAndTest(observed: readonly string[], expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The report flags the missing decision and identifies criterion AC as unmapped. */
function expectDecisionAndMappingGaps(observed: readonly string[], expected: unknown) {
  expect(observed).toEqual(expected);
}

it(
  "compare JSON numbers by value and preserve ordinary prototype-named members",
  /** Treat signed zeros as equal and store prototype-named members as ordinary data. */
  function compareZerosAndPreserveMembers() {
    const value = applyPatch(
      {
        n: -0,
      },
      [
        {
          op: "test",
          path: "",
          value: {
            n: 0,
          },
        },
        {
          op: "add",
          path: "/__proto__",
          value: {
            flag: true,
          },
        },
        {
          op: "test",
          path: "/__proto__/flag",
          value: true,
        },
      ],
    );

    expectPreservedZeroAndFlag(value, JSON.parse('{"n":-0,"__proto__":{"flag":true}}'));

    expectNoPrototypeFlag(Object.hasOwn(Object.prototype, "flag"), false);
  },
);

/** The patched object retains negative zero and a prototype-named member containing a true flag. */
function expectPreservedZeroAndFlag(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The shared object prototype has no flag property of its own. */
function expectNoPrototypeFlag(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it(
  "reject unrelated command results and stale observations of the implementation",
  /** Flag commands for unrelated tests and implementation observations from older revisions. */
  function rejectUnrelatedOrStaleEvidence() {
    const proposal = propose(files, edits, plan);

    const proof = evidence(proposal.candidate);

    /** Change this record's command to run a different test with Vitest. */
    function redirectRecordedTest(record: NonNullable<typeof proof.records>[number]) {
      return {
        ...record,
        command: ["vitest", "other.test"],
      };
    }

    /** Replace the test command across all evidence records with an unrelated one. */
    function substituteUnrelatedTestCommands() {
      return proof.records.map(redirectRecordedTest);
    }

    const records = substituteUnrelatedTestCommands();

    expectCriterionCommandMismatch(
      publish(files, edits, plan, {
        ...proof,
        records,
      }).drift,
      "Command:AC",
    );

    expectStaleInventoryDrift(
      publish(files, edits, plan, {
        ...proof,
        observedAt: {
          ...proposal.candidate,
          revision: "old",
        },
      }).drift,
      "Inventory",
    );
  },
);

/** The report flags a command mismatch for acceptance criterion AC. */
function expectCriterionCommandMismatch(observed: readonly string[], expected: string) {
  expect(observed).toContain(expected);
}

/** Observations from an older revision trigger an inventory mismatch. */
function expectStaleInventoryDrift(observed: readonly string[], expected: string) {
  expect(observed).toContain(expected);
}

it(
  "reject a changed batch even if someone modifies the preview after review",
  /** Clearing the reviewed preview does not authorize publication of a changed batch. */
  function rejectAlteredBatchAfterReview() {
    const proposal = propose(files, edits, plan);

    const proof = evidence(proposal.candidate);

    proposal.preview.clear();

    const changed = [edit("REQ", JSON.stringify(req), "Skip"), ...edits.slice(1)];

    const result = publish(files, changed, plan, proof);

    expectWithheldBatch(result, false, "files");

    expectApprovalAndEvidenceDrift(
      result.drift,
      expect.arrayContaining(["Approval", "Evidence:AC"]),
    );

    /** A changed batch cannot expose files after review. */
    function expectWithheldBatch(
      observed: typeof result,
      expectedPublished: boolean,
      expectedAbsent: string,
    ) {
      expect(observed.published).toBe(expectedPublished);
      expect(observed).not.toHaveProperty(expectedAbsent);
    }
  },
);

/** The report flags both an approval mismatch and mismatched evidence for criterion AC. */
function expectApprovalAndEvidenceDrift(observed: readonly string[], expected: unknown) {
  expect(observed).toEqual(expected);
}
