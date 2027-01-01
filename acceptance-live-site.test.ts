import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { findHome, liveSettings, type Refused } from "./acceptance-live-site.ts";
import { layout } from "./acceptance-site.ts";

/** Lend a private directory to one action and remove it at every end. */
async function inDirectory<A>(use: (directory: string) => Promise<A>) {
  const directory = mkdtempSync(join(tmpdir(), "tessera-live-site-"));

  try {
    return await use(directory);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** Locate the configuration directory of a home. */
function configurationOf(home: string) {
  return join(home, "config", "opencode");
}

/** Leave the home without a configuration directory. */
function leaveMissing(home: string) {
  return home;
}

/** Give the home an empty configuration directory. */
function leaveEmpty(home: string) {
  mkdirSync(configurationOf(home), {
    recursive: true,
  });

  return home;
}

/** Give the configuration directory one entry. */
function leaveEntry(home: string) {
  leaveEmpty(home);

  writeFileSync(join(configurationOf(home), "opencode.jsonc"), "{}");

  return home;
}

/** Name a home that nobody has prepared. */
function leaveAbsent(directory: string) {
  return join(directory, "absent");
}

/** Pair the state of a home with the answer of `findHome`. */
type HomeCase = {
  /** Describe the home in the title of the case. */
  readonly situation: string;

  /** Bring a directory into this state and name the home to ask for. */
  readonly prepare: (directory: string) => string;

  /** Repeat the reason of the refusal, or nothing for a home that the program takes. */
  readonly reason: string | null;
};

const homeCases: HomeCase[] = [
  {
    situation: "a missing config/opencode",
    prepare: leaveMissing,
    reason: null,
  },
  {
    situation: "an empty config/opencode",
    prepare: leaveEmpty,
    reason: null,
  },
  {
    situation: "an entry in config/opencode",
    prepare: leaveEntry,
    reason: "The directory config/opencode of the OpenCode home must be empty",
  },
  {
    situation: "no directory at all",
    prepare: leaveAbsent,
    reason: "The OpenCode home does not exist",
  },
];

/** Receive the home that the program takes, or the reason of its refusal. */
type Found = {
  /** Hold the path of a taken home. */
  readonly home: string | null;

  /** Hold the reason of a refusal. */
  readonly reason: string | null;
};

/** Describe a taken home. */
function taken(home: string): Found {
  return {
    home,
    reason: null,
  };
}

/** Describe a refusal by its reason. */
function refused({ reason }: Refused): Found {
  return {
    home: null,
    reason,
  };
}

/** Expect the real path of the home or the reason of the refusal. */
function expectHome(observed: Found, expected: Found) {
  expect(observed).toEqual(expected);
}

/** Check whether the program takes a prepared home. */
async function judgesHome({ prepare, reason }: HomeCase) {
  /** Prepare the home, ask for it and note its real path. */
  async function findPrepared(directory: string) {
    const answer = Effect.match(findHome(prepare(directory)), {
      onSuccess: taken,
      onFailure: refused,
    });

    return {
      observed: await Effect.runPromise(answer),
      real: realpathSync(directory),
    };
  }

  const { observed, real } = await inDirectory(findPrepared);

  expectHome(observed, {
    home: reason === null ? real : null,
    reason,
  });
}

test.each(homeCases)("a home with $situation gives the refusal $reason", judgesHome);

const study = "/private/tessera-run/study";

const settings = liveSettings({
  study,
  model: {
    providerID: "claude-agent",
    id: "controlled",
  },
  steps: 7,
});

/** Match a text against a pattern in which `*` stands for any text. */
function matches(pattern: string, value: string) {
  const parts = pattern.split("*").map((part) => part.replaceAll(/[\\^$.+?()[\]{}|]/gu, "\\$&"));

  return new RegExp(`^${parts.join(".*")}$`, "su").test(value);
}

/** Find the effect as OpenCode does: the last rule that matches action and resource wins. */
function effectOf(action: string, resource: string) {
  /** Recognize a rule about this action on this resource. */
  function applies(rule: (typeof settings.permissions)[number]) {
    return matches(rule.action, action) && matches(rule.resource, resource);
  }

  return settings.permissions.filter(applies).at(-1)?.effect;
}

/** Pair one use of a tool with its effect. */
type Use = {
  /** Name the action. */
  readonly action: string;

  /** Name what the action concerns. */
  readonly resource: string;

  /** Name the expected effect. */
  readonly effect: "allow" | "deny";
};

const uses: Use[] = [
  {
    action: "edit",
    resource: layout.tracked,
    effect: "allow",
  },
  {
    action: "edit",
    resource: join(study, "findings.json"),
    effect: "allow",
  },
  {
    action: "edit",
    resource: layout.check,
    effect: "deny",
  },
  {
    action: "edit",
    resource: ".git/config",
    effect: "deny",
  },
  {
    action: "edit",
    resource: ".git/hooks/post-checkout",
    effect: "deny",
  },
  {
    action: "edit",
    resource: "package.json",
    effect: "deny",
  },
  {
    action: "edit",
    resource: join(dirname(study), "notes.md"),
    effect: "deny",
  },
  {
    action: "read",
    resource: layout.check,
    effect: "allow",
  },
  {
    action: "read",
    resource: ".git/config",
    effect: "allow",
  },
  {
    action: "glob",
    resource: "**/*.ts",
    effect: "allow",
  },
  {
    action: "grep",
    resource: "fixture",
    effect: "allow",
  },
  {
    action: "external_directory",
    resource: study,
    effect: "allow",
  },
  {
    action: "external_directory",
    resource: dirname(study),
    effect: "deny",
  },
  {
    action: "shell",
    resource: "git push",
    effect: "deny",
  },
  {
    action: "bash",
    resource: "git push",
    effect: "deny",
  },
  {
    action: "webfetch",
    resource: "https://example.invalid/",
    effect: "deny",
  },
  {
    action: "websearch",
    resource: "tessera",
    effect: "deny",
  },
  {
    action: "opencode_worktree_remove",
    resource: "/private/tessera-run/project",
    effect: "deny",
  },
];

/** Expect this effect of the rules. */
function expectEffect(observed: string | undefined, effect: Use["effect"]) {
  expect(observed).toBe(effect);
}

/** Check one use of a tool under the rules of a live run. */
function judgesUse({ action, resource, effect }: Use) {
  expectEffect(effectOf(action, resource), effect);
}

test.each(uses)("the live settings $effect $action on $resource", judgesUse);

/** Expect the model, the limit of one turn and no shared session. */
function expectRunSettings(observed: typeof settings) {
  expect(observed).toMatchObject({
    model: "claude-agent/controlled",
    agents: {
      build: {
        steps: 7,
      },
    },
    share: "disabled",
  });
}

/** Check the settings besides the permissions. */
function namesModelAndLimit() {
  expectRunSettings(settings);
}

test("the live settings name the model and the limit and share nothing", namesModelAndLimit);
