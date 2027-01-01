import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Predicate } from "effect";
import {
  type Accounts,
  type ApprovedDelivery,
  RouteStopped,
  type Steps,
} from "./acceptance-contract.ts";
import { sha256 } from "./digest.ts";
import type { GuidedHost } from "./guided.ts";
import {
  readArtifact,
  type Reference,
  setReader,
  storeArtifact,
} from "./state/postgres-artifacts.ts";
import type { StageArtifact } from "./workflows/artifacts.ts";
import { git } from "./workspace/git-root.ts";

/** Name the account that owns a stored text and every other account that may read it. */
export type Audience = {
  /** Name the project that keeps the text. */
  readonly projectId: string;

  /** Name the account that stores the text and decides who reads it. */
  readonly ownerId: string;

  /** List the accounts that may read it besides the owner. */
  readonly readerIds: readonly string[];
};

/**
 * Describe evidence that the operator owns and the approver may read.
 * @param accounts Accounts of the installation.
 * @returns The audience of everything but the review, which belongs to the reviewer.
 */
export function operatorEvidence({ projectId, operatorId, approverId }: Accounts): Audience {
  return {
    projectId,
    ownerId: operatorId,
    readerIds: [approverId],
  };
}

/**
 * Let the readers of an audience read evidence that its owner has already stored. This grants access
 * again even if the owner withdrew it before.
 * @param audience Owner and readers.
 * @param digest SHA-256 hex digest of the stored bytes.
 */
export const shareEvidence = Effect.fn(function* (
  { projectId, ownerId, readerIds }: Audience,
  digest: string,
) {
  const owner = {
    projectId,
    actorId: ownerId,
  };

  for (const readerId of readerIds) {
    yield* setReader(owner, digest, readerId, true);
  }
});

/**
 * Store bytes unchanged and share them. Equal bytes of one owner keep their reference. Every reader
 * is granted access again, even if the owner withdrew it after an earlier call. Nothing is redacted
 * here, so the caller must have removed secrets and personal data already.
 *
 * The retention of `0` seconds leaves the lifetime of the text to the host. `collectArtifacts` may
 * delete every text that no execution pins at any time, although later steps, `inspectDelivery` and
 * the reader of a study still need it. `Installation` states when the host may collect. Storing the
 * same bytes with a longer retention keeps the reference and the later end of both retentions.
 * @param audience Owner and readers.
 * @param bytes Exact content, which becomes shared evidence and can become the input of an agent.
 * @returns The reference, whose digest is the SHA-256 of the bytes.
 */
export const storeBytes = Effect.fn(function* (audience: Audience, bytes: Uint8Array) {
  const owner = {
    projectId: audience.projectId,
    actorId: audience.ownerId,
  };

  const reference = yield* storeArtifact(owner, bytes, 0);

  yield* shareEvidence(audience, reference.digest);

  return reference;
});

/**
 * Store one text and share it. Equal texts of one owner keep their reference.
 * @param audience Owner and readers.
 * @param text Text to store as UTF-8.
 * @returns The reference, whose digest is the SHA-256 of the text.
 */
export function storeText(audience: Audience, text: string) {
  return storeBytes(audience, new TextEncoder().encode(text));
}

/**
 * Read one stored text as the operator.
 * @param accounts Accounts of the installation.
 * @param reference Owner and digest of the text.
 * @returns The text. Evidence that is gone or no longer shared with the operator fails.
 */
export const readText = Effect.fn(function* (
  { projectId, operatorId }: Accounts,
  reference: Reference,
) {
  const operator = {
    projectId,
    actorId: operatorId,
  };

  return new TextDecoder().decode(yield* readArtifact(operator, reference));
});

/**
 * Read a list of stored texts as the operator, to prove that each one is still there and shared.
 * @param accounts Accounts of the installation.
 * @param references Owner and digest of every text.
 */
export const requireReadable = Effect.fn(function* (
  accounts: Accounts,
  references: readonly Reference[],
) {
  for (const reference of references) {
    yield* readText(accounts, reference);
  }
});

/** Describe evidence that a client did not show after the target branch has moved. */
function evidenceStopped(delivery: ApprovedDelivery, cause?: unknown) {
  return new RouteStopped({
    at: "evidence",
    reason: "NotAccepted",
    delivery,
    cause,
  });
}

/** Read one stored text as a client shows it. */
const readShown = Effect.fn(function* (
  steps: Steps,
  reference: Reference,
  delivery: ApprovedDelivery,
) {
  /** Ask the client for the bytes. */
  function readBytes() {
    return steps.read(reference);
  }

  /** Report a client that failed. */
  function asStop(cause: unknown) {
    return evidenceStopped(delivery, cause);
  }

  return yield* Effect.tryPromise({
    try: readBytes,
    catch: asStop,
  });
});

/**
 * Read all evidence through the clients and compare it with the stored digests. Evidence that a
 * client does not show, or shows with other bytes, stops the route with `NotAccepted` at `evidence`.
 * @param steps Supplies the bytes that the clients show.
 * @param references Evidence of the route.
 * @param delivery Delivery that has moved the target branch. A stop names it.
 */
export const confirmEvidence = Effect.fn(function* (
  steps: Steps,
  references: readonly Reference[],
  delivery: ApprovedDelivery,
) {
  for (const reference of references) {
    const bytes = yield* readShown(steps, reference, delivery);

    if (sha256(bytes) !== reference.digest) {
      return yield* evidenceStopped(delivery);
    }
  }
});

/** Describe what the check of the guided host receives. */
export type CheckPlan = Parameters<GuidedHost["test"]>[0];

/** Describe one observation of the check as the testing artifact stores it. */
export type TestRecord = Extract<
  StageArtifact,
  {
    /** Select the artifact of the testing stage. */
    _tag: "testing";
  }
>["records"][number];

/**
 * Complete an observation to a record. Its report cannot exist before the record is decoded.
 * @param observation One observation of the check as the host returned it.
 * @returns The same observation with an empty report and an empty measurement.
 */
export function withoutReport(observation: Readonly<Record<string, unknown>>) {
  return {
    ...observation,
    report: null,
    measurement: null,
  };
}

/**
 * Take the records out of a decoded testing artifact.
 * @param artifact Decoded artifact of a stage.
 * @returns Its records, or none for the artifact of another stage.
 */
export function recordsOf(artifact: StageArtifact): readonly TestRecord[] {
  return artifact._tag === "testing" ? artifact.records : [];
}

/** Keep what the check observed, and leave out what only the record adds. */
function observedPart({ report: _report, measurement: _measurement, ...observed }: TestRecord) {
  return observed;
}

/** Keep what all observations of the check reported, in the same order. */
function observedParts(records: readonly TestRecord[]) {
  return records.map(observedPart);
}

/**
 * Write the report of a check in the form of the guided run, with nothing but decoded fields.
 * @param plan Candidate, trial and checks that the host received.
 * @param records Decoded observations of the check.
 * @returns The JSON text to store.
 */
export function describeReport(
  { candidate, trial, checks }: CheckPlan,
  records: readonly TestRecord[],
) {
  return JSON.stringify({
    candidate,
    trial,
    checks,
    entries: observedParts(records),
  });
}

/** Describe a regular file as far as a commit can hold it. */
type FileContent = {
  /** Supply the raw bytes. */
  readonly bytes: Uint8Array;

  /** Tell whether its owner may execute it, which is the only permission that Git keeps. */
  readonly executable: boolean;
};

/**
 * Write the entry that `git ls-tree -r -z` lists for a file with exactly these bytes. Git itself is
 * not asked for the ID, because it would convert the bytes as the repository configures it.
 * @param path Path of the file, relative to the project.
 * @param content Raw bytes and execute permission of the file.
 * @param idLength Digits of an object ID in this repository: 40 for SHA-1 and 64 for SHA-256.
 * @returns Mode, type, object ID and path, without the final NUL character.
 */
export function treeEntryOf(
  path: string,
  { bytes, executable }: FileContent,
  idLength: number,
): string {
  const id = createHash(idLength === 40 ? "sha1" : "sha256")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");

  const mode = executable ? "100755" : "100644";

  return `${mode} blob ${id}\t${path}`;
}

/** Read one regular file, or `null` if something else has its name. */
async function readContent(file: string): Promise<FileContent | null> {
  const info = await lstat(file);

  if (!info.isFile()) {
    return null;
  }

  return {
    bytes: await readFile(file),
    executable: (info.mode & 0o100) !== 0,
  };
}

/** Count a file that cannot be read as missing. */
function asMissing() {
  return null;
}

/** Tell whether a checkout has the file of one listed entry with its raw bytes. */
async function holdsEntry(checkout: string, entry: string, idLength: number) {
  const path = entry.slice(entry.indexOf("\t") + 1);

  // The lease lock reports a rejection as a failed allocation, so a missing file is a value.
  const content = await readContent(join(checkout, path)).catch(asMissing);

  return content !== null && treeEntryOf(path, content, idLength) === entry;
}

/**
 * Tell whether a checkout has every file of a commit with its raw bytes. A Git diff cannot tell it,
 * because it respects `assume-unchanged`, `skip-worktree` and the conversions of the repository.
 * @param checkout Directory of the checkout.
 * @param commit Full object ID of the commit.
 * @returns Whether no file is missing, has another type or has other bytes. A file that only the
 * checkout has does not count.
 */
export async function holdsRawFiles(checkout: string, commit: string): Promise<boolean> {
  const listing = await git(checkout, "ls-tree", "-r", "-z", commit);

  // Every entry ends with a NUL character, so nothing follows the last one.
  const entries = listing.split("\0").slice(0, -1);

  for (const entry of entries) {
    const holdsFile = await holdsEntry(checkout, entry, commit.length);

    if (!holdsFile) {
      return false;
    }
  }

  return true;
}

/**
 * Order two properties by their names, without the rules of any language.
 * @param left Name and value of one property.
 * @param right Name and value of the other property.
 * @returns A negative number if the left name comes first, a positive one if the right name does, and
 * 0 for equal names.
 */
function byName([left]: readonly [string, unknown], [right]: readonly [string, unknown]) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * Sort the properties of an object. `JSON.stringify` calls this for every value at every level.
 * @param _key Name of the value, which does not matter here.
 * @param value JSON data.
 * @returns A sorted copy of an object, or any other value as it is, including the order of a list.
 */
function sortProperties(_key: string, value: unknown) {
  return Predicate.isObject(value) ? Object.fromEntries(Object.entries(value).sort(byName)) : value;
}

/**
 * Write a value as JSON text with sorted properties at every level. The SHA-256 of this text is the
 * `fingerprint` of `workflows/artifacts.ts`, which the engineering route expects as the reference of
 * a stage artifact.
 * @param value JSON data.
 * @returns The same text for equal data, whatever order its properties have.
 */
export function sortedJson(value: unknown) {
  return JSON.stringify(value, sortProperties);
}
