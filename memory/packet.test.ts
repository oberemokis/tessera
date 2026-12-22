import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import { expect, it } from "vitest";
import { discoverSkills } from "../agents/skills.ts";
import { resolveRun, type Layer } from "../orchestration/settings.ts";
import { assemble, type Plan } from "./packet.ts";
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
