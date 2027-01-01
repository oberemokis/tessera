/**
 * Assertions and faults that the suites of the final route share. Every helper that asserts begins
 * with `expect`. Every other one asserts nothing: it injects something into the steps, the
 * installation, the model, the project or the database and says what it changes, or it reads what an
 * assertion or a fault needs.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
  type DeliveryScope,
  type Installation,
  RouteStopped,
  type Step,
  type Steps,
  type StopReason,
} from "./acceptance.ts";
import { liveSettings } from "./acceptance-live-site.ts";
import { owesCall, toolResults } from "./acceptance-model-fixture.ts";
import {
  artifactsOf,
  type CheckReplacement,
  observeChecks,
  type observeSteps,
  type OpenedSite,
  pending,
  reservedDelivery,
  type StoredDigest,
  storedTexts,
  type World,
} from "./acceptance-scenario-fixture.ts";
import { layout, type Site, trackedContent } from "./acceptance-site.ts";
import { studyDirectory } from "./acceptance-study-fixture.ts";
import { revokeDelivery } from "./acceptance-terms-fixture.ts";
import type { Facts } from "./policies/approval.ts";
import { auditHistory } from "./state/postgres-approvals.ts";
import type { StageArtifact } from "./workflows/artifacts.ts";

/**
 * Require that the route or the study stopped at one step for one reason.
 * @param stopped Failure of the route or of the study.
 * @param at Step that did not finish.
 * @param reason Why it did not finish.
 */
export function expectStopped(stopped: unknown, at: Step, reason: StopReason) {
  expect(stopped).toMatchObject({
    _tag: "RouteStopped",
    at,
    reason,
  });
}

/**
 * Require a stop of the route or of the study, and narrow the failure to it.
 * @param failure Failure of the route or of the study.
 * @returns The same failure.
 */
export function requireStop(failure: unknown) {
  if (!(failure instanceof RouteStopped)) {
    throw Error(`Expected a stop of the route, got ${String(failure)}`);
  }

  return failure;
}

/** Name where and why a route has to stop. */
type Stop = {
  /** Name the step that does not finish. */
  readonly at: Step;

  /** Explain why it does not finish. */
  readonly reason: StopReason;
};

/**
 * Require a stop for one reason before the approver was asked.
 * @param world Opened installation, whose target must not have moved.
 * @param observed Recorded steps of the route.
 * @param stopped Failure of the route.
 * @param stop Step and reason that the stop has to name.
 */
export function expectStoppedUnasked(
  { site }: Pick<World, "site">,
  { asked }: Pick<ReturnType<typeof observeSteps>, "asked">,
  stopped: unknown,
  { at, reason }: Stop,
) {
  expectStopped(stopped, at, reason);

  expect(asked).toEqual([]);

  expectTargetUnmoved(site);
}

/**
 * Require that the target branch still names the first commit.
 * @param site Git and the first commit of the project.
 */
export function expectTargetUnmoved({ git, base }: Pick<Site, "git" | "base">) {
  expect(git("rev-parse", layout.target)).toBe(base);
}

/**
 * Require that the checkout of the operator and `main` are as the project was prepared.
 * @param site Main checkout, Git and the first commit of the project.
 */
export function expectOperatorUnmoved({
  git,
  base,
  directory,
}: Pick<Site, "git" | "base" | "directory">) {
  expect(git("rev-parse", "main")).toBe(base);

  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");

  expect(git("status", "--porcelain")).toBe("");

  expect(readFileSync(join(directory, layout.tracked), "utf8")).toBe(trackedContent.pending);
}

/**
 * Require that no delivery reserved its operation and that the target branch did not move.
 * @param site Main checkout, Git and the first commit of the project.
 */
export function expectNothingDelivered(site: Pick<Site, "directory" | "git" | "base">) {
  expect(reservedDelivery(site)).toBe(false);

  expectTargetUnmoved(site);
}

/**
 * Require that the route named no commit with its source branch.
 * @param site Git of the project.
 */
export function expectNoSourceBranch({ git }: Pick<Site, "git">) {
  expect(git("branch", "--list", layout.source)).toBe("");
}

/**
 * Require a stop before the ledger had a request for the delivery and before the approver was asked.
 * @param stopped Failure of the route.
 * @param asked Terms of every question to the approver, as `observeSteps` records them.
 * @param reason Why the authority of the delivery was refused.
 */
export const expectNoRequest = Effect.fn(function* (
  stopped: unknown,
  asked: readonly DeliveryScope[],
  reason: "Misconfigured" | "NotAccepted",
) {
  const sql = yield* SqlClient.SqlClient;

  expectStopped(stopped, "approval", reason);

  expect(asked).toEqual([]);

  // No public function lists the approvals of a project, so this reads their table. The one row
  // belongs to the plan of the guided run. `expectPendingRequest` in `acceptance-authority.test.ts`
  // shows that the request of a delivery appears in this table too.
  expect(yield* sql`select approval_id from tessera_approvals`).toHaveLength(1);
});

/** Receive the ID of one stored execution. */
type StoredExecution = {
  /** Supply the ID as the database returns it. */
  readonly execution_id: string;
};

/** Take the ID of a stored execution. */
function executionOf({ execution_id }: StoredExecution) {
  return execution_id;
}

/**
 * Read the IDs of every started execution, which the journal holds before a harness belongs to it. A
 * guided run has one too. No public function lists them, so this reads their table.
 * @returns The IDs in no fixed order.
 */
export const storedExecutions = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<StoredExecution>`select execution_id from tessera_executions`;

  return rows.map(executionOf);
});

/**
 * Require that a study stored nothing, kept nothing and started no agent. Use it in an installation
 * that has run no route, because a route leaves executions, texts and kept items too.
 * @param world Installation that the study was given.
 */
export const expectNoStudyBegun = Effect.fn(function* ({
  kept,
  studyRequests,
}: Pick<World, "kept" | "studyRequests">) {
  expect(yield* storedExecutions()).toEqual([]);

  expect(yield* storedTexts()).toEqual([]);

  expect(kept()).toEqual([]);

  expect(studyRequests()).toBe(0);
});

/**
 * Read what the ledger noted about one approval, in the role of an auditor.
 * @param scope Project and request of the approval, as the question to the approver names them.
 * @returns Every event of the request in the order in which the ledger noted it.
 */
export function auditedApproval({
  projectId,
  requestId,
}: Pick<DeliveryScope, "projectId" | "requestId">) {
  return auditHistory(
    requestId,
    Effect.succeed({
      actorId: "ACTOR-audit",
      projectId,
      role: "auditor",
    }),
  );
}

/**
 * Take the tools of the harness, which a case wants to replace or to watch.
 * @param installation Installation whose harness has tools.
 * @returns The operations of the harness. It throws if the installation offers no tools.
 */
export function toolsOf({ harness }: Pick<Installation, "harness">) {
  const { operations } = harness;
  if (!operations) {
    throw Error("The harness of the installation offers no tools");
  }

  return operations;
}

/**
 * Change the tracked file, so that it no longer holds what was there.
 * @param directory Checkout that holds the file.
 */
export function editTrackedFile(directory: string) {
  writeFileSync(join(directory, layout.tracked), trackedContent.edited);
}

/**
 * Give paths of the project attributes of Git. They stay outside of every checkout, so that each one
 * stays clean, and they replace the attributes of an earlier call.
 * @param site Main checkout of the project.
 * @param lines Complete content of the attributes file, whose lines all end with a line break.
 */
export function writeAttributes({ directory }: Pick<Site, "directory">, lines: string) {
  const information = join(directory, ".git", "info");

  mkdirSync(information, {
    recursive: true,
  });

  writeFileSync(join(information, "attributes"), lines);
}

/** Take the only match. A case that loses nothing, or more than it names, would prove nothing. */
function onlyMatch(found: readonly StoredDigest[]) {
  const [match] = found;

  const isOnly = match !== undefined && found.length === 1;
  if (!isOnly) {
    throw Error(`Expected one stored text, found ${found.length}`);
  }

  return match.digest;
}

/**
 * Remove one stored text with its pins and its readers. It changes the tables, because no public
 * function removes evidence before it expires. It fails unless exactly one text has this digest.
 * @param digest SHA-256 hex digest of the text.
 */
export const loseText = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  onlyMatch(yield* sql<StoredDigest>`select digest from tessera_artifacts where digest=${digest}`);

  yield* sql`delete from tessera_readers where digest=${digest}`;

  yield* sql`delete from tessera_evidence where digest=${digest}`;

  yield* sql`delete from tessera_artifacts where digest=${digest}`;
});

/**
 * Remove the stored artifact of one stage like `loseText`. It fails unless exactly one exists.
 * @param stage Tag that the artifact carries.
 */
export const loseArtifact = Effect.fn(function* (stage: StageArtifact["_tag"]) {
  const found = yield* artifactsOf(stage);

  yield* loseText(onlyMatch(found));
});

/**
 * Let the approver refuse every write. A case needs this, because the approver of the fixture allows
 * every write and has no switch for its answer.
 * @param steps Steps whose approver is replaced.
 * @returns The same steps with a refusing approver.
 */
export function refuseDelivery(steps: Steps): Steps {
  return {
    ...steps,

    /** Refuse the write, whatever its terms are. */
    approveDelivery: () => Promise.resolve("reject"),
  };
}

/**
 * Let the authority of every delivery differ from the one that the host resolves.
 * @param installation Installation whose authority is wrapped. It stays as it is.
 * @param replace Turns the facts of the host into the facts for the route, at every reading.
 * @returns The installation for the route.
 */
export function replacingFacts(
  installation: Installation,
  replace: (facts: Facts) => Facts,
): Installation {
  return {
    ...installation,

    /** Let the host answer, then replace the answer. */
    facts(write) {
      return replace(installation.facts(write));
    },
  };
}

/**
 * Let a case withdraw the right to write at a moment of its choice.
 * @param world Installation whose authority is wrapped.
 * @returns The installation for the route, and the function `revoke`. Every reading of the authority
 * after `revoke` lacks the right to write. Until then the installation answers like the given one.
 */
export function revocable({ installation }: Pick<World, "installation">) {
  let isRevoked = false;

  /** Keep the facts of the host, without the right to write once it is revoked. */
  function withholdRevoked(current: Facts) {
    return isRevoked ? revokeDelivery(current) : current;
  }

  /** Let every later reading of the authority lack the right to write. */
  function revoke() {
    isRevoked = true;
  }

  return {
    installation: replacingFacts(installation, withholdRevoked),
    revoke,
  };
}

/**
 * Let the model miss the plan of its run, so that the agent ends its turn without an edit.
 * @param world Site with a scripted model, and the steps whose client starts the run.
 * @returns The steps for the route, and the function `remind`, which teaches the model the plan again.
 */
export function forgettingPlan({ site, steps }: Pick<World, "site" | "steps">) {
  let plan: string | undefined;

  /** Take the step, and hide the plan that the start has just taught the model. */
  const client: Steps["client"] = async (step) => {
    await steps.client(step);

    if (step._tag === "Start") {
      ({ plan } = step);

      site.assign("No run of this case has this plan.");
    }
  };

  /** Teach the model the plan of the latest start. Without a start there is nothing to teach. */
  function remind() {
    if (plan === undefined) {
      throw Error("No client started a run");
    }

    site.assign(plan);
  }

  const forgetful: Steps = {
    ...steps,
    client,
  };

  return {
    steps: forgetful,
    remind,
  };
}

/**
 * Let the check script fail once for a real reason and then pass. The agent misses its plan in the
 * first attempt and changes nothing. It knows the plan again before the run asks for a correction.
 * @param world Installation with a scripted model and at least two attempts, which is the default.
 * @returns The installation and the steps for the route, and the number of checks so far.
 */
export function failFirstCheck(world: World) {
  const { steps, remind } = forgettingPlan(world);

  /** Run the real check, then show the plan to the model again. */
  const remindAfterCheck: CheckReplacement = async (_plan, run) => {
    const observations = await run();

    remind();

    return observations;
  };

  const { installation, judged } = observeChecks(world.installation, {
    at: 1,
    answer: remindAfterCheck,
  });

  return {
    installation,
    steps,

    /** Count every check, including the one that the route repeats at the commit. */
    checks: () => judged.length,
  };
}

/**
 * Keep every agent of a site at work until the returned function runs. The end of the scope releases
 * them too, because the service waits for the model before it can stop.
 * @param site Site whose scripted model is held.
 * @returns The function that releases the agents.
 */
export const holdAgents = Effect.fn(function* ({ holdAgent }: Pick<OpenedSite, "holdAgent">) {
  const { done, settle } = pending();

  holdAgent(done);

  /** Release the agents when the scope closes, even if the case never did. */
  function releaseAtEnd() {
    return Effect.sync(settle);
  }

  yield* Effect.addFinalizer(releaseAtEnd);

  return settle;
});

/** Name the tool of OpenCode that removes a checkout. */
const removalTool = "opencode_worktree_remove";

/**
 * Give OpenCode the settings of a live run with the scripted model. Pass it to `openSite`.
 * @param directory Main checkout of the project.
 * @returns The settings, without the address of the model, which the site adds.
 */
export function liveRules(directory: string) {
  return liveSettings({
    study: studyDirectory(directory),
    model: {
      id: "fixture",
      providerID: "probe",
    },

    // One request calls the tool and the next one ends the turn.
    steps: 4,
  });
}

/**
 * Let the model ask OpenCode once in each session to remove a checkout. This function adds the
 * checkout itself, so that the call can never name the project or the checkout of a run. From then on
 * `isolatedCheckout` can find this checkout instead of the one of a run.
 * @param site Site whose script is replaced, opened with `openSite(liveRules)`.
 * @returns The path of the added checkout, and what OpenCode answered to the calls. No answer means
 * that OpenCode did not offer the tool or that no agent has worked yet.
 */
export function askForRemoval({ directory, git, scriptModel }: OpenedSite) {
  const checkout = join(dirname(directory), "removable");

  const answers: unknown[] = [];

  git("worktree", "add", "--quiet", "--detach", checkout, "main");

  scriptModel(
    /** Put the call for the removal in front of the usual script. */
    function scriptRemoval(usual) {
      /** Keep the answers of OpenCode, and call the tool before anything else. */
      return function respond(body) {
        answers.push(...toolResults(body));

        if (!owesCall(body, removalTool)) {
          return usual(body);
        }

        return {
          name: removalTool,
          arguments: JSON.stringify({
            directory: checkout,
          }),
        };
      };
    },
  );

  return {
    checkout,

    /** List the answers in the order in which the model received them. */
    answers: () => [...answers],
  };
}
