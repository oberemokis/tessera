import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema as S } from "effect";
import { EngineeringCandidate, fingerprint } from "../workflows/artifacts.ts";
import { criteria, provide, start, testing } from "../workflows/engineering-fixture.ts";
import { allocate, type Project } from "./allocation.ts";
import { checkpoint } from "./checkpoint.ts";
import { deliveryPlan } from "./delivery-plan.ts";
import { git } from "./git-root.ts";
import { registerProject } from "./roots.ts";

/** Create a temporary delivery directory and return its canonical path. */
export function temporaryRoot() {
  return realpathSync(mkdtempSync(join(tmpdir(), "delivery-")));
}

/** Commit the supplied source, ignore rules, and requirements, returning the commit ID. */
async function commit(root: string, text: string) {
  writeFileSync(join(root, "source"), text);

  await git(root, "add", ".gitignore", "source", "specs/req.json");

  await git(root, "commit", "-qm", text);

  return (await git(root, "rev-parse", "HEAD")).trim();
}

/** Create base, proposed, and competing revisions on separate branches and return their IDs. */
async function repository(root: string) {
  await git(root, "init", "-qb", "delivery");

  await git(root, "config", "user.name", "Test");

  await git(root, "config", "user.email", "test@example.invalid");

  writeFileSync(join(root, ".gitignore"), "/.tessera/local/\n");

  mkdirSync(join(root, "specs"));

  writeFileSync(join(root, "specs/req.json"), '{"title":"Original"}');

  const base = await commit(root, "base");

  await git(root, "switch", "-qc", "proposed");

  writeFileSync(join(root, "specs/req.json"), '{"title":"Verified"}');

  const revision = await commit(root, "verified");

  await git(root, "switch", "-qc", "author", base);

  const other = await commit(root, "competing");

  return {
    base,
    revision,
    other,
  };
}

/** Leave staged and unstaged source edits alongside an untracked notes file. */
async function dirty(root: string) {
  writeFileSync(join(root, "source"), "staged");

  await git(root, "add", "source");

  writeFileSync(join(root, "source"), "unstaged");

  writeFileSync(join(root, "notes"), "untracked");
}

/** Build candidate evidence covering requirements, development, testing, and approval by the specified reviewer. */
export function evidence(base: string, revision: string, ownerId = "reviewer") {
  const snapshot = start({
    base,
  });

  const candidate = S.decodeUnknownSync(EngineeringCandidate)({
    project: snapshot.plan.projectId,
    revision,
    inputs: fingerprint([base, revision]),
  });

  const requirements = {
    _tag: "requirements",
    criteria,
    goals: ["Deliver"],
    exclusions: [],
  };

  const changes = [
    {
      id: "REQ",
      securitySensitive: false,
    },
  ];

  const development = {
    _tag: "development",
    candidate,
    changes,
  };

  const review = {
    _tag: "review",
    candidate,
    ownerId,
    role: "code",
    decision: "approve",
    findings: [],
  };

  return provide(snapshot, requirements, development, testing(candidate), review);
}

/** Lease a managed checkout, move it to the revision and archive its untouched content. */
export async function verifiedCheckout(
  project: Project,
  revision: string,
  executionId = "EXEC-delivery",
) {
  const request = {
    taskId: "TASK-delivery",
    executionId,
    base: (await git(project.root, "rev-parse", "HEAD")).trim(),
    dirty: "reject",
    setup: [],
    ownership: "managed",
  };

  const lease = await Effect.runPromise(allocate(project, request, {}));

  await git(lease.path, "switch", "-q", "--detach", revision);

  const artifacts = [fingerprint("evidence")];

  const checkpointId = await Effect.runPromise(
    checkpoint(project, lease, {
      nextStage: "delivery",
      approved: [],
      artifacts,
    }),
  );

  return {
    lease,
    checkpointId,
    artifacts,
  };
}

/** Return a registered project with local edits, delivery inputs, revisions, and matching approval. */
export async function fixture(root: string) {
  const { base, revision, other } = await repository(root);

  const project = await Effect.runPromise(registerProject(root));

  const verified = await verifiedCheckout(project, revision);

  await dirty(root);

  const before = (await git(root, "rev-parse", `${base}:specs`)).trim();

  const after = (await git(root, "rev-parse", `${revision}:specs`)).trim();

  const request = {
    approvalId: "APPROVAL-deliver",
    source: "proposed",
    target: "delivery",
    specification: {
      path: "specs",
      before,
      after,
    },
    engineering: evidence(base, revision),
  };

  const { scope } = deliveryPlan(project, request);

  const decision = {
    result: "valid",
    operationId: "OP-first",
  };

  return {
    project,
    request,
    base,
    revision,
    other,
    verified,
    grant: {
      scope,
      decision,
    },
  };
}
