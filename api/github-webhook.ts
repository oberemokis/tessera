import { createHmac } from "node:crypto";
import { Redacted, Result, Schema as S } from "effect";
import type { ReceivedEvent } from "../policies/subscription.ts";
import {
  CommitId,
  headerValue,
  HostNumber,
  isSameSignature,
  listedAction,
  pushedCommit,
  readHostBody,
  type HostBody,
  type HostReport,
  type RawDelivery,
  type VerifiedDelivery,
  type WebhookFormat,
} from "./webhook.ts";

/** Match the GUID of a delivery. Nobody signs it, so a free text must not pass as one. */
const deliveryIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

/** List the actions of all supported events and the states of a commit status. */
const actions: ReadonlySet<string> = new Set([
  "assigned",
  "auto_merge_disabled",
  "auto_merge_enabled",
  "closed",
  "completed",
  "converted_to_draft",
  "created",
  "deleted",
  "demilestoned",
  "dequeued",
  "edited",
  "enqueued",
  "error",
  "failure",
  "in_progress",
  "labeled",
  "locked",
  "milestoned",
  "opened",
  "pending",
  "pinned",
  "ready_for_review",
  "reopened",
  "requested",
  "requested_action",
  "rerequested",
  "review_request_removed",
  "review_requested",
  "success",
  "synchronize",
  "transferred",
  "typed",
  "unassigned",
  "unlabeled",
  "unlocked",
  "unpinned",
  "untyped",
]);

/** Require the fields that the body of every repository event has. */
const common = {
  /** Identify the repository. */
  repository: S.Struct({
    /** Supply the immutable ID, which a rename does not change. */
    id: HostNumber,
  }),
};

/** Accept the body of the event `issues`. */
const IssueBody = S.Struct({
  ...common,

  /** Say what happened to the issue. */
  action: S.String,

  /** Identify the issue. */
  issue: S.Struct({
    /** Supply the number within the repository, not the ID across all repositories. */
    number: HostNumber,
  }),
});

/** Accept the body of the event `pull_request`. */
const ChangeBody = S.Struct({
  ...common,

  /** Say what happened to the pull request. */
  action: S.String,

  /** Supply the number of the pull request. A review event does not have this field. */
  number: HostNumber,

  /** Describe the pull request. */
  pull_request: S.Struct({
    /** Describe the proposed side. */
    head: S.Struct({
      /** Name the last proposed commit. */
      sha: CommitId,
    }),
  }),
});

/** Accept the body of the event `push`. */
const PushBody = S.Struct({
  ...common,

  /** Require the reference, although it stays here, because its name is a text of a person. */
  ref: S.String,

  /** Name the commit before the push. The separate event `create` does not have this field. */
  before: CommitId,

  /** Name the commit after the push. It consists of zeros for a deleted reference. */
  after: CommitId,
});

/** Accept a body that reports a run, after `readRun` moved its subject to the field `run`. */
const RunBody = S.Struct({
  ...common,

  /** Say what happened to the run. */
  action: S.String,

  /** Describe the workflow run, the check run or the check suite. */
  run: S.Struct({
    /** Identify the run. */
    id: HostNumber,

    /** Name the commit that the run tests. */
    head_sha: CommitId,
  }),
});

/** Accept the body of the event `status`. */
const StatusBody = S.Struct({
  ...common,

  /** Name the commit that has the status. */
  sha: CommitId,

  /** Supply the state, which takes the place of an action. */
  state: S.String,

  /** Require the label of the status, which stays here, because an integration chooses it. */
  context: S.String,
});

/** Accept the body of the event `ping`. */
const PingBody = S.Struct({
  /** Require the greeting that only a ping has. */
  zen: S.String,

  /** Identify the hook that is tested. */
  hook_id: HostNumber,
});

/** Decode an issue body. Further fields are dropped, since a host adds some at any time. */
const decodeIssue = S.decodeUnknownResult(IssueBody);

/** Decode a pull request body without its further fields. */
const decodeChange = S.decodeUnknownResult(ChangeBody);

/** Decode a push body without its further fields. */
const decodePush = S.decodeUnknownResult(PushBody);

/** Decode a run body without its further fields. */
const decodeRun = S.decodeUnknownResult(RunBody);

/** Decode a status body without its further fields. */
const decodeStatus = S.decodeUnknownResult(StatusBody);

/** Decode a ping body without its further fields. */
const decodePing = S.decodeUnknownResult(PingBody);

/** Keep the number and the action of an issue. */
function reportIssue({ repository, action, issue }: typeof IssueBody.Type): HostReport {
  return {
    kind: "issue",
    repositoryId: String(repository.id),
    object: `issue/${issue.number}`,
    revision: null,
    action: listedAction(action, actions),
  };
}

/** Keep the number, the proposed commit and the action of a pull request. */
function reportChange(body: typeof ChangeBody.Type): HostReport {
  return {
    kind: "change",
    repositoryId: String(body.repository.id),
    object: `change/${body.number}`,
    revision: body.pull_request.head.sha,
    action: listedAction(body.action, actions),
  };
}

/** Keep the new commit of a push. */
function reportPush({ repository, after }: typeof PushBody.Type): HostReport {
  return {
    kind: "push",
    repositoryId: String(repository.id),
    object: null,
    revision: pushedCommit(after),
    action: null,
  };
}

/** Keep the ID, the commit and the action of a run. */
function reportRun({ repository, action, run }: typeof RunBody.Type): HostReport {
  return {
    kind: "ci",
    repositoryId: String(repository.id),
    object: `run/${run.id}`,
    revision: run.head_sha,
    action: listedAction(action, actions),
  };
}

/** Keep the commit and the state of a commit status, which belongs to no run. */
function reportStatus({ repository, sha, state }: typeof StatusBody.Type): HostReport {
  return {
    kind: "ci",
    repositoryId: String(repository.id),
    object: null,
    revision: sha,
    action: listedAction(state, actions),
  };
}

/** Reduce a ping to its name, because none of its fields is needed. */
function reportPing(): "ping" {
  return "ping";
}

/** Read the body of the event `issues`. */
function readIssue(body: HostBody) {
  return Result.map(decodeIssue(body), reportIssue);
}

/** Read the body of the event `pull_request`. */
function readChange(body: HostBody) {
  return Result.map(decodeChange(body), reportChange);
}

/** Read the body of the event `push`. */
function readPush(body: HostBody) {
  return Result.map(decodePush(body), reportPush);
}

/** Read the body of the event `status`. */
function readStatus(body: HostBody) {
  return Result.map(decodeStatus(body), reportStatus);
}

/** Read the body of the event `ping`. */
function readPing(body: HostBody) {
  return Result.map(decodePing(body), reportPing);
}

/** Describe the body of one event. */
type EventForm = {
  /** Name the top-level field that tells this event from the other ones. */
  readonly subject: string;

  /** Read the body, or fail if it does not have the form of the event. */
  readonly read: (body: HostBody) => Result.Result<
    /** The body reports this. */
    | HostReport
    /** The host only tests the address. */
    | "ping",
    unknown
  >;
};

/** Describe an event that reports a run under a field of its own name. */
function runForm(subject: string): EventForm {
  /** Read the run from the field of this event. */
  function readRun(body: HostBody) {
    const run = decodeRun({
      ...body,
      run: body[subject],
    });

    return Result.map(run, reportRun);
  }

  return {
    subject,
    read: readRun,
  };
}

/** Find the form of each supported event by its name. */
const forms: ReadonlyMap<string, EventForm> = new Map<string, EventForm>([
  [
    "issues",
    {
      subject: "issue",
      read: readIssue,
    },
  ],
  [
    "pull_request",
    {
      subject: "pull_request",
      read: readChange,
    },
  ],
  [
    "push",
    {
      // A pull request can also have the fields `before` and `after`, but never `ref`.
      subject: "ref",
      read: readPush,
    },
  ],
  ["check_run", runForm("check_run")],
  ["check_suite", runForm("check_suite")],
  ["workflow_run", runForm("workflow_run")],
  [
    "status",
    {
      subject: "context",
      read: readStatus,
    },
  ],
  [
    "ping",
    {
      subject: "zen",
      read: readPing,
    },
  ],
]);

/** List the subjects of the supported events and of those that embed one of them. */
const subjects = [
  "issue",
  "pull_request",
  "review",
  "comment",
  "thread",
  "ref",
  "check_run",
  "check_suite",
  "workflow_run",
  "workflow_job",
  "deployment",
  "context",
  "zen",
];

/** Detect a body of another event, such as a comment that also contains its issue. */
function hasForeignSubject(body: HostBody, own: string) {
  /** Match a subject that the named event never has. */
  function isForeign(subject: string) {
    return subject !== own && Object.hasOwn(body, subject);
  }

  return subjects.some(isForeign);
}

/** Read the ID of a delivery whose identifying headers occur once, or nothing. */
function readStamp(delivery: RawDelivery): VerifiedDelivery | undefined {
  // A second event name would leave open which of the two the receiver has to believe.
  if (headerValue(delivery, "x-github-event") === undefined) {
    return undefined;
  }

  const deliveryId = headerValue(delivery, "x-github-delivery") ?? "";

  if (!deliveryIdPattern.test(deliveryId)) {
    return undefined;
  }

  return {
    deliveryId,
    signedAt: null,
  };
}

/** Compute the header value that GitHub sends for these bytes. */
function signatureOf(body: Uint8Array, key: Redacted.Redacted<string>) {
  const digest = createHmac("sha256", Buffer.from(Redacted.value(key), "utf8"))
    .update(body)
    .digest("hex");

  return `sha256=${digest}`;
}

/** Prove the raw body with one key. The ID and the event name stay claims of the sender. */
function verify(delivery: RawDelivery, key: Redacted.Redacted<string>) {
  // Compute it also without a header, so that the time never tells how far the check came.
  const expected = signatureOf(delivery.body, key);

  const supplied = headerValue(delivery, "x-hub-signature-256") ?? "";

  return isSameSignature(supplied, expected) ? readStamp(delivery) : undefined;
}

/** Read the report of a body, provided that the body belongs to the named event only. */
function readReport({ body: bytes }: RawDelivery, { subject, read }: EventForm) {
  const body = readHostBody(bytes);

  if (!body) {
    return undefined;
  }

  // The event name is not signed, so the signed body itself has to exclude every other event.
  if (hasForeignSubject(body, subject)) {
    return undefined;
  }

  const report = read(body);

  return Result.isSuccess(report) ? report.success : undefined;
}

/** Decode a proven delivery into the few fields that may leave this module. */
function decode(delivery: RawDelivery): Result.Result<
  /** The body reports this event. */
  | ReceivedEvent
  /** The host only tests the address. */
  | "ping",
  /** The body does not fit the event name. */
  | "malformed"
  /** No subscription can allow this event. */
  | "kind"
> {
  const form = forms.get(headerValue(delivery, "x-github-event") ?? "");

  if (!form) {
    return Result.fail("kind");
  }

  const stamp = readStamp(delivery);

  if (!stamp) {
    return Result.fail("malformed");
  }

  const report = readReport(delivery, form);

  if (!report) {
    return Result.fail("malformed");
  }

  if (report === "ping") {
    return Result.succeed(report);
  }

  return Result.succeed({
    ...report,
    ...stamp,
  });
}

/**
 * Translate the deliveries of GitHub. The signature covers the raw body only, so the ID, the event
 * name and the time of a delivery prove nothing.
 */
export const githubFormat: WebhookFormat = {
  provider: "github",
  verify,
  decode,
};
