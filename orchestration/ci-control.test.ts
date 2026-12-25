import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { RepositoryBinding, type RepositoryInstance } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import type { CiDecision } from "../policies/ci-control.ts";
import { githubCi } from "../runtime/github-ci-control.ts";
import { ciPlan } from "./ci-control.ts";

const commit = "a".repeat(40);

const definitionDigest = "d".repeat(64);

const workflowPath = ".github/workflows/inert.yml";

const instance: RepositoryInstance = {
  id: "forge",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v3",
  apiVersion: "2022-11-28",
  releases: ["3.19.0"],
  sshHosts: ["ssh.example.test"],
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
  webOrigin: instance.webOrigin,
  apiRoot: instance.apiRoot,
  apiVersion: instance.apiVersion,
  release: "3.19.0",
  repositoryId: "101",
  principalId: "11",
});

const decision: CiDecision = {
  projectId: "PROJECT-journal",
  adapter: "forge",
  apiRoot: instance.apiRoot,
  repositoryId: "101",
  principalId: "11",
  action: "ci.run",
  workflow: {
    id: "466375730",
    path: workflowPath,
    digest: definitionDigest,
  },
  ref: "main",
  inputs: {
    operation: {
      kind: "identifier",
    },
  },
};

/** Receive one request for a plan. */
type Request = Parameters<typeof ciPlan>[0];

/** Receive a request for a start. */
type Start = Extract<
  Request,
  {
    /** Select a start. */
    readonly action: "ci.run";
  }
>;

/** Receive a request for a retry. */
type Retry = Extract<
  Request,
  {
    /** Select a retry. */
    readonly action: "ci.retry";
  }
>;

/** Receive a request for a cancellation. */
type Cancel = Extract<
  Request,
  {
    /** Select a cancellation. */
    readonly action: "ci.cancel";
  }
>;

const requested = {
  projectId: "PROJECT-journal",
  actorId: "ACTOR-owner",
  requestId: "REQUEST-ci",
  runId: "RUN-a",
  destination,
} as const;

/** Ask to start the workflow at `main`, with some fields replaced. */
function startRequest(changes: Partial<Start> = {}): Start {
  return {
    ...requested,
    action: "ci.run",
    workflowId: "466375730",
    target: {
      kind: "branch",
      ref: "main",
      revision: commit,
    },
    inputs: {
      operation: "op-1",
    },
    ...changes,
  };
}

/** Ask to repeat the first attempt of one run, with some fields replaced. */
function retryRequest(changes: Partial<Retry> = {}): Retry {
  return {
    ...requested,
    action: "ci.retry",
    hostRun: {
      id: "51600000001",
      attempt: 1,
    },
    scope: {
      kind: "all",
    },
    ...changes,
  };
}

/** Ask to stop the second attempt of one run, with some fields replaced. */
function cancelRequest(changes: Partial<Cancel> = {}): Cancel {
  return {
    ...requested,
    action: "ci.cancel",
    hostRun: {
      id: "51600000001",
      attempt: 2,
    },
    ...changes,
  };
}

/** Plan a request with the given decisions and the GitHub provider. */
function planned(request: Request, decisions: readonly CiDecision[] = [decision]) {
  return ciPlan(request, {
    decisions,
    providers: new Map([["forge", githubCi(instance)]]),
  });
}

/** Plan a request that gives a valid intent, and receive its intent and payload text. */
function readable(request: Request, decisions: readonly CiDecision[] = [decision]) {
  const { intent, payload } = Result.getOrThrow(planned(request, decisions));

  return {
    intent,
    text: new TextDecoder().decode(payload),
  };
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Require two different values, such as the digests of two payloads. */
function expectDifferent(first: unknown, second: unknown) {
  expect(first).not.toStrictEqual(second);
}

/** Name the intent of one kind of request, apart from its payload. */
const intentCases = [
  {
    kind: "a start",
    request: startRequest(),
    action: "ci.run",
    locator: "ci/workflow/466375730",
    sourceRevision: commit,
    candidate: commit,
  },
  {
    kind: "a retry",
    request: retryRequest(),
    action: "ci.retry",
    locator: "ci/run/51600000001/attempt/1",
    sourceRevision: null,
    candidate: "51600000001-1",
  },
  {
    kind: "a cancellation",
    request: cancelRequest(),
    action: "ci.cancel",
    locator: "ci/run/51600000001/attempt/2",
    sourceRevision: null,
    candidate: "51600000001-2",
  },
] as const;

test.each(intentCases)(
  "plans the intent of $kind",
  /** Compare the whole intent with a written one. */
  function planIntent({ request, action, locator, sourceRevision, candidate }) {
    const { intent, text } = readable(request);

    expectEqual(intent, {
      projectId: "PROJECT-journal",
      actorId: "ACTOR-owner",
      requestId: "REQUEST-ci",
      runId: "RUN-a",
      action,
      source: destination,
      sourceRevision,
      destination,
      locator,
      expected: null,
      candidate,
      payloadDigest: sha256(text),
    });
  },
);

test.each([
  {
    record: "a decision",
    decisions: [decision],
    path: workflowPath,
    digest: definitionDigest,
  },
  {
    record: "no decision",
    decisions: [],
    path: null,
    digest: null,
  },
])(
  "names the path and the digest of $record in the payload",
  /** Compare the whole payload with a written one. */
  function nameWorkflow({ decisions, path, digest }) {
    const expected = JSON.stringify({
      version: 1,
      action: "ci.run",
      repository: {
        apiRoot: instance.apiRoot,
        repositoryId: "101",
      },
      workflow: {
        id: "466375730",
        path,
        digest,
      },
      target: {
        kind: "branch",
        ref: "main",
        revision: commit,
      },
      inputs: [["operation", "op-1"]],
      notices: ["branch-can-move"],
    });

    expectEqual(readable(startRequest(), decisions).text, expected);
  },
);

test.each([
  {
    difference: "workflow",
    base: startRequest(),
    changed: startRequest({
      workflowId: "466375731",
    }),
    decisions: [decision],
  },
  {
    difference: "branch",
    base: startRequest(),
    changed: startRequest({
      target: {
        kind: "branch",
        ref: "release",
        revision: commit,
      },
    }),
    decisions: [decision],
  },
  {
    difference: "commit",
    base: startRequest(),
    changed: startRequest({
      target: {
        kind: "branch",
        ref: "main",
        revision: "b".repeat(40),
      },
    }),
    decisions: [decision],
  },
  {
    difference: "input name",
    base: startRequest(),
    changed: startRequest({
      inputs: {
        task: "op-1",
      },
    }),
    decisions: [decision],
  },
  {
    difference: "input value",
    base: startRequest(),
    changed: startRequest({
      inputs: {
        operation: "op-2",
      },
    }),
    decisions: [decision],
  },
  {
    difference: "scope of a retry",
    base: retryRequest(),
    changed: retryRequest({
      scope: {
        kind: "failed",
      },
    }),
    decisions: [decision],
  },
  {
    difference: "attempt",
    base: retryRequest(),
    changed: retryRequest({
      hostRun: {
        id: "51600000001",
        attempt: 2,
      },
    }),
    decisions: [decision],
  },
])(
  "gives another payload digest for another $difference",
  /** The same request gives the same digest as the control. */
  function changeDigest({ base, changed, decisions }) {
    const first = readable(base, decisions).intent.payloadDigest;

    expectEqual(readable(base, decisions).intent.payloadDigest, first);

    expectDifferent(readable(changed, decisions).intent.payloadDigest, first);
  },
);

test(
  "gives another payload digest for a decision with another digest",
  /** Plan one request under two records. */
  function changeRecordedDigest() {
    const other: CiDecision = {
      ...decision,
      workflow: {
        ...decision.workflow,
        digest: "e".repeat(64),
      },
    };

    expectDifferent(
      readable(startRequest(), [other]).intent.payloadDigest,
      readable(startRequest()).intent.payloadDigest,
    );
  },
);

test.each([
  {
    cause: "a run ID with a space",
    refused: cancelRequest({
      hostRun: {
        id: "516 1",
        attempt: 2,
      },
    }),
    accepted: cancelRequest(),
  },
  {
    cause: "a request ID with spaces",
    refused: startRequest({
      requestId: "not an id",
    }),
    accepted: startRequest(),
  },
])(
  "refuses $cause as inputs",
  /** Plan the sound request as the control. */
  function refuseIntent({ refused, accepted }) {
    expectEqual(Result.isSuccess(planned(accepted)), true);

    expectEqual(planned(refused), Result.fail("inputs"));
  },
);
