import { createHash } from "node:crypto";
import { Schema as S } from "effect";
import { projectHarness } from "../core/composition.ts";
import { moveHarness } from "../core/harness-moves.ts";
import { HarnessPlan, type HarnessRun, type Output } from "../core/harness.ts";
import { validRoute } from "./harness.ts";

type Request = Pick<Output, "producer" | "revision"> & {
  projectId: string;
  runId: string;
  stage: string;
};

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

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
    objective: { revision: request.revision, brief: request.stage, selected: [] },
    bounds: { depth: 0, children: 0, concurrency: 1, retries: 0, timeoutMs: 1000 },
    stages: [leaf],
  });
  if (!validRoute(plan)) throw Error("Invalid stage binding");

  return plan;
}

function harness(request: Request): HarnessRun {
  const plan = stagePlan(request);
  const registration = hash("evaluator");
  const digest = hash(JSON.stringify({ plan, registration }));
  const ticket = {
    runId: plan.runId,
    projectId: plan.projectId,
    executionId: plan.executionId,
    digest,
    cursor: 1,
  };

  return { ticket, registration, plan, deadline: 1000, progress: { stop: null, attempts: [] } };
}

/** Complete a real check leaf with the test evaluator's artifact reference. */
export function checkedOutput(request: Request, reference: string) {
  const run = harness(request);
  const started = moveHarness(run, { type: "tick" }, 0);
  if (!started) throw Error("Missing reservation");

  const verdict = { status: "passed", reference } as const;
  const finish = { type: "finish", observation: null, verdict } as const;
  const progress = moveHarness({ ...run, progress: started }, finish, 1);
  if (!progress) throw Error("Missing verdict");

  const { output } = projectHarness({ ...run, progress });
  if (!output) throw Error("Missing checked output");

  return output;
}
