import { createHash } from "node:crypto";
import { Result, Schema as S } from "effect";
import { describe, expect, test } from "vitest";
import { decodeRepositoryBinding, type RepositoryBinding } from "../core/repository.ts";
import { Command } from "../core/vocabulary.ts";
import {
  type ApprovedRun,
  type CiAction,
  type CiCancel,
  type CiDecision,
  type CiGate,
  type CiLimits,
  type CiReason,
  type CiRequest,
  type CiRetry,
  type CiRun,
  type CiStart,
  decisionFor,
  definitionRefusal,
  gateOf,
  type RetryScope,
  requestRefusal,
  supportOf,
} from "./ci-control.ts";

const { projectId, actorId, requestId, runId } = Command.members[0].fields;

const project = S.decodeUnknownSync(projectId)("PROJECT-a");

const approvedCommit = "a".repeat(40);

const otherCommit = "b".repeat(40);

/** Hash bytes that a test writes out, independently of the code under test. */
function digestOf(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Decode a verified lookup of the repository, with some fields replaced. */
function bindingWith(changes: object = {}): RepositoryBinding {
  return Result.getOrThrow(
    decodeRepositoryBinding({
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
      projectId: "PROJECT-a",
      action: "repository.read",
      alias: "widgets",
      webOrigin: "https://git.example.test",
      apiRoot: "https://git.example.test/api/v4",
      apiVersion: "v4",
      release: null,
      repositoryId: "101",
      principalId: "11",
      ...changes,
    }),
  );
}

/** Decode the repository as the target of a change from the named repository. */
function changeFrom(sourceRepositoryId: string) {
  return bindingWith({
    object: {
      kind: "change",
      number: 7,
      sourceRepositoryId,
      targetRepositoryId: "101",
    },
  });
}

const destination = bindingWith();

const definition = `name: ci
on:
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${approvedCommit}
      - run: bun test
`;

const startDecision: CiDecision = {
  projectId: "PROJECT-a",
  adapter: "forge",
  apiRoot: "https://git.example.test/api/v4",
  repositoryId: "101",
  principalId: "11",
  action: "ci.run",
  workflow: {
    id: "7001",
    path: ".github/workflows/ci.yml",
    digest: digestOf(definition),
  },
  ref: "main",
  inputs: {
    suite: {
      kind: "choice",
      values: ["unit", "all"],
    },
    ticket: {
      kind: "identifier",
    },
  },
};

/** Build the adopted decision of the start with some fields replaced. */
function decisionWith(changes: Partial<CiDecision> = {}): CiDecision {
  return {
    ...startDecision,
    ...changes,
  };
}

const retryDecision = decisionWith({
  action: "ci.retry",
});

const cancelDecision = decisionWith({
  action: "ci.cancel",
});

const githubLimits: CiLimits = new Map<CiAction, CiReason>([
  ["ci.retry", "attemptUnbound"],
  ["ci.cancel", "attemptUnbound"],
]);

const noLimits: CiLimits = new Map<CiAction, CiReason>();

const requested = {
  projectId: project,
  actorId: S.decodeUnknownSync(actorId)("ACTOR-owner"),
  requestId: S.decodeUnknownSync(requestId)("REQUEST-1"),
  runId: S.decodeUnknownSync(runId)("RUN-a"),
  destination,
};

const acceptedStart: CiStart = {
  ...requested,
  action: "ci.run",
  workflowId: "7001",
  target: {
    kind: "branch",
    ref: "main",
    revision: approvedCommit,
  },
  inputs: {
    suite: "unit",
    ticket: "T_42-a",
  },
};

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Read a found decision or its reason as a plain value. */
function outcomeOf(result: Result.Result<CiDecision, CiReason>) {
  if (Result.isSuccess(result)) {
    return {
      decision: result.success,
    };
  }

  return {
    reason: result.failure,
  };
}

/** Look up the start of the default project and repository. */
function startOutcome(decisions: readonly CiDecision[], workflowId?: string) {
  return outcomeOf(
    decisionFor("ci.run", project, destination, decisions, githubLimits, workflowId),
  );
}

/** Name one difference between a recorded decision and the wanted target. */
type OtherTargetCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Supply the difference. */
  readonly changes: Partial<CiDecision>;
};

describe(
  "decisionFor",
  /** Find the recorded decision. */ function describeDecisionFor() {
    test(
      "give the decision of the exact target",
      /** Nothing differs between the decision and the wanted target. */
      function findExactDecision() {
        expectValue(startOutcome([startDecision]), {
          decision: startDecision,
        });
      },
    );

    test.each<OtherTargetCase>([
      {
        name: "project",
        changes: {
          projectId: "PROJECT-b",
        },
      },
      {
        name: "installation",
        changes: {
          adapter: "other-forge",
        },
      },
      {
        name: "API root",
        changes: {
          apiRoot: "https://other.example.test/api/v4",
        },
      },
      {
        name: "repository",
        changes: {
          repositoryId: "102",
        },
      },
      {
        name: "account",
        changes: {
          principalId: "12",
        },
      },
      {
        name: "action",
        changes: {
          action: "ci.cancel",
        },
      },
    ])(
      "does not adopt a decision of another $name",
      /** One difference removes the adoption. */
      function refuseOtherTarget({ changes }) {
        expectValue(startOutcome([decisionWith(changes)], "7001"), {
          reason: "notAdopted",
        });
      },
    );

    test(
      "adopt nothing from an empty list",
      /** No action is enabled by default. */
      function refuseEmptyList() {
        expectValue(startOutcome([]), {
          reason: "notAdopted",
        });
      },
    );

    test(
      "put a measured limit before a matching decision",
      /** The same decision counts without the limit. */
      function preferLimit() {
        const limited = decisionFor(
          "ci.retry",
          project,
          destination,
          [retryDecision],
          githubLimits,
        );

        const unlimited = decisionFor("ci.retry", project, destination, [retryDecision], noLimits);

        expectValue(
          [outcomeOf(limited), outcomeOf(unlimited)],
          [
            {
              reason: "attemptUnbound",
            },
            {
              decision: retryDecision,
            },
          ],
        );
      },
    );

    test(
      "select the decision of the wanted workflow",
      /** Two decisions share a target and differ in the workflow. */
      function selectWorkflow() {
        const release = decisionWith({
          workflow: {
            ...startDecision.workflow,
            id: "7002",
            path: ".github/workflows/release.yml",
          },
        });

        const both = [startDecision, release];

        expectValue(
          [startOutcome(both, "7001"), startOutcome(both, "7002"), startOutcome(both, "9999")],
          [
            {
              decision: startDecision,
            },
            {
              decision: release,
            },
            {
              reason: "workflow",
            },
          ],
        );
      },
    );

    test(
      "take the first of two decisions of one workflow",
      /** The order of the record decides. */
      function takeFirstDecision() {
        const later = decisionWith({
          ref: "release",
        });

        expectValue(startOutcome([startDecision, later], "7001"), {
          decision: startDecision,
        });
      },
    );

    test(
      "report no adoption for a workflow when no decision has the target",
      /** A decision of another repository says nothing about the workflow. */
      function refuseForeignWorkflow() {
        const foreign = decisionWith({
          repositoryId: "102",
        });

        expectValue(startOutcome([foreign], "9999"), {
          reason: "notAdopted",
        });
      },
    );
  },
);

/** Build the accepted start with some fields replaced. */
function startWith(changes: Partial<CiStart> = {}): CiStart {
  return {
    ...acceptedStart,
    ...changes,
  };
}

/** Build the accepted start with these inputs. */
function withInputs(inputs: Readonly<Record<string, string>>) {
  return startWith({
    inputs,
  });
}

/** Build the accepted start with this value of the identifier input. */
function withTicket(ticket: string) {
  return withInputs({
    suite: "unit",
    ticket,
  });
}

/** Build the accepted start with one input more than the decision names. */
function withAdditionalInput(name: string) {
  return withInputs(Object.fromEntries([...Object.entries(acceptedStart.inputs), [name, "x"]]));
}

/** Build the accepted start of this branch. */
function onBranch(ref: string) {
  return startWith({
    target: {
      kind: "branch",
      ref,
      revision: approvedCommit,
    },
  });
}

/** Judge a start against the adopted decision and the limits of GitHub. */
function judgeStart(request: CiRequest) {
  return requestRefusal(request, [startDecision], githubLimits);
}

/** Pair a refused start with the nearest accepted one. */
type StartCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: CiReason;

  /** Supply the start with the one cause. */
  readonly refused: CiStart;

  /** Supply the start without that cause. */
  readonly accepted: CiStart;
};

/** Pair refused inputs with the accepted start. */
function badInputs(name: string, refused: CiStart, accepted: CiStart = acceptedStart): StartCase {
  return {
    name,
    reason: "inputs",
    refused,
    accepted,
  };
}

const retry: CiRetry = {
  ...requested,
  action: "ci.retry",
  hostRun: {
    id: "9001",
    attempt: 1,
  },
  scope: {
    kind: "all",
  },
};

const cancel: CiCancel = {
  ...requested,
  action: "ci.cancel",
  hostRun: {
    id: "9001",
    attempt: 1,
  },
};

/** Build a retry of this scope. */
function retryOf(scope: RetryScope): CiRetry {
  return {
    ...retry,
    scope,
  };
}

/** Name a request that nothing can send. */
type UnsendableCase = {
  /** Name the request in the case title. */
  readonly name: string;

  /** Supply the retry or the cancellation. */
  readonly request: CiRequest;

  /** Supply a decision that names its action. */
  readonly decision: CiDecision;
};

describe(
  "requestRefusal",
  /** Judge a request without the host. */ function describeRequestRefusal() {
    test(
      "accept the adopted start",
      /** Every part of the request matches the decision. */
      function acceptStart() {
        expectValue(judgeStart(acceptedStart), undefined);
      },
    );

    test.each<StartCase>([
      {
        name: "a change from another repository",
        reason: "fork",
        refused: startWith({
          destination: changeFrom("103"),
        }),
        accepted: startWith({
          destination: changeFrom("101"),
        }),
      },
      {
        name: "one exact commit",
        reason: "exactCommit",
        refused: startWith({
          target: {
            kind: "commit",
            revision: approvedCommit,
          },
        }),
        accepted: acceptedStart,
      },
      {
        name: "another workflow",
        reason: "workflow",
        refused: startWith({
          workflowId: "9999",
        }),
        accepted: acceptedStart,
      },
      {
        name: "another branch",
        reason: "ref",
        refused: onBranch("release"),
        accepted: acceptedStart,
      },
      {
        name: "a branch that only begins alike",
        reason: "ref",
        refused: onBranch("main-2"),
        accepted: acceptedStart,
      },
      badInputs(
        "a missing input",
        withInputs({
          suite: "unit",
        }),
      ),
      badInputs("an additional input", withAdditionalInput("extra")),
      badInputs("an additional input named __proto__", withAdditionalInput("__proto__")),
      badInputs("an additional input named constructor", withAdditionalInput("constructor")),
      badInputs(
        "a value outside the choice",
        withInputs({
          suite: "smoke",
          ticket: "T_42-a",
        }),
        withInputs({
          suite: "all",
          ticket: "T_42-a",
        }),
      ),
      badInputs("an identifier with a space", withTicket("T 42")),
      badInputs("an identifier with a command substitution", withTicket("$(x)")),
      badInputs("an identifier with an inner line break", withTicket("T\n42")),
      badInputs("an identifier with a final line break", withTicket("T42\n")),
      badInputs(
        "an identifier of 129 characters",
        withTicket("t".repeat(129)),
        withTicket("t".repeat(128)),
      ),
      badInputs("an empty identifier", withTicket(""), withTicket("t")),
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the one cause decides between the reason and no reason. */
      function refuseStart({ reason, refused, accepted }) {
        expectValue([judgeStart(refused), judgeStart(accepted)], [reason, undefined]);
      },
    );

    test(
      "judge a start by the decision of its own workflow",
      /** Two decisions of one target differ in the workflow, the branch and the inputs. */
      function judgeOwnDecision() {
        const release = decisionWith({
          workflow: {
            ...startDecision.workflow,
            id: "7002",
            path: ".github/workflows/release.yml",
          },
          ref: "release",
          inputs: {},
        });

        const both = [startDecision, release];

        const releaseStart: CiStart = {
          ...onBranch("release"),
          workflowId: "7002",
          inputs: {},
        };

        const releaseOnMain: CiStart = {
          ...releaseStart,
          target: acceptedStart.target,
        };

        const releaseWithInputs: CiStart = {
          ...releaseStart,
          inputs: acceptedStart.inputs,
        };

        expectValue(
          [
            requestRefusal(acceptedStart, both, githubLimits),
            requestRefusal(releaseStart, both, githubLimits),
            requestRefusal(releaseOnMain, both, githubLimits),
            requestRefusal(releaseWithInputs, both, githubLimits),
          ],
          [undefined, undefined, "ref", "inputs"],
        );
      },
    );

    test.each<UnsendableCase>([
      {
        name: "a retry of all jobs",
        request: retryOf({
          kind: "all",
        }),
        decision: retryDecision,
      },
      {
        name: "a retry of the failed jobs",
        request: retryOf({
          kind: "failed",
        }),
        decision: retryDecision,
      },
      {
        name: "a retry of one job",
        request: retryOf({
          kind: "job",
          jobId: "55",
        }),
        decision: retryDecision,
      },
      {
        name: "a cancellation",
        request: cancel,
        decision: cancelDecision,
      },
    ])(
      "never accepts $name",
      /** A limit, a missing decision and last the missing sender refuse it. */
      function refuseUnsendable({ request, decision }) {
        expectValue(
          [
            requestRefusal(request, [], githubLimits),
            requestRefusal(request, [], noLimits),
            requestRefusal(request, [decision], noLimits),
          ],
          ["attemptUnbound", "notAdopted", "attemptUnbound"],
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** One start with every cause is repaired from the front, one cause at a time. */
      function orderStartCauses() {
        const startLimit: CiLimits = new Map<CiAction, CiReason>([["ci.run", "rejected"]]);

        const everyCause = startWith({
          destination: changeFrom("103"),
          workflowId: "9999",
          target: {
            kind: "commit",
            revision: approvedCommit,
          },
          inputs: {},
        });

        const ownRepository: CiStart = {
          ...everyCause,
          destination,
        };

        const onOtherBranch: CiStart = {
          ...ownRepository,
          target: onBranch("release").target,
        };

        const adoptedWorkflow: CiStart = {
          ...onOtherBranch,
          workflowId: "7001",
        };

        const adoptedBranch: CiStart = {
          ...adoptedWorkflow,
          target: acceptedStart.target,
        };

        expectValue(
          [
            requestRefusal(everyCause, [], startLimit),
            requestRefusal(everyCause, [], githubLimits),
            judgeStart(everyCause),
            judgeStart(ownRepository),
            judgeStart(onOtherBranch),
            judgeStart(adoptedWorkflow),
            judgeStart(adoptedBranch),
            judgeStart(acceptedStart),
          ],
          ["rejected", "notAdopted", "fork", "exactCommit", "workflow", "ref", "inputs", undefined],
        );
      },
    );
  },
);

/** Write the bytes of a definition. */
function bytesOf(text: string) {
  return new TextEncoder().encode(text);
}

/** Judge bytes against a decision that recorded exactly these bytes. */
function judgeRecorded(bytes: Uint8Array) {
  const recorded = decisionWith({
    workflow: {
      ...startDecision.workflow,
      digest: digestOf(bytes),
    },
  });

  return definitionRefusal(recorded, bytes);
}

/** Write a definition with these lines as its steps. */
function withSteps(...lines: readonly string[]) {
  return `name: ci
on:
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
${lines.join("\n")}
`;
}

/** Name the text of a definition. */
type TextCase = {
  /** Name the content in the case title. */
  readonly name: string;

  /** Supply the definition. */
  readonly text: string;
};

/** Name a step that refers to another action. */
function usesCase(name: string, value: string): TextCase {
  return {
    name,
    text: withSteps(`      - uses: ${value}`),
  };
}

const pinned = `actions/checkout@${approvedCommit}`;

describe(
  "definitionRefusal",
  /** Judge the bytes of the definition. */ function describeDefinitionRefusal() {
    test(
      "accept the bytes of the decision and refuse one changed byte",
      /** The digest is the control of the owner. */
      function compareDigest() {
        const changed = definition.replace("bun test", "bun tesu");

        expectValue(
          [
            definitionRefusal(startDecision, bytesOf(definition)),
            definitionRefusal(startDecision, bytesOf(changed)),
          ],
          [undefined, "definition"],
        );
      },
    );

    test.each<TextCase>([
      {
        name: "an expression of a secret",
        text: withSteps(`      - run: echo \${{ secrets.TOKEN }}`),
      },
      {
        name: "inherited secrets",
        text: `${definition}  call:
    uses: owner/repo/.github/workflows/w.yml@${approvedCommit}
    secrets: inherit
`,
      },
      {
        name: "the context in upper case",
        text: withSteps(`      - run: echo \${{ SECRETS.TOKEN }}`),
      },
    ])(
      "refuses $name as secrets",
      /** The decision has the digest of the text, so only the content decides. */
      function refuseSecrets({ text }) {
        expectValue(judgeRecorded(bytesOf(text)), "secrets");
      },
    );

    test.each<TextCase>([
      usesCase("a tag", "actions/checkout@v4"),
      usesCase("a branch", "actions/checkout@main"),
      usesCase("a short commit", "actions/checkout@abc1234"),
      usesCase("a commit of 39 digits", `actions/checkout@${"a".repeat(39)}`),
      usesCase("a commit of 41 digits", `actions/checkout@${"a".repeat(41)}`),
      usesCase("a local action", "./.github/actions/x"),
      usesCase("a container", "docker://alpine:3"),
      usesCase("a double-quoted tag", '"actions/checkout@v4"'),
      usesCase("a single-quoted local action", "'./.github/actions/x'"),
      usesCase("a tag with a comment", "actions/checkout@v4 # pinned"),
      usesCase("a tag with a commit in its comment", `actions/checkout@v4 # @${approvedCommit}`),
      {
        name: "a second step that is not pinned",
        text: withSteps(`      - uses: ${pinned}`, "      - uses: actions/setup-node@v4"),
      },
      {
        name: "a called workflow at a branch",
        text: `${definition}  call:
    uses: owner/repo/.github/workflows/w.yml@main
`,
      },
    ])(
      "refuses $name as definition",
      /** What the reference names can change without the digest. */
      function refuseUnpinned({ text }) {
        expectValue(judgeRecorded(bytesOf(text)), "definition");
      },
    );

    test.each<TextCase>([
      usesCase("a full commit", pinned),
      usesCase("a full commit with a comment", `${pinned} # v4`),
      usesCase("a double-quoted full commit", `"${pinned}"`),
      usesCase("a single-quoted full commit", `'${pinned}'`),
      usesCase("a quoted full commit with a comment", `"${pinned}" # v4`),
      {
        name: "no reference to an action",
        text: withSteps("      - run: bun test"),
      },
      {
        name: "a longer word than the context",
        text: withSteps("      - run: echo secretsmanager"),
      },
    ])(
      "accepts $name",
      /** Nothing in the text can change behind the digest. */
      function acceptPinned({ text }) {
        expectValue(judgeRecorded(bytesOf(text)), undefined);
      },
    );

    test(
      "refuse bytes that are not UTF-8",
      /** Text that cannot be read cannot be judged. */
      function refuseInvalidBytes() {
        const bytes = new Uint8Array([...bytesOf(definition), 0x23, 0xff]);

        expectValue(judgeRecorded(bytes), "definition");
      },
    );

    test(
      "judge the digest before the content",
      /** An unrecorded text with a secret is first of all another definition. */
      function preferDigest() {
        const unrecorded = bytesOf(withSteps(`      - run: echo \${{ secrets.TOKEN }}`));

        expectValue(definitionRefusal(startDecision, unrecorded), "definition");
      },
    );

    test(
      "judge secrets before an unpinned action",
      /** A text with both causes names the secret. */
      function preferSecrets() {
        const both = withSteps(
          "      - uses: actions/checkout@v4",
          `      - run: echo \${{ secrets.TOKEN }}`,
        );

        expectValue(judgeRecorded(bytesOf(both)), "secrets");
      },
    );

    test.each<PinCase>([
      pinCase("a local action that only looks pinned", `./tools/build@${approvedCommit}`),
      pinCase("a quoted local action that only looks pinned", `"./tools/build@${approvedCommit}"`),
      pinCase(
        "a single-quoted local action that only looks pinned",
        `'./tools/build@${approvedCommit}'`,
      ),
      pinCase("an action above the repository", `../tools/build@${approvedCommit}`),
      pinCase("a container that only looks pinned", `docker://image@${approvedCommit}`),
      pinCase("a quoted container", `"docker://image@${approvedCommit}"`),
    ])(
      "refuses $name and accepts a repository at a full commit",
      /** A local action and a container can change without the digest, whatever their end is. */
      function refuseLocalReference({ refused }) {
        expectValue(
          [
            judgeRecorded(bytesOf(refused)),
            judgeRecorded(bytesOf(withSteps(`      - uses: owner/name@${approvedCommit}`))),
            judgeRecorded(
              bytesOf(withSteps(`      - uses: owner/name/sub/path@${approvedCommit}`)),
            ),
          ],
          ["definition", undefined, undefined],
        );
      },
    );
  },
);

/** Name a definition with a reference that must be refused. */
type PinCase = {
  /** Name the reference in the case title. */
  readonly name: string;

  /** Supply the definition with that reference. */
  readonly refused: string;
};

/** Write a definition whose only step refers to this value. */
function pinCase(name: string, value: string): PinCase {
  return {
    name,
    refused: withSteps(`      - uses: ${value}`),
  };
}

describe(
  "requestRefusal of an identifier",
  /** A script could read a leading hyphen as an option. */ function describeIdentifiers() {
    test.each<StartCase>([
      badInputs("a leading hyphen", withTicket("-t42"), withTicket("t42")),
      badInputs("two leading hyphens", withTicket("--force"), withTicket("force-")),
      badInputs("a single hyphen", withTicket("-"), withTicket("_")),
      badInputs("a hyphen before a digit", withTicket("-7"), withTicket("7")),
      badInputs("a hyphen before an underscore", withTicket("-_t"), withTicket("_t")),
      badInputs("a hyphen before a letter", withTicket("-T"), withTicket("T-4-2")),
      badInputs(
        "a leading hyphen at full length",
        withTicket(`-${"t".repeat(127)}`),
        withTicket(`t${"-".repeat(127)}`),
      ),
      badInputs(
        "129 characters that end in a hyphen",
        withTicket(`${"t".repeat(128)}-`),
        withTicket(`${"t".repeat(127)}-`),
      ),
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the first character or the length differs in what decides. */
      function refuseIdentifier({ reason, refused, accepted }) {
        expectValue([judgeStart(refused), judgeStart(accepted)], [reason, undefined]);
      },
    );
  },
);

/** Show the list of the default repository with the limits of GitHub or without any. */
function supportWith(decisions: readonly CiDecision[], limits: CiLimits = githubLimits) {
  return supportOf(project, destination, decisions, limits);
}

/** Write out the complete list with these reasons. */
function supportList(start: CiReason | null) {
  return [
    {
      action: "ci.run",
      reason: start,
      affects: "run",
      scope: null,
    },
    {
      action: "ci.retry",
      reason: "attemptUnbound",
      affects: "run",
      scope: "all",
    },
    {
      action: "ci.retry",
      reason: "attemptUnbound",
      affects: "failedAndDependents",
      scope: "failed",
    },
    {
      action: "ci.retry",
      reason: "attemptUnbound",
      affects: "jobAndDependents",
      scope: "job",
    },
    {
      action: "ci.cancel",
      reason: "attemptUnbound",
      affects: "run",
      scope: null,
    },
  ];
}

describe(
  "supportOf",
  /** Show every action. */ function describeSupportOf() {
    test(
      "list the adopted start and the limited actions in their fixed order",
      /** Each entry names what the action would affect. */
      function listAdoptedStart() {
        expectValue(supportWith([startDecision]), supportList(null));
      },
    );

    test(
      "disable the start without decisions and keep the reasons of the limits",
      /** A limit does not depend on a decision. */
      function listWithoutDecisions() {
        expectValue(supportWith([]), supportList("notAdopted"));
      },
    );

    test(
      "offer no retry and no cancellation without limits",
      /** Nothing can send them, whatever a decision says. */
      function listUnsendableActions() {
        expectValue(
          supportWith([startDecision, retryDecision, cancelDecision], noLimits),
          supportList(null),
        );
      },
    );
  },
);

const approvedRun: ApprovedRun = {
  id: "9001",
  attempt: 1,
  revision: approvedCommit,
  workflowId: "7001",
  repositoryId: "101",
};

const successfulRun: CiRun = {
  id: "9001",
  attempt: 1,
  revision: approvedCommit,
  ref: "main",
  workflowId: "7001",
  repositoryId: "101",
  sourceRepositoryId: "101",
  phase: "completed",
  conclusion: "success",
};

/** Name one difference from the matching successful run. */
type GateCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Name the expected judgement. */
  readonly gate: CiGate;

  /** Supply the difference. */
  readonly changes: Partial<CiRun>;
};

/** Name a run that did not finish yet. */
function unfinished(phase: CiRun["phase"]): GateCase {
  return {
    name: `a run in phase ${phase}`,
    gate: "inconclusive",
    changes: {
      phase,
      conclusion: null,
    },
  };
}

describe(
  "gateOf",
  /** Compare a run with its approval. */ function describeGateOf() {
    test.each<GateCase>([
      {
        name: "another ID",
        gate: "mismatch",
        changes: {
          id: "9002",
        },
      },
      {
        name: "another attempt",
        gate: "mismatch",
        changes: {
          attempt: 2,
        },
      },
      {
        name: "another repository",
        gate: "mismatch",
        changes: {
          repositoryId: "102",
        },
      },
      {
        name: "another workflow",
        gate: "mismatch",
        changes: {
          workflowId: "7002",
        },
      },
      {
        name: "another commit",
        gate: "mismatch",
        changes: {
          revision: otherCommit,
        },
      },
      {
        name: "another commit while it runs",
        gate: "mismatch",
        changes: {
          revision: otherCommit,
          phase: "running",
          conclusion: null,
        },
      },
      {
        name: "a failure",
        gate: "failed",
        changes: {
          conclusion: "failure",
        },
      },
      {
        name: "another conclusion",
        gate: "failed",
        changes: {
          conclusion: "other",
        },
      },
      {
        name: "a canceled run",
        gate: "failed",
        changes: {
          phase: "canceled",
          conclusion: null,
        },
      },
      unfinished("queued"),
      unfinished("running"),
      unfinished("stopping"),
      unfinished("unknown"),
      {
        name: "a running run that already reports success",
        gate: "inconclusive",
        changes: {
          phase: "running",
        },
      },
      {
        name: "a completed run without a conclusion",
        gate: "inconclusive",
        changes: {
          conclusion: null,
        },
      },
    ])(
      "judges $name as $gate",
      /** The unchanged run beside it is eligible. */
      function judgeRun({ gate, changes }) {
        const changed: CiRun = {
          ...successfulRun,
          ...changes,
        };

        expectValue(
          [gateOf(approvedRun, changed), gateOf(approvedRun, successfulRun)],
          [gate, "eligible"],
        );
      },
    );

    test(
      "judge a missing run as inconclusive",
      /** Missing evidence proves nothing. */
      function judgeMissingRun() {
        expectValue(gateOf(approvedRun, null), "inconclusive");
      },
    );
  },
);
