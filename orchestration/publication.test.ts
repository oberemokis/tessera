import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import {
  RepositoryBinding,
  RepositoryInstance,
  RepositoryMapping,
  type Directory,
} from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import type { PublicationReason } from "../policies/branch-publication.ts";
import type { EngineeringSnapshot } from "../workflows/artifacts.ts";
import { start } from "../workflows/engineering-fixture.ts";
import { engineeringRoute } from "../workflows/engineering.ts";
import { evidence } from "../workspace/delivery-fixture.ts";
import { publicationPlan, type PublicationRequest } from "./publication.ts";

const base = "a".repeat(40);

const revision = "b".repeat(40);

const previous = "c".repeat(40);

const instance = S.decodeUnknownSync(RepositoryInstance)({
  id: "forge",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  releases: ["18.6.0"],
  sshHosts: [],
});

const widgets = S.decodeUnknownSync(RepositoryMapping)({
  alias: "widgets",
  instance: "forge",
  path: ["acme", "widgets"],
  repositoryId: "101",
  principalId: "11",
});

const directory: Directory = {
  instances: new Map([[instance.id, instance]]),
  mappings: new Map([[widgets.alias, widgets]]),
};

const destination = S.decodeUnknownSync(RepositoryBinding)({
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId: "PROJECT-journal",
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "101",
  principalId: "11",
});

const source = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  alias: "gadgets",
  repositoryId: "103",
});

/** Ask for the accepted commit on a branch, with some fields replaced. */
function requestFor(changes: Partial<PublicationRequest> = {}): PublicationRequest {
  const engineering = evidence(base, revision);

  return {
    projectId: "PROJECT-journal",
    actorId: "ACTOR-owner",
    requestId: "REQUEST-publish",
    runId: engineering.plan.runId,
    project: {
      root: "/projects/journal",
      common: "/projects/journal/.git",
      device: 1n,
      inode: 2n,
    },
    remote: "fork",
    source,
    destination,
    update: {
      ref: "refs/heads/feature",
      expected: previous,
      revision,
    },
    engineering,
    ...changes,
  };
}

/** Read the reference of an acceptance as the workflow derives it from the record. */
function acceptanceOf(engineering: EngineeringSnapshot) {
  const decision = engineeringRoute(engineering);

  if (decision.status !== "accepted") {
    throw Error("The record has no acceptance");
  }

  return decision.reference;
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "plans the conditional update of one branch for an accepted commit",
  /** Compare every part of the plan with its written value. */
  function planAcceptedCommit() {
    const request = requestFor();

    const plan = Result.getOrThrow(publicationPlan(directory, request));

    const payload =
      '{"version":1,"address":"https://git.example.test/acme/widgets.git",' +
      '"ref":"refs/heads/feature",' +
      `"expected":"${previous}",` +
      `"revision":"${revision}",` +
      `"base":"${base}",` +
      `"acceptance":"${acceptanceOf(request.engineering)}"}`;

    expectEqual(new TextDecoder().decode(plan.payload), payload);

    expectEqual(plan.intent, {
      projectId: "PROJECT-journal",
      actorId: "ACTOR-owner",
      requestId: "REQUEST-publish",
      runId: "RUN-recovery",
      action: "ref.update",
      source,
      sourceRevision: revision,
      destination,
      locator: "refs/heads/feature",
      expected: previous,
      candidate: revision,
      payloadDigest: sha256(payload),
    });

    expectEqual(plan.intent.payloadDigest, sha256(plan.payload));

    expectEqual(plan.address, "https://git.example.test/acme/widgets.git");

    expectEqual(plan.base, base);
  },
);

/** Describe one request that no approval can cover. */
type RefusedPlan = {
  /** Name the cause in the title. */
  readonly cause: string;

  /** Replace the fields of the accepted request that hold the cause. */
  readonly changes: Partial<PublicationRequest>;

  /** Name the reported reason. */
  readonly reason: PublicationReason;
};

/** Drop the first output, so that the replay of the record throws. */
function withoutFirstOutput(engineering: EngineeringSnapshot): EngineeringSnapshot {
  return {
    ...engineering,
    history: engineering.history.slice(1),
  };
}

const tag = {
  ref: "refs/tags/release",
  expected: previous,
  revision,
};

const refusedPlans: readonly RefusedPlan[] = [
  {
    cause: "a tag as ref",
    changes: {
      update: tag,
    },
    reason: "ref",
  },
  {
    cause: "equal commits",
    changes: {
      update: {
        ref: "refs/heads/feature",
        expected: revision,
        revision,
      },
    },
    reason: "unchanged",
  },
  {
    cause: "a record without an acceptance",
    changes: {
      engineering: start({
        base,
      }),
    },
    reason: "unaccepted",
  },
  {
    cause: "a record that accepted another commit",
    changes: {
      engineering: evidence(base, "d".repeat(40)),
    },
    reason: "unaccepted",
  },
  {
    cause: "a record of another project",
    changes: {
      projectId: "PROJECT-other",
    },
    reason: "unaccepted",
  },
  {
    cause: "a record of another run",
    changes: {
      runId: "RUN-other",
    },
    reason: "unaccepted",
  },
  {
    cause: "a record that lacks its first output",
    changes: {
      engineering: withoutFirstOutput(evidence(base, revision)),
    },
    reason: "unaccepted",
  },
  {
    cause: "an alias without an entry",
    changes: {
      destination: {
        ...destination,
        alias: "unknown",
      },
    },
    reason: "destination",
  },
  {
    cause: "a tag as ref and a record without an acceptance",
    changes: {
      update: tag,
      engineering: start({
        base,
      }),
    },
    reason: "ref",
  },
];

test.each(refusedPlans)(
  "refuses to plan $cause",
  /** Compare the reason, beside the same request without the cause. */
  function refusePlan({ changes, reason }) {
    const refused = publicationPlan(directory, requestFor(changes));

    const accepted = publicationPlan(directory, requestFor());

    expectEqual(refused, Result.fail(reason));

    expectEqual(Result.isSuccess(accepted), true);
  },
);
