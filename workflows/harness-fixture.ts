import { jsonDigest, sha256 } from "../digest.ts";
import { Schema as S } from "effect";
import { projectHarness } from "../core/composition.ts";
import { moveHarness } from "../core/harness-moves.ts";
import { HarnessPlan, type HarnessRun, type Output } from "../core/harness.ts";
import { validRoute } from "./harness.ts";

/** Specify the producer, revision, project ID, run ID, and stage name. */
type Request = Pick<
  Output,
  /** Identify the check stage that produces the output. */
  | "producer"
  /** Specify the revision that the check plan targets. */
  | "revision"
> & {
  /** Identify the project for the planned check. */
  projectId: string;

  /** Identify the run that carries out the check. */
  runId: string;

  /** Supply the stage name for both the rule and objective brief. */
  stage: string;
};

/** Build a single-check plan and throw on invalid structure or stage bindings. */
function stagePlan(request: Request) {
  const executionId = `EXEC-${request.producer}`;

  const leaf = {
    _tag: "check",
    id: request.producer,
    rule: request.stage,
    grants: ["check"],
    units: 1,
    maxAttempts: 1,
    parent: null,
    input: null,
    when: "always",
    failure: "block",
  };

  const plan = S.decodeUnknownSync(HarnessPlan)({
    schemaVersion: 1,
    projectId: request.projectId,
    runId: request.runId,
    executionId,
    objective: {
      revision: request.revision,
      brief: request.stage,
      selected: [],
    },
    bounds: {
      depth: 0,
      children: 0,
      concurrency: 1,
      retries: 0,
      timeoutMs: 1000,
    },
    stages: [leaf],
  });
  if (!validRoute(plan)) {
    throw Error("Invalid stage binding");
  }

  return plan;
}

/** Initialize a run with a ticket, evaluator registration, deadline, and no attempts. */
function harness(request: Request): HarnessRun {
  const plan = stagePlan(request);

  const registration = sha256("evaluator");

  const digest = jsonDigest({
    plan,
    registration,
  });

  const ticket = {
    runId: plan.runId,
    projectId: plan.projectId,
    executionId: plan.executionId,
    digest,
    cursor: 1,
  };

  return {
    ticket,
    registration,
    plan,
    deadline: 1000,
    progress: {
      stop: null,
      attempts: [],
    },
  };
}

/** Complete a real check leaf with the test evaluator's artifact reference. */
export function checkedOutput(request: Request, reference: string) {
  const run = harness(request);

  const started = moveHarness(
    run,
    {
      type: "tick",
    },
    0,
  );
  if (!started) {
    throw Error("Missing reservation");
  }

  const verdict = {
    status: "passed",
    reference,
  } as const;

  const finish = {
    type: "finish",
    observation: null,
    verdict,
  } as const;

  const progress = moveHarness(
    {
      ...run,
      progress: started,
    },
    finish,
    1,
  );
  if (!progress) {
    throw Error("Missing verdict");
  }

  const { output } = projectHarness({
    ...run,
    progress,
  });
  if (!output) {
    throw Error("Missing checked output");
  }

  return output;
}
