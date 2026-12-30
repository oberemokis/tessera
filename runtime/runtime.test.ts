import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Context, Effect, Layer, Option, Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import {
  classifyLegacy,
  type Association,
  type Binding,
  type SavedOperation,
} from "../core/binding.ts";
import {
  agentContract,
  createRegistry,
  recallBinding,
  resolveBinding,
  savedOperations,
  useExtension,
  type BindingRequest,
  type Executor,
  type Named,
  type Place,
  type Registration,
} from "./adapters.ts";
import { controlledRuntime } from "./controlled-fixture.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { admitPreparation, negotiate, type Stage } from "./negotiation.ts";
import {
  decideRestriction,
  type Control,
  type ControlEvidence,
  type Restriction,
} from "./restrictions.ts";
import {
  AgentRuntime,
  Cancellation,
  Dispatch,
  Observation,
  Reconciliation,
  Sessions,
  RuntimeFailure,
  Target,
  type Offer,
} from "./runtime.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-one",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const stage: Stage = {
  target,
  required: ["tools"],
  optional: ["usage"],
  permitted: ["tools", "usage"],
  hard: {},
};

/** Offer tools, a four-call limit, and a 30-token estimate, defaulting to entry. */
function offer(
  phase:
    /** The default offer describes capabilities at initial stage entry. */
    | "entry"
    /** A resume offer describes capabilities when work resumes. */
    | "resume" = "entry",
): Offer {
  return {
    target,
    phase,
    capabilities: ["tools"],
    hard: {
      calls: 4,
    },
    estimates: {
      tokens: 30,
    },
  };
}

/** Negotiate stage entry using the supplied report as the runtime probe response. */
function check(request: Stage, report: Offer) {
  return Effect.runPromise(
    negotiate(request, "entry").pipe(
      Effect.provideService(AgentRuntime, {
        /** Return the supplied runtime report without inspecting the stage or phase. */
        probe: () => Effect.succeed(report),
      }),
    ),
  );
}

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

/** Name OpenCode's own modules as repository paths without an extension. */
const openCodeModules = new Set(["runtime/opencode", "runtime/operations"]);

/** Match the relative specifier of a static, dynamic or side-effect import, or of a re-export. */
const relativeImport = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

/** Skip installed packages and dot directories, which hold other checkouts. */
function isSkippedEntry(name: string) {
  return name === "node_modules" || name.startsWith(".");
}

/** List the TypeScript files under one directory as absolute paths. */
function sourceFiles(directory: string): string[] {
  const found: string[] = [];

  const entries = readdirSync(directory, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (isSkippedEntry(entry.name)) {
      continue;
    }

    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      found.push(...sourceFiles(path));
    } else if (entry.name.endsWith(".ts")) {
      found.push(path);
    }
  }

  return found;
}

/** Allow adapters, installation, fixtures, workers and tests to use OpenCode directly. */
function mayUseOpenCode(file: string) {
  return (
    file.startsWith("runtime/") ||
    file === "api/install.ts" ||
    /(-fixture|-worker|\.test)\.ts$/.test(file)
  );
}

/** Spell an absolute path as a repository path with forward slashes on every platform. */
function repositoryPath(path: string) {
  return relative(repositoryRoot, path).split(sep).join("/");
}

/** Resolve a specifier from its file into a repository path without an extension. */
function importedPath(file: string, specifier: string) {
  const target = resolve(repositoryRoot, dirname(file), specifier);

  return repositoryPath(target).replace(/\.[jt]s$/, "");
}

/** List the OpenCode modules that one repository file imports. */
function openCodeImports(file: string) {
  const source = readFileSync(join(repositoryRoot, file), "utf8");

  const imports: string[] = [];

  for (const [, specifier = ""] of source.matchAll(relativeImport)) {
    const imported = importedPath(file, specifier);

    if (openCodeModules.has(imported)) {
      imports.push(`${file} imports ${imported}`);
    }
  }

  return imports;
}

/** List every import of OpenCode's modules from a file outside the boundary. */
function boundaryViolations() {
  const violations: string[] = [];

  for (const path of sourceFiles(repositoryRoot)) {
    const file = repositoryPath(path);

    if (!mayUseOpenCode(file)) {
      violations.push(...openCodeImports(file));
    }
  }

  return violations;
}

/** The scan reports exactly these imports. */
function expectImports(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

test(
  "keep OpenCode modules behind the adapter boundary",
  /** Domain, state and host code reach OpenCode only through the adapter contract. */
  function keepImportBoundary() {
    // Installation is a permitted importer, so finding it shows that the scan sees imports.
    expectImports(openCodeImports("api/install.ts"), ["api/install.ts imports runtime/operations"]);

    expectImports(boundaryViolations(), []);

    // The shared policy stays host-neutral, although its directory may use OpenCode.
    expectImports(openCodeImports("runtime/restrictions.ts"), []);

    expectImports(openCodeImports("runtime/negotiation.ts"), []);
  },
);

test(
  "expose missing usage and refuse to turn estimates or reports into enforceable budgets",
  /** Negotiation exposes missing usage and rejects estimates or reports as enforceable token limits. */
  async function rejectUnenforceableTokenLimits() {
    const optional = await check(stage, offer());

    expectNegotiation(optional, {
      ready: true,
      optionalGaps: ["usage"],
      estimates: {
        tokens: 30,
      },
    });

    const limited = {
      ...stage,
      hard: {
        tokens: 100,
      },
    };

    expectNegotiation(await check(limited, offer()), {
      ready: false,
      optionalGaps: ["usage"],
      unsupported: ["tokens"],
    });

    const reporting = {
      ...offer(),
      capabilities: ["tools", "usage"],
    };

    expectNegotiation(await check(limited, reporting), {
      ready: false,
      optionalGaps: [],
      unsupported: ["tokens"],
    });
  },
);

/**
 * Check the stage decision and the limits or gaps relevant to the request.
 * @param observed - Decision returned by the runtime probe.
 * @param expected - Required fields of the negotiated decision.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectNegotiation(observed: Awaited<ReturnType<typeof check>>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Advertise cancellation confirmation and metering on initial entry. */
function entryOffer(): Offer {
  return {
    ...offer("entry"),
    capabilities: ["confirmCancellation", "usage"],
  };
}

/** Advertise only session loading with no hard limits after restart. */
function resumeOffer(): Offer {
  return {
    ...offer("resume"),
    capabilities: ["loadSession"],
    hard: {},
  };
}

test(
  "reprobe on resume and separate session loading from confirmed termination",
  /** Resume negotiation probes again and distinguishes session loading from confirmed cancellation. */
  async function reassessCapabilitiesOnResume() {
    const request = {
      ...stage,
      required: ["confirmCancellation"],
      permitted: ["confirmCancellation", "loadSession", "usage"],
      hard: {
        calls: 2,
      },
    };

    /** Negotiate entry and then resume for the same stage, returning both decisions. */
    const run = Effect.gen(function* () {
      const entry = yield* negotiate(request, "entry");

      const resume = yield* negotiate(request, "resume");

      return {
        entry,
        resume,
      };
    });

    const result = await Effect.runPromise(
      run.pipe(
        Effect.provideService(AgentRuntime, {
          /** Offer cancellation confirmation and usage at entry, then only session loading on resume. */
          probe: (_, phase) => Effect.succeed(phase === "entry" ? entryOffer() : resumeOffer()),
        }),
      ),
    );

    expectNegotiation(result.entry, {
      ready: true,
      hard: {
        calls: 2,
      },
      optionalGaps: [],
    });

    expectNegotiation(result.resume, {
      ready: false,
      missing: ["confirmCancellation"],
      optionalGaps: ["usage"],
      unsupported: ["calls"],
    });
  },
);

test(
  "never grant a capability from runtime support alone",
  /** Runtime support alone cannot enable capabilities outside the stage's permission list. */
  async function requireCapabilityPermission() {
    const report = {
      ...offer(),
      capabilities: ["tools", "usage", "write"],
    };

    const restricted = await check(
      {
        ...stage,
        permitted: ["tools"],
      },
      report,
    );

    expectNegotiation(restricted, {
      ready: true,
      enabled: ["tools"],
      optionalGaps: ["usage"],
    });

    expectNegotiation(
      await check(
        {
          ...stage,
          permitted: [],
        },
        report,
      ),
      {
        ready: false,
        denied: ["tools"],
      },
    );
  },
);

test(
  "reject reports for another checkout, attempt or phase and malformed ceilings",
  /** Negotiation rejects mismatched reports, unexpected fields, and invalid runtime or stage limits. */
  async function rejectInvalidReportsAndLimits() {
    for (const report of [
      {
        ...offer(),
        target: {
          ...target,
          workspace: "right",
        },
      },
      {
        ...offer(),
        target: {
          ...target,
          snapshot: "different",
        },
      },
      {
        ...offer(),
        target: S.decodeUnknownSync(Target)({
          ...target,
          attemptId: "ATTEMPT-new",
        }),
      },
      offer("resume"),
      {
        ...offer(),
        hard: {
          calls: NaN,
        },
      },
      {
        ...offer(),
        sdk: "wire",
      },
    ]) {
      await expectNegotiationFailure(check(stage, report), {
        reason: "InvalidReport",
      });
    }

    await expectNegotiationFailure(
      check(
        {
          ...stage,
          hard: {
            tokens: -1,
          },
        },
        offer(),
      ),
      {
        reason: "InvalidStage",
      },
    );
  },
);

/**
 * Require the failed negotiation to identify the invalid input.
 * @param observed - Pending stage negotiation.
 * @param expected - Failure fields for the invalid report or stage.
 * @returns Completion after matching the rejection.
 */
async function expectNegotiationFailure(observed: ReturnType<typeof check>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

test(
  "retain the tighter runtime ceiling and a zero cost constraint",
  /** Negotiation preserves the tighter runtime call limit and the stage's zero-cost ceiling. */
  async function retainTighterLimits() {
    const report = {
      ...offer(),
      hard: {
        calls: 2,
        cost: 10,
      },
      estimates: {
        cost: 0.2,
      },
    };

    const result = await check(
      {
        ...stage,
        hard: {
          calls: 20,
          cost: 0,
        },
      },
      report,
    );

    expectNegotiation(result, {
      ready: true,
      hard: {
        calls: 2,
        cost: 0,
      },
      estimates: {
        cost: 0.2,
      },
    });
  },
);

test(
  "propagate a failed probe without inferring support from the last session",
  /** A failed resume probe propagates unavailability instead of reusing prior session capabilities. */
  async function propagateResumeProbeFailure() {
    const result = await Effect.runPromise(
      Effect.result(
        negotiate(stage, "resume").pipe(
          Effect.provideService(AgentRuntime, {
            /** Fail the runtime probe by reporting that the runtime is unavailable. */
            probe: () =>
              Effect.fail(
                new RuntimeFailure({
                  reason: "Unavailable",
                }),
              ),
          }),
        ),
      ),
    );

    /** Return the runtime refusal, or false if the request unexpectedly succeeded. */
    function runtimeFailureReason() {
      return Result.isFailure(result) && result.failure.reason;
    }

    expectRuntimeUnavailable(runtimeFailureReason(), "Unavailable");
  },
);

/** Resume negotiation preserves runtime unavailability as the failure reason. */
function expectRuntimeUnavailable(observed: unknown, expected: string) {
  expect(observed).toBe(expected);
}

test.each<{
  /** Name the probe result in the case title. */
  readonly probe: string;
  /** Replace fields of the stage that requires tools. */
  readonly request?: Partial<Stage>;
  /** Replace fields of the default report. */
  readonly report: Partial<Offer>;
  /** Require these fields of the decision. */
  readonly expected: object;
}>([
  {
    probe: "leaves a requirement to a live session",
    report: {
      capabilities: [],
      unverified: ["tools"],
    },
    expected: {
      ready: false,
      missing: ["tools"],
      unverified: ["tools"],
    },
  },
  {
    probe: "lists a requirement as offered and unverified",
    report: {
      unverified: ["tools"],
    },
    expected: {
      ready: false,
      missing: ["tools"],
      unverified: ["tools"],
    },
  },
  {
    probe: "lacks a requirement altogether",
    report: {
      capabilities: [],
    },
    expected: {
      ready: false,
      missing: ["tools"],
      unverified: [],
    },
  },
  {
    probe: "can prove only some missing requirements",
    request: {
      required: ["tools", "usage", "write"],
      permitted: ["tools", "usage", "write"],
    },
    report: {
      capabilities: [],
      unverified: ["write", "tools"],
    },
    expected: {
      ready: false,
      missing: ["tools", "usage", "write"],
      unverified: ["tools", "write"],
    },
  },
  {
    probe: "lists an optional capability as offered and unverified",
    report: {
      capabilities: ["tools", "usage"],
      unverified: ["usage"],
    },
    expected: {
      ready: true,
      enabled: ["tools"],
      optionalGaps: ["usage"],
    },
  },
])(
  "count no unverified name as support when the runtime $probe",
  /** A name that only a live session can prove is never enabled, and a refusal says which. */
  async function separateUnverifiedNames({ request, report, expected }) {
    const outcome = await check(
      {
        ...stage,
        ...request,
      },
      {
        ...offer(),
        ...report,
      },
    );

    expectNegotiation(outcome, expected);
  },
);

test.each<{
  /** Name the condition in the case title. */
  readonly condition: string;
  /** Replace fields of the stage that requires tools. */
  readonly request?: Partial<Stage>;
  /** Replace fields of the report that leaves tools to a live session. */
  readonly report?: Partial<Offer>;
  /** Supply the adapter's preparation, isolated unless the case changes it. */
  readonly preparation?: "isolated" | "unsafe";
  /** Supply the current grants, which allow preparation unless the case changes them. */
  readonly grants?: readonly string[];
  /** Require this admission decision. */
  readonly admitted: boolean;
}>([
  {
    condition: "the offer is already ready",
    report: {
      capabilities: ["tools"],
      unverified: [],
    },
    preparation: "unsafe",
    grants: [],
    admitted: true,
  },
  {
    condition: "a session can prove every missing requirement",
    admitted: true,
  },
  {
    condition: "policy does not permit preparing a session",
    grants: ["tools"],
    admitted: false,
  },
  {
    condition: "preparation is not isolated",
    preparation: "unsafe",
    admitted: false,
  },
  {
    condition: "policy denies a requirement",
    request: {
      permitted: [],
    },
    admitted: false,
  },
  {
    condition: "a limit cannot be enforced",
    request: {
      hard: {
        tokens: 100,
      },
    },
    admitted: false,
  },
  {
    condition: "no session can prove one requirement",
    request: {
      required: ["tools", "write"],
      permitted: ["tools", "write"],
    },
    admitted: false,
  },
])(
  "decide session preparation when $condition",
  /** A refusal admits a session only when preparing it is safe, permitted and sufficient. */
  async function decidePreparation({
    request,
    report,
    preparation = "isolated",
    grants = ["prepareSession"],
    admitted,
  }) {
    const outcome = await check(
      {
        ...stage,
        ...request,
      },
      {
        ...offer(),
        capabilities: [],
        unverified: ["tools"],
        ...report,
      },
    );

    const decision = admitPreparation(
      outcome,
      {
        preparation,
      },
      grants,
    );

    expectAdmission(decision, admitted);
  },
);

/** The stage is admitted to session preparation only as the case requires. */
function expectAdmission(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

const restriction: Restriction = {
  stage: "STAGE-build",
  optional: ["compaction"],
};

const restrictedStage: Stage = {
  ...stage,
  restriction,
};

/** Offer the runtime of an adapter that was built for the restriction of the stage. */
function restrictedOffer(): Offer {
  return {
    ...offer(),
    restriction,
  };
}

const controlNames: readonly Control[] = [
  "agent",
  "model",
  "tools",
  "children",
  "shell",
  "plugins",
  "mcp",
  "skills",
  "instructions",
  "hooks",
  "grants",
  "warming",
  "compaction",
];

const rules: Record<ControlEvidence["verdict"], ControlEvidence["rule"]> = {
  allow: "Matched",
  deny: "Differs",
  unknown: "Unprovable",
};

/** Report every control as allowed, except one, which gets the given verdict. */
function observationsWith(control: Control, verdict: ControlEvidence["verdict"]) {
  /** Report one control as the running service sees it. */
  function observe(name: Control): ControlEvidence {
    const observed = name === control ? verdict : "allow";

    return {
      control: name,
      verdict: observed,
      source: "service",
      rule: rules[observed],
    };
  }

  return controlNames.map(observe);
}

/** Describe how a negotiated outcome carries the shared decision. */
function carried(decision: ReturnType<typeof decideRestriction>) {
  if (!decision.admitted) {
    return {
      ready: false,
      blockers: decision.blockers,
    };
  }

  const { digest, gaps, isolated } = decision;

  return {
    ready: true,
    restriction: {
      digest,
      gaps,
      isolated,
      gate: "activation",
    },
  };
}

/** Describe the fields that entry negotiation returns for every outcome of this stage. */
function presentFields() {
  return {
    target,
    phase: "entry",
    optionalGaps: ["usage"],
    estimates: {
      tokens: 30,
    },
  };
}

/** Describe the present result of a ready entry. */
function presentReadyResult() {
  return {
    ...presentFields(),
    ready: true,
    enabled: ["tools"],
    hard: {
      calls: 4,
    },
  };
}

/** Describe the present result of a refused entry that lacks no capability or limit. */
function presentRefusedResult() {
  return {
    ...presentFields(),
    ready: false,
    missing: [],
    unverified: [],
    denied: [],
    unsupported: [],
  };
}

/** The outcome has exactly these fields. */
function expectOutcome(observed: Awaited<ReturnType<typeof check>>, expected: object) {
  expect(observed).toStrictEqual(expected);
}

/** The shared decision admits the evidence only as the case requires. */
function expectSharedAdmission(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

test.each<{
  /** Supply the verdict of the MCP control. */
  readonly verdict: ControlEvidence["verdict"];
  /** Require this decision. */
  readonly admitted: boolean;
}>([
  {
    verdict: "allow",
    admitted: true,
  },
  {
    verdict: "deny",
    admitted: false,
  },
  {
    verdict: "unknown",
    admitted: false,
  },
])(
  "carry the shared activation decision into negotiation on $verdict",
  /** Negotiation adds the findings to its present fields and nothing else. */
  async function carrySharedDecision({ verdict, admitted }) {
    const observations = observationsWith("mcp", verdict);

    const decision = decideRestriction(restriction, observations, "activation");

    const outcome = await check(restrictedStage, {
      ...restrictedOffer(),
      observations,
    });

    const present = decision.admitted ? presentReadyResult() : presentRefusedResult();

    expectSharedAdmission(decision.admitted, admitted);

    expectOutcome(outcome, {
      ...present,
      ...carried(decision),
    });
  },
);

test(
  "judge only startup controls during negotiation",
  /** A denied tools control waits for submission and does not refuse the offer. */
  async function askActivationGate() {
    const observations = observationsWith("tools", "deny");

    const outcome = await check(restrictedStage, {
      ...restrictedOffer(),
      observations,
    });

    const decision = decideRestriction(restriction, observations, "activation");

    expectOutcome(outcome, {
      ...presentReadyResult(),
      ...carried(decision),
    });

    expectSharedAdmission(decision.admitted, true);
  },
);

test(
  "treat an offer without observations as no evidence",
  /** A restricted stage is refused until the offer observes its startup controls. */
  async function requireObservations() {
    const silent = await check(restrictedStage, restrictedOffer());

    const observed = await check(restrictedStage, {
      ...restrictedOffer(),
      observations: observationsWith("mcp", "allow"),
    });

    const decision = decideRestriction(restriction, [], "activation");

    expectOutcome(silent, {
      ...presentRefusedResult(),
      ...carried(decision),
    });

    expectSharedAdmission(decision.admitted, false);

    expectNegotiation(observed, {
      ready: true,
    });
  },
);

test(
  "leave a stage without a restriction unchanged whatever the offer observes",
  /** Observations add no key and no refusal to an unrestricted stage. */
  async function ignoreUnrequestedObservations() {
    const plain = await check(stage, offer());

    const observed = await check(stage, {
      ...offer(),
      observations: observationsWith("mcp", "deny"),
    });

    expectOutcome(plain, presentReadyResult());

    expectOutcome(observed, presentReadyResult());
  },
);

test(
  "prepare no session for a stage that a restriction blocks",
  /** A blocker refuses preparation although everything else only lacks proof. */
  async function refuseBlockedPreparation() {
    const report = {
      ...restrictedOffer(),
      capabilities: [],
      unverified: ["tools"],
      observations: observationsWith("mcp", "deny"),
    };

    const unrestricted = await check(stage, report);

    const blocked = await check(restrictedStage, report);

    const allowed = await check(restrictedStage, {
      ...report,
      observations: observationsWith("mcp", "allow"),
    });

    const support = {
      preparation: "isolated",
    } as const;

    const grants = ["prepareSession"];

    expectAdmission(admitPreparation(unrestricted, support, grants), true);

    expectAdmission(admitPreparation(blocked, support, grants), false);

    expectAdmission(admitPreparation(allowed, support, grants), true);
  },
);

/** One adapter that does not prove it was built for the restriction of the stage. */
type ForeignAdapter = {
  /** Name the adapter in the case title. */
  readonly condition: string;
  /** Supply the restriction that its offer reports, or no key when it reports none. */
  readonly reported: Pick<Offer, "restriction">;
  /** Require this difference in the refused offer. */
  readonly difference: object;
};

const foreignAdapters: readonly ForeignAdapter[] = [
  {
    condition: "was built for another restriction",
    reported: {
      restriction: {
        stage: "STAGE-build",
        optional: ["compaction", "hooks"],
      },
    },
    difference: {
      field: "optional",
      control: "hooks",
      only: "adapter",
    },
  },
  {
    condition: "reports no restriction",
    reported: {},
    difference: {
      field: "absent",
    },
  },
];

test.each(foreignAdapters)(
  "refuse an adapter that $condition",
  /** Every observation passes, so only the restriction of the adapter refuses the offer. */
  async function refuseForeignAdapter({ reported, difference }) {
    const observations = observationsWith("mcp", "allow");

    const refused = await check(restrictedStage, {
      ...offer(),
      ...reported,
      observations,
    });

    const admitted = await check(restrictedStage, {
      ...restrictedOffer(),
      observations,
    });

    expectOutcome(refused, {
      ...presentRefusedResult(),
      blockers: [],
      differences: [difference],
    });

    expectNegotiation(admitted, {
      ready: true,
    });
  },
);

test.each(foreignAdapters)(
  "prepare no session for an adapter that $condition",
  /** A live session cannot change what an adapter was built for, unlike a missing proof. */
  async function refuseForeignPreparation({ reported }) {
    const report = {
      ...offer(),
      capabilities: [],
      unverified: ["tools"],
      observations: observationsWith("mcp", "allow"),
    };

    const refused = await check(restrictedStage, {
      ...report,
      ...reported,
    });

    const matching = await check(restrictedStage, {
      ...report,
      restriction,
    });

    const support = {
      preparation: "isolated",
    } as const;

    const grants = ["prepareSession"];

    expectAdmission(admitPreparation(refused, support, grants), false);

    expectAdmission(admitPreparation(matching, support, grants), true);
  },
);

test(
  "name the gate of an admitted restriction",
  /** The result says that only the activation gate judged the restriction. */
  async function nameAdmittedGate() {
    const observations = observationsWith("mcp", "allow");

    const outcome = await check(restrictedStage, {
      ...restrictedOffer(),
      observations,
    });

    const decision = decideRestriction(restriction, observations, "activation");

    expectSharedAdmission(decision.admitted, true);

    expectOutcome(outcome, {
      ...presentReadyResult(),
      ...carried(decision),
    });
  },
);

test(
  "leave an unrestricted stage unchanged whatever restriction the offer reports",
  /** A reported restriction adds no key to a ready offer or to a refused one. */
  async function ignoreUnrequestedRestriction() {
    const report: Offer = {
      ...offer(),
      restriction: {
        stage: "STAGE-review",
        optional: ["shell"],
      },
    };

    const ready = await check(stage, report);

    const refused = await check(
      {
        ...stage,
        hard: {
          tokens: 100,
        },
      },
      report,
    );

    expectOutcome(ready, presentReadyResult());

    expectOutcome(refused, {
      ...presentRefusedResult(),
      unsupported: ["tokens"],
    });
  },
);

/** Supply a typed feature outside the shared contract. */
const Meter = Context.Service<{
  /** Name the unit the meter counts. */
  readonly unit: string;
}>("test/Meter");

const meter = {
  capability: "test/meter",
  service: Meter,
} as const;

const meterService = {
  unit: "tokens",
};

test.each([
  {
    negotiation: "enabled",
    enabled: ["test/meter"],
    expected: Option.some(meterService),
  },
  {
    negotiation: "left out",
    enabled: ["tools"],
    expected: Option.none(),
  },
])(
  "resolve a supplied extension that negotiation $negotiation",
  /** A service that is present stays unavailable until its capability is enabled. */
  async function gateSuppliedExtension({ enabled, expected }) {
    const found = await Effect.runPromise(
      useExtension(meter, enabled).pipe(Effect.provideService(Meter, meterService)),
    );

    expectExtension(found, expected);
  },
);

/** The lookup returns exactly the permitted service. */
function expectExtension(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "report an enabled extension whose service is missing",
  /** An adapter cannot offer a feature it does not supply. */
  async function rejectMissingExtension() {
    const lookup = Effect.runPromise(useExtension(meter, [meter.capability]));

    await expectExtensionRejection(lookup, {
      reason: "InvalidReport",
    });
  },
);

/** The lookup fails with the typed reason. */
async function expectExtensionRejection(observed: Promise<unknown>, expected: object) {
  await expect(observed).rejects.toMatchObject(expected);
}

// Two incompatible external session representations stay behind the same Effect keys.

/** Observation sees accepted work in flight. */
function runningWork() {
  return {
    state: "running",
  } as const;
}

/** No remote status can be inferred for an unaccepted operation. */
function unknownWork() {
  return {
    state: "unknown",
  } as const;
}

/** Reconciliation supplies the report for previously accepted work. */
function completedWork() {
  return {
    state: "completed",
    reference: "report:1",
  } as const;
}

/** Build runtime test services that store sessions by operation and expose external identifiers. */
function adapter<A>(create: () => A, externalId: (value: A) => string) {
  const sessions = new Map<string, A>();

  const accepted = new Set<string>();

  return Layer.mergeAll(
    Layer.succeed(AgentRuntime, {
      /** Return the default entry offer regardless of the requested phase. */
      probe: () => Effect.succeed(offer()),
    }),
    Layer.succeed(Sessions, {
      /** Create a session for the operation and return its external identifier. */
      create: (scope) =>
        Effect.sync(
          /** Store the new session under the operation identifier and return its external identifier. */
          function storeOperationSession() {
            const session = create();

            sessions.set(scope.operationId, session);

            return externalId(session);
          },
        ),

      /** Return the operation's external session identifier or nothing if no session exists. */
      locate: (scope) =>
        Effect.sync(
          /** Convert the stored session to its external identifier only when present. */
          function findSessionIdentifier() {
            const session = sessions.get(scope.operationId);

            return session === undefined ? undefined : externalId(session);
          },
        ),
    }),
    Layer.succeed(Dispatch, {
      /** Accept only check requests with a hard limit of four calls. */
      submit: (request) =>
        Effect.sync(
          /** Record the operation identifier for a check payload with a four-call limit. */
          function recordAcceptedOperation() {
            /** The request specifies a check payload and a hard limit of four calls. */
            function isFourCallCheckRequest() {
              return request.payload === "check" && request.hard.calls === 4;
            }

            if (isFourCallCheckRequest()) {
              accepted.add(request.target.operationId);
            }
          },
        ),
    }),
    Layer.succeed(Observation, {
      /** Report accepted operations as running and all others as unknown. */
      observe: (work) =>
        Effect.succeed(accepted.has(work.target.operationId) ? runningWork() : unknownWork()),
    }),
    Layer.succeed(Cancellation, {
      /** Acknowledge the cancellation request without confirming that work has stopped. */
      cancel: () => Effect.succeed("requested"),
    }),
    Layer.succeed(Reconciliation, {
      /** Report completion referencing report 1 for accepted operations and unknown status otherwise. */
      reconcile: (work) =>
        Effect.succeed(accepted.has(work.target.operationId) ? completedWork() : unknownWork()),
    }),
  );
}

/** Reconcile dispatched work only after confirming readiness, session identity, and running status. */
const procedure = Effect.gen(function* () {
  const route = yield* negotiate(stage, "entry");
  if (!route.ready) {
    return "blocked";
  }

  const sessions = yield* Sessions;

  const session = yield* sessions.create(target);

  const work = {
    target,
    session,
  };

  const dispatch = yield* Dispatch;

  yield* dispatch.submit({
    ...work,
    payload: "check",
    hard: route.hard,
    enabled: route.enabled,
  });

  const located = yield* sessions.locate(target);
  if (located !== session) {
    return "missing";
  }

  const observer = yield* Observation;

  const progress = yield* observer.observe(work);
  if (progress.state !== "running") {
    return "unexpected";
  }

  const resolver = yield* Reconciliation;

  return yield* resolver.reconcile(work);
});

test(
  "replace the adapter without changing the specification or acceptance predicate",
  /** Numeric and object sessions follow the same procedure and acceptance rules. */
  async function swapSessionAdapters() {
    /** Use the number 42 as the adapter's session. */
    function createNumericSession() {
      return 42;
    }

    /** Convert the numeric session identifier to its external text representation. */
    function formatNumericSessionId(id: number) {
      return String(id);
    }

    /** Create a session object with a fixed remote handle. */
    function createObjectSession() {
      return {
        handle: "remote",
      };
    }

    /** Return the session's handle as its external identifier. */
    function extractSessionIdentifier(session: ReturnType<typeof createObjectSession>) {
      return session.handle;
    }

    const numeric = adapter(createNumericSession, formatNumericSessionId);

    const object = adapter(createObjectSession, extractSessionIdentifier);

    for (const services of [numeric, object]) {
      const result = await Effect.runPromise(procedure.pipe(Effect.provide(services)));

      expectSameCompletionReport(result, {
        state: "completed",
        reference: "report:1",
      });
    }
  },
);

/** Both adapters complete the operation with the same reference to report 1. */
function expectSameCompletionReport(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Describe one trusted agent adapter whose non-secret identity is its service endpoint. */
function registration(
  adapter: string,
  capabilities: readonly string[] = ["tools", "resume"],
  endpoint = `https://${adapter}.example`,
): Registration<string> {
  return {
    adapter,
    contract: agentContract,
    support: {
      capabilities,
      unverified: [],
      preparation: "isolated",
    },
    /** Return the endpoint that distinguishes this adapter's settings. */
    identity: () => [endpoint],
    implementation: `${adapter}-service`,
  };
}

const legacy = registration("opencode");

const alpha = registration("alpha");

const beta = registration("beta", ["tools", "resume", "usage"]);

const stageAlpha: Named = {
  adapter: "alpha",
  from: ["stages.implement.adapter"],
};

const stageBeta: Named = {
  adapter: "beta",
  from: ["stages.implement.adapter"],
};

const defaultAlpha: Named = {
  adapter: "alpha",
  from: ["values.runtime.adapter"],
};

const defaultBeta: Named = {
  adapter: "beta",
  from: ["values.runtime.adapter"],
};

/** Build a registry from adapters that must not collide. */
function registryOf(...entries: readonly Registration<string>[]) {
  return Result.getOrThrow(createRegistry(entries));
}

/** Request an agent executor for the implement stage with the case's selection inputs. */
function selection(inputs: Partial<BindingRequest> = {}): BindingRequest {
  return {
    stage: "implement",
    contract: agentContract,
    required: ["tools"],
    optional: [],
    ...inputs,
  };
}

/** Return the typed refusal, or nothing if selection unexpectedly succeeded. */
function refusal<A, E>(result: Result.Result<A, E>) {
  return Result.isFailure(result) ? result.failure : undefined;
}

test(
  "bind the same adapter whatever the registration order",
  /** Reversing registration leaves every recorded binding field unchanged. */
  function ignoreRegistrationOrder() {
    const request = selection({
      fallback: defaultBeta,
    });

    const forward = resolveBinding(registryOf(alpha, beta, legacy), request);

    const reversed = resolveBinding(registryOf(legacy, beta, alpha), request);

    expectSameBinding(Result.getOrThrow(reversed), Result.getOrThrow(forward), "beta");
  },
);

/** Both registration orders record one identical binding for the configured adapter. */
function expectSameBinding(observed: Binding, expected: Binding, adapterId: string) {
  expect(observed).toEqual(expected);
  expect(observed.adapter).toBe(adapterId);
}

test.each<{
  /** Name the expected winner in the case title. */
  readonly winner: string;
  /** Supply the adapter choices the request carries. */
  readonly inputs: Partial<BindingRequest>;
  /** Require this adapter and recorded origin. */
  readonly expected: object;
}>([
  {
    winner: "the stage adapter",
    inputs: {
      explicit: stageBeta,
      fallback: defaultAlpha,
      legacy: "opencode",
    },
    expected: {
      adapter: "beta",
      origin: {
        _tag: "stage",
        from: ["stages.implement.adapter"],
      },
    },
  },
  {
    winner: "the configured default",
    inputs: {
      fallback: defaultAlpha,
      legacy: "opencode",
    },
    expected: {
      adapter: "alpha",
      origin: {
        _tag: "default",
        from: ["values.runtime.adapter"],
      },
    },
  },
  {
    winner: "legacy OpenCode",
    inputs: {
      legacy: "opencode",
    },
    expected: {
      adapter: "opencode",
      origin: {
        _tag: "legacy",
      },
    },
  },
])(
  "select $winner and record why it won",
  /** The stage choice outranks the default, which outranks the permitted legacy adapter. */
  function applySelectionPrecedence({ inputs, expected }) {
    const registry = registryOf(legacy, alpha, beta);

    const binding = Result.getOrThrow(resolveBinding(registry, selection(inputs)));

    expectSelection(binding, expected);
  },
);

/** The binding names the winning adapter and the source of that choice. */
function expectSelection(observed: object, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "choose no adapter when legacy use is not allowed and nothing names one",
  /** A registered OpenCode adapter is not an implicit choice for requests that forbid legacy. */
  function refuseImplicitAdapter() {
    const result = resolveBinding(registryOf(legacy, alpha), selection());

    expectBindingRefusal(refusal(result), {
      _tag: "BindingFailure",
    });
  },
);

/** Selection or recall fails with the typed binding failure described by the case. */
function expectBindingRefusal(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "reject a second registration of one adapter under the same contract",
  /** Identity is the contract and adapter pair, so another contract may reuse the adapter name. */
  function rejectDuplicateIdentity() {
    const duplicate = createRegistry([
      alpha,
      registration("alpha", ["tools"], "https://other.example"),
    ]);

    const otherContract = createRegistry([
      alpha,
      {
        ...alpha,
        contract: {
          id: "content-digest",
          version: "1",
        },
      },
    ]);

    expectBindingRefusal(refusal(duplicate), {
      _tag: "BindingFailure",
      reason: "Duplicate",
      adapter: "alpha",
    });

    expectSeparateContracts(Result.isSuccess(otherContract), true);
  },
);

/** One adapter name can serve two different contracts. */
function expectSeparateContracts(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

test.each<{
  /** Name the invalid choice in the case title. */
  readonly choice: string;
  /** Supply the request fields that make the choice invalid. */
  readonly inputs: Partial<BindingRequest>;
  /** Require this typed refusal reason. */
  readonly reason: string;
  /** Require the refusal to name this adapter. */
  readonly adapter: string;
}>([
  {
    choice: "an unknown explicit adapter",
    inputs: {
      explicit: {
        adapter: "missing",
        from: stageAlpha.from,
      },
      fallback: defaultBeta,
      legacy: "opencode",
    },
    reason: "Unknown",
    adapter: "missing",
  },
  {
    choice: "a different contract version",
    inputs: {
      contract: {
        id: "agent-execution",
        version: "2",
      },
      explicit: stageAlpha,
      fallback: defaultBeta,
    },
    reason: "Incompatible",
    adapter: "alpha",
  },
  {
    choice: "a missing required capability",
    inputs: {
      explicit: stageAlpha,
      fallback: defaultBeta,
      required: ["tools", "usage"],
    },
    reason: "Unsupported",
    adapter: "alpha",
  },
])(
  "refuse $choice without substituting the default",
  /** An invalid stage choice fails even when another registered adapter could serve the stage. */
  function refuseInvalidChoice({ inputs, reason, adapter }) {
    const registry = registryOf(legacy, alpha, beta);

    const result = resolveBinding(registry, selection(inputs));

    expectBindingRefusal(refusal(result), {
      _tag: "BindingFailure",
      reason,
      adapter,
    });
  },
);

test(
  "record an absent optional capability as a gap",
  /** A missing optional capability stays visible in the binding and does not block selection. */
  function recordOptionalGap() {
    const request = selection({
      explicit: stageAlpha,
      optional: ["resume", "usage"],
    });

    const binding = Result.getOrThrow(resolveBinding(registryOf(alpha), request));

    expectRecordedBinding(binding, {
      stage: "implement",
      contract: agentContract,
      adapter: "alpha",
      origin: {
        _tag: "stage",
        from: ["stages.implement.adapter"],
      },
      required: ["tools"],
      optional: ["resume", "usage"],
      gaps: ["usage"],
    });
  },
);

/** The binding stores its requirements, gaps and a settings fingerprint. */
function expectRecordedBinding(observed: unknown, expected: object) {
  expect(observed).toEqual({
    ...expected,
    settings: expect.any(String),
  });
}

test(
  "keep the saved adapter when the default changes or disappears",
  /** Recall follows the recorded binding while a new selection adopts the edited default. */
  function recallAcrossDefaultEdits() {
    const registry = registryOf(alpha, beta);

    const inherited = Result.getOrThrow(
      resolveBinding(
        registry,
        selection({
          fallback: defaultAlpha,
        }),
      ),
    );

    const chosen = Result.getOrThrow(
      resolveBinding(
        registry,
        selection({
          explicit: stageAlpha,
          fallback: defaultBeta,
        }),
      ),
    );

    const edited = Result.getOrThrow(
      resolveBinding(
        registry,
        selection({
          fallback: defaultBeta,
        }),
      ),
    );

    const afterReorder = Result.getOrThrow(recallBinding(registryOf(beta, alpha), inherited));

    const afterRemoval = Result.getOrThrow(recallBinding(registryOf(alpha), chosen));

    expectSavedAdapter(
      [afterReorder.implementation, afterRemoval.implementation, edited.adapter],
      ["alpha-service", "alpha-service", "beta"],
    );
  },
);

/** Saved bindings keep alpha, and only the new selection moves to beta. */
function expectSavedAdapter(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

test.each([
  {
    change: "a removed adapter",
    registered: [beta, legacy],
    reason: "Unknown",
  },
  {
    change: "a different settings fingerprint",
    registered: [registration("alpha", ["tools", "resume"], "https://moved.example"), beta],
    reason: "Changed",
  },
])(
  "refuse to recall a binding after $change",
  /** Recall blocks instead of substituting another adapter or accepting a new service target. */
  function refuseChangedRecall({ registered, reason }) {
    const saved = Result.getOrThrow(
      resolveBinding(
        registryOf(alpha, beta),
        selection({
          fallback: defaultAlpha,
        }),
      ),
    );

    const result = recallBinding(registryOf(...registered), saved);

    expectBindingRefusal(refusal(result), {
      _tag: "BindingFailure",
      reason,
      adapter: "alpha",
    });
  },
);

/** Assign the work that a placed binding covers. */
const assignedPlace: Place = {
  directory: "/projects/assigned",
  workspace: "assigned-workspace",
};

/** Bind the default alpha adapter, whose identity omits the place, at the assigned place. */
function placedBinding() {
  const request = selection({
    fallback: defaultAlpha,
  });

  return Result.getOrThrow(resolveBinding(registryOf(alpha), request, assignedPlace));
}

test(
  "recall a placed binding at its original place",
  /** The unchanged directory and workspace select the saved adapter again. */
  function recallAtOriginalPlace() {
    const saved = placedBinding();

    const recalled = Result.getOrThrow(recallBinding(registryOf(alpha), saved, assignedPlace));

    expectSavedAdapter([recalled.implementation], ["alpha-service"]);
  },
);

test.each<{
  /** Name the difference from the assigned place in the case title. */
  readonly change: string;
  /** Supply the place at recall, or nothing when the host names none. */
  readonly place: Place | undefined;
}>([
  {
    change: "another directory",
    place: {
      ...assignedPlace,
      directory: "/projects/other",
    },
  },
  {
    change: "another workspace",
    place: {
      ...assignedPlace,
      workspace: "other-workspace",
    },
  },
  {
    change: "no place",
    place: undefined,
  },
])(
  "refuse to recall a placed binding with $change",
  /** The binding covers the place even when the adapter's identity does not list it. */
  function refuseMovedRecall({ place }) {
    const saved = placedBinding();

    const result = recallBinding(registryOf(alpha), saved, place);

    expectBindingRefusal(refusal(result), {
      _tag: "BindingFailure",
      reason: "Changed",
      adapter: "alpha",
    });
  },
);

/** Describe the stored operation, defaulting to the one the cursor expects. */
function savedOperation(differences: Partial<SavedOperation> = {}): SavedOperation {
  return {
    operationId: "OP-one",
    session: "session-one",
    submitted: true,
    ...differences,
  };
}

test.each<{
  /** Describe the stored evidence in the case title. */
  readonly evidence: string;
  /** Supply the session the cursor holds, or null if it saved none. */
  readonly session: string | null;
  /** Supply each adapter store's records by adapter identifier. */
  readonly stores: readonly (readonly [string, readonly SavedOperation[]])[];
  /** Require this classification of the legacy association. */
  readonly association: Association;
}>([
  {
    evidence: "one matching record",
    session: "session-one",
    stores: [["opencode", [savedOperation()]]],
    association: "unambiguous",
  },
  {
    evidence: "one record for a cursor without a session",
    session: null,
    stores: [["opencode", [savedOperation()]]],
    association: "unambiguous",
  },
  {
    evidence: "an unrelated operation in a second store",
    session: "session-one",
    stores: [
      ["opencode", [savedOperation()]],
      [
        "alpha",
        [
          savedOperation({
            operationId: "OP-two",
            session: "session-two",
          }),
        ],
      ],
    ],
    association: "unambiguous",
  },
  {
    evidence: "no record",
    session: "session-one",
    stores: [["opencode", []]],
    association: "missing",
  },
  {
    evidence: "a null session",
    session: "session-one",
    stores: [
      [
        "opencode",
        [
          savedOperation({
            session: null,
          }),
        ],
      ],
    ],
    association: "missing",
  },
  {
    evidence: "another session",
    session: "session-one",
    stores: [
      [
        "opencode",
        [
          savedOperation({
            session: "session-two",
          }),
        ],
      ],
    ],
    association: "conflicting",
  },
  {
    evidence: "the same operation in a second store",
    session: "session-one",
    stores: [
      ["opencode", [savedOperation()]],
      ["alpha", [savedOperation()]],
    ],
    association: "conflicting",
  },
])(
  "classify a legacy operation with $evidence as $association",
  /** Only one matching record without a competing store identifies the original operation. */
  function classifyStoredEvidence({ session, stores, association }) {
    const expected = {
      operationId: "OP-one",
      session,
    };

    const observed = classifyLegacy(expected, new Map(stores));

    expectAssociation(observed, association);
  },
);

/** The legacy evidence yields the required association. */
function expectAssociation(observed: Association, expected: Association) {
  expect(observed).toBe(expected);
}

/** Register an executor whose store reports a shared name and holds one operation of its own. */
function storedExecutor(adapter: string): Registration<Executor> {
  const registered = controlledRuntime().executor();

  const record = savedOperation({
    operationId: `OP-${adapter}`,
  });

  /** Return the one operation this store holds. */
  function readRecord() {
    return Effect.succeed([record]);
  }

  return {
    ...registered,
    adapter,
    implementation: {
      ...registered.implementation,
      store: {
        adapter: "shared-store",
        tables: [],
        migrate: Effect.void,
        check: Effect.void,
        read: readRecord,
      },
    },
  };
}

/** Register the named executors in the given order. */
function storedExecutors(adapters: readonly string[]) {
  return Result.getOrThrow(createRegistry(adapters.map(storedExecutor)));
}

/** Each registration name holds exactly its own records. */
function expectSavedRecords(
  observed: ReadonlyMap<string, readonly SavedOperation[]>,
  expected: ReadonlyMap<string, readonly SavedOperation[]>,
) {
  expect(observed).toEqual(expected);
}

/** Read saved operations with a database client, which the store contract requires. */
function separateOperationStores({ database }: DatabaseFixture) {
  test.each([
    {
      order: "alpha first",
      adapters: ["alpha", "beta"],
    },
    {
      order: "beta first",
      adapters: ["beta", "alpha"],
    },
  ])(
    "keep each executor's records when stores share a name, registered $order",
    /** A store's own name cannot replace or hide another registration's records. */
    async function readSharedStoreNames({ adapters }) {
      const executors = storedExecutors(adapters);

      const records = await database().runPromise(savedOperations(executors, target));

      const expected = new Map([
        [
          "alpha",
          [
            savedOperation({
              operationId: "OP-alpha",
            }),
          ],
        ],
        [
          "beta",
          [
            savedOperation({
              operationId: "OP-beta",
            }),
          ],
        ],
      ]);

      expectSavedRecords(records, expected);
    },
    60000,
  );
}

postgresSuite("saved operation stores", separateOperationStores);

const dispatchStage: Stage = {
  target,
  required: ["dispatch"],
  optional: [],
  permitted: ["dispatch"],
  hard: {},
  restriction,
};

/** Negotiate entry and create a session and send a prompt only for a ready stage. */
function enterStage(request: Stage) {
  return Effect.gen(
    /** Stop at a refusal, before a session exists. */
    function* followOutcome() {
      const outcome = yield* negotiate(request, "entry");
      if (!outcome.ready) {
        return outcome;
      }

      const sessions = yield* Sessions;

      const session = yield* sessions.create(request.target);

      const dispatch = yield* Dispatch;

      yield* dispatch.submit({
        target: request.target,
        session,
        payload: "check",
        hard: outcome.hard,
        enabled: outcome.enabled,
      });

      return outcome;
    },
  );
}

/** The outcome carries exactly the findings of the shared decision. */
function expectCarriedDecision(observed: object, expected: object) {
  expect(observed).toEqual(expect.objectContaining(expected));
}

/** The runtime recorded exactly these sessions and prompts. */
function expectEffects(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

/** Run the work against an adapter that was built for the restriction of these stages. */
function withAdapterRestriction<A, E, R>(work: Effect.Effect<A, E, R>) {
  return Effect.gen(
    /** Replace the probe of the bound runtime for this work only. */
    function* declareRestriction() {
      const runtime = yield* AgentRuntime;

      /** Add the restriction to one offer of the bound runtime. */
      function addRestriction(offered: Offer): Offer {
        return {
          ...offered,
          restriction,
        };
      }

      /** Probe the bound runtime and report what its adapter was built for. */
      function probe(probed: Target, phase: Offer["phase"]) {
        return runtime.probe(probed, phase).pipe(Effect.map(addRestriction));
      }

      return yield* work.pipe(
        Effect.provideService(AgentRuntime, {
          probe,
        }),
      );
    },
  );
}

/** Submission needs a database client for its claim, so these cases use PostgreSQL. */
function restrictControlledStages({ database }: DatabaseFixture) {
  test.each<{
    /** Supply the verdict of the MCP control. */
    readonly verdict: ControlEvidence["verdict"];
    /** Require this number of sessions and of prompts. */
    readonly effects: number;
  }>([
    {
      verdict: "allow",
      effects: 1,
    },
    {
      verdict: "deny",
      effects: 0,
    },
    {
      verdict: "unknown",
      effects: 0,
    },
  ])(
    "follow the shared decision with the controlled executor on $verdict",
    /** Equal evidence gives equal findings, and a blocked stage has no effect. */
    async function followSharedDecision({ verdict, effects }) {
      const controlled = controlledRuntime();

      const observations = observationsWith("mcp", verdict);

      const registration = controlled.executor({
        observations,
      });

      const services = registration.implementation.bind(assignedPlace, Effect.succeed(true));

      const outcome = await database().runPromise(
        withAdapterRestriction(enterStage(dispatchStage)).pipe(Effect.provide(services)),
      );

      const decision = decideRestriction(restriction, observations, "activation");

      expectCarriedDecision(outcome, carried(decision));

      expectEffects(
        {
          sessions: controlled.sessions(),
          prompts: controlled.prompts(),
        },
        {
          sessions: effects,
          prompts: effects,
        },
      );
    },
    60000,
  );
}

postgresSuite("restricted stages of the controlled executor", restrictControlledStages);
