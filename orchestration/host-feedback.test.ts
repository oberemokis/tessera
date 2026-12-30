import { Result, Schema as S } from "effect";
import { expect, test } from "vitest";
import { RepositoryBinding } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import {
  feedbackPlan,
  type ChangeComment,
  type ChangeFinding,
  type IssueUpdate,
} from "./host-feedback.ts";

const head = "a".repeat(40);

const base = "b".repeat(40);

const start = "c".repeat(40);

const moved = "e".repeat(40);

const webOrigin = "https://git.example.test";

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
  webOrigin,
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "101",
  principalId: "11",
});

const otherRepository = S.decodeUnknownSync(RepositoryBinding)({
  ...destination,
  repositoryId: "102",
});

const command = {
  projectId: "PROJECT-journal",
  actorId: "ACTOR-owner",
  requestId: "REQUEST-feedback",
  runId: "RUN-a",
  destination,
  visibility: "private",
} as const;

const change = {
  id: "9031",
  number: 31,
};

const revision = {
  head,
  base,
  start,
};

const position = {
  path: "src/journal.ts",
  side: "new",
  line: 5,
} as const;

/** Ask to report on the issue, with some fields replaced. */
function issueUpdate(changes: Partial<IssueUpdate> = {}): IssueUpdate {
  return {
    ...command,
    kind: "issue.update",
    executionId: "EXECUTION-a",
    update: "progress",
    issue: {
      id: "5007",
      number: 8,
    },
    revision: head,
    text: "The journal reads entries.",
    ...changes,
  };
}

/** Ask to comment on the change, with some fields replaced. */
function changeComment(changes: Partial<ChangeComment> = {}): ChangeComment {
  return {
    ...command,
    kind: "change.comment",
    change,
    revision,
    text: "Run ```sh``` first.",
    ...changes,
  };
}

/** Ask to comment on one line of the change, with some fields replaced. */
function changeFinding(changes: Partial<ChangeFinding> = {}): ChangeFinding {
  return {
    ...command,
    kind: "change.finding",
    change,
    revision,
    position,
    text: "The limit is unused.",
    ...changes,
  };
}

/** Receive any request that can be planned. */
type Planned =
  /** Report on the issue of the run. */
  | IssueUpdate
  /** Comment on a change as a whole. */
  | ChangeComment
  /** Comment on one line of a change. */
  | ChangeFinding;

/** Plan a request and decode the payload of a plan as text. */
function planned(request: Planned) {
  /** Show the payload as the text that the approval covers. */
  function readable({ intent, payload, body, notices }: PlanOf) {
    return {
      intent,
      payload: new TextDecoder().decode(payload),
      body,
      notices,
    };
  }

  return Result.map(feedbackPlan(request), readable);
}

/** Receive a successful plan. */
type PlanOf = Result.Result.Success<ReturnType<typeof feedbackPlan>>;

/** Read the intent of a plan that must succeed. */
function intentOf(request: Planned) {
  return Result.getOrThrow(feedbackPlan(request)).intent;
}

/** Require the whole plan or the whole refusal. */
function expectPlan(actual: unknown, expected: unknown) {
  expect(actual).toStrictEqual(expected);
}

/** Require two different values, such as the digests of two payloads. */
function expectDifferent(first: unknown, second: unknown) {
  expect(first).not.toStrictEqual(second);
}

/** Require an accepted request. */
function expectAccepted(request: Planned) {
  expect(Result.isSuccess(feedbackPlan(request))).toBe(true);
}

/** Match the locator of a line, whose digest has no written form in the plan. */
function expectLineLocator(): unknown {
  return expect.stringMatching(/^change\/31\/line\/[0-9a-f]{64}$/u);
}

/** Describe the written plan of one kind. */
type PlanCase = {
  /** Name the kind in the title. */
  readonly kind: Planned["kind"];

  /** Supply the request. */
  readonly request: Planned;

  /** Supply the exact body. */
  readonly body: string;

  /** Supply the commit of the intent. */
  readonly sourceRevision: string;

  /** Supply the revision as the payload names it. */
  readonly payloadRevision: string | typeof revision;

  /** Supply the line as the payload names it. */
  readonly payloadPosition: object | null;

  /** Supply the approved issue or change. */
  readonly target: typeof change;

  /** Supply the locator of the intent. */
  readonly locator: () => unknown;
};

const planCases: readonly PlanCase[] = [
  {
    kind: "issue.update",
    request: issueUpdate(),
    body: `Tessera progress · run \`RUN-a\` · revision \`${head}\`\n\n\`\`\`text\nThe journal reads entries.\n\`\`\``,
    sourceRevision: head,
    payloadRevision: head,
    payloadPosition: null,
    target: {
      id: "5007",
      number: 8,
    },
    locator: /** Name the issue. */ function issueLocator() {
      return "issue/8";
    },
  },
  {
    kind: "change.comment",
    request: changeComment(),
    body: `Tessera comment · run \`RUN-a\` · revision \`${head}\`\n\n\`\`\`\`text\nRun \`\`\`sh\`\`\` first.\n\`\`\`\``,
    sourceRevision: head,
    payloadRevision: revision,
    payloadPosition: null,
    target: change,
    locator: /** Name the change. */ function changeLocator() {
      return "change/31";
    },
  },
  {
    kind: "change.finding",
    request: changeFinding(),
    body: `Tessera finding · run \`RUN-a\` · revision \`${head}\`\n\n\`\`\`text\nThe limit is unused.\n\`\`\``,
    sourceRevision: head,
    payloadRevision: revision,
    payloadPosition: {
      ...position,
      head,
    },
    target: change,
    locator: expectLineLocator,
  },
];

test.each(planCases)(
  "plans the exact $kind that an approval covers",
  /** Compare the whole plan with a written one. */
  function planKind(written) {
    const notices = ["unconditional", "version-of-issue", "repository-by-name"];

    const payload = JSON.stringify({
      version: 1,
      action: written.kind,
      repository: "101",
      visibility: "private",
      internal: false,
      target: written.target,
      revision: written.payloadRevision,
      position: written.payloadPosition,
      text: written.body,
      notices,
    });

    expectPlan(
      planned(written.request),
      Result.succeed({
        intent: {
          projectId: "PROJECT-journal",
          actorId: "ACTOR-owner",
          requestId: "REQUEST-feedback",
          runId: "RUN-a",
          action: written.kind,
          source: destination,
          sourceRevision: written.sourceRevision,
          destination,
          locator: written.locator(),
          expected: null,
          candidate: sha256(payload),
          payloadDigest: sha256(payload),
        },
        payload,
        body: written.body,
        notices,
      }),
    );
  },
);

/** Describe one difference between two requests. */
type Difference = {
  /** Name the difference in the title. */
  readonly difference: string;

  /** Supply the first request. */
  readonly first: Planned;

  /** Supply the request with one other value. */
  readonly second: Planned;
};

const differences: readonly Difference[] = [
  {
    difference: "text",
    first: issueUpdate(),
    second: issueUpdate({
      text: "The journal writes entries.",
    }),
  },
  {
    difference: "update kind",
    first: issueUpdate(),
    second: issueUpdate({
      update: "blocker",
    }),
  },
  {
    difference: "visibility",
    first: issueUpdate(),
    second: issueUpdate({
      visibility: "public",
    }),
  },
  {
    difference: "target ID",
    first: changeComment(),
    second: changeComment({
      change: {
        id: "9032",
        number: 31,
      },
    }),
  },
  {
    difference: "revision",
    first: changeFinding(),
    second: changeFinding({
      revision: {
        head,
        base: moved,
        start,
      },
    }),
  },
  {
    difference: "path",
    first: changeFinding(),
    second: changeFinding({
      position: {
        ...position,
        path: "src/entries.ts",
      },
    }),
  },
  {
    difference: "side",
    first: changeFinding(),
    second: changeFinding({
      position: {
        ...position,
        side: "old",
      },
    }),
  },
  {
    difference: "line",
    first: changeFinding(),
    second: changeFinding({
      position: {
        ...position,
        line: 4,
      },
    }),
  },
  {
    difference: "repository",
    first: changeComment(),
    second: changeComment({
      destination: otherRepository,
    }),
  },
];

test.each(differences)(
  "plans another payload for another $difference",
  /** Compare the plans of equal and of different requests. */
  function planDifference({ first, second }) {
    expectPlan(planned(structuredClone(first)), planned(first));

    expectDifferent(intentOf(second).payloadDigest, intentOf(first).payloadDigest);
  },
);

const otherLines = differences.filter(
  /** Keep the differences that name another line. */
  function namesAnotherLine({ difference }) {
    return ["path", "side", "line"].includes(difference);
  },
);

test.each(otherLines)(
  "locates another $difference elsewhere",
  /** Compare the locators of two lines. */
  function locateLine({ first, second }) {
    expectDifferent(intentOf(second).locator, intentOf(first).locator);
  },
);

/** Describe one refused text beside its accepted neighbour. */
type TextCase = {
  /** Name the reported reason. */
  readonly reason: string;

  /** Supply the refused text. */
  readonly refused: string;

  /** Supply the closest text without the fault. */
  readonly accepted: string;
};

const textCases: readonly TextCase[] = [
  {
    reason: "blank",
    refused: " \n\t",
    accepted: " .\n\t",
  },
  {
    reason: "length",
    refused: "a".repeat(32_001),
    accepted: "a".repeat(32_000),
  },
  {
    reason: "hidden",
    refused: "zero\u200Bwidth",
    accepted: "zero width",
  },
  {
    reason: "secret",
    refused: "password=synthetic-value-123",
    accepted: "the password is rotated",
  },
  {
    reason: "path",
    refused: "See /Users/someone/notes.md",
    accepted: "See docs/home/notes.md",
  },
  {
    reason: "artifact",
    refused: "See artifact:report",
    accepted: "See the artifact report",
  },
  {
    reason: "markup",
    refused: "An <!-- aside",
    accepted: "An <- aside",
  },
  {
    reason: "command",
    refused: "Then\n  /close",
    accepted: "Then\n  // close",
  },
];

test.each(textCases)(
  "refuses a text for the reason $reason",
  /** Return the reason alone, so that no part of the text leaves the plan. */
  function refuseText({ reason, refused, accepted }) {
    expectPlan(
      feedbackPlan(
        issueUpdate({
          text: refused,
        }),
      ),
      Result.fail(reason),
    );

    expectAccepted(
      issueUpdate({
        text: accepted,
      }),
    );
  },
);

/** Pass an update kind as undecoded data, which no type has checked. */
function undecodedUpdate(update: string, text = "The journal reads entries.") {
  return Object.assign(
    {},
    issueUpdate({
      text,
    }),
    {
      update,
    },
  );
}

test.each([
  {
    name: "an unknown update",
    text: "The journal reads entries.",
  },
  {
    name: "an unknown update with a blank text",
    text: " ",
  },
])(
  "refuses $name for its form",
  /** Refuse the unknown kind, and accept a known one. */
  function refuseForm({ text }) {
    expectPlan(feedbackPlan(undecodedUpdate("praise", text)), Result.fail("form"));

    expectAccepted(undecodedUpdate("blocker"));
  },
);

/** Ask to comment on a line of the file at the path. */
function findingIn(path: string) {
  return changeFinding({
    position: {
      ...position,
      path,
    },
  });
}

test.each([
  {
    name: "a zero-width space",
    path: "src/jour\u200Bnal.ts",
  },
  {
    name: "a tab",
    path: "src/jour\tnal.ts",
  },
  {
    name: "a line feed",
    path: "src/jour\nnal.ts",
  },
])(
  "refuses a finding whose path holds $name",
  /** Refuse the path, and accept one with a space and a letter beyond ASCII. */
  function refuseHiddenPath({ path }) {
    expectPlan(feedbackPlan(findingIn(path)), Result.fail("hidden"));

    expectAccepted(findingIn("src/daily journal/résumé.ts"));
  },
);

/** Describe one place that names a commit. */
type CommitCase = {
  /** Name the place in the title. */
  readonly place: string;

  /** Build the request that names the commit in this place. */
  readonly build: (commit: string) => Planned;
};

const commitCases: readonly CommitCase[] = [
  {
    place: "revision of an update",
    build: /** Report on a commit. */ function updateAt(commit) {
      return issueUpdate({
        revision: commit,
      });
    },
  },
  {
    place: "head of a finding",
    build: /** Comment on a line at a head. */ function findingAtHead(commit) {
      return changeFinding({
        revision: {
          head: commit,
          base,
          start,
        },
      });
    },
  },
];

test.each(commitCases)(
  "refuses an incomplete commit as the $place",
  /** Refuse an abbreviation and accept the complete commit ID. */
  function refuseAbbreviation({ build }) {
    expectPlan(feedbackPlan(build("a".repeat(12))), Result.fail("revision"));

    expectAccepted(build(head));
  },
);

test(
  "plans an update that names no commit",
  /** Leave the revision out of the line of Tessera and of the intent. */
  function planWithoutCommit() {
    const request = issueUpdate({
      revision: null,
    });

    const plan = Result.getOrThrow(feedbackPlan(request));

    expectPlan(
      plan.body,
      "Tessera progress · run `RUN-a`\n\n```text\nThe journal reads entries.\n```",
    );

    expectPlan(plan.intent.sourceRevision, null);

    expectPlan(intentOf(issueUpdate()).sourceRevision, head);
  },
);
