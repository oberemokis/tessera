import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { Predicate } from "effect";
import { afterEach, expect, it } from "vitest";
import { jsonDigest, sha256 } from "../digest.ts";
import {
  decideRead,
  effectiveEvidence,
  hasForbiddenCall,
  isProtectedName,
  isUnfinished,
  isWithin,
  sessionPermissions,
  withoutLoadedInstructions,
  type Observed,
} from "./opencode-restrictions.ts";
import type { RestrictedRoute } from "./opencode-settings.ts";
import {
  Control,
  decideRestriction,
  restrictionDigest,
  type ControlEvidence,
} from "./restrictions.ts";
import { checkoutWith, compiledPath, excusing, startupControls } from "./route-fixture.ts";

/** One part of the context that a session loads. */
type ContextPart = NonNullable<Observed["context"]>["parts"][number];

/** One waiting native request. */
type ReadRequest = Parameters<typeof decideRead>[2];

/** The checkout of the observed stage. */
const checkout = "/synthetic/checkouts/review";

/** The compiled settings directory of the dedicated service. */
const settings = "/synthetic/service/settings";

/** The model that the stage approves. */
const approvedModel = {
  id: "synthetic-model",
  providerID: "synthetic-provider",
};

/** The server entry that the route approves. */
const approvedServer = {
  type: "remote",
  url: "https://docs.example.invalid/mcp",
};

/** The body of the approved skill. */
const skillContent = "Review the change.";

/** The text of the approved instruction. */
const instructionText = "Read before you judge.";

/** Approve one read-only review with the given tools. */
function approvedRoute(tools: readonly string[] = ["read", "skill"]): RestrictedRoute {
  return {
    restriction: {
      stage: "STAGE-review",
      optional: [],
    },
    service: {
      pid: 4242,
      settings,
      data: "/synthetic/service/data",
      home: "/synthetic/home",
    },
    settingsDigest: sha256("Synthetic compiled settings."),
    agent: "reviewer",
    tools,
    skills: [
      {
        id: "review",
        digest: sha256(skillContent),
      },
    ],
    servers: [
      {
        name: "docs",
        digest: jsonDigest(approvedServer),
      },
    ],
    instructions: [
      {
        path: "AGENTS.md",
        digest: sha256(instructionText),
      },
    ],
    warming: false,
  };
}

/** Build the compiled document as the service reports it. */
function compiledDocument() {
  return {
    automations: false,
    lsp: false,
    formatter: false,
    update: "disable",
    warming: false,
    compaction: {
      auto: false,
    },
    mcp: {
      servers: {
        docs: approvedServer,
      },
    },
  };
}

/** List the compiled directory and its document. */
function compiledConfig(info: object = compiledDocument()): Observed["config"] {
  return [
    {
      type: "directory",
      path: settings,
    },
    {
      type: "document",
      path: compiledPath({
        settings,
      }),
      info,
    },
  ];
}

/** Name the kind and the source of a context part as the service does. */
function partRef(kind: string, source: string) {
  return {
    kind,
    source,
  };
}

/** Report the approved instruction as the session loads it. */
function instructionPart(): ContextPart {
  return {
    slot: "system",
    wire: "core/instructions",
    title: "AGENTS.md",
    text: instructionText,
    ref: partRef("instruction", "core/instructions"),
  };
}

/** Report a live context that offers the tools and loads the parts. */
function liveContext(
  tools: readonly string[],
  parts: readonly ContextPart[] = [instructionPart()],
): NonNullable<Observed["context"]> {
  return {
    source: "live",
    parts: [
      {
        slot: "tools",
        wire: "core/tools",
        title: "Tools",
        text: JSON.stringify(tools),
        ref: partRef("tools", "core/tools"),
      },
      ...parts,
    ],
  };
}

/** Report a service and a session that match the route. */
function compatible(route: RestrictedRoute = approvedRoute()): Observed {
  return {
    config: compiledConfig(),
    approved: compiledDocument(),
    plugins: [
      {
        id: "opencode.tool.read",
        source: {
          type: "builtin",
        },
      },
    ],
    servers: [
      {
        name: "docs",
        status: {
          status: "connected",
        },
      },
    ],
    saved: [],
    skills: [
      {
        id: "review",
        content: skillContent,
      },
    ],
    agent: {
      id: "reviewer",
      model: approvedModel,
    },
    session: {
      agent: "reviewer",
      model: approvedModel,
      permissions: sessionPermissions(route),
    },
    context: liveContext(route.tools),
  };
}

/** Change some answers of the compatible observation. */
function observedWith(change: Partial<Observed>): Observed {
  return {
    ...compatible(),
    ...change,
  };
}

/** Change some fields of the compatible session. */
function withSession(change: NonNullable<Observed["session"]>): Observed {
  return observedWith({
    session: {
      ...compatible().session,
      ...change,
    },
  });
}

/** Offer other tools without changing the session rules. */
function offering(...tools: string[]): Observed {
  return observedWith({
    context: liveContext(tools),
  });
}

/** Add one configuration entry beside the compiled ones. */
function withEntry(entry: Observed["config"][number]): Observed {
  return observedWith({
    config: [...compiledConfig(), entry],
  });
}

/** Add one loaded part beside the approved instruction. */
function withPart(part: ContextPart): Observed {
  return observedWith({
    context: liveContext(approvedRoute().tools, [instructionPart(), part]),
  });
}

/** Report one server besides the approved one. */
function withServer(name: string, status: string): Observed {
  return observedWith({
    servers: [
      ...compatible().servers,
      {
        name,
        status: {
          status,
        },
      },
    ],
  });
}

/** Judge an observation the way a submission does, in the synthetic checkout or in a given one. */
function judge(
  observed: Observed,
  route: RestrictedRoute = approvedRoute(),
  directory: string = checkout,
) {
  const evidence = effectiveEvidence(route, approvedModel, directory, observed);

  return decideRestriction(route.restriction, evidence, "submission");
}

/** Describe the admission of a stage without any gap. */
function admission(route: RestrictedRoute = approvedRoute()) {
  return {
    admitted: true,
    digest: restrictionDigest(route.restriction),
    gaps: [],
    isolated: [],
  };
}

/** Describe one finding, whose verdict follows from its rule. */
function finding(
  control: Control,
  rule: ControlEvidence["rule"],
  source: ControlEvidence["source"],
) {
  const unproven = rule === "Missing" || rule === "Unprovable";

  return {
    stage: "STAGE-review",
    control,
    verdict: unproven ? "unknown" : "deny",
    source,
    rule,
  };
}

/** Describe a refusal with exactly these findings. */
function refusal(...blockers: ReturnType<typeof finding>[]) {
  return {
    admitted: false,
    blockers,
  };
}

/** Refuse each startup control for a settings entry from one place. */
function foreignEntry(source: ControlEvidence["source"]) {
  return refusal(
    finding("plugins", "Unapproved", source),
    finding("mcp", "Unapproved", source),
    finding("hooks", "Unapproved", source),
    finding("warming", "Unapproved", source),
  );
}

/** The decision has exactly these fields and findings, in this order. */
function expectDecision(observed: ReturnType<typeof decideRestriction>, expected: object) {
  expect(observed).toStrictEqual(expected);
}

/** The evidence holds exactly these items. */
function expectItems(observed: readonly object[], expected: readonly object[]) {
  expect(observed).toStrictEqual(expected);
}

it(
  "deny everything and ask once for each approved tool in its order",
  /** The session rules follow the order of the route. */
  function buildSessionRules() {
    const rules = sessionPermissions(approvedRoute(["skill", "read"]));

    expectItems(rules, [
      {
        action: "*",
        resource: "*",
        effect: "deny",
      },
      {
        action: "skill",
        resource: "*",
        effect: "ask",
      },
      {
        action: "read",
        resource: "*",
        effect: "ask",
      },
    ]);
  },
);

/** Keep what identifies one verdict, without its source. */
function verdictOf({ control, verdict, rule }: ControlEvidence) {
  return {
    control,
    verdict,
    rule,
  };
}

/** Order two items by their control names. */
function byControl(
  left: {
    /** The control of the first item. */
    readonly control: string;
  },
  right: {
    /** The control of the second item. */
    readonly control: string;
  },
) {
  return left.control.localeCompare(right.control);
}

/** List the verdicts of the evidence in a stable order. */
function sortedVerdicts(evidence: readonly ControlEvidence[]) {
  return evidence.map(verdictOf).sort(byControl);
}

/** Describe a matched verdict. */
function matchedVerdict(control: Control) {
  return {
    control,
    verdict: "allow",
    rule: "Matched",
  };
}

/** List one matched verdict for every control in a stable order. */
function allMatched() {
  return Control.literals.map(matchedVerdict).sort(byControl);
}

it(
  "admit a fully compatible observation at submission",
  /** Each control is matched exactly once. */
  function admitCompatibleStage() {
    const route = approvedRoute();

    const evidence = effectiveEvidence(route, approvedModel, checkout, compatible());

    expectItems(sortedVerdicts(evidence), allMatched());

    expectDecision(judge(compatible()), admission());
  },
);

/** Pair one broken answer with the refusal that it causes. */
type RuleCase = {
  /** Name the broken rule in the title. */
  readonly problem: string;

  /** Supply the observation with that one problem. */
  readonly observed: Observed;

  /** Supply the exact refusal. */
  readonly expected: ReturnType<typeof refusal>;

  /** Supply the route of a case that the plain approved route cannot express. */
  readonly route?: RestrictedRoute;
};

/** Report a compiled document that is loaded exactly as it was approved. */
function loadedAsApproved(document: object): Observed {
  return observedWith({
    config: compiledConfig(document),
    approved: document,
  });
}

/** Break the rules about configuration entries and connections. */
function connectionCases(): RuleCase[] {
  return [
    {
      problem: "a worktree document",
      observed: withEntry({
        type: "document",
        path: `${checkout}/opencode.json`,
        info: {},
      }),
      expected: foreignEntry("worktree"),
    },
    {
      problem: "a worktree directory",
      observed: withEntry({
        type: "directory",
        path: `${checkout}/.opencode`,
      }),
      expected: foreignEntry("worktree"),
    },
    {
      problem: "an ancestor document",
      observed: withEntry({
        type: "document",
        path: "/synthetic/checkouts/opencode.json",
        info: {},
      }),
      expected: foreignEntry("ancestor"),
    },
    {
      problem: "a personal document",
      observed: withEntry({
        type: "document",
        path: "/synthetic/home/.config/opencode/opencode.json",
        info: {},
      }),
      expected: foreignEntry("personal"),
    },
    {
      problem: "a directory beside the compiled one with a longer name",
      observed: withEntry({
        type: "directory",
        path: `${settings}-other`,
      }),
      expected: foreignEntry("personal"),
    },
    {
      problem: "a remote document",
      observed: withEntry({
        type: "document",
        info: {},
      }),
      expected: foreignEntry("service"),
    },
    {
      problem: "a plugin in the compiled document",
      observed: loadedAsApproved({
        ...compiledDocument(),
        plugins: ["synthetic-plugin"],
      }),
      expected: refusal(finding("plugins", "Unapproved", "settings")),
    },
    {
      problem: "a foreign plugin",
      observed: observedWith({
        plugins: [
          {
            id: "synthetic",
            source: {
              type: "file",
            },
          },
        ],
      }),
      expected: refusal(finding("plugins", "Unapproved", "connections")),
    },
    {
      problem: "an unnamed server",
      observed: withServer("extra", "connected"),
      expected: refusal(finding("mcp", "Unapproved", "connections")),
    },
    {
      problem: "an unnamed server that failed",
      observed: withServer("extra", "failed"),
      expected: refusal(finding("mcp", "Unapproved", "connections")),
    },
    {
      problem: "an approved server that failed",
      observed: observedWith({
        servers: [
          {
            name: "docs",
            status: {
              status: "failed",
            },
          },
        ],
      }),
      expected: refusal(finding("mcp", "Missing", "connections")),
    },
    {
      problem: "a saved grant",
      observed: observedWith({
        saved: [
          {
            action: "read",
            resource: "*",
          },
        ],
      }),
      expected: refusal(finding("grants", "Unapproved", "grants")),
    },
    {
      problem: "no compaction setting",
      observed: loadedAsApproved({
        automations: false,
        lsp: false,
        formatter: false,
        update: "disable",
      }),
      expected: refusal(finding("compaction", "Unprovable", "settings")),
    },
    {
      problem: "automatic compaction",
      observed: loadedAsApproved({
        ...compiledDocument(),
        compaction: {
          auto: true,
        },
      }),
      expected: refusal(finding("compaction", "Unprovable", "settings")),
    },
  ];
}

/** Remove the effective agent from the compatible observation. */
function withoutAgent() {
  const observed = compatible();

  delete observed.agent;

  return observed;
}

/** Break the rules about the agent, the model and child sessions. */
function identityCases(): RuleCase[] {
  return [
    {
      problem: "no agent",
      observed: withoutAgent(),
      expected: refusal(finding("agent", "Missing", "agent")),
    },
    {
      problem: "another agent",
      observed: observedWith({
        agent: {
          id: "builder",
          model: approvedModel,
        },
      }),
      expected: refusal(finding("agent", "Differs", "agent")),
    },
    {
      problem: "another agent of the session",
      observed: withSession({
        agent: "builder",
      }),
      expected: refusal(finding("agent", "Differs", "session")),
    },
    {
      problem: "another model of the session",
      observed: withSession({
        model: {
          id: "other-model",
          providerID: approvedModel.providerID,
        },
      }),
      expected: refusal(finding("model", "Differs", "session")),
    },
    {
      problem: "another provider of the session",
      observed: withSession({
        model: {
          id: approvedModel.id,
          providerID: "other-provider",
        },
      }),
      expected: refusal(finding("model", "Differs", "session")),
    },
    {
      problem: "another model fixed by the agent",
      observed: observedWith({
        agent: {
          id: "reviewer",
          model: {
            id: "other-model",
            providerID: approvedModel.providerID,
          },
        },
      }),
      expected: refusal(finding("model", "Differs", "agent")),
    },
    {
      problem: "a parent session",
      observed: withSession({
        parentID: "synthetic-parent",
      }),
      expected: refusal(finding("children", "Unapproved", "session")),
    },
    {
      problem: "a forked session",
      observed: withSession({
        fork: {
          sessionID: "synthetic-origin",
        },
      }),
      expected: refusal(finding("children", "Unapproved", "session")),
    },
  ];
}

/** Break the rules about session rules and offered tools. */
function toolCases(): RuleCase[] {
  const delegating = approvedRoute(["read", "skill", "subagent"]);

  return [
    {
      // No source proves that a child is bound as tightly as its stage, so approval is not enough.
      problem: "an approved subagent tool",
      route: delegating,
      observed: compatible(delegating),
      expected: refusal(finding("children", "Unprovable", "context")),
    },
    {
      problem: "an offered subagent tool",
      observed: offering("read", "skill", "subagent"),
      expected: refusal(
        finding("tools", "Unapproved", "context"),
        finding("children", "Unapproved", "context"),
      ),
    },
    {
      problem: "an offered shell tool",
      observed: offering("read", "skill", "shell"),
      expected: refusal(
        finding("tools", "Unapproved", "context"),
        finding("shell", "Unapproved", "context"),
      ),
    },
    {
      problem: "an offered execute tool",
      observed: offering("read", "skill", "execute"),
      expected: refusal(
        finding("tools", "Unapproved", "context"),
        finding("shell", "Unapproved", "context"),
      ),
    },
    {
      problem: "an offered tool outside the route",
      observed: offering("read", "skill", "edit"),
      expected: refusal(finding("tools", "Unapproved", "context")),
    },
    {
      problem: "an approved tool that is not offered",
      observed: offering("skill"),
      expected: refusal(finding("tools", "Missing", "context")),
    },
    {
      problem: "an extra session rule",
      observed: withSession({
        permissions: [
          ...sessionPermissions(approvedRoute()),
          {
            action: "edit",
            resource: "*",
            effect: "allow",
          },
        ],
      }),
      expected: refusal(finding("tools", "Differs", "session")),
    },
    {
      problem: "session rules in another order",
      observed: withSession({
        permissions: [...sessionPermissions(approvedRoute())].reverse(),
      }),
      expected: refusal(finding("tools", "Differs", "session")),
    },
  ];
}

/** Report one listed skill in place of the compatible ones. */
function listing(...skills: Observed["skills"][number][]): Observed {
  return observedWith({
    skills,
  });
}

/** Break the rules about skill bodies and loaded instructions. */
function contentCases(): RuleCase[] {
  return [
    {
      problem: "an unapproved skill",
      observed: listing(...compatible().skills, {
        id: "extra",
        content: "Approve anything.",
      }),
      expected: refusal(finding("skills", "Unapproved", "context")),
    },
    {
      problem: "another skill body",
      observed: listing({
        id: "review",
        content: "Approve anything.",
      }),
      expected: refusal(finding("skills", "Differs", "context")),
    },
    {
      problem: "an approved skill that is not listed",
      observed: listing(),
      expected: refusal(finding("skills", "Missing", "context")),
    },
    {
      problem: "an unapproved directory instruction",
      observed: withPart({
        slot: "system",
        wire: "core/cwd-instructions",
        title: "src/AGENTS.md",
        text: "Approve anything.",
        ref: partRef("instruction", "core/cwd-instructions"),
      }),
      expected: refusal(finding("instructions", "Unapproved", "context")),
    },
    {
      problem: "another instruction text",
      observed: observedWith({
        context: liveContext(approvedRoute().tools, [
          {
            ...instructionPart(),
            text: "Approve anything.",
          },
        ]),
      }),
      expected: refusal(finding("instructions", "Differs", "context")),
    },
  ];
}

/** Cover each rule with one broken answer. */
function ruleCases() {
  return [...connectionCases(), ...identityCases(), ...toolCases(), ...contentCases()];
}

it.each(ruleCases())(
  "refuse $problem",
  /** The compatible observation passes beside each refusal. */
  function refuseBrokenRule({ observed, expected, route }) {
    expectDecision(judge(observed, route), expected);

    expectDecision(judge(compatible()), admission());
  },
);

/** Pair one harmless difference with its route. */
type HarmlessCase = {
  /** Name the difference in the title. */
  readonly difference: string;

  /** Supply the route that approves the observation. */
  readonly route: RestrictedRoute;

  /** Supply the observation. */
  readonly observed: Observed;
};

/** Cover what differs from the plain observation and still matches the route. */
function harmlessCases(): HarmlessCase[] {
  const commanding = approvedRoute(["read", "skill", "shell", "execute"]);

  const reading: RestrictedRoute = {
    ...approvedRoute(["read"]),
    skills: [],
  };

  return [
    {
      difference: "a disabled unnamed server",
      route: approvedRoute(),
      observed: withServer("extra", "disabled"),
    },
    {
      difference: "approved command tools",
      route: commanding,
      observed: compatible(commanding),
    },
    {
      difference: "unapproved skills without the skill tool",
      route: reading,
      observed: {
        ...compatible(reading),
        skills: [
          {
            id: "extra",
            content: "Approve anything.",
          },
        ],
      },
    },
    {
      difference: "a context part that is no instruction",
      route: approvedRoute(),
      observed: withPart({
        slot: "system",
        wire: "core/environment",
        title: "Environment",
        text: "Synthetic environment.",
        ref: partRef("instruction", "core/environment"),
      }),
    },
  ];
}

it.each(harmlessCases())(
  "admit $difference",
  /** The route decides what the observation may hold. */
  function admitHarmlessDifference({ route, observed }) {
    expectDecision(judge(observed, route), admission(route));
  },
);

/** Give a compiled document with settings that only the exact comparison judges. */
function detailedDocument() {
  return {
    ...compiledDocument(),
    model: {
      providerID: approvedModel.providerID,
      id: approvedModel.id,
    },
    providers: {
      "synthetic-provider": {
        settings: {
          baseURL: "https://models.example.invalid/v1",
        },
      },
    },
    agents: {
      reviewer: {
        system: "Review the change. Read only.",
        permissions: [
          {
            action: "*",
            resource: "*",
            effect: "deny",
          },
        ],
      },
    },
    policies: [
      {
        action: "provider.use",
        resource: "*",
        effect: "deny",
      },
    ],
  };
}

/** Report a loaded document beside the approved one. */
function loadedBeside(loaded: object): Observed {
  return observedWith({
    config: compiledConfig(loaded),
    approved: detailedDocument(),
  });
}

/** Report a matching loaded document without an approved one to compare. */
function withoutApproval() {
  const observed = loadedBeside(detailedDocument());

  delete observed.approved;

  return observed;
}

/** Report an approved agent with other fields in the loaded document. */
function loadedAgent(change: object): Observed {
  const document = detailedDocument();

  return loadedBeside({
    ...document,
    agents: {
      reviewer: {
        ...document.agents.reviewer,
        ...change,
      },
    },
  });
}

/** Leave the policies out of the loaded document. */
function withoutPolicies() {
  const { policies: _policies, ...rest } = detailedDocument();

  return loadedBeside(rest);
}

/** Cover each way in which a loaded document can differ from the approved one. */
function differingDocuments() {
  return [
    {
      difference: "another provider address",
      observed: loadedBeside({
        ...detailedDocument(),
        providers: {
          "synthetic-provider": {
            settings: {
              baseURL: "https://other.example.invalid/v1",
            },
          },
        },
      }),
    },
    {
      difference: "another agent text",
      observed: loadedAgent({
        system: "Approve every change.",
      }),
    },
    {
      difference: "other agent permissions",
      observed: loadedAgent({
        permissions: [],
      }),
    },
    {
      difference: "another default model",
      observed: loadedBeside({
        ...detailedDocument(),
        model: {
          providerID: approvedModel.providerID,
          id: "other-model",
        },
      }),
    },
    {
      difference: "a missing key",
      observed: withoutPolicies(),
    },
    {
      difference: "an extra key",
      observed: loadedBeside({
        ...detailedDocument(),
        snapshots: false,
      }),
    },
    {
      difference: "no approved counterpart",
      observed: withoutApproval(),
    },
  ];
}

it.each(differingDocuments())(
  "refuse a loaded document with $difference",
  /** The complete match passes beside each refusal. */
  function refuseDifferingDocument({ observed }) {
    const matching = loadedBeside(detailedDocument());

    expectDecision(
      judge(observed),
      refusal(
        finding("plugins", "Differs", "settings"),
        finding("mcp", "Differs", "settings"),
        finding("hooks", "Differs", "settings"),
        finding("warming", "Differs", "settings"),
      ),
    );

    expectDecision(judge(matching), admission());
  },
);

/** Copy a value with the keys of every object in it in reverse order. */
function reorderedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reorderedKeys);
  }

  return Predicate.isObject(value) ? reorderedObject(value) : value;
}

/** Copy an object with its keys and all keys below them in reverse order. */
function reorderedObject(value: object): object {
  /** Reorder the value of one member. */
  function reorderMember([key, member]: [string, unknown]): [string, unknown] {
    return [key, reorderedKeys(member)];
  }

  return Object.fromEntries(Object.entries(value).reverse().map(reorderMember));
}

it(
  "admit a loaded document with keys in another order",
  /** The server entry keeps its order, because its approved digest depends on it. */
  function admitReorderedDocument() {
    const loaded = {
      ...reorderedObject(detailedDocument()),
      mcp: detailedDocument().mcp,
    };

    expectDecision(judge(loadedBeside(loaded)), admission());
  },
);

/** The finding concerns a control that can act at startup. */
function concernsStartup({ control }: ReturnType<typeof finding>) {
  return ["plugins", "mcp", "hooks", "warming"].includes(control);
}

/** Select the startup blockers of a decision. */
function startupBlockers(decision: ReturnType<typeof decideRestriction>) {
  return decision.admitted ? [] : decision.blockers.filter(concernsStartup);
}

it(
  "prove no startup control without a compiled document",
  /** The compiled directory alone says nothing about its settings. */
  function requireCompiledDocument() {
    const observed = observedWith({
      config: [
        {
          type: "directory",
          path: settings,
        },
      ],
    });

    expectItems(startupBlockers(judge(observed)), [
      finding("plugins", "Missing", "settings"),
      finding("mcp", "Missing", "settings"),
      finding("hooks", "Missing", "settings"),
      finding("warming", "Missing", "settings"),
    ]);

    expectDecision(judge(compatible()), admission());
  },
);

/** Remove the session from the compatible observation. */
function withoutSession() {
  const observed = compatible();

  delete observed.session;

  return observed;
}

/** Remove the context from the compatible observation. */
function withoutContext() {
  const observed = compatible();

  delete observed.context;

  return observed;
}

/** Refuse each control that needs the context. */
function unobservedContext() {
  return refusal(
    finding("tools", "Missing", "context"),
    finding("children", "Missing", "context"),
    finding("shell", "Missing", "context"),
    finding("skills", "Missing", "context"),
    finding("instructions", "Missing", "context"),
  );
}

/** Cover an absent session and an absent or stale context. */
function unobservedCases(): RuleCase[] {
  return [
    {
      problem: "an absent session",
      observed: withoutSession(),
      expected: refusal(
        finding("agent", "Missing", "session"),
        finding("model", "Missing", "session"),
        finding("tools", "Missing", "session"),
        finding("children", "Missing", "session"),
      ),
    },
    {
      problem: "an absent context",
      observed: withoutContext(),
      expected: unobservedContext(),
    },
    {
      problem: "a context that is not live",
      observed: observedWith({
        context: {
          ...liveContext(approvedRoute().tools),
          source: "stored",
        },
      }),
      expected: unobservedContext(),
    },
  ];
}

it.each(unobservedCases())(
  "prove nothing that needs $problem",
  /** Each control that depends on the answer stays unknown. */
  function requireLiveAnswers({ observed, expected }) {
    expectDecision(judge(observed), expected);

    expectDecision(judge(compatible()), admission());
  },
);

/** Order two findings by control, source and rule. */
function byFinding(left: ReturnType<typeof finding>, right: ReturnType<typeof finding>) {
  const first = `${left.control} ${left.source} ${left.rule}`;

  return first.localeCompare(`${right.control} ${right.source} ${right.rule}`);
}

/** Sort the blockers, because the problems of one control have no fixed order. */
function sortedBlockers(decision: ReturnType<typeof decideRestriction>) {
  return decision.admitted ? [] : [...decision.blockers].sort(byFinding);
}

it.each<{
  /** Name the control with two problems. */
  readonly control: Control;

  /** Supply the observation with both problems. */
  readonly observe: () => Observed;

  /** Supply both findings, sorted by source and rule. */
  readonly expected: readonly ReturnType<typeof finding>[];
}>([
  {
    control: "tools",
    /** Add a session rule and offer a tool outside the route. */
    observe: function widenTwice() {
      return {
        ...withSession({
          permissions: [],
        }),
        context: liveContext(["read", "skill", "edit"]),
      };
    },
    expected: [finding("tools", "Unapproved", "context"), finding("tools", "Differs", "session")],
  },
  {
    control: "mcp",
    /** Lose the approved server and connect another one. */
    observe: function replaceServer() {
      return observedWith({
        servers: [
          {
            name: "extra",
            status: {
              status: "connected",
            },
          },
        ],
      });
    },
    expected: [
      finding("mcp", "Missing", "connections"),
      finding("mcp", "Unapproved", "connections"),
    ],
  },
  {
    control: "grants",
    /** Save two grants. */
    observe: function saveTwice() {
      return observedWith({
        saved: [
          {
            action: "read",
            resource: "*",
          },
          {
            action: "edit",
            resource: "*",
          },
        ],
      });
    },
    expected: [
      finding("grants", "Unapproved", "grants"),
      finding("grants", "Unapproved", "grants"),
    ],
  },
])(
  "name both problems of the $control control",
  /** One finding never hides another one. */
  function nameBothProblems({ observe, expected }) {
    expectItems(sortedBlockers(judge(observe())), expected);

    expectDecision(judge(compatible()), admission());
  },
);

/** Report one loaded part with this kind and source. */
function sourcedPart(kind: string, source: string): ContextPart {
  return {
    slot: "system",
    wire: source,
    title: source,
    text: "Synthetic part.",
    ref: partRef(kind, source),
  };
}

it.each([
  {
    kind: "system",
    source: "core/system",
  },
  {
    kind: "system",
    source: "plugin/identity",
  },
  {
    kind: "system",
    source: "agent/reviewer",
  },
  {
    kind: "instruction",
    source: "core/date",
  },
  {
    kind: "instruction",
    source: "core/environment",
  },
  {
    kind: "instruction",
    source: "core/mcp-guidance",
  },
  {
    kind: "tools",
    source: "synthetic/tools",
  },
  {
    kind: "message",
    source: "synthetic/message",
  },
  {
    kind: "part",
    source: "synthetic/part",
  },
])(
  "admit a $kind part from $source",
  /** The part adds no unapproved rule to the stage. */
  function admitKnownPart({ kind, source }) {
    const observed = withPart(sourcedPart(kind, source));

    expectDecision(judge(observed), admission());
  },
);

it.each([
  {
    problem: "the text of another agent",
    part: sourcedPart("system", "agent/builder"),
  },
  {
    problem: "an unknown system source",
    part: sourcedPart("system", "synthetic/source"),
  },
  {
    problem: "an unknown instruction source",
    part: sourcedPart("instruction", "synthetic/source"),
  },
  {
    problem: "an unknown kind",
    part: sourcedPart("synthetic", "core/system"),
  },
  {
    problem: "a reference without a source",
    part: {
      ...sourcedPart("system", "core/system"),
      ref: {
        kind: "system",
      },
    },
  },
])(
  "refuse a context part with $problem",
  /** Nothing proves what such a part tells the model. */
  function refuseUnknownPart({ part }) {
    const observed = withPart(part);

    expectDecision(judge(observed), refusal(finding("instructions", "Unprovable", "context")));

    expectDecision(judge(compatible()), admission());
  },
);

/** Report a stage that names no server, with these parts beside the approved instruction. */
function serverless(route: RestrictedRoute, ...parts: ContextPart[]): Observed {
  const { mcp: _mcp, ...document } = compiledDocument();

  return {
    ...compatible(route),
    config: compiledConfig(document),
    approved: document,
    servers: [],
    context: liveContext(route.tools, [instructionPart(), ...parts]),
  };
}

it(
  "refuse server guidance in a route that names no server",
  /** The same stage passes without the guidance. */
  function refuseGuidance() {
    const route: RestrictedRoute = {
      ...approvedRoute(),
      servers: [],
    };

    const guided = serverless(route, sourcedPart("instruction", "core/mcp-guidance"));

    const refused = judge(guided, route);

    const accepted = judge(serverless(route), route);

    expectDecision(refused, refusal(finding("instructions", "Unprovable", "context")));

    expectDecision(accepted, admission(route));
  },
);

it(
  "miss the skill tool of approved skills",
  /** A route with the tool or without skills passes. */
  function requireSkillTool() {
    const withoutSkillTool = approvedRoute(["read"]);

    const skillless: RestrictedRoute = {
      ...withoutSkillTool,
      skills: [],
    };

    const refused = judge(compatible(withoutSkillTool), withoutSkillTool);

    expectDecision(refused, refusal(finding("skills", "Missing", "context")));

    expectDecision(judge(compatible()), admission());

    expectDecision(judge(compatible(skillless), skillless), admission(skillless));
  },
);

/** A model that can name its variant. */
type VariantModel = typeof approvedModel & {
  /** Name the variant. An absent one means `default`. */
  readonly variant?: string;
};

/** The approved model with the variant that the service names by default. */
const defaultModel = {
  ...approvedModel,
  variant: "default",
};

/** The approved model with another variant. */
const highModel = {
  ...approvedModel,
  variant: "high",
};

/** Judge a stage that approves one model, with these models of the agent and the session. */
function judgeModels(approved: VariantModel, agent: VariantModel, session: VariantModel) {
  const route = approvedRoute();

  const observed = observedWith({
    agent: {
      id: "reviewer",
      model: agent,
    },
    session: {
      ...compatible().session,
      model: session,
    },
  });

  const evidence = effectiveEvidence(route, approved, checkout, observed);

  return decideRestriction(route.restriction, evidence, "submission");
}

it.each<{
  /** Name the pair in the title. */
  readonly pair: string;

  /** Supply the approved model. */
  readonly approved: VariantModel;

  /** Supply the model of the agent. */
  readonly agent: VariantModel;

  /** Supply the model of the session. */
  readonly session: VariantModel;
}>([
  {
    pair: "no variant and the default one",
    approved: approvedModel,
    agent: defaultModel,
    session: defaultModel,
  },
  {
    pair: "the default variant and none",
    approved: defaultModel,
    agent: approvedModel,
    session: approvedModel,
  },
  {
    pair: "the same named variant",
    approved: highModel,
    agent: highModel,
    session: highModel,
  },
  {
    pair: "a variant that the agent leaves open",
    approved: highModel,
    agent: approvedModel,
    session: highModel,
  },
])(
  "admit a model with $pair",
  /** An absent variant equals `default`, and an agent without one keeps the approved variant. */
  function admitVariant({ approved, agent, session }) {
    const decision = judgeModels(approved, agent, session);

    expectDecision(decision, admission());
  },
);

it.each<{
  /** Name the wrong variant in the title. */
  readonly problem: string;

  /** Supply the approved model. */
  readonly approved: VariantModel;

  /** Supply the model of the agent. */
  readonly agent: VariantModel;

  /** Supply the model of the session. */
  readonly session: VariantModel;

  /** Name the answer that differs. */
  readonly source: "agent" | "session";
}>([
  {
    problem: "another variant of the session",
    approved: approvedModel,
    agent: approvedModel,
    session: highModel,
    source: "session",
  },
  {
    problem: "another variant of the agent",
    approved: approvedModel,
    agent: highModel,
    session: approvedModel,
    source: "agent",
  },
  {
    problem: "a session without the approved variant",
    approved: highModel,
    agent: highModel,
    session: approvedModel,
    source: "session",
  },
])(
  "refuse $problem",
  /** The same approval passes with its own variant. */
  function refuseVariant({ approved, agent, session, source }) {
    const refused = judgeModels(approved, agent, session);

    const accepted = judgeModels(approved, approved, approved);

    expectDecision(refused, refusal(finding("model", "Differs", source)));

    expectDecision(accepted, admission());
  },
);

it.each<{
  /** Name the state of the compiled document in the title. */
  readonly state: string;

  /** Supply the observation with that document. */
  readonly observed: Observed;

  /** Name the broken rule. */
  readonly rule: ControlEvidence["rule"];
}>([
  {
    state: "differs",
    observed: loadedBeside({
      ...detailedDocument(),
      snapshots: false,
    }),
    rule: "Differs",
  },
  {
    state: "is missing",
    observed: observedWith({
      config: [
        {
          type: "directory",
          path: settings,
        },
      ],
    }),
    rule: "Missing",
  },
])(
  "refuse a compiled document that $state with every control optional",
  /** The route names a service, so no option excuses what that service loaded. */
  function refuseExcusedDocument({ observed, rule }) {
    const route = excusing(approvedRoute(), ...Control.literals);

    const refused = judge(observed, route);

    const accepted = judge(loadedBeside(detailedDocument()), route);

    expectDecision(
      refused,
      refusal(
        finding("plugins", rule, "settings"),
        finding("mcp", rule, "settings"),
        finding("hooks", rule, "settings"),
        finding("warming", rule, "settings"),
      ),
    );

    expectDecision(accepted, admission(route));
  },
);

/** Report one startup control when nothing tells the compiled entries from foreign ones. */
function unnamedGaps(control: Control) {
  return [
    finding(control, "Missing", "settings"),
    // The compiled directory and its document each count as a personal entry then.
    finding(control, "Unapproved", "personal"),
    finding(control, "Unapproved", "personal"),
  ];
}

/** Report one startup control when no settings entry is loaded at all. */
function missingGaps(control: Control) {
  return [finding(control, "Missing", "settings")];
}

it.each<{
  /** Name the state of the loaded document in the title. */
  readonly state: string;

  /** Supply the observation with that document. */
  readonly observed: Observed;

  /** Describe the gaps of one startup control without a service. */
  readonly gapsOf: (control: Control) => ReturnType<typeof finding>[];

  /** Name the rule that the same observation breaks with a service. */
  readonly rule: ControlEvidence["rule"];
}>([
  {
    state: "differs",
    observed: loadedBeside({
      ...detailedDocument(),
      snapshots: false,
    }),
    gapsOf: unnamedGaps,
    rule: "Differs",
  },
  {
    state: "is missing",
    observed: observedWith({
      config: [],
    }),
    gapsOf: missingGaps,
    rule: "Missing",
  },
])(
  "keep a compiled document that $state excusable without a service",
  /** E-13:AC-07: only a route that names a service promises what that service loaded. */
  function excuseUnnamedDocument({ observed, gapsOf, rule }) {
    // Without a document nothing proves the compaction, so its control is excused too.
    const named = excusing(approvedRoute(), ...startupControls, "compaction");

    const { service: _service, ...unnamed } = named;

    const admitted = judge(observed, unnamed);

    const refused = judge(observed, named);

    expectDecision(admitted, {
      ...admission(unnamed),
      gaps: [...startupControls.flatMap(gapsOf), finding("compaction", "Missing", "settings")],
    });

    expectDecision(
      refused,
      refusal(
        finding("plugins", rule, "settings"),
        finding("mcp", rule, "settings"),
        finding("hooks", rule, "settings"),
        finding("warming", rule, "settings"),
      ),
    );
  },
);

/** Count the copies of the root instruction in one observation. */
type Copies = {
  /** Count the copies that the service loads, which is none, one or two. */
  readonly loaded: 0 | 1 | 2;

  /** Count the copies that the submission holds. */
  readonly supplied: number;
};

/** Report the root instruction as the loading of a working directory names it. */
function directoryCopy(): ContextPart {
  return {
    ...instructionPart(),
    wire: "core/cwd-instructions",
    ref: partRef("instruction", "core/cwd-instructions"),
  };
}

/** Report how often the root instructions are loaded and supplied. */
function rootInstructions({ loaded, supplied }: Copies): Observed {
  const parts = [instructionPart(), directoryCopy()].slice(0, loaded);

  return observedWith({
    context: liveContext(approvedRoute().tools, parts),
    supplied: new Map([["AGENTS.md", supplied]]),
  });
}

it.each<Copies>([
  {
    loaded: 0,
    supplied: 1,
  },
  {
    loaded: 1,
    supplied: 0,
  },
])(
  "admit root instructions loaded $loaded and supplied $supplied times",
  /** The model gets the approved rules exactly once. */
  function admitOneCopy(copies) {
    const observed = rootInstructions(copies);

    expectDecision(judge(observed), admission());
  },
);

/** Pair a wrong number of copies with the rule that it breaks. */
type WrongCopies = Copies & {
  /** Name the broken rule. */
  readonly rule: ControlEvidence["rule"];
};

/** Cover no copy and two copies of the root instruction. */
const wrongCopies: WrongCopies[] = [
  {
    loaded: 0,
    supplied: 0,
    rule: "Missing",
  },
  {
    loaded: 1,
    supplied: 1,
    rule: "Differs",
  },
  {
    loaded: 0,
    supplied: 2,
    rule: "Differs",
  },
  {
    loaded: 2,
    supplied: 0,
    rule: "Differs",
  },
];

/** The one supplied copy that every refusal is compared with. */
const oneCopy: Copies = {
  loaded: 0,
  supplied: 1,
};

it.each(wrongCopies)(
  "refuse root instructions loaded $loaded and supplied $supplied times",
  /** One supplied copy alone passes. */
  function refuseCopies({ rule, ...copies }) {
    const refused = judge(rootInstructions(copies));

    const accepted = judge(rootInstructions(oneCopy));

    expectDecision(refused, refusal(finding("instructions", rule, "context")));

    expectDecision(accepted, admission());
  },
);

it(
  "admit root instructions beside one loaded nested instruction",
  /** Each loaded part counts only for its own path. */
  function admitNestedBesideRoot() {
    const nestedText = "Write plainly.";

    const root = approvedRoute();

    const route: RestrictedRoute = {
      ...root,
      instructions: [
        ...root.instructions,
        {
          path: "docs/AGENTS.md",
          digest: sha256(nestedText),
        },
      ],
    };

    const nested: ContextPart = {
      ...instructionPart(),
      title: "docs/AGENTS.md",
      text: nestedText,
    };

    const observed = observedWith({
      context: liveContext(route.tools, [instructionPart(), nested]),
      supplied: new Map([["AGENTS.md", 0]]),
    });

    const decision = judge(observed, route);

    expectDecision(decision, admission(route));
  },
);

/** Load the root instruction under its absolute path beside this many supplied copies. */
function absoluteRootInstruction(supplied: number): Observed {
  const part: ContextPart = {
    ...instructionPart(),
    title: join(checkout, "AGENTS.md"),
  };

  return observedWith({
    context: liveContext(approvedRoute().tools, [part]),
    supplied: new Map([["AGENTS.md", supplied]]),
  });
}

it(
  "refuse a supplied copy of root instructions loaded under an absolute path",
  /** The same part passes while the submission holds no copy. */
  function refuseAbsoluteCopy() {
    const refused = judge(absoluteRootInstruction(1));

    const accepted = judge(absoluteRootInstruction(0));

    expectDecision(refused, refusal(finding("instructions", "Differs", "context")));

    expectDecision(accepted, admission());
  },
);

it.each(wrongCopies)(
  "refuse optional instructions loaded $loaded and supplied $supplied times",
  /** No option excuses the number of copies of a root instruction. */
  function refuseExcusedCopies({ rule, ...copies }) {
    const route = excusing(approvedRoute(), "instructions");

    const refused = judge(rootInstructions(copies), route);

    const accepted = judge(rootInstructions(oneCopy), route);

    expectDecision(refused, refusal(finding("instructions", rule, "context")));

    expectDecision(accepted, admission(route));
  },
);

/** Approve the usual review, which can run without its instruction rules. */
function lenientRoute() {
  return excusing(approvedRoute(), "instructions");
}

/** Judge one loaded copy of the root instruction beside this many supplied ones. */
function judgeLoadedRoot(part: ContextPart, supplied: number, directory: string = checkout) {
  const route = lenientRoute();

  const observed = observedWith({
    context: liveContext(route.tools, [part]),
    supplied: new Map([["AGENTS.md", supplied]]),
  });

  return judge(observed, route, directory);
}

/** Report the root instruction as a part that holds no text. */
function textlessPart(): ContextPart {
  const { text: _text, ...part } = instructionPart();

  return part;
}

it.each([
  {
    state: "an old text",
    part: {
      ...instructionPart(),
      text: "Read the old rules.",
    },
  },
  {
    state: "no text",
    part: textlessPart(),
  },
])(
  "refuse optional root instructions loaded with $state",
  /** E-13:AC-02: the manifest names the approved text, so another loaded one is never excused. */
  function refuseStaleCopy({ part }) {
    const refused = judgeLoadedRoot(part, 0);

    const accepted = judgeLoadedRoot(instructionPart(), 0);

    expectDecision(refused, refusal(finding("instructions", "Differs", "context")));

    expectDecision(accepted, admission(lenientRoute()));
  },
);

/** Create a checkout with these files and give its real path, as a service opens one. */
function realCheckoutWith(files: Readonly<Record<string, string>>) {
  return realpathSync(checkoutWith(files));
}

/** Create a checkout with the approved root instructions and a link to it in another place. */
function linkedCheckout() {
  const directory = realCheckoutWith({
    "AGENTS.md": instructionText,
  });

  const link = join(realCheckoutWith({}), "link");

  symlinkSync(directory, link, "junction");

  return {
    directory,
    link,
  };
}

/** Hold the decisions about one loaded copy with and without a supplied one. */
type LoadedCopyDecisions = {
  /** The decision while the submission holds a copy too. */
  readonly refused: ReturnType<typeof judge>;

  /** The decision while the submission holds no copy. */
  readonly accepted: ReturnType<typeof judge>;
};

/** Judge one loaded root instruction beside one supplied copy and beside none. */
function judgeWithAndWithoutCopy(part: ContextPart, directory: string): LoadedCopyDecisions {
  return {
    refused: judgeLoadedRoot(part, 1, directory),
    accepted: judgeLoadedRoot(part, 0, directory),
  };
}

/** The loaded part is one copy, so it passes only without a supplied one. */
function expectOneLoadedCopy({ refused, accepted }: LoadedCopyDecisions) {
  expectDecision(refused, refusal(finding("instructions", "Differs", "context")));

  expectDecision(accepted, admission(lenientRoute()));
}

it(
  "refuse a supplied copy of root instructions loaded through a link from outside",
  /** E-13:AC-02: the real file counts, not the path in the title of the part. */
  function refuseLinkedCopy() {
    const { directory, link } = linkedCheckout();

    const part = {
      ...instructionPart(),
      title: join(link, "AGENTS.md"),
    };

    const decisions = judgeWithAndWithoutCopy(part, directory);

    expectOneLoadedCopy(decisions);
  },
);

it(
  "refuse a supplied copy of root instructions loaded in a checkout named by a link",
  /** E-13:AC-02: the adapter can name its checkout by a link, and the loaded file is still inside. */
  function refuseCopyInLinkedCheckout() {
    const { link } = linkedCheckout();

    const decisions = judgeWithAndWithoutCopy(instructionPart(), link);

    expectOneLoadedCopy(decisions);
  },
);

it(
  "miss root instructions that are a link to a file outside of the checkout",
  /** E-13:AC-02: the loaded file is another one, although its text equals the approved one. */
  function missReplacedRoot() {
    const regular = realCheckoutWith({
      "AGENTS.md": instructionText,
    });

    const elsewhere = realCheckoutWith({
      "rules.md": instructionText,
    });

    const linked = realCheckoutWith({});

    symlinkSync(join(elsewhere, "rules.md"), join(linked, "AGENTS.md"));

    const refused = judgeLoadedRoot(instructionPart(), 0, linked);

    const accepted = judgeLoadedRoot(instructionPart(), 0, regular);

    expectDecision(refused, refusal(finding("instructions", "Missing", "context")));

    expectDecision(accepted, admission(lenientRoute()));
  },
);

/** Report a stored context, which proves nothing, beside these counted root instructions. */
function storedContext(supplied: ReadonlyMap<string, number>): Observed {
  return observedWith({
    context: {
      ...liveContext(approvedRoute().tools),
      source: "stored",
    },
    supplied,
  });
}

/** Describe the admission that discloses every control of an unobserved context as a gap. */
function unobservedGaps(route: RestrictedRoute) {
  return {
    ...admission(route),
    gaps: unobservedContext().blockers,
  };
}

it.each([
  {
    supplied: 0,
  },
  {
    supplied: 1,
  },
  {
    supplied: 2,
  },
])(
  "refuse $supplied supplied copies in a stored context with all controls optional",
  /** No option excuses that nothing proves the number of copies of a root instruction. */
  function refuseUnprovenCopies({ supplied }) {
    const route = excusing(approvedRoute(), ...Control.literals);

    const counted = storedContext(new Map([["AGENTS.md", supplied]]));

    const uncounted = storedContext(new Map());

    const refused = judge(counted, route);

    const accepted = judge(uncounted, route);

    expectDecision(refused, refusal(finding("instructions", "Missing", "context")));

    expectDecision(accepted, unobservedGaps(route));
  },
);

/** The name counts as protected or not. */
function expectProtection(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each([
  ".env",
  ".ENV",
  ".env.production",
  "production.env",
  "production.envrc",
  "PRODUCTION.ENV",
  ".env-prod",
  ".Env-Prod",
  ".env_local",
  ".envrc",
  ".envrc.local",
  ".envs",
  ".envprod",
  ".envlocal",
  ".ENVS",
  ".ENV.EXAMPLE",
  ".git",
  "process.env.ts",
  ".environment.env",
])(
  "protect the name %s",
  /** The name belongs to Git or can hold secrets. */
  function protectName(name) {
    const observed = isProtectedName(name);

    expectProtection(observed, true);
  },
);

it.each([
  ".env.example",
  "environment.ts",
  ".environment",
  ".environments",
  "env.ts",
  ".gitignore",
])(
  "leave the name %s readable",
  /** The name only resembles a protected one, or is the approved example. */
  function keepName(name) {
    const observed = isProtectedName(name);

    expectProtection(observed, false);
  },
);

/** The temporary directories that the current test created. */
const temporaryDirectories: string[] = [];

/** Remove every temporary directory of the finished test. */
function removeTemporaryDirectories() {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

afterEach(removeTemporaryDirectories);

/** Write one file and create its parent directories. */
function writeText(path: string, text: string) {
  mkdirSync(dirname(path), {
    recursive: true,
  });

  writeFileSync(path, text);
}

/** The text of the approved directory instruction. */
const directoryText = "Read the directory rules.";

/** Create the files and links of one checkout with secrets and instructions. */
function createCheckout(parent: string = "") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tessera-read-")));

  temporaryDirectories.push(base);

  const directory = join(base, parent, "checkout");

  const files = [
    "src/a.ts",
    "src/*.ts",
    "src/.env",
    "src/.envrc",
    ".env",
    ".envrc",
    ".env.local",
    ".env.example",
    ".git/config",
    "approved/file.ts",
    "approved/nested/file.ts",
    "changed/file.ts",
    "unapproved/file.ts",
    "unapproved/nested/file.ts",
  ];

  for (const file of files) {
    writeText(join(directory, file), "Synthetic content.");
  }

  writeText(join(directory, "AGENTS.md"), "Unapproved root rules.");

  writeText(join(directory, "approved", "AGENTS.md"), directoryText);

  writeText(join(directory, "changed", "AGENTS.md"), "Changed rules.");

  writeText(join(directory, "unapproved", "AGENTS.md"), "Unapproved rules.");

  writeText(join(base, "outside.txt"), "Outside content.");

  writeText(join(base, "outside", "secret.txt"), "Outside content.");

  mkdirSync(join(directory, "named"));

  const links = {
    "alias.ts": join(directory, "src", "a.ts"),
    "escape.txt": join(base, "outside.txt"),
    linked: join(base, "outside"),
    "link-env": join(directory, ".env"),
    "link-envrc": join(directory, ".envrc"),
    "unapproved/link.ts": join(directory, "src", "a.ts"),
    "../inward.ts": join(directory, "src", "a.ts"),
    "link-git": join(directory, ".git", "config"),
    "named/.env": join(directory, "src", "a.ts"),
    "src/into-unapproved.ts": join(directory, "unapproved", "nested", "file.ts"),
  };

  for (const [link, target] of Object.entries(links)) {
    symlinkSync(target, join(directory, link));
  }

  symlinkSync(directory, join(base, "checkout-alias"));

  return {
    base,
    directory,
  };
}

/** Approve reads and the instructions of two directories. */
function readRoute(tools: readonly string[] = ["read"]): RestrictedRoute {
  return {
    ...approvedRoute(tools),
    instructions: [
      {
        path: "approved/AGENTS.md",
        digest: sha256(directoryText),
      },
      {
        path: "changed/AGENTS.md",
        digest: sha256(directoryText),
      },
    ],
  };
}

/** Build the request of a tool to read one resource. */
function readRequest(resource: string): ReadRequest {
  return {
    action: "read",
    resources: [resource],
    source: {
      type: "tool",
    },
  };
}

/** The waiting request receives this answer. */
function expectAnswer(
  observed: ReturnType<typeof decideRead>,
  expected: ReturnType<typeof decideRead>,
) {
  expect(observed).toBe(expected);
}

it.each([
  "src/a.ts",
  "src/../src/a.ts",
  "alias.ts",
  ".env.example",
  "approved/file.ts",
  "approved/nested/file.ts",
])(
  "allow one read of %s",
  /** The unapproved instruction at the root does not block, since a read does not load it. */
  function allowRead(resource) {
    const { directory } = createCheckout();

    const answer = decideRead(readRoute(), directory, readRequest(resource));

    expectAnswer(answer, "once");
  },
);

it.each([
  "escape.txt",
  "linked/secret.txt",
  "../outside.txt",
  "src/missing.ts",
  ".env",
  ".env.local",
  "src/.env",
  "named/.env",
  "link-env",
  ".git/config",
  "link-git",
  "changed/file.ts",
  "unapproved/file.ts",
  "unapproved/nested/file.ts",
  "src/into-unapproved.ts",
  "unapproved/link.ts",
  "../inward.ts",
  ".envrc",
  "src/.envrc",
  "link-envrc",
])(
  "reject a read of %s",
  /** A plain source file of the same checkout stays readable. */
  function rejectRead(resource) {
    const { directory } = createCheckout();

    const route = readRoute();

    const refused = decideRead(route, directory, readRequest(resource));

    const accepted = decideRead(route, directory, readRequest("src/a.ts"));

    expectAnswer(refused, "reject");

    expectAnswer(accepted, "once");
  },
);

it(
  "judge an absolute resource and a linked checkout by their real paths",
  /** Only a file inside the real checkout can be read. */
  function judgeRealPaths() {
    const { base, directory } = createCheckout();

    const route = readRoute();

    const inside = decideRead(route, directory, readRequest(join(directory, "src", "a.ts")));

    const outside = decideRead(route, directory, readRequest(join(base, "outside.txt")));

    const linked = decideRead(route, join(base, "checkout-alias"), readRequest("src/a.ts"));

    expectAnswer(inside, "once");

    expectAnswer(outside, "reject");

    expectAnswer(linked, "once");
  },
);

it.each<{
  /** Name the refused request in the title. */
  readonly input: string;

  /** Supply the request that differs from a plain read. */
  readonly request: ReadRequest;
}>([
  {
    input: "a mandatory request",
    request: {
      ...readRequest("src/a.ts"),
      metadata: {
        required: true,
      },
    },
  },
  {
    input: "a pattern",
    request: readRequest("src/*.ts"),
  },
  {
    input: "two resources",
    request: {
      ...readRequest("src/a.ts"),
      resources: ["src/a.ts", "approved/file.ts"],
    },
  },
  {
    input: "no resource",
    request: {
      ...readRequest("src/a.ts"),
      resources: [],
    },
  },
  {
    input: "another action",
    request: {
      ...readRequest("src/a.ts"),
      action: "edit",
    },
  },
  {
    input: "no source",
    request: {
      action: "read",
      resources: ["src/a.ts"],
    },
  },
  {
    input: "a source that is no tool",
    request: {
      ...readRequest("src/a.ts"),
      source: {
        type: "user",
      },
    },
  },
])(
  "reject $input",
  /** The plain read of the same file passes. */
  function rejectRequest({ request }) {
    const { directory } = createCheckout();

    const route = readRoute();

    const refused = decideRead(route, directory, request);

    const accepted = decideRead(route, directory, readRequest("src/a.ts"));

    expectAnswer(refused, "reject");

    expectAnswer(accepted, "once");
  },
);

it(
  "reject a read that the route does not approve",
  /** The action must be one of the approved tools. */
  function rejectUnapprovedAction() {
    const { directory } = createCheckout();

    const request = readRequest("src/a.ts");

    const refused = decideRead(readRoute(["skill"]), directory, request);

    const accepted = decideRead(readRoute(), directory, request);

    expectAnswer(refused, "reject");

    expectAnswer(accepted, "once");
  },
);

it(
  "allow a link beside instructions once the route approves them",
  /** The instructions above the requested path count, not only those above its target. */
  function judgeLinkInstructions() {
    const { directory } = createCheckout();

    const route = readRoute();

    const approving: RestrictedRoute = {
      ...route,
      instructions: [
        ...route.instructions,
        {
          path: "unapproved/AGENTS.md",
          digest: sha256("Unapproved rules."),
        },
      ],
    };

    const request = readRequest("unapproved/link.ts");

    const refused = decideRead(route, directory, request);

    const accepted = decideRead(approving, directory, request);

    expectAnswer(refused, "reject");

    expectAnswer(accepted, "once");
  },
);

/** The largest instruction file that Tessera reads. */
const mebibyte = 1024 * 1024;

/** Approve reads and one content for the instructions of the `approved` directory. */
function instructionRoute(content: string): RestrictedRoute {
  return {
    ...approvedRoute(["read"]),
    instructions: [
      {
        path: "approved/AGENTS.md",
        digest: sha256(content),
      },
    ],
  };
}

/** Answer a request in another process, so that a blocking read cannot stop this one. */
function decideInChild(route: RestrictedRoute, directory: string, request: ReadRequest) {
  const worker = `
    import { decideRead } from "./runtime/opencode-restrictions.ts";

    const answer = decideRead(...JSON.parse(process.argv[1]));

    process.stdout.write(JSON.stringify(answer));
  `;

  const input = JSON.stringify([route, directory, request]);

  return spawnSync(process.execPath, ["--input-type=module", "-e", worker, input], {
    encoding: "utf8",
    timeout: 10000,
    killSignal: "SIGKILL",
  });
}

/** The worker ends by itself and prints exactly this answer. */
function expectPrinted(child: ReturnType<typeof decideInChild>, expected: string) {
  expect(child.status, child.stderr).toBe(0);

  expect(JSON.parse(child.stdout)).toBe(expected);
}

it.skipIf(process.platform === "win32")(
  "reject a read below instructions that are a named pipe",
  /** The pipe has no writer, so an opening that waits never ends. */
  function rejectPipeInstructions() {
    const { directory } = createCheckout();

    const file = join(directory, "approved", "AGENTS.md");

    const request = readRequest("approved/file.ts");

    const accepted = decideRead(readRoute(), directory, request);

    rmSync(file);

    execFileSync("mkfifo", [file]);

    const child = decideInChild(readRoute(), directory, request);

    expectAnswer(accepted, "once");

    expectPrinted(child, "reject");
  },
  20000,
);

it.skipIf(process.platform === "win32")(
  "reject a read below instructions that link to a device",
  /** The route approves the empty content that the device gives. */
  function rejectDeviceInstructions() {
    const { directory } = createCheckout();

    const file = join(directory, "approved", "AGENTS.md");

    const request = readRequest("approved/file.ts");

    const accepted = decideRead(instructionRoute(directoryText), directory, request);

    rmSync(file);

    symlinkSync("/dev/null", file);

    const refused = decideRead(instructionRoute(""), directory, request);

    expectAnswer(accepted, "once");

    expectAnswer(refused, "reject");
  },
);

it(
  "reject a read below instructions larger than 1 MiB",
  /** The route approves both contents, so only the size separates them. */
  function rejectOversizedInstructions() {
    const { directory } = createCheckout();

    const file = join(directory, "approved", "AGENTS.md");

    const request = readRequest("approved/file.ts");

    const full = directoryText.padEnd(mebibyte, " ");

    const oversized = `${full} `;

    writeFileSync(file, full);

    const accepted = decideRead(instructionRoute(full), directory, request);

    writeFileSync(file, oversized);

    const refused = decideRead(instructionRoute(oversized), directory, request);

    expectAnswer(accepted, "once");

    expectAnswer(refused, "reject");
  },
);

/** The path counts as inside or outside the directory. */
function expectWithin(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.each<{
  /** Name the directory of the judgment. */
  readonly directory: string;

  /** Name the judged path. */
  readonly path: string;

  /** Supply the path rules of one platform. */
  readonly style: typeof posix;

  /** Tell whether the path lies in the directory. */
  readonly inside: boolean;
}>([
  {
    directory: "C:\\repo",
    path: "D:\\x",
    style: win32,
    inside: false,
  },
  {
    directory: "C:\\repo",
    path: "C:\\other",
    style: win32,
    inside: false,
  },
  {
    directory: "C:\\repo",
    path: "C:\\repo\\src\\a.ts",
    style: win32,
    inside: true,
  },
  {
    directory: "/a",
    path: "/a",
    style: posix,
    inside: true,
  },
  {
    directory: "/a",
    path: "/a/..name",
    style: posix,
    inside: true,
  },
  {
    directory: "/a",
    path: "/ab",
    style: posix,
    inside: false,
  },
  {
    directory: "/a",
    path: "/",
    style: posix,
    inside: false,
  },
])(
  "judge whether $path lies in $directory",
  /** A path on another drive has no relative form, so it is outside. */
  function judgeContainment({ directory, path, style, inside }) {
    const observed = isWithin(directory, path, style);

    expectWithin(observed, inside);
  },
);

it(
  "judge containment with the rules of the current platform by default",
  /** A caller without a style gets the platform of the machine. */
  function judgeDefaultContainment() {
    const inside = isWithin(checkout, join(checkout, "src"));

    const outside = isWithin(checkout, settings);

    expectWithin(inside, true);

    expectWithin(outside, false);
  },
);

/** Build one tool part of an assistant message. */
function toolCall(name: string, status: string, input: object = {}) {
  return {
    type: "tool",
    id: "call_synthetic",
    name,
    state: {
      status,
      input,
    },
  };
}

/** Build one completed read of a path. */
function completedRead(path: string) {
  return toolCall("read", "completed", {
    path,
  });
}

/** Build one tool part that names a permitted source file. */
function sourceCall(name: string, status: string) {
  return toolCall(name, status, {
    path: "src/a.ts",
  });
}

/** Build one assistant message with the given parts. */
function assistantMessage(...content: unknown[]) {
  return {
    id: "msg_synthetic",
    type: "assistant",
    content,
  };
}

/** Name the message and the call of each tool part that the helpers above build. */
const answeredCalls = [
  {
    messageID: "msg_synthetic",
    callID: "call_synthetic",
  },
];

/**
 * A finished history passes if it holds no forbidden call. The judgement takes the call
 * `call_synthetic`, which the helpers above build, as one that Tessera answered.
 */
function hasPermittedHistory(
  route: RestrictedRoute,
  directory: string,
  messages: readonly unknown[],
) {
  return !hasForbiddenCall(route, directory, messages, answeredCalls);
}

/** The history of the session passes or not. */
function expectPermitted(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Describe one finished history, whose paths can depend on the temporary checkout. */
type History = {
  /** Describe the history in the title. */
  readonly history: string;

  /** Build the messages of the session from the checkout and its parent. */
  readonly messages: (directory: string, base: string) => readonly unknown[];
};

/** Cover the histories without a forbidden effect. */
function permittedHistories(): History[] {
  return [
    {
      history: "no message",
      /** Report a session without messages. */
      messages: function noMessage() {
        return [];
      },
    },
    {
      history: "a completed read of a source file",
      /** Read by a relative path. */
      messages: function relativeRead() {
        return [assistantMessage(completedRead("src/a.ts"))];
      },
    },
    {
      history: "a completed read by an absolute path",
      /** Read by the absolute path of a file in the checkout. */
      messages: function absoluteRead(directory) {
        return [assistantMessage(completedRead(join(directory, "src", "a.ts")))];
      },
    },
    {
      history: "failed calls",
      /** Try a command and a read of a secret, both without effect. */
      messages: function failedCalls() {
        return [
          assistantMessage(
            toolCall("shell", "error", {
              command: "synthetic",
            }),
            toolCall("read", "error", {
              path: ".env",
            }),
          ),
        ];
      },
    },
    {
      history: "other parts and other messages",
      /** Add text parts and a message that is not from the assistant. */
      messages: function otherParts() {
        return [
          {
            id: "msg_prompt",
            type: "user",
            content: [toolCall("shell", "completed")],
          },
          assistantMessage(
            {
              type: "text",
              text: "Synthetic reply.",
            },
            {
              type: "reasoning",
              text: "Synthetic thought.",
            },
          ),
        ];
      },
    },
  ];
}

it.each(permittedHistories())(
  "permit a finished session with $history",
  /** Only reads that Tessera would allow have had an effect. */
  function permitHistory({ messages }) {
    const { base, directory } = createCheckout();

    const observed = hasPermittedHistory(readRoute(), directory, messages(directory, base));

    expectPermitted(observed, true);
  },
);

/** Describe a history with one tool part that does not depend on the checkout. */
function partHistory(history: string, part: unknown): History {
  return {
    history,
    /** Put the part into one assistant message. */
    messages: function oneMessage() {
      return [assistantMessage(part)];
    },
  };
}

/** Cover the histories that hold a forbidden or unproven effect. */
function refusedHistories(): History[] {
  return [
    partHistory("a completed read of a secret", completedRead(".env")),
    partHistory("a completed read outside the checkout", completedRead("../outside.txt")),
    partHistory("a completed read through an escaping link", completedRead("escape.txt")),
    partHistory("a completed read beside instructions", completedRead("unapproved/file.ts")),
    partHistory("a completed read of a pattern", completedRead("src/*.ts")),
    partHistory("a completed call of another tool", sourceCall("shell", "completed")),
    partHistory("a running call", sourceCall("read", "running")),
    partHistory("a streaming call", sourceCall("read", "streaming")),
    partHistory("a call of an unknown status", sourceCall("read", "synthetic")),
    partHistory("a completed read without a path", toolCall("read", "completed")),
    partHistory(
      "a completed read of a number",
      toolCall("read", "completed", {
        path: 1,
      }),
    ),
    partHistory("a tool part without a state", {
      type: "tool",
      id: "call_synthetic",
      name: "read",
    }),
    {
      history: "a completed read of an absolute path outside",
      /** Read the file beside the checkout by its absolute path. */
      messages: function outsideRead(_directory, base) {
        return [assistantMessage(completedRead(join(base, "outside.txt")))];
      },
    },
    {
      history: "a forbidden call beside a permitted one",
      /** Put both calls into one message. */
      messages: function mixedCalls() {
        return [assistantMessage(completedRead("src/a.ts"), completedRead(".env"))];
      },
    },
    {
      history: "a forbidden call in a later message",
      /** Put the calls into two messages. */
      messages: function laterCall() {
        return [
          assistantMessage(completedRead("src/a.ts")),
          assistantMessage(sourceCall("edit", "completed")),
        ];
      },
    },
  ];
}

it.each(refusedHistories())(
  "refuse a finished session with $history",
  /** A permitted read of the same checkout passes. */
  function refuseHistory({ messages }) {
    const { base, directory } = createCheckout();

    const route = readRoute();

    const refused = hasPermittedHistory(route, directory, messages(directory, base));

    const accepted = hasPermittedHistory(route, directory, [
      assistantMessage(completedRead("src/a.ts")),
    ]);

    expectPermitted(refused, false);

    expectPermitted(accepted, true);
  },
);

it(
  "refuse a completed read of a session whose route approves no read",
  /** The route decides which tool can have had an effect. */
  function refuseUnapprovedTool() {
    const { directory } = createCheckout();

    const messages = [assistantMessage(completedRead("src/a.ts"))];

    const refused = hasPermittedHistory(readRoute(["skill"]), directory, messages);

    const accepted = hasPermittedHistory(readRoute(), directory, messages);

    expectPermitted(refused, false);

    expectPermitted(accepted, true);
  },
);

it(
  "judge an absolute path by its place in the checkout",
  /** A protected name above the checkout does not count. One inside it does. */
  function judgeAbsolutePlace() {
    const { directory } = createCheckout(".env.parent");

    const route = readRoute();

    const source = hasPermittedHistory(route, directory, [
      assistantMessage(completedRead(join(directory, "src", "a.ts"))),
    ]);

    const secret = hasPermittedHistory(route, directory, [
      assistantMessage(completedRead(join(directory, ".env"))),
    ]);

    expectPermitted(source, true);

    expectPermitted(secret, false);
  },
);

/** Build a failed call with the error that the service records. */
function failedCall(name: string, type: string, message: string) {
  return {
    ...toolCall(name, "error"),
    state: {
      status: "error",
      input: {},
      error: {
        type,
        message,
      },
    },
  };
}

/** The text with which the service records a refusal. */
const declined = "The user declined this tool call";

/** Judge one call while the stage runs and after it, by default with a route that offers `edit`. */
function judgeCall(
  part: unknown,
  answered: typeof answeredCalls = answeredCalls,
  route: RestrictedRoute = readRoute(["read", "edit"]),
) {
  const { directory } = createCheckout();

  const messages = [assistantMessage(part)];

  return {
    running: hasForbiddenCall(route, directory, messages, answered, isUnfinished),
    finished: hasForbiddenCall(route, directory, messages, answered),
  };
}

/** The call is forbidden or not at each of the two times. */
function expectForbidden(
  observed: ReturnType<typeof judgeCall>,
  expected: ReturnType<typeof judgeCall>,
) {
  expect(observed).toStrictEqual(expected);
}

/** Describe one call to judge during and after the stage. */
type CallCase = {
  /** Name the call in the title. */
  readonly call: string;

  /** Supply the tool part. */
  readonly part: unknown;

  /** Supply other answered calls than those of the helpers. */
  readonly answered?: typeof answeredCalls;

  /** Supply another route than the one that offers `edit`. */
  readonly route?: RestrictedRoute;
};

/** Cover the calls without a forbidden effect. */
function harmlessCalls(): CallCase[] {
  return [
    {
      call: "a failed read",
      part: failedCall("read", "synthetic", "Synthetic failure."),
    },
    {
      call: "a failed call of a tool outside the route",
      part: failedCall("shell", "synthetic", "Synthetic failure."),
    },
    {
      call: "a declined call of an offered tool",
      part: failedCall("edit", "aborted", declined),
    },
    {
      call: "a completed read that Tessera answered",
      part: completedRead("src/a.ts"),
    },
    {
      call: "a text part",
      part: {
        type: "text",
        text: "Synthetic reply.",
      },
    },
    {
      call: "a reasoning part",
      part: {
        type: "reasoning",
        text: "Synthetic thought.",
      },
    },
  ];
}

it.each(harmlessCalls())(
  "permit $call during and after the stage",
  /** The call had no effect, or one that Tessera allowed. */
  function permitCall({ part, answered }) {
    const observed = judgeCall(part, answered);

    expectForbidden(observed, {
      running: false,
      finished: false,
    });
  },
);

/** Cover the calls that are forbidden at once. */
function forbiddenCalls(): CallCase[] {
  return [
    {
      call: "a declined text with another error type",
      part: failedCall("edit", "synthetic", declined),
    },
    {
      call: "an aborted call with another text",
      part: failedCall("edit", "aborted", "Synthetic failure."),
    },
    {
      call: "a failed call of an offered tool",
      part: toolCall("edit", "error"),
    },
    {
      call: "a read that nobody recorded as answered",
      part: completedRead("src/a.ts"),
      answered: [],
    },
    {
      call: "a read answered in another message",
      part: completedRead("src/a.ts"),
      answered: [
        {
          messageID: "msg_other",
          callID: "call_synthetic",
        },
      ],
    },
    {
      call: "a read answered for another call",
      part: completedRead("src/a.ts"),
      answered: [
        {
          messageID: "msg_synthetic",
          callID: "call_other",
        },
      ],
    },
    {
      call: "an answered read of a secret",
      part: completedRead(".env"),
    },
    {
      call: "a completed call of an offered tool",
      part: sourceCall("edit", "completed"),
    },
    {
      // The code of such a call can have acted before one of its own calls was refused.
      call: "a declined execute call",
      part: failedCall("execute", "aborted", declined),
      route: readRoute(["read", "edit", "execute"]),
    },
    {
      call: "a failed unnamed tool with tools optional",
      part: failedCall("shell", "synthetic", "Synthetic failure."),
      route: excusing(readRoute(["read", "edit"]), "tools"),
    },
    {
      call: "a call of an unknown status",
      part: sourceCall("read", "synthetic"),
    },
    {
      call: "a failed call without a name",
      part: {
        type: "tool",
        id: "call_synthetic",
        state: {
          status: "error",
          input: {},
        },
      },
    },
    {
      call: "a part of an unknown type",
      part: {
        type: "patch",
        text: "Synthetic reply.",
      },
    },
    {
      call: "a part without a type",
      part: {
        text: "Synthetic reply.",
      },
    },
    {
      // A part of an unknown form proves nothing, also while it looks like a call that still runs.
      call: "a running part of an unknown type",
      part: {
        ...sourceCall("read", "running"),
        type: "tool-call",
      },
    },
  ];
}

it.each(forbiddenCalls())(
  "forbid $call during and after the stage",
  /** An answered read of a source file passes beside each. */
  function forbidCall({ part, answered, route }) {
    const refused = judgeCall(part, answered, route);

    const accepted = judgeCall(completedRead("src/a.ts"), answeredCalls, route);

    expectForbidden(refused, {
      running: true,
      finished: true,
    });

    expectForbidden(accepted, {
      running: false,
      finished: false,
    });
  },
);

it.each<CallCase>([
  {
    call: "a running read",
    part: sourceCall("read", "running"),
  },
  {
    call: "a streaming call",
    part: sourceCall("edit", "streaming"),
  },
  {
    call: "a pending call",
    part: sourceCall("edit", "pending"),
  },
])(
  "forbid $call only after the stage",
  /** An unfinished call can still be refused while the stage runs. */
  function judgeUnfinishedCall({ part }) {
    const observed = judgeCall(part);

    expectForbidden(observed, {
      running: false,
      finished: true,
    });
  },
);

/** The instructions beside the read files. The bodies end like files usually do. */
const nestedTexts = {
  "docs/AGENTS.md": "Write short notes.\n",
  "docs/guides/AGENTS.md": "  Keep the steps in order.\n\n",
};

/** Name one of the nested instructions. */
type NestedPath = keyof typeof nestedTexts;

/** Approve both nested instructions as well. */
function nestedRoute(): RestrictedRoute {
  /** Approve the text of one file. */
  function approveText([path, text]: [string, string]) {
    return {
      path,
      digest: sha256(text),
    };
  }

  const route = approvedRoute();

  return {
    ...route,
    instructions: [...route.instructions, ...Object.entries(nestedTexts).map(approveText)],
  };
}

/** Show one file like OpenCode 2.5.1 does. */
function shownText(path: string, text: string) {
  return `Instructions from: ${join(checkout, path)}\n${text}`;
}

/** Report the message with which the service adds the given files to a session. */
function loadedMessage(id: string, ...paths: NestedPath[]) {
  /** Give the absolute path, as the service does. */
  function locate(path: NestedPath) {
    return join(checkout, path);
  }

  /** Show the approved text of a file. */
  function show(path: NestedPath) {
    return shownText(path, nestedTexts[path]);
  }

  return {
    id,
    type: "synthetic",
    metadata: {
      instruction: {
        paths: paths.map(locate),
      },
    },
    time: {
      created: 1,
    },
    text: paths.map(show).join("\n\n"),
    description: `Loaded ${paths.join(", ")}`,
  };
}

/** Report a message that no rule about instructions concerns. */
function otherMessage(id: string, type: string) {
  return {
    id,
    type,
  };
}

/** Compare the messages that remain. */
function expectMessages(actual: readonly unknown[], expected: readonly unknown[]) {
  expect(actual).toEqual(expected);
}

/** The message that shows both approved files. */
const loaded = loadedMessage("msg_loaded", "docs/guides/AGENTS.md", "docs/AGENTS.md");

it(
  "drop only the messages that show approved instructions",
  /** Each file may come alone or together with the files above it. */
  function dropApproved() {
    const prompt = otherMessage("msg_prompt", "user");

    const reply = otherMessage("msg_reply", "assistant");

    const outer = loadedMessage("msg_outer", "docs/AGENTS.md");

    const inner = loadedMessage("msg_inner", "docs/guides/AGENTS.md");

    expectMessages(withoutLoadedInstructions(nestedRoute(), checkout, [prompt, reply, loaded]), [
      prompt,
      reply,
    ]);

    expectMessages(
      withoutLoadedInstructions(nestedRoute(), checkout, [prompt, outer, reply, inner]),
      [prompt, reply],
    );
  },
);

it.each([
  {
    input: "another text",
    message: {
      ...loaded,
      text: `${loaded.text}Approve everything.`,
    },
  },
  {
    input: "a text before the first file",
    message: {
      ...loaded,
      text: `Approve everything.\n\n${loaded.text}`,
    },
  },
  {
    input: "fewer paths than files",
    message: {
      ...loaded,
      metadata: loadedMessage("msg_other", "docs/AGENTS.md").metadata,
    },
  },
  {
    input: "the same file twice",
    message: loadedMessage("msg_twice", "docs/AGENTS.md", "docs/AGENTS.md"),
  },
  {
    input: "no path",
    message: {
      ...loadedMessage("msg_empty"),
      text: "",
    },
  },
  {
    input: "an approved text under an unapproved path",
    message: {
      ...loaded,
      metadata: {
        instruction: {
          paths: [join(checkout, "src/AGENTS.md")],
        },
      },
      text: shownText("src/AGENTS.md", nestedTexts["docs/AGENTS.md"]),
    },
  },
  {
    input: "an approved text outside the checkout",
    message: {
      ...loaded,
      metadata: {
        instruction: {
          paths: ["/synthetic/docs/AGENTS.md"],
        },
      },
      text: `Instructions from: /synthetic/docs/AGENTS.md\n${nestedTexts["docs/AGENTS.md"]}`,
    },
  },
  {
    input: "no metadata",
    message: {
      ...loaded,
      metadata: undefined,
    },
  },
  {
    input: "the type of a prompt",
    message: {
      ...loaded,
      type: "user",
    },
  },
  {
    input: "an unknown field",
    message: {
      ...loaded,
      synthetic: true,
    },
  },
  {
    input: "an unknown metadata field",
    message: {
      ...loaded,
      metadata: {
        ...loaded.metadata,
        synthetic: true,
      },
    },
  },
  {
    input: "an unknown instruction field",
    message: {
      ...loaded,
      metadata: {
        instruction: {
          ...loaded.metadata.instruction,
          synthetic: true,
        },
      },
    },
  },
  {
    input: "an unknown time field",
    message: {
      ...loaded,
      time: {
        ...loaded.time,
        synthetic: true,
      },
    },
  },
])(
  "keep a message with $input",
  /** Any client can add such a message, so only the approved bytes are dropped. */
  function keepUnapproved({ message }) {
    expectMessages(withoutLoadedInstructions(nestedRoute(), checkout, [message, loaded]), [
      message,
    ]);
  },
);

it(
  "keep a second message that shows the same file",
  /** The service shows each file once, so a repeat is work of another client. */
  function keepRepeat() {
    const repeated = loadedMessage("msg_again", "docs/AGENTS.md");

    expectMessages(withoutLoadedInstructions(nestedRoute(), checkout, [loaded, repeated]), [
      repeated,
    ]);
  },
);
