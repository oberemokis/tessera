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

/** Match an ID without a dot, because a dot separates the parts of the signed text. */
const deliveryIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;

/** Match a time in whole seconds that stays a safe integer in milliseconds. */
const timestampPattern = /^[0-9]{1,12}$/u;

/** List the actions of issues and merge requests and the states of pipelines and jobs. */
const actions: ReadonlySet<string> = new Set([
  "approval",
  "approved",
  "canceled",
  "canceling",
  "close",
  "created",
  "failed",
  "manual",
  "merge",
  "open",
  "pending",
  "preparing",
  "reopen",
  "running",
  "scheduled",
  "skipped",
  "success",
  "unapproval",
  "unapproved",
  "update",
  "waiting_for_resource",
]);

/** Require the fields that the body of every project event has. */
const common = {
  /** Identify the project. */
  project: S.Struct({
    /** Supply the immutable ID, which a move does not change. */
    id: HostNumber,
  }),
};

/** Accept an action, which GitLab leaves out if a test or the system caused the event. */
const optionalAction = S.optionalKey(S.NullOr(S.String));

/** Accept the body of the `Issue Hook`. */
const IssueBody = S.Struct({
  ...common,

  /** Require the signed name of the event. */
  object_kind: S.Literal("issue"),

  /** Describe the issue. */
  object_attributes: S.Struct({
    /** Supply the number within the project, not the ID across all projects. */
    iid: HostNumber,

    /** Say what happened to the issue. */
    action: optionalAction,
  }),
});

/** Accept the body of the `Merge Request Hook`. */
const ChangeBody = S.Struct({
  ...common,

  /** Require the signed name of the event. */
  object_kind: S.Literal("merge_request"),

  /** Describe the merge request. */
  object_attributes: S.Struct({
    /** Supply the number within the project, not the ID across all projects. */
    iid: HostNumber,

    /** Say what happened to the merge request. */
    action: optionalAction,

    /** Describe the last proposed commit, or null while the source branch has none. */
    last_commit: S.NullOr(
      S.Struct({
        /** Name the commit. */
        id: CommitId,
      }),
    ),
  }),
});

/** Accept the body of the `Push Hook`. */
const PushBody = S.Struct({
  ...common,

  /** Require the signed name of the event. */
  object_kind: S.Literal("push"),

  /** Name the commit after the push. It consists of zeros for a deleted branch. */
  after: CommitId,
});

/** Accept the body of the `Pipeline Hook`. */
const PipelineBody = S.Struct({
  ...common,

  /** Require the signed name of the event. */
  object_kind: S.Literal("pipeline"),

  /** Describe the pipeline. */
  object_attributes: S.Struct({
    /** Identify the pipeline. */
    id: HostNumber,

    /** Name the commit that the pipeline tests. */
    sha: CommitId,

    /** Supply the state, which takes the place of an action. */
    status: S.String,
  }),
});

/** Accept the body of the `Job Hook`, which still calls a job a build. */
const JobBody = S.Struct({
  ...common,

  /** Require the signed name of the event. */
  object_kind: S.Literal("build"),

  /** Identify the job. */
  build_id: HostNumber,

  /** Supply the state, which takes the place of an action. */
  build_status: S.String,

  /** Name the commit that the job tests. */
  sha: CommitId,
});

/** Decode an issue body. Further fields are dropped, since a host adds some at any time. */
const decodeIssue = S.decodeUnknownResult(IssueBody);

/** Decode a merge request body without its further fields. */
const decodeChange = S.decodeUnknownResult(ChangeBody);

/** Decode a push body without its further fields. */
const decodePush = S.decodeUnknownResult(PushBody);

/** Decode a pipeline body without its further fields. */
const decodePipeline = S.decodeUnknownResult(PipelineBody);

/** Decode a job body without its further fields. */
const decodeJob = S.decodeUnknownResult(JobBody);

/** Keep a listed action, or null if the body names none. */
function reportedAction({ action }: (typeof IssueBody.Type)["object_attributes"]) {
  return typeof action === "string" ? listedAction(action, actions) : null;
}

/** Keep the number and the action of an issue. */
function reportIssue({ project, object_attributes }: typeof IssueBody.Type): HostReport {
  return {
    kind: "issue",
    repositoryId: String(project.id),
    object: `issue/${object_attributes.iid}`,
    revision: null,
    action: reportedAction(object_attributes),
  };
}

/** Keep the number, the proposed commit and the action of a merge request. */
function reportChange({ project, object_attributes }: typeof ChangeBody.Type): HostReport {
  return {
    kind: "change",
    repositoryId: String(project.id),
    object: `change/${object_attributes.iid}`,
    revision: object_attributes.last_commit?.id ?? null,
    action: reportedAction(object_attributes),
  };
}

/** Keep the new commit of a push. */
function reportPush({ project, after }: typeof PushBody.Type): HostReport {
  return {
    kind: "push",
    repositoryId: String(project.id),
    object: null,
    revision: pushedCommit(after),
    action: null,
  };
}

/** Keep the ID, the commit and the state of a pipeline. */
function reportPipeline({ project, object_attributes }: typeof PipelineBody.Type): HostReport {
  return {
    kind: "ci",
    repositoryId: String(project.id),
    object: `run/${object_attributes.id}`,
    revision: object_attributes.sha,
    action: listedAction(object_attributes.status, actions),
  };
}

/** Keep the ID, the commit and the state of a job. */
function reportJob({ project, build_id, build_status, sha }: typeof JobBody.Type): HostReport {
  return {
    kind: "ci",
    repositoryId: String(project.id),
    object: `run/${build_id}`,
    revision: sha,
    action: listedAction(build_status, actions),
  };
}

/** Read the body of the `Issue Hook`. */
function readIssue(body: HostBody) {
  return Result.map(decodeIssue(body), reportIssue);
}

/** Read the body of the `Merge Request Hook`. */
function readChange(body: HostBody) {
  return Result.map(decodeChange(body), reportChange);
}

/** Read the body of the `Push Hook`. */
function readPush(body: HostBody) {
  return Result.map(decodePush(body), reportPush);
}

/** Read the body of the `Pipeline Hook`. */
function readPipeline(body: HostBody) {
  return Result.map(decodePipeline(body), reportPipeline);
}

/** Read the body of the `Job Hook`. */
function readJob(body: HostBody) {
  return Result.map(decodeJob(body), reportJob);
}

/** Read the body of one event, or fail if it does not have the form of the event. */
type ReadEvent = (body: HostBody) => Result.Result<HostReport, unknown>;

/** Find the reader of each supported event by the name in its header. */
const readers: ReadonlyMap<string, ReadEvent> = new Map<string, ReadEvent>([
  ["Issue Hook", readIssue],
  ["Merge Request Hook", readChange],
  ["Push Hook", readPush],
  ["Pipeline Hook", readPipeline],
  ["Job Hook", readJob],
]);

/** Read the ID and the time of a delivery whose identifying headers occur once, or nothing. */
function readStamp(delivery: RawDelivery): VerifiedDelivery | undefined {
  const deliveryId = headerValue(delivery, "webhook-id") ?? "";

  if (!deliveryIdPattern.test(deliveryId)) {
    return undefined;
  }

  const timestamp = headerValue(delivery, "webhook-timestamp") ?? "";

  if (!timestampPattern.test(timestamp)) {
    return undefined;
  }

  return {
    deliveryId,
    signedAt: Number(timestamp) * 1000,
  };
}

/** Accept bytes that spell exactly this text. Node skips every character that is no Base64. */
function spellsKey(bytes: Buffer, text: string) {
  return bytes.byteLength > 0 && bytes.toString("base64") === text;
}

/** Decode the bytes of a key, or nothing if it is no Base64. An empty key would let anyone sign. */
function keyBytes(key: Redacted.Redacted<string>) {
  const text = Redacted.value(key).replace(/^whsec_/u, "");

  const bytes = Buffer.from(text, "base64");

  return spellsKey(bytes, text) ? bytes : undefined;
}

/** Compute the signature that GitLab sends for the ID, the time and the raw body. */
function signatureOf(delivery: RawDelivery, key: Buffer) {
  // A missing header is signed as an empty text, so that the time never tells what was missing.
  const deliveryId = headerValue(delivery, "webhook-id") ?? "";

  const timestamp = headerValue(delivery, "webhook-timestamp") ?? "";

  const digest = createHmac("sha256", key)
    .update(`${deliveryId}.${timestamp}.`)
    .update(delivery.body)
    .digest("base64");

  return `v1,${digest}`;
}

/** Find the expected signature among the ones in the header. Only the version v1 can equal it. */
function hasSignature(delivery: RawDelivery, expected: string) {
  /** Compare one signature with its version. */
  function isExpected(supplied: string) {
    return isSameSignature(supplied, expected);
  }

  const signatures = headerValue(delivery, "webhook-signature") ?? "";

  return signatures.split(" ").some(isExpected);
}

/** Prove the ID, the time and the raw body with one key. A plain token is not even read. */
function verify(delivery: RawDelivery, key: Redacted.Redacted<string>) {
  const bytes = keyBytes(key);

  if (!bytes) {
    return undefined;
  }

  const expected = signatureOf(delivery, bytes);

  return hasSignature(delivery, expected) ? readStamp(delivery) : undefined;
}

/** Read the report of a body, or nothing if it does not have the form of the named event. */
function readReport({ body: bytes }: RawDelivery, read: ReadEvent) {
  const body = readHostBody(bytes);

  if (!body) {
    return undefined;
  }

  const report = read(body);

  return Result.isSuccess(report) ? report.success : undefined;
}

/** Decode a proven delivery into the few fields that may leave this module. */
function decode(delivery: RawDelivery): Result.Result<
  ReceivedEvent,
  /** The body does not fit the event name. */
  | "malformed"
  /** No subscription can allow this event. */
  | "kind"
> {
  const read = readers.get(headerValue(delivery, "x-gitlab-event") ?? "");

  if (!read) {
    return Result.fail("kind");
  }

  const stamp = readStamp(delivery);

  if (!stamp) {
    return Result.fail("malformed");
  }

  const report = readReport(delivery, read);

  if (!report) {
    return Result.fail("malformed");
  }

  return Result.succeed({
    ...report,
    ...stamp,
  });
}

/**
 * Translate the deliveries of GitLab since 19.0, which sign the ID, the time and the raw body.
 * No real installation was observed yet, so a live route must not use this format.
 */
export const gitlabFormat: WebhookFormat = {
  provider: "gitlab",
  verify,
  decode,
};
