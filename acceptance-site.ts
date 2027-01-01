import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Struct } from "effect";
import { owesCall } from "./acceptance-model-fixture.ts";
import { controlledStudy } from "./acceptance-study-fixture.ts";
import type { GuidedHost } from "./guided.ts";
import { issueServers } from "./memory/repository-issue-fixture.ts";
import { issueSource, type SavedIssue } from "./memory/repository-issue.ts";
import type { BriefReview, Reading } from "./memory/task-brief.ts";
import { fixture, type Scenario } from "./runtime/service-fixture.ts";
import { fixtureGit } from "./workspace/git-fixture.ts";

/** Name the branches and files of the temporary project. */
export const layout = {
  target: "integration",
  source: "change",
  specification: "specs",
  tracked: "fixture.txt",
  check: "check.mjs",
} as const;

/** Name each content that the tracked file can have in a test. */
export const trackedContent = {
  /** The first commit has this content, and the check refuses it. */
  pending: "pending",

  /** The scripted model writes this content, and the check accepts no other one. */
  approved: "approved",

  /** A case puts this content in the place of the present one, and the check refuses it too. */
  edited: "edited by the test",
} as const;

const checkScript = `import { readFileSync } from "node:fs";

process.exitCode = readFileSync("${layout.tracked}", "utf8") === "${trackedContent.approved}" ? 0 : 1;
`;

/** Commit the project on `main` and leave the target branch at the same revision. */
export function prepareProject(directory: string) {
  /** Run Git in the project and return its trimmed output. */
  function git(...args: string[]) {
    return fixtureGit(dirname(directory), directory, ...args).trim();
  }

  mkdirSync(join(directory, layout.specification));

  writeFileSync(join(directory, layout.specification, "change.md"), "The fixture is approved.\n");

  writeFileSync(join(directory, ".gitignore"), "/.tessera/local/\n");

  writeFileSync(join(directory, layout.tracked), trackedContent.pending);

  writeFileSync(join(directory, layout.check), checkScript);

  git("init", "-q", "-b", "main");

  git("add", ".gitignore", layout.specification, layout.tracked, layout.check);

  const author = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];

  git(...author, "commit", "-qm", "fixture");

  git("branch", layout.target);

  return {
    directory,
    git,
    base: git("rev-parse", "HEAD"),
  };
}

/** Describe the check script once, for its observations and for the installation. */
export const trackedCheck = {
  criterion: "tracked",
  tool: "tracked",
  command: ["node", layout.check],
} as const;

/** Receive the checkout and the candidate that one check judges. */
export type CheckPlan = Parameters<GuidedHost["test"]>[0];

/** Run the check script in the checkout. Any exit code but zero fails the check. */
export function runCheck({ candidate, trial, directory }: CheckPlan) {
  const { status } = spawnSync(process.execPath, [layout.check], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
    },
    timeout: 10000,
  });

  return Promise.resolve([
    {
      ...trackedCheck,
      observation: trial,
      trial,
      candidate,
      source: "fresh",
      operation: "completed",
      check: status === 0 ? "passed" : "failed",
      failures: [],
    },
  ]);
}

/** Recognize the observation of a check that accepted the content. */
function hasPassed({ check }: Awaited<ReturnType<typeof runCheck>>[number]) {
  return check === "passed";
}

/** Name the moment at which the host program loses the access to advance the run. */
export type Withdrawal =
  /** Directly before the commit. */
  | "commit"
  /** After the commit, directly before the source branch names it. */
  | "source"
  /** After the source branch names the commit, directly before the check is repeated. */
  | "recheck";

/**
 * Keep the edit and the loss of access that follow the stored end of a successful run. The member
 * `allow` of the returned host carries both: a step does not call `allow` between a passed check and
 * the stored end, so the next call comes after that end. This call always precedes the commit,
 * because a step returns only a ticket, and `readGuided` asks `allow` before it tells how the run
 * ended. The host program compares the checkout with the checked content only after that.
 */
export function controlledEnd(guided: GuidedHost, { git, base }: Pick<Site, "git" | "base">) {
  let passedCheckout: string | undefined;
  let isEditDue = false;
  let edit: ((directory: string) => void) | undefined;
  let withdrawal: Withdrawal | undefined;

  /** Run the check script, and remember the checkout only if it passed. */
  async function test(plan: CheckPlan) {
    const observations = await runCheck(plan);

    passedCheckout = observations.every(hasPassed) ? plan.directory : undefined;

    isEditDue = true;

    return observations;
  }

  /** Edit the checkout at the first call after a passed check. */
  function editOnce(checkout: string) {
    if (!isEditDue) {
      return;
    }

    isEditDue = false;

    edit?.(checkout);

    edit = undefined;
  }

  /** Let Git tell whether the moment has come, so that the number of earlier calls does not count. */
  function isWithdrawn(checkout: string) {
    switch (withdrawal) {
      case "commit":
        return true;
      case "source":
        return git("-C", checkout, "rev-parse", "HEAD") !== base;
      case "recheck":
        return git("branch", "--list", layout.source) !== "";
      case undefined:
        return false;
    }
  }

  /** Make the edit that is due, then refuse what was withdrawn and answer the rest like the host. */
  function allow(...question: Parameters<GuidedHost["allow"]>) {
    if (passedCheckout === undefined) {
      return guided.allow(...question);
    }

    editOnce(passedCheckout);

    const [, action] = question;

    const isRefused = action === "advance" && isWithdrawn(passedCheckout);

    return isRefused ? false : guided.allow(...question);
  }

  const host: GuidedHost = {
    ...guided,
    test,
    allow,
  };

  return {
    host,

    /** Edit the checkout once, between the stored end of the next successful run and its commit. */
    editBeforeCommit(change: (directory: string) => void) {
      edit = change;
    },

    /** Refuse `advance` from this moment on. Every other question keeps its answer. */
    withdrawAdvance(moment: Withdrawal) {
      withdrawal = moment;
    },
  };
}

/** Choose the reply of the model to one request. */
type Respond = Scenario["respond"];

/** Choose the OpenCode settings of a project. The fixture adds the local model to them. */
type ChooseSettings = (directory: string) => object;

/** Permit every tool everywhere. */
function permitEverything() {
  return {
    permissions: [
      {
        action: "*",
        resource: "*",
        effect: "allow",
      },
    ],
  };
}

/**
 * Let the model write the tracked file once in each session that received the approved plan, and the
 * findings once in each session of the study.
 */
function controlledModel(
  study: ReturnType<typeof controlledStudy>,
  chooseSettings: ChooseSettings,
) {
  let assigned: string | undefined;
  let planRequests = 0;
  let studyRequests = 0;
  let release = Promise.resolve();

  /** Remember the plan as the JSON text of a model request contains it. */
  function assign(plan: string) {
    assigned = JSON.stringify(plan).slice(1, -1);
  }

  /** Tell whether a request contains the assigned plan. Before the first plan none does. */
  function receivedPlan(body: string) {
    return assigned !== undefined && body.includes(assigned);
  }

  /** Write the file, or finish the turn with the text `Done`. */
  function respond(body: string) {
    if (study.belongsToStudy(body)) {
      studyRequests += 1;

      return owesCall(body, "write") ? study.writeFindings(body) : undefined;
    }

    if (!receivedPlan(body)) {
      return undefined;
    }

    planRequests += 1;

    if (!owesCall(body, "write")) {
      return undefined;
    }

    return {
      name: "write",
      arguments: JSON.stringify({
        path: layout.tracked,
        content: trackedContent.approved,
      }),
    };
  }

  /** Keep the configuration outside the project, so that the checkout stays clean. */
  function setup(home: string, directory: string, model: object) {
    const config = join(home, "config", "opencode");

    mkdirSync(config, {
      recursive: true,
    });

    const settings = {
      ...model,
      ...chooseSettings(directory),
    };

    writeFileSync(join(config, "opencode.jsonc"), JSON.stringify(settings));

    return directory;
  }

  let answer: Respond = respond;

  const scenario: Scenario = {
    setup,

    /** Ask the present script, which a test can replace while the service runs. */
    respond: (body) => answer(body),

    /** Delay every reply as long as a test holds the agents. */
    released: () => release,
  };

  return {
    assign,
    scenario,

    /** Keep every agent at work from now on until this promise resolves. */
    holdAgent(until: Promise<void>) {
      release = until;
    },

    /** Put another script in front of the usual one, which it receives and can still ask. */
    scriptModel(extend: (usual: Respond) => Respond) {
      answer = extend(respond);
    },

    /**
     * Count the model requests that carried the approved plan since the service started. A title
     * request counts too if it quotes the plan. A request of a study never counts here, and neither
     * does one that a script of `scriptModel` answers without the usual one.
     */
    agentRequests: () => planRequests,

    /**
     * Count the model requests of a study since the service started, which are those that name its
     * private directory. A title request counts too if it quotes the brief. A request that a script
     * of `scriptModel` answers without the usual one does not count.
     */
    studyRequests: () => studyRequests,
  };
}

/** Receive the running OpenCode service. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

/** Hold a service that runs until `close` is called. */
type Running = {
  /** Supply the connection of the service. */
  readonly service: Service;

  /** Stop the service and wait until its processes and files are gone. */
  readonly close: () => Promise<void>;
};

/** Turn the callback of the service fixture into a pair of open and close. */
function startService(scenario: Scenario) {
  return new Promise<Running>(
    /** Resolve once the service runs, and reject if it cannot start. */
    function openService(resolve, reject) {
      /** Keep the callback pending, because the service stops when it returns. */
      function holdService(service: Service) {
        return new Promise<void>(
          /** Hand over the running service, and stay pending until `close` is called. */
          function waitForClose(finish) {
            /** Let the callback return, then wait for the cleanup. */
            function close() {
              finish();

              return running;
            }

            resolve({
              service,
              close,
            });
          },
        );
      }

      const running = fixture(holdService, scenario);
      running.catch(reject);
    },
  );
}

/** Read the first statement as the requirement and every other one as background. */
function readingOf(_statement: unknown, at: number): Reading {
  if (at > 0) {
    return {
      at,
      kind: "context",
    };
  }

  return {
    at,
    kind: "requirement",
    topic: "goal",
    value: "kept",
  };
}

/** Cover every statement of the captured version, so that nothing stays unclear. */
function trustedReview(saved: SavedIssue): BriefReview {
  return {
    version: saved.contentVersion,
    entries: saved.statements.map(readingOf),
  };
}

/** Open the controlled issue server and name the one issue that the route starts from. */
export const openIssues = Effect.fn(function* () {
  const servers = yield* issueServers();

  const lookup = servers.lookup(servers.github.alias);

  /** Read issues of the controlled server as the permitted account. */
  function issues() {
    return issueSource(servers.host(), lookup, trustedReview);
  }

  return {
    issues,
    issue: lookup.reference,
  };
});

/** Open everything that survives a new database connection: service, project and issue server. */
export const openSite = Effect.fn(function* (chooseSettings: ChooseSettings = permitEverything) {
  const study = controlledStudy();

  const model = controlledModel(study, chooseSettings);

  /** Start OpenCode with the scripted model. */
  function start() {
    return startService(model.scenario);
  }

  /** Stop the service when the scope closes, and wait for its cleanup. */
  function stop({ close }: Running) {
    return Effect.promise(close);
  }

  const { service } = yield* Effect.acquireRelease(Effect.promise(start), stop);

  const project = prepareProject(service.options.directory);

  const source = yield* openIssues();

  return {
    ...project,
    ...source,
    ...Struct.pick(model, ["assign", "agentRequests", "studyRequests", "holdAgent", "scriptModel"]),
    options: service.options,
    study: study.open(project.directory),
    answerStudy: study.answerStudy,
  };
});

/** Receive the parts that survive a new database connection. */
export type Site = Omit<
  Effect.Success<ReturnType<typeof openSite>>,
  /** Leave out the switch that delays a controlled model. */
  | "holdAgent"
  /** Leave out the switch that replaces its script. */
  | "scriptModel"
>;

/** Start the line in which Git names a checkout. */
const checkoutLabel = "worktree ";

/** Recognize the line that names a checkout. */
function namesCheckout(line: string) {
  return line.startsWith(checkoutLabel);
}

/** Take the path from the line that names a checkout. */
function checkoutPath(line: string) {
  return line.slice(checkoutLabel.length);
}

/**
 * List the checkouts of a project.
 * @param site Git of the project.
 * @returns Their paths. Git lists the main one first and every other one after it.
 */
export function checkoutsOf({ git }: Pick<Site, "git">) {
  const lines = git("worktree", "list", "--porcelain").split("\n");

  return lines.filter(namesCheckout).map(checkoutPath);
}

/**
 * Find the second checkout of a project, whoever added it. It belongs to a run only if no case has
 * added a checkout before that run began.
 * @param site Git of the project.
 * @returns The path of the checkout. It throws if the project has only its main one.
 */
export function isolatedCheckout(site: Pick<Site, "git">) {
  const [, created] = checkoutsOf(site);
  if (created === undefined) {
    throw Error("No run has a checkout of its own");
  }

  return created;
}
