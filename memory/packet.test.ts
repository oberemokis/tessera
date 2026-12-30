import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result, Schema as S } from "effect";
import { describe, expect, it, onTestFinished } from "vitest";
import { discoverSkills } from "../agents/skills.ts";
import { Manifest } from "../core/input.ts";
import { resolveRun, type Layer } from "../orchestration/settings.ts";
import { suppliedCounts } from "../runtime/opencode-instructions.ts";
import type { RestrictedRoute } from "../runtime/opencode-settings.ts";
import { assemble, selectInputs, type Plan } from "./packet.ts";
import { failedReply } from "./reply.ts";
import type { Access, Need } from "./retrieval.ts";

const scope = {
  root: "/workspace",
  actorId: "ACTOR-dev",
  projectId: "PROJECT-a",
  snapshot: "tree",
  stage: "check",
  execution: "exec",
  role: "developer",
};

const texts = new Map<string, string>();

/** Store text by SHA-256 digest and return a developer-owned artifact need, required by default. */
function item(id: string, text: string, required = true): Need {
  const digest = createHash("sha256").update(text).digest("hex");

  texts.set(digest, text);

  return {
    id,
    kind: "artifact",
    required,
    ref: {
      ownerId: "ACTOR-dev",
      digest,
    },
  };
}

const privateNote = item("private", "restricted notes");

const evidence = item("report", "verified report");

const access: Access = {
  /** Allow developers every item and deny others only the private note. */
  allow: (who, need) => {
    /** Only the developer can read private evidence in this fixture. */
    function mayReadEvidence() {
      return who.role === "developer" || need.id !== "private";
    }

    return Effect.succeed(mayReadEvidence());
  },

  /** Return artifact bytes by digest or an empty buffer if absent. */
  readArtifact: (_, ref) => Effect.succeed(Buffer.from(texts.get(ref.digest) ?? "")),
};

const catalog = Result.getOrThrow(
  discoverSkills(new Map([["project", new Map([["protocol/SKILL.md", "Preserve evidence"]])]])),
);

/**
 * Measure the exact encoded size charged to the packet.
 * @param text - The complete serialized payload.
 * @returns Its length in UTF-8 bytes.
 */
function measureUtf8(text: string) {
  return Buffer.byteLength(text);
}

const base: Plan = {
  scope,
  model: "large",
  window: 4096,
  output: 256,
  tools: 128,
  measure: measureUtf8,

  /** Return one pinned objective to check the delta. */
  pins: () => [
    {
      id: "objective",
      text: "Check Δ",
    },
  ],
  needs: [evidence],

  /** Return empty settings with no recorded sources. */
  settings: () => ({
    values: {},
    origins: {},
  }),
  skills: {
    catalog,
    request: {
      harness: "audit",
      task: "change",
      paths: [],
      imports: [],
      tools: [],
      majors: new Map(),
      required: ["project:skill/protocol"],
      packs: [],
      manual: [],
      requested: [],
      budget: 1024,
    },
  },
};

/** Assemble a packet using base defaults, plan overrides, and optional turn preferences. */
function run(plan: Partial<Plan> = {}, turn?: string) {
  return Effect.runPromise(
    assemble(
      {
        ...base,
        ...plan,
      },
      access,
      undefined,
      turn,
    ),
  );
}

/** Return the ready packet or throw an error detailing assembly gaps. */
async function ready(plan: Partial<Plan> = {}, turn?: string) {
  const result = await run(plan, turn);
  if (!result.ready) {
    throw Error(JSON.stringify(result.gaps));
  }

  return result;
}

it(
  "reserve output and tools before optional evidence and stop one byte below the mandatory boundary",
  /** Reserve output and tool space before optional evidence and reject a one-byte shortfall. */
  async function reserveOutputAndToolSpace() {
    const full = await ready();

    const window = Buffer.byteLength(full.payload) + base.tools + base.output;

    const extra = item("extra", "optional", false);

    const exact = await ready({
      window,
      model: "small",
      needs: [extra, evidence],
    });

    const expectedPinnedBudget = {
      objective: "Check Δ",
      preservation: "Preserve evidence",
      report: "verified report",
      optional: "optional",
      omission: {
        id: "extra",
        reason: "Budget",
      },
      model: "small",
    };

    expectPinnedBudget(exact, expectedPinnedBudget);

    const blocked = await run({
      window: window - 1,
      model: "small",
    });

    expectBlockedPacket(blocked, {
      reason: "Budget",
    });

    /** Required context takes precedence over optional excerpts at the exact budget. */
    function expectPinnedBudget(observed: typeof exact, expected: typeof expectedPinnedBudget) {
      expect(observed.payload).toContain(expected.objective);
      expect(observed.payload).toContain(expected.preservation);
      expect(observed.payload).toContain(expected.report);
      expect(observed.payload).not.toContain(expected.optional);
      expect(observed.manifest.omitted).toContainEqual(expected.omission);
      expect(observed.manifest.model).toBe(expected.model);
    }
  },
);

it(
  "rank optional excerpts in plan order and explain duplicate omissions",
  /** Prefer earlier optional excerpts and distinguish duplicates from budget omissions. */
  async function prioritizeOptionalExcerpts() {
    const first = item("first", "first choice", false);

    const duplicate = item("copy", "first choice", false);

    const later = item("later", "less important", false);

    const one = await ready({
      needs: [first],
    });

    const window = Buffer.byteLength(one.payload) + base.output + base.tools;

    const result = await ready({
      window,
      needs: [first, duplicate, later],
    });

    expectExcerptPriority(
      result,
      [
        {
          id: "copy",
          reason: "Duplicate",
        },
        {
          id: "later",
          reason: "Budget",
        },
      ],
      one.payload,
    );

    /** Omission order must not alter the highest-priority excerpt. */
    function expectExcerptPriority(
      observed: typeof result,
      expectedOmitted: unknown,
      expectedPayload: string,
    ) {
      expect(observed.manifest.omitted).toEqual(expectedOmitted);
      expect(observed.payload).toBe(expectedPayload);
    }
  },
);

it(
  "rebuild for the reviewer without developer history and block missing mandatory evidence",
  /** Start reviewers fresh and block assembly when they cannot access mandatory evidence. */
  async function isolateReviewerEvidence() {
    const developer = await ready({
      needs: [privateNote],
    });

    expectDeveloperPrivateNotes(developer.payload, "restricted notes");

    const reviewer = {
      ...scope,
      role: "reviewer",
    };

    const restricted = await run({
      scope: reviewer,
      needs: [privateNote],
    });

    expectReviewerAccessDenied(restricted, {
      ready: false,
      gaps: [
        {
          id: "private",
          reason: "Denied",
        },
      ],
    });

    expectDenialHidesNotes(JSON.stringify(restricted), "restricted notes");

    const clean = await ready({
      scope: reviewer,
      needs: [
        {
          ...privateNote,
          required: false,
        },
        evidence,
      ],
    });

    expectIsolatedReview(clean, "fresh", "verified report");

    expectReviewerNotesExcluded(JSON.stringify(clean), "restricted notes");

    /** Review starts in a fresh session with verified evidence. */
    function expectIsolatedReview(
      observed: typeof clean,
      expectedSession: string,
      expectedEvidence: string,
    ) {
      expect(observed.session).toBe(expectedSession);
      expect(observed.payload).toContain(expectedEvidence);
    }
  },
);

/** The developer's payload includes the restricted notes. */
function expectDeveloperPrivateNotes(observed: string, expected: string) {
  expect(observed).toContain(expected);
}

/** Denied access to mandatory private notes blocks the reviewer's packet. */
function expectReviewerAccessDenied(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The serialized denial contains no restricted note text. */
function expectDenialHidesNotes(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

/** The complete reviewer packet contains no restricted notes. */
function expectReviewerNotesExcluded(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

const project: Layer = {
  kind: "project",
  file: "project.jsonc",
  config: {
    version: 1,
    defaultProfile: "main",
    profiles: {
      main: {
        orchestrator: {
          use: "lead",
          maxAttempts: 2,
        },
        stages: [
          {
            id: "check",
            harness: "audit",
          },
        ],
        settings: {
          output: {
            responseLength: "standard",
          },
        },
      },
    },
  },
};

const agent: Layer = {
  kind: "agent",
  file: "review.jsonc",
  config: {
    version: 1,
    output: {
      responseLength: "detailed",
    },
  },
};

const localPreferences: Layer = {
  kind: "private",
  file: "local.jsonc",
  config: {
    version: 1,
    output: {
      responseLength: "short",
    },
  },
};

/**
 * Resolve the project and any reviewer settings before the supplied overrides.
 * @param overrides - Additional settings layers in the order supplied to the resolver.
 * @returns A fresh resolution for the recipient of each packet.
 */
function settings(...overrides: Layer[]) {
  /** Apply the reviewer layer only to the reviewer receiving this packet. */
  function resolveRecipientSettings(role: string) {
    const layers = [project];

    if (role === "reviewer") {
      layers.push(agent);
    }

    return Result.getOrThrow(resolveRun([...layers, ...overrides], {}));
  }

  return resolveRecipientSettings;
}

/**
 * Check the winning reply length together with its provenance.
 * @param observed - The resolved reply instructions.
 * @param expected - The expected length and source.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReplyPreference(
  observed: Awaited<ReturnType<typeof ready>>["reply"],
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

const defaults = [
  {
    role: "developer",
    length: "standard",
    source: "profile:project:project.jsonc",
  },
  {
    role: "reviewer",
    length: "detailed",
    source: "agent:review.jsonc",
  },
];

it(
  "resolve workspace, reviewer and private project settings for each recipient",
  /** Resolve each role's reply length and give private project settings precedence. */
  async function resolveRecipientReplyLengths() {
    for (const { role, length, source } of defaults) {
      const target = {
        ...scope,
        role,
      };

      const normal = await ready({
        scope: target,
        settings: settings(),
      });

      const local = await ready({
        scope: target,
        settings: settings(localPreferences),
      });

      expectReplyPreference(normal.reply, {
        length,
        source,
      });

      expectReplyPreference(local.reply, {
        length: "short",
        source: "private:local.jsonc",
      });
    }
  },
);

it(
  "reject an unknown preference with its original source even under a turn override",
  /** Reject unknown reply lengths with their original source despite a turn override. */
  async function rejectInvalidReplyPreference() {
    const key = "output.responseLength";

    const saved = settings(localPreferences)("reviewer");

    const valid = await ready({
      settings: settings(localPreferences),
      scope: {
        ...scope,
        role: "reviewer",
      },
    });

    expectReplyPreference(valid.reply, {
      length: "short",
      source: "private:local.jsonc",
    });

    /** Corrupt the saved value while retaining the actual layered origins. */
    function invalid() {
      return {
        ...saved,
        values: {
          ...saved.values,
          [key]: "tiny",
        },
      };
    }

    const rejected = await run(
      {
        scope: {
          ...scope,
          role: "reviewer",
        },
        settings: invalid,
      },
      "short",
    );

    expectBlockedPacket(rejected, {
      reason: "ResponseLength",
      source: "private:local.jsonc",
    });
  },
);

it(
  "keep the full deliverable and structured handoff outside the short chat summary",
  /** Keep the full report and structured handoff separate from the brief failure message. */
  async function separateSummaryFromDeliverables() {
    const packet = await ready();

    const report = "details ".repeat(500);

    const handoff = {
      failed: ["tests"],
      next: "repair",
    };

    const result = failedReply(packet.reply, {
      check: "tests",
      blocker: "database offline",
      reference: "report:42",
      report,
      handoff,
    });

    const expectedSeparateDeliverables = {
      message: "tests failed: database offline. Full report: report:42",
      handoff,
      report,
    };

    expectSeparateDeliverables(result, expectedSeparateDeliverables);

    /** A concise reply must not truncate either deliverable. */
    function expectSeparateDeliverables(
      observed: typeof result,
      expected: typeof expectedSeparateDeliverables,
    ) {
      expect(observed.message).toBe(expected.message);
      expect(observed.handoff).toEqual(expected.handoff);
      expect(observed.report).toBe(expected.report);
    }
  },
);

it(
  "change only the current reply without persisting the explicit request",
  /** Apply the detailed reply request only to the current turn. */
  async function limitDetailToCurrentTurn() {
    const once = await ready({}, "detailed");

    const next = await ready();

    expectReplyPreference(once.reply, {
      length: "detailed",
      source: "turn",
    });

    expectReplyPreference(next.reply, {
      length: "short",
      source: "platform",
    });

    const expectedTransientDetail = {
      guidance: "trade-offs",
      expired: "trade-offs",
      restored: "blockers",
    };

    expectTransientDetail(once, next, expectedTransientDetail);

    /** A one-turn request cannot change the next reply. */
    function expectTransientDetail(
      observedOnce: typeof once,
      observedNext: typeof next,
      expected: typeof expectedTransientDetail,
    ) {
      expect(observedOnce.payload).toContain(expected.guidance);
      expect(observedNext.payload).not.toContain(expected.expired);
      expect(observedNext.payload).toContain(expected.restored);
    }
  },
);

/**
 * Require only the expected gap and no dispatchable content.
 * @param observed - The result of one assembly attempt.
 * @param gap - The complete diagnostic for the input that prevented assembly.
 * @returns Nothing; the comparison also rejects inherited or hidden payloads.
 */
function expectBlockedPacket(observed: Awaited<ReturnType<typeof run>>, gap: object) {
  expect(observed).toStrictEqual({
    ready: false,
    gaps: [gap],
  });

  expect(observed).not.toHaveProperty("payload");
}

/** Hash fixture text independently of the retrieval that reports its digest. */
function digestOf(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * End the grant for the private note while the report is still being read.
 * @returns The mutable grant and the access that consults it on every question.
 */
function endingDuringReport() {
  const grant = {
    allowed: true,
    ends: true,
  };

  /** End the grant only after the later item's bytes were requested. */
  function endGrant(requested: string) {
    /** The report is read last, after the earlier item was already accepted. */
    function isLaterItem() {
      return grant.ends && requested === digestOf("verified report");
    }

    if (isLaterItem()) {
      grant.allowed = false;
    }
  }

  const permissions: Access = {
    /** Answer from the current grant rather than from the one that started the read. */
    allow: (_, need) =>
      Effect.sync(
        /** Keep every item except the private note authorized. */
        function readGrant() {
          return grant.allowed || need.id !== "private";
        },
      ),

    /** Return the stored bytes after the scenario has had its chance to act. */
    readArtifact: (who, ref) =>
      Effect.suspend(
        /** Act once the read has started. */
        function readDuringRevocation() {
          endGrant(ref.digest);

          return access.readArtifact(who, ref);
        },
      ),
  };

  return {
    grant,
    permissions,
  };
}

/** Describe the manifest entry for a text artifact in this fixture. */
function referenceTo(id: string, text: string, required: boolean) {
  const digest = digestOf(text);

  return {
    id,
    required,
    origin: "artifact",
    digest,
    ref: {
      ownerId: "ACTOR-dev",
      digest,
    },
    retrievedAt: expect.any(Number),
    scope,
  };
}

/** Compare the evidence sent to the agent and its private provenance in full. */
function expectAssembledEvidence(
  observed: Awaited<ReturnType<typeof run>>,
  expected: {
    /** Evidence allowed on the wire, in delivery order. */
    evidence: object[];
    /** Provenance kept in the manifest, in request order. */
    references: object[];
    /** Inputs reported as missing from the packet. */
    omitted: object[];
  },
) {
  if (!observed.ready) {
    throw Error(JSON.stringify(observed.gaps));
  }

  const { evidence: sent } = JSON.parse(observed.payload);

  const { references, omitted } = observed.manifest;

  expect({
    evidence: sent,
    references,
    omitted,
  }).toEqual(expected);
}

/** Find no trace of the private note in the payload, manifest or diagnostics. */
function expectNoPrivateNote(observed: Awaited<ReturnType<typeof run>>) {
  const released = JSON.stringify(observed);

  expect(released).not.toContain("restricted notes");
  expect(released).not.toContain(digestOf("restricted notes"));
}

it(
  "block the packet when a required item is revoked during a later read",
  /** The earlier item was read successfully but may no longer be used. */
  async function blockRevokedRequirement() {
    const { grant, permissions } = endingDuringReport();

    const plan = {
      ...base,
      needs: [privateNote, evidence],
    };

    const revoked = await Effect.runPromise(assemble(plan, permissions));

    expectBlockedPacket(revoked, {
      id: "private",
      required: true,
      reason: "Denied",
    });

    grant.ends = false;

    grant.allowed = true;

    const restored = await Effect.runPromise(assemble(plan, permissions));

    expectAssembledEvidence(restored, {
      evidence: [
        {
          id: "private",
          text: "restricted notes",
        },
        {
          id: "report",
          text: "verified report",
        },
      ],
      references: [
        referenceTo("private", "restricted notes", true),
        referenceTo("report", "verified report", true),
      ],
      omitted: [],
    });
  },
);

it(
  "omit an optional item revoked during a later read without its provenance",
  /** The packet stays ready but must not mention what the recipient lost. */
  async function omitRevokedOption() {
    const { permissions } = endingDuringReport();

    const plan = {
      ...base,
      needs: [item("private", "restricted notes", false), evidence],
    };

    const result = await Effect.runPromise(assemble(plan, permissions));

    expectAssembledEvidence(result, {
      evidence: [
        {
          id: "report",
          text: "verified report",
        },
      ],
      references: [referenceTo("report", "verified report", true)],
      omitted: [
        {
          id: "private",
          required: false,
          reason: "Denied",
        },
      ],
    });

    expectNoPrivateNote(result);
  },
);

/** Supply two ordered pins with metadata that must stay on the host. */
function privatePins() {
  return [
    {
      id: "task",
      text: "keep",
      privateMetadata: "not for dispatch",
    },
    {
      id: "boundary",
      text: "preserve order",
      privateMetadata: "also private",
    },
  ];
}

/**
 * Check the ordered public projection on both sides of serialization.
 * @param observed - A ready packet with two private plan pins.
 * @param ids - Pin IDs in plan order.
 * @param pins - The only fields allowed on each serialized pin.
 * @returns Nothing; private metadata or reordered pins fail the assertions.
 */
function expectPublicPins(
  observed: Awaited<ReturnType<typeof ready>>,
  ids: string[],
  pins: object[],
) {
  const wire: unknown = JSON.parse(observed.payload);

  expect(wire).toHaveProperty("pins", pins);
  expect(observed.manifest.pins).toStrictEqual(ids);
  expect(JSON.stringify(observed)).not.toContain("privateMetadata");
}

it(
  "exclude private pin metadata and stop on ambiguous or unmeasurable input",
  /** Exclude private pin metadata and reject collisions or invalid measurements, budgets, and preferences. */
  async function validatePacketInputs() {
    const packet = await ready({
      pins: privatePins,
    });

    expectPublicPins(
      packet,
      ["task", "boundary"],
      [
        {
          id: "task",
          text: "keep",
        },
        {
          id: "boundary",
          text: "preserve order",
        },
      ],
    );

    const collision = await run({
      /** Reuse the ID of an existing evidence request. */
      pins: () => [
        {
          id: "report",
          text: "collision",
        },
      ],
    });

    expectBlockedPacket(collision, {
      reason: "InvalidInput",
    });

    const unmeasurable = await run({
      /** Simulate a size estimator without a numerical result. */
      measure: () => NaN,
    });

    expectBlockedPacket(unmeasurable, {
      reason: "Budget",
    });

    const negativeBudget = await run({
      tools: -1,
    });

    expectBlockedPacket(negativeBudget, {
      reason: "Budget",
    });

    const unknownTurn = await run({}, "tiny");

    expectBlockedPacket(unknownTurn, {
      reason: "ResponseLength",
      source: "turn",
    });
  },
);

const repositoryRules = {
  id: "AGENTS.md",
  text: "Δ Follow the repository rules before each change. ".repeat(8),
};

const basePrompt = {
  id: "base-prompt",
  text: "Answer as the assigned agent.",
};

/** Measure native parts as the contract charges them. */
function nativeCost(
  parts: readonly {
    /** Identify the native instruction. */
    readonly id: string;
    /** Supply the text that the host loads. */
    readonly text: string;
  }[],
) {
  return measureUtf8(JSON.stringify(parts));
}

/** Describe the manifest entry of one native instruction. */
function nativeReference({
  id,
  text,
}: {
  /** Identify the native instruction. */
  readonly id: string;
  /** Supply the text that the manifest only digests. */
  readonly text: string;
}) {
  return {
    id,
    digest: digestOf(text),
  };
}

/** Assemble a plan and record every permission question and artifact read. */
async function runRecorded(plan: Partial<Plan>) {
  const attempts: string[] = [];

  const recording: Access = {
    /** Record the question before the fixture answers it. */
    allow(who, need, route) {
      attempts.push("authorization");

      return access.allow(who, need, route);
    },

    /** Record the read before the fixture returns the bytes. */
    readArtifact(who, ref) {
      attempts.push("artifact");

      return access.readArtifact(who, ref);
    },
  };

  const result = await Effect.runPromise(
    assemble(
      {
        ...base,
        ...plan,
      },
      recording,
    ),
  );

  return {
    result,
    attempts,
  };
}

/** The packet charges exactly the required amount. */
function expectUsed(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it(
  "charge native instructions against the window before any source is read",
  /** A window that fits the payload alone does not fit it with native instructions. */
  async function chargeNativeInstructions() {
    const plain = await ready();

    const window = measureUtf8(plain.payload) + base.tools + base.output;

    const cost = nativeCost([repositoryRules]);

    const fitting = await ready({
      window,
    });

    const overflow = await runRecorded({
      window,
      native: [repositoryRules],
    });

    const exact = await ready({
      window: window + cost,
      native: [repositoryRules],
    });

    const short = await run({
      window: window + cost - 1,
      native: [repositoryRules],
    });

    expectUsed(fitting.manifest.used, measureUtf8(plain.payload));

    expectBlockedPacket(overflow.result, {
      reason: "Budget",
    });

    expectRetrievalAttempts(overflow.attempts, []);

    expectUsed(exact.manifest.used, measureUtf8(plain.payload) + cost);

    expectBlockedPacket(short, {
      reason: "Budget",
    });
  },
);

/** The payload equals the plain one and the manifest lists identifiers and digests only. */
function expectHiddenNativeText(
  observed: Awaited<ReturnType<typeof ready>>,
  expected: {
    /** Require this payload, which holds no native text. */
    readonly payload: string;
    /** Require these manifest entries. */
    readonly native: readonly object[];
  },
) {
  expect(observed.payload).toBe(expected.payload);
  expect(observed.manifest).toHaveProperty("native", expected.native);
  expect(JSON.stringify(observed)).not.toContain("repository rules");
  expect(JSON.stringify(observed)).not.toContain("assigned agent");
}

it(
  "list native instructions by digest and keep their text out of the packet",
  /** The host already loads the text, so the packet neither sends nor records it. */
  async function hideNativeText() {
    const native = [repositoryRules, basePrompt];

    const plain = await ready();

    const charged = await ready({
      native,
    });

    expectHiddenNativeText(charged, {
      payload: plain.payload,
      native: [nativeReference(repositoryRules), nativeReference(basePrompt)],
    });

    expectUsed(charged.manifest.used, measureUtf8(plain.payload) + nativeCost(native));
  },
);

/** Supply an objective and a boundary as pins. */
function twoPins() {
  return [
    {
      id: "objective",
      text: "Check Δ",
    },
    {
      id: "boundary",
      text: "preserve order",
    },
  ];
}

/** The equal pin stays in the manifest but not in the payload. */
function expectSinglePin(observed: Awaited<ReturnType<typeof ready>>) {
  const wire: unknown = JSON.parse(observed.payload);

  expect(wire).toHaveProperty("pins", [
    {
      id: "boundary",
      text: "preserve order",
    },
  ]);
  expect(observed.payload).not.toContain("Check Δ");
  expect(observed.manifest.pins).toStrictEqual(["objective", "boundary"]);
}

it(
  "send a natively loaded pin once and block one with another text",
  /** Equal text is charged once. Different text is a conflict that names only its ID. */
  async function reconcilePinWithNativeText() {
    const equal = {
      id: "objective",
      text: "Check Δ",
    };

    const different = {
      id: "objective",
      text: "Skip the check",
    };

    const once = await ready({
      pins: twoPins,
      native: [equal],
    });

    const conflict = await runRecorded({
      pins: twoPins,
      native: [different],
    });

    expectSinglePin(once);

    expectUsed(once.manifest.used, measureUtf8(once.payload) + nativeCost([equal]));

    expectBlockedPacket(conflict.result, {
      reason: "Conflict",
      id: "objective",
    });

    expectRetrievalAttempts(conflict.attempts, []);
  },
);

/** The valid native plan beside the refusal is ready. */
function expectReadiness(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each([
  {
    input: "a blank ID",
    native: [
      {
        id: " ",
        text: "Answer briefly.",
      },
    ],
  },
  {
    input: "a repeated ID",
    native: [basePrompt, basePrompt],
  },
  {
    input: "a blank text",
    native: [
      {
        id: "base-prompt",
        text: " \n",
      },
    ],
  },
])(
  "reject native instructions with $input before any source is read",
  /** Ambiguous or empty native input cannot be budgeted or compared. */
  async function rejectInvalidNativeInput({ native }) {
    const valid = await run({
      native: [basePrompt],
    });

    const invalid = await runRecorded({
      native,
    });

    expectReadiness(valid.ready, true);

    expectBlockedPacket(invalid.result, {
      reason: "InvalidInput",
    });

    expectRetrievalAttempts(invalid.attempts, []);
  },
);

/** The payload carries the text exactly this often. */
function expectOccurrences(payload: string, text: string, expected: number) {
  expect(payload.split(text)).toHaveLength(expected + 1);
}

/** The manifest lists exactly these pins. Their order is not fixed. */
function expectPinnedIds(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toHaveLength(expected.length);

  expect(observed).toEqual(expect.arrayContaining([...expected]));
}

it(
  "send a required part once when no native part has it",
  /** The packet supplies the part itself and lists it as a pin. */
  async function sendRequiredPart() {
    const sent = await ready({
      required: [repositoryRules],
      native: [basePrompt],
    });

    expectOccurrences(sent.payload, repositoryRules.text, 1);

    expectPinnedIds(sent.manifest.pins, ["objective", repositoryRules.id]);

    expectUsed(sent.manifest.used, measureUtf8(sent.payload) + nativeCost([basePrompt]));
  },
);

it(
  "charge a required part that is native without sending it",
  /** The host loads the text, so the packet only pays for it and lists its digest. */
  async function chargeRequiredNativePart() {
    const plain = await ready();

    const charged = await ready({
      required: [repositoryRules],
      native: [repositoryRules],
    });

    expectHiddenNativeText(charged, {
      payload: plain.payload,
      native: [nativeReference(repositoryRules)],
    });

    expectPinnedIds(charged.manifest.pins, ["objective"]);

    expectUsed(charged.manifest.used, measureUtf8(plain.payload) + nativeCost([repositoryRules]));
  },
);

it.each<{
  /** Name the source of the other text in the case title. */
  readonly source: string;
  /** Name the part that both sides list. */
  readonly id: string;
  /** Require a part whose text its source also has. */
  readonly agreeing: Partial<Plan>;
  /** Require a part whose source has another text. */
  readonly differing: Partial<Plan>;
}>([
  {
    source: "native",
    id: "AGENTS.md",
    agreeing: {
      required: [repositoryRules],
      native: [repositoryRules],
    },
    differing: {
      required: [repositoryRules],
      native: [
        {
          id: "AGENTS.md",
          text: "Skip the repository rules.",
        },
      ],
    },
  },
  {
    source: "pinned",
    id: "objective",
    agreeing: {
      required: [
        {
          id: "objective",
          text: "Check Δ",
        },
      ],
    },
    differing: {
      required: [
        {
          id: "objective",
          text: "Skip the check",
        },
      ],
    },
  },
])(
  "refuse a required part whose $source text differs",
  /** Two texts under one ID cannot both reach the model, and the gap names only the ID. */
  async function refuseDifferingRequiredPart({ id, agreeing, differing }) {
    const accepted = await run(agreeing);

    const refused = await run(differing);

    expectReadiness(accepted.ready, true);

    expectBlockedPacket(refused, {
      reason: "Conflict",
      id,
    });
  },
);

it(
  "send and charge a part once that is both pinned and required",
  /** Requiring what the pins already hold changes neither the payload nor the cost. */
  async function mergeRequiredPin() {
    const plain = await ready();

    const merged = await ready({
      required: [
        {
          id: "objective",
          text: "Check Δ",
        },
      ],
    });

    expectOccurrences(merged.payload, "Check Δ", 1);

    expectPinnedIds(merged.manifest.pins, ["objective"]);

    expectUsed(merged.manifest.used, plain.manifest.used);
  },
);

it(
  "reject a required part listed twice beside its native text before any read",
  /** The native text stands for both entries, so only the required list shows the repeat. */
  async function rejectRepeatedRequiredPart() {
    const valid = await run({
      required: [repositoryRules],
      native: [repositoryRules],
    });

    const invalid = await runRecorded({
      required: [repositoryRules, repositoryRules],
      native: [repositoryRules],
    });

    expectReadiness(valid.ready, true);

    expectBlockedPacket(invalid.result, {
      reason: "InvalidInput",
    });

    expectRetrievalAttempts(invalid.attempts, []);
  },
);

/** A root instruction with quotes and line breaks, which a JSON string escapes. */
const quotedRules = {
  id: "AGENTS.md",
  text: '# Rules\nKeep the "given" order.\n',
};

/** Create a checkout that holds one instruction, and remove it when the test ends. */
function checkoutWith({ id, text }: typeof quotedRules) {
  const checkout = mkdtempSync(join(tmpdir(), "tessera-packet-"));

  /** Remove the checkout with its content. */
  function remove() {
    rmSync(checkout, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(remove);

  writeFileSync(join(checkout, id), text);

  return checkout;
}

/** Restrict a stage that can load exactly this instruction. */
function approving({ id, text }: typeof quotedRules): RestrictedRoute {
  return {
    restriction: {
      stage: "STAGE-check",
      optional: [],
    },
    settingsDigest: digestOf("Synthetic compiled settings."),
    agent: "build",
    tools: ["read"],
    skills: [],
    servers: [],
    instructions: [
      {
        path: id,
        digest: digestOf(text),
      },
    ],
    warming: false,
  };
}

/** The submission supplies the instruction at the root this often. */
function expectRootCopies(observed: ReturnType<typeof suppliedCounts>, expected: number) {
  expect(observed.get("AGENTS.md")).toBe(expected);
}

it(
  "count the required root instruction of a real packet once",
  /** The payload holds the text inside a JSON string, and the count still finds it. */
  async function countPackedInstruction() {
    const checkout = checkoutWith(quotedRules);

    const packet = await ready({
      required: [quotedRules],
    });

    const counts = suppliedCounts(approving(quotedRules), checkout, packet.payload);

    expectRootCopies(counts, 1);
  },
);

/** The rebuilt packet holds the correction and nothing of the version it replaced. */
function expectCorrectedPacket(
  observed: Awaited<ReturnType<typeof run>>,
  expected: {
    /** Require the corrected text in the payload. */
    readonly latest: string;
    /** Forbid the replaced text anywhere in the packet. */
    readonly superseded: string;
    /** Require the same native entries as before. */
    readonly native: readonly object[];
  },
) {
  if (!observed.ready) {
    throw Error(JSON.stringify(observed.gaps));
  }

  expect(observed.payload).toContain(expected.latest);
  expect(JSON.stringify(observed)).not.toContain(expected.superseded);
  expect(observed.manifest).toHaveProperty("native", expected.native);
}

/** The corrected packet charges its own payload and the native instructions. */
function expectChargedCorrection(observed: Awaited<ReturnType<typeof run>>, cost: number) {
  if (!observed.ready) {
    throw Error(JSON.stringify(observed.gaps));
  }

  expect(observed.manifest.used).toBe(measureUtf8(observed.payload) + cost);
}

it(
  "rebuild from the latest correction with the same native instructions",
  /** A second assembly of one plan reads its pins again. */
  async function rebuildAfterCorrection() {
    const objective = {
      text: "Accept a single review",
    };

    /** Read the objective as it stands at the time of assembly. */
    function currentPins() {
      return [
        {
          id: "objective",
          text: objective.text,
        },
      ];
    }

    const plan = {
      ...base,
      pins: currentPins,
      native: [repositoryRules],
    };

    const before = await Effect.runPromise(assemble(plan, access));

    objective.text = "Require two independent reviews";

    const after = await Effect.runPromise(assemble(plan, access));

    expectCorrectedPacket(before, {
      latest: "Accept a single review",
      superseded: "Require two independent reviews",
      native: [nativeReference(repositoryRules)],
    });

    expectCorrectedPacket(after, {
      latest: "Require two independent reviews",
      superseded: "Accept a single review",
      native: [nativeReference(repositoryRules)],
    });

    expectChargedCorrection(after, nativeCost([repositoryRules]));
  },
);

/** The packet has the fields, order and cost that it had before native instructions. */
function expectPlainPacket(observed: Awaited<ReturnType<typeof ready>>) {
  const wire: object = JSON.parse(observed.payload);

  expect(Object.keys(wire)).toEqual(["pins", "reply", "skills", "evidence"]);
  expect(wire).toHaveProperty("pins", [
    {
      id: "objective",
      text: "Check Δ",
    },
  ]);
  expect(Object.keys(observed.manifest)).toEqual([
    "version",
    "scope",
    "model",
    "used",
    "pins",
    "skills",
    "excludedSkills",
    "references",
    "omitted",
  ]);
  expect(observed.manifest.used).toBe(measureUtf8(observed.payload));
}

it(
  "keep the packet of a plan without native instructions unchanged",
  /** An absent key adds no manifest field and no cost. */
  async function preservePlainPacket() {
    const plain = await ready();

    expectPlainPacket(plain);
  },
);

/**
 * Detect retrieval even when a missing protocol already prevents dispatch.
 * @param observed - Authorization and artifact requests in call order.
 * @param expected - The requests permitted before instruction selection.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectRetrievalAttempts(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it(
  "reselect mandatory skills rather than silently dropping a missing protocol",
  /** Recheck mandatory skills and block assembly when the catalog lacks the required protocol. */
  async function requireCurrentProtocolSkill() {
    const attempts: string[] = [];

    const observedAccess: Access = {
      /** Count permission requests even if the request itself is denied. */
      allow(who, need, route) {
        attempts.push("authorization");

        return access.allow(who, need, route);
      },

      /** Record an artifact read even if authorization was skipped. */
      readArtifact(who, ref) {
        attempts.push("artifact");

        return access.readArtifact(who, ref);
      },
    };

    const plan = {
      ...base,
      skills: {
        ...base.skills,
        catalog: new Map(),
      },
    };

    const result = await Effect.runPromise(assemble(plan, observedAccess));

    expectBlockedPacket(result, {
      id: "project:skill/protocol",
      reason: "MissingSkill",
      stage: "check",
    });

    expectRetrievalAttempts(attempts, []);
  },
);

/** Describe a picture that costs exactly the given tokens: 750 pixels make one. */
function picture(name: string, cost: number, required = true) {
  return {
    ownerId: "ACTOR-dev",
    digest: digestOf(name),
    required,
    type: "image/png",
    size: 100,
    width: 750,
    height: cost,
  };
}

/** Describe a PDF, with its readable pages only when they are given. */
function paper(
  name: string,
  {
    required = true,
    size = 100,
    pages,
  }: {
    /** Block the delivery when this input cannot be sent. */
    readonly required?: boolean;
    /** Set the bytes that price a PDF without readable pages. */
    readonly size?: number;
    /** Set the readable pages. */
    readonly pages?: number;
  } = {},
) {
  const entry = {
    ownerId: "ACTOR-dev",
    digest: digestOf(name),
    required,
    type: "application/pdf",
    size,
  };

  if (pages === undefined) {
    return entry;
  }

  return {
    ...entry,
    pages,
  };
}

/** Name one sent input. */
function sentPart({
  digest,
  type,
}: {
  /** Identify the bytes. */
  readonly digest: string;
  /** Name their media type. */
  readonly type: string;
}) {
  return {
    digest,
    type,
  };
}

/** Name one input that is not sent, with its reason. */
function refusal(name: string, reason: string) {
  return {
    digest: digestOf(name),
    reason,
  };
}

/** Select from a manifest on a route with every type and a free budget beside 500 output units. */
function choose({
  entries,
  free = 100_000,
  textBytes = 0,
  types = ["image/png", "image/jpeg", "application/pdf"],
  unavailable = [],
}: {
  /** Supply the manifest before decoding. */
  readonly entries: readonly object[];
  /** Set what the window leaves after the output, before the text. */
  readonly free?: number;
  /** Set the bytes of the text of the prompt. */
  readonly textBytes?: number;
  /** Set the types that the route declares. */
  readonly types?: readonly string[];
  /** Name the content that can no longer be read. */
  readonly unavailable?: readonly string[];
}) {
  const manifest = Result.getOrThrow(S.decodeUnknownResult(Manifest)(entries));

  return selectInputs({
    manifest,
    media: {
      types,
      context: free + 500,
      output: 500,
    },
    textBytes,
    unavailable: new Set(unavailable.map(digestOf)),
  });
}

/** The selection lists exactly these inputs, in this order. */
function expectDelivery(
  observed: ReturnType<typeof selectInputs>,
  expected: {
    /** Require these inputs to be sent. */
    readonly sent?: readonly object[];
    /** Require these optional inputs to be left out. */
    readonly omitted?: readonly object[];
    /** Require these required inputs to block. */
    readonly missing?: readonly object[];
  },
) {
  expect(observed).toStrictEqual({
    sent: [],
    omitted: [],
    missing: [],
    ...expected,
  });
}

const imagesOnly = ["image/png", "image/jpeg"];

describe(
  "selectInputs",
  /** Choose what one submission carries. */
  function describeSelection() {
    it(
      "sends everything that fits in the order of the manifest",
      /** A required input charged first does not move in the list. */
      function sendsInManifestOrder() {
        const entries = [
          paper("report", {
            required: false,
            pages: 2,
          }),
          picture("photo", 600),
          picture("sketch", 100, false),
        ];

        const delivery = choose({
          entries,
        });

        expectDelivery(delivery, {
          sent: entries.map(sentPart),
        });
      },
    );

    it(
      "omits an optional PDF on a route without PDF",
      /** The other inputs are still sent. */
      function omitsUnsupportedOption() {
        const photo = picture("photo", 600);

        const delivery = choose({
          entries: [
            paper("report", {
              required: false,
            }),
            photo,
          ],
          types: imagesOnly,
        });

        expectDelivery(delivery, {
          sent: [sentPart(photo)],
          omitted: [refusal("report", "UnsupportedType")],
        });
      },
    );

    it(
      "reports a required PDF on a route without PDF and sends nothing",
      /** A missing requirement empties the delivery. */
      function blocksUnsupportedRequirement() {
        const delivery = choose({
          entries: [picture("photo", 600), paper("report")],
          types: imagesOnly,
        });

        expectDelivery(delivery, {
          missing: [refusal("report", "UnsupportedType")],
        });
      },
    );

    it(
      "reports content that cannot be read as Unavailable before its type",
      /** The read failure wins over the unsupported type, required or not. */
      function reportsUnavailableFirst() {
        const optional = choose({
          entries: [
            paper("report", {
              required: false,
            }),
          ],
          types: imagesOnly,
          unavailable: ["report"],
        });

        const required = choose({
          entries: [picture("photo", 600), paper("report")],
          types: imagesOnly,
          unavailable: ["report"],
        });

        expectDelivery(optional, {
          omitted: [refusal("report", "Unavailable")],
        });

        expectDelivery(required, {
          missing: [refusal("report", "Unavailable")],
        });
      },
    );

    it(
      "charges a required input before an earlier optional one",
      /** The optional input gets only what the required one leaves. */
      function chargesRequiredFirst() {
        const photo = picture("photo", 600);

        const delivery = choose({
          entries: [picture("sketch", 500, false), photo],
          free: 1000,
        });

        expectDelivery(delivery, {
          sent: [sentPart(photo)],
          omitted: [refusal("sketch", "Budget")],
        });
      },
    );

    it(
      "sends a smaller optional input after one that does not fit",
      /** An omission costs nothing. */
      function sendsLaterSmallerOption() {
        const first = picture("first", 600, false);

        const third = picture("third", 400, false);

        const delivery = choose({
          entries: [first, picture("second", 500, false), third],
          free: 1000,
        });

        expectDelivery(delivery, {
          sent: [sentPart(first), sentPart(third)],
          omitted: [refusal("second", "Budget")],
        });
      },
    );

    it(
      "reports a required input that does not fit and sends nothing",
      /** A later smaller requirement fits and is not reported. */
      function blocksOversizedRequirement() {
        const delivery = choose({
          entries: [picture("large", 1001), picture("small", 100)],
          free: 1000,
        });

        expectDelivery(delivery, {
          missing: [refusal("large", "Budget")],
        });
      },
    );

    it.each([
      {
        input: "an image, rounded up",
        // 1000 x 1000 / 750 is 1333.3.
        entry: {
          ...picture("input", 1000),
          width: 1000,
        },
        cost: 1334,
      },
      {
        input: "a PDF with three pages",
        entry: paper("input", {
          pages: 3,
        }),
        cost: 9000,
      },
      {
        input: "a PDF without pages, by its size rounded up",
        // 96,001 / 32 is 3000.03.
        entry: paper("input", {
          size: 96_001,
        }),
        cost: 3001,
      },
      {
        input: "a small PDF without pages, at its minimum",
        entry: paper("input"),
        cost: 3000,
      },
    ])(
      "fits $input in exactly its cost and not in one unit less",
      /** Ten bytes of text take four units of the budget. */
      function measuresExactCost({ entry, cost }) {
        const exact = choose({
          entries: [entry],
          free: cost + 4,
          textBytes: 10,
        });

        const short = choose({
          entries: [entry],
          free: cost + 3,
          textBytes: 10,
        });

        expectDelivery(exact, {
          sent: [sentPart(entry)],
        });

        expectDelivery(short, {
          missing: [refusal("input", "Budget")],
        });
      },
    );

    it.each([
      {
        input: "fills",
        textBytes: 3000,
      },
      {
        input: "exceeds",
        textBytes: 6000,
      },
    ])(
      "gives every input Budget when the text alone $input the window",
      /** Both optional and required inputs are refused. */
      function refusesAllWithoutRoom({ textBytes }) {
        const optional = choose({
          entries: [
            picture("photo", 1, false),
            paper("report", {
              required: false,
            }),
          ],
          free: 1000,
          textBytes,
        });

        const required = choose({
          entries: [picture("photo", 1), paper("report")],
          free: 1000,
          textBytes,
        });

        expectDelivery(optional, {
          omitted: [refusal("photo", "Budget"), refusal("report", "Budget")],
        });

        expectDelivery(required, {
          missing: [refusal("photo", "Budget"), refusal("report", "Budget")],
        });
      },
    );

    it(
      "keeps the earlier reasons when the text leaves no room",
      /** Budget is judged after availability and type. */
      function keepsReasonOrderWithoutRoom() {
        const delivery = choose({
          entries: [
            picture("photo", 1, false),
            paper("report", {
              required: false,
            }),
          ],
          free: 1000,
          textBytes: 6000,
          types: imagesOnly,
          unavailable: ["photo"],
        });

        expectDelivery(delivery, {
          omitted: [refusal("photo", "Unavailable"), refusal("report", "UnsupportedType")],
        });
      },
    );

    it(
      "names every required input that fails, in manifest order",
      /** Reasons differ and no failure hides another. */
      function namesEveryMissingInput() {
        const delivery = choose({
          entries: [picture("large", 1001), picture("photo", 100), paper("report")],
          free: 1000,
          types: imagesOnly,
        });

        expectDelivery(delivery, {
          missing: [refusal("large", "Budget"), refusal("report", "UnsupportedType")],
        });
      },
    );

    it(
      "lists omissions in manifest order",
      /** The order does not follow the reason or the charging. */
      function ordersOmissions() {
        const delivery = choose({
          entries: [
            picture("large", 1001, false),
            picture("gone", 1, false),
            paper("report", {
              required: false,
            }),
          ],
          free: 1000,
          types: imagesOnly,
          unavailable: ["gone"],
        });

        expectDelivery(delivery, {
          omitted: [
            refusal("large", "Budget"),
            refusal("gone", "Unavailable"),
            refusal("report", "UnsupportedType"),
          ],
        });
      },
    );

    it(
      "still names the optional inputs that fail when a required one is missing",
      /** An optional input that fits beside the fitting requirements is in no list. */
      function reportsOmissionsOfBlockedDelivery() {
        const delivery = choose({
          entries: [
            picture("tight", 500, false),
            picture("fitting", 300, false),
            paper("report", {
              required: false,
            }),
            picture("kept", 600),
            picture("large", 600),
          ],
          free: 1000,
          types: imagesOnly,
        });

        expectDelivery(delivery, {
          omitted: [refusal("tight", "Budget"), refusal("report", "UnsupportedType")],
          missing: [refusal("large", "Budget")],
        });
      },
    );
  },
);
