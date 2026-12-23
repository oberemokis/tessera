import { Data, Schema as S } from "effect";
import { RepositoryBinding } from "./repository.ts";
import { Command, DomainEvent, OperationId } from "./vocabulary.ts";

/** Identify the caller and the run with the schemas of the start command. */
const { projectId, actorId, requestId, runId } = Command.members[0].fields;

/** Supply a SHA-256 digest as 64 lowercase hexadecimal digits. */
const digest = DomainEvent.members[1].fields.inputDigest;

/** Compare a host's answer with the identities that a verified lookup records. */
const { principalId, repositoryId } = RepositoryBinding.fields;

/** Name a write in dotted lowercase words. A new adapter adds a name without a change here. */
const action = S.String.check(
  S.isPattern(/^(?=.{1,64}$)[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/u),
);

/**
 * Name an object within a repository, such as a ref or the thread that receives a comment.
 * One slash separates the segments, and no segment is empty, "." or "..". An adapter can put the
 * locator into an address, where any of these could lead out of the repository.
 */
const locator = S.String.check(
  S.isPattern(/^(?=.{1,256}$)(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u),
);

/**
 * Supply a host's version of an object. The pattern leaves no room for free text.
 * A revision is neither "." nor "..". An adapter can put it into an address, where either could
 * lead to another resource.
 */
const revision = S.String.check(S.isPattern(/^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,256}$/u));

/** Use the form that an approval accepts for its candidate, since both must be equal. */
const candidate = S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));

/** Supply the identifier that a host assigned to an effect. */
const effectId = S.String.check(S.isPattern(/^[A-Za-z0-9._:/=+-]{1,256}$/u));

/** Describe one remote write completely, without its content or any credential. */
export const HostIntent = S.Struct({
  /** Identify the project whose policy governs the write. */
  projectId,

  /** Identify the actor who asks for the write. */
  actorId,

  /** Identify the command. One actor reuses it only to repeat the same write. */
  requestId,

  /**
   * Identify the run that the write belongs to.
   * The route that builds the intent checks that the run belongs to the project and the actor.
   */
  runId,

  /** Name the write, for example "ref.update". It selects the adapter. */
  action,

  /** Supply the verified repository that the content comes from. */
  source: RepositoryBinding,

  /** Supply the source revision behind the content, or null when the content has none. */
  sourceRevision: S.NullOr(revision),

  /** Supply the verified repository and account that the write is limited to. */
  destination: RepositoryBinding,

  /** Name the object in the destination that the write changes or extends. */
  locator,

  /**
   * Supply the revision that the object must still have.
   * Null means that the object must not exist, or that the action has no such condition.
   */
  expected: S.NullOr(revision),

  /** Name the candidate that the approval covers. */
  candidate,

  /** Supply the digest of the exact bytes to send. The bytes themselves are never stored. */
  payloadDigest: digest,
});

/** Receive one complete description of a remote write. */
export type HostIntent = typeof HostIntent.Type;

/** Describe one effect as the host reports it, whoever caused it. */
export const HostEvidence = S.Struct({
  /**
   * Supply the operation ID that belongs to the effect.
   * A reply carries the ID of its own request. An observation carries an ID only if the host
   * stored it, and null otherwise.
   */
  operationId: S.NullOr(S.String),

  /** Supply the host's identifier of the effect. */
  effectId,

  /** Supply the host's identifier of the account that caused the effect. */
  principalId,

  /** Supply the host's identifier of the repository that contains the effect. */
  repositoryId,

  /** Name the object that the effect changed or extended. */
  locator,

  /** Supply the object's revision after the effect, or null when the host assigns none. */
  revision: S.NullOr(revision),

  /** Supply the digest of the content that the host holds, in the encoding of the payload. */
  payloadDigest: digest,
});

/** Receive one effect as the host reports it. */
export type HostEvidence = typeof HostEvidence.Type;

/** Keep what identifies an effect after it was attributed to an operation. */
export const HostReceipt = S.Struct({
  /** Supply the host's identifier of the effect. */
  effectId,

  /** Supply the object's revision after the effect, or null when the host assigns none. */
  revision: S.NullOr(revision),
});

/** Receive the identity of one attributed effect. */
export type HostReceipt = typeof HostReceipt.Type;

/** Say what is known about the effect of an operation. */
export const HostState = S.Literals([
  /** The intent is stored, and no request was sent. */
  "recorded",
  /** A request may have reached the host, and its outcome is unknown. */
  "dispatched",
  /** No attempt so far had an effect, and none can have one later, even if it is still unsent. */
  "absent",
  /** One effect belongs to the operation, and its receipt is stored. */
  "observed",
]);

/** Receive what is known about the effect of an operation. */
export type HostState = typeof HostState.Type;

/** Hold one version of a stored operation. Any accepted change makes an older ticket stale. */
export const Ticket = S.Struct({
  /** Identify the operation. It equals the grant of the consumed approval. */
  operationId: OperationId,

  /** Identify the project of the stored intent. */
  projectId,

  /** Identify the actor of the stored intent. */
  actorId,

  /** Identify the command of the stored intent. */
  requestId,

  /** Count the accepted changes since the intent was stored. */
  fence: S.Int.check(S.isGreaterThanOrEqualTo(0)),

  /** Supply what was known about the effect at this version. */
  state: HostState,

  /** Supply the receipt of an observed operation, and null in every other state. */
  receipt: S.NullOr(HostReceipt),
});

/** Receive one version of a stored operation. */
export type Ticket = typeof Ticket.Type;

/** Report that a request ID already belongs to a write with other inputs. */
export type HostConflict = {
  /** List the stored source and destination, since an alias alone can lead elsewhere by now. */
  readonly conflict: readonly RepositoryBinding[];
};

/** Name what a refused call wanted, so that the trail never shows a completed write as refused. */
export type HostDenialEvent =
  /** The call wanted to perform the write or to find its operation. */
  | "write"
  /** The call finished its work, and only its outcome is withheld. */
  | "result";

/** Name the refusals that leave an entry in the audit trail. */
export type HostDenialReason =
  /** The caller may not read the source or the destination. */
  | "forbidden"
  /** The approval does not cover the write, or its grant is no longer valid. */
  | "approval"
  /** The request ID belongs to a write with other inputs. */
  | "conflict"
  /** A repository could not be confirmed before a request was sent. */
  | "repository";

/** Refuse a write for a stable reason that reveals nothing about stored operations. */
export class HostDenied extends Data.TaggedError("HostDenied")<{
  /** Receive the category of the refusal. */
  readonly reason:
    /** The caller may not read the source or the destination, whether or not a record exists. */
    | "forbidden"
    /**
     * The approval does not cover the write, or its grant is no longer valid. An earlier request of
     * the same operation may already have had an effect.
     */
    | "approval"
    /** The request ID belongs to a write with other inputs. */
    | "conflict"
    /**
     * Another participant changed the operation first. A request of this call may already have been
     * sent, and a later reconcile returns the outcome.
     */
    | "stale";
}> {}

/** Report that a host's answer is missing. It carries no text of the host. */
export class HostUnknown extends Data.TaggedError("HostUnknown") {}

/** Reject undeclared fields, since a dropped one could carry content that must not be stored. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Decode a requested or stored intent, returning a schema failure for any other shape. */
export const decodeHostIntent = S.decodeUnknownResult(HostIntent, strict);

/** Decode an adapter's evidence, returning a schema failure for any other shape. */
export const decodeHostEvidence = S.decodeUnknownResult(HostEvidence, strict);

/** Decode all effects of an observation. One effect of another shape fails the whole list. */
export const decodeHostEvidenceList = S.decodeUnknownResult(S.Array(HostEvidence), strict);

/** Decode a stored receipt, returning a schema failure for any other shape. */
export const decodeHostReceipt = S.decodeUnknownResult(HostReceipt, strict);
