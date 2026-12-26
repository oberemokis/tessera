import { isSingleLinkFile } from "./roots.ts";

import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Data, Schema as S } from "effect";
import type { OperationId } from "../core/vocabulary.ts";
import { fingerprint } from "../workflows/artifacts.ts";
import type { DeliveryPlan } from "./delivery-plan.ts";
import { hasNodeCode, missingAsNull } from "../node-error.ts";

/** The reason names the one condition of the branches, the commits or the checked work that failed. */
const reason = S.Literals([
  /** The target branch does not point directly to the planned base. */
  "Target",

  /** The source branch does not point directly to the planned candidate. */
  "Candidate",

  /** The candidate fails verification as a direct, single-parent successor to the base. */
  "Conflict",

  /** A worktree already has the target branch checked out. */
  "Occupied",

  /** The base or candidate specification tree differs from its planned state. */
  "Specification",

  /** The candidate changes environment paths or private local project state. */
  "Private",

  /** The leased checkout no longer has the content that was checked. */
  "Changed",
]);

/** Delivery reports successful integration or a blocked attempt with a reason. */
const outcome = S.Union([
  /** An integrated outcome confirms delivery without requiring a blocking reason. */
  S.Struct({
    /** The status confirms that the target advanced to the candidate. */
    status: S.Literal("integrated"),
  }),

  /** A blocked outcome tells callers why delivery could not proceed. */
  S.Struct({
    /** The status marks the delivery attempt as blocked. */
    status: S.Literal("blocked"),
    /** The reason identifies the condition that prevented integration. */
    reason,
  }),
]);

/** Require a valid reservation nonce and binding when reopening a delivery intent. */
const decodeIntent = S.decodeUnknownSync(
  S.Struct({
    /** Each stored intent supplies a UUID that identifies the reservation. */
    nonce: S.String.check(S.isUUID()),
    /** The binding stores a fingerprint of the operation ID and delivery plan. */
    binding: S.String,
  }),
);

/** Decode the saved nonce and terminal result before matching them to a reservation. */
const decodeReceipt = S.decodeUnknownSync(
  S.Struct({
    /** The receipt supplies a string that must match the intent's nonce. */
    nonce: S.String,
    /** The receipt records successful integration or the reason delivery stopped. */
    outcome,
  }),
);

/** Callers receive either integration confirmation or a specific blocking reason. */
export type Outcome = typeof outcome.Type;

/** Callers receive this error when delivery records conflict or violate storage requirements. */
export class DeliveryMismatch extends Data.TaggedError("DeliveryMismatch") {}

/** Parse JSON only from regular files with exactly one hard link. */
async function read(path: string) {
  const info = await lstat(path);

  if (!isSingleLinkFile(info)) {
    throw new DeliveryMismatch();
  }

  const contents: unknown = JSON.parse(await readFile(path, "utf8"));

  return contents;
}

/** Create and flush a new owner-only JSON file, rejecting existing paths. */
function create(path: string, value: unknown) {
  return writeFile(path, JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
}

/** Only the process that created the exclusive intent may advance the target. */
function freshReservation(result: string, nonce: string) {
  return {
    fresh: true,
    result,
    nonce,
  };
}

/** Replays must inspect the receipt for the nonce stored by the original creator. */
function replayedReservation(result: string, nonce: string) {
  return {
    fresh: false,
    result,
    nonce,
  };
}

/** Only the exclusive creator can dispatch. An interrupted writer leaves a reconciliation fence. */
export async function reserve(
  state: string,
  operationId: typeof OperationId.Type,
  plan: DeliveryPlan,
) {
  const path = join(state, "integration-" + fingerprint(operationId));

  const result = path + ".result";

  const nonce = randomUUID();

  const binding = fingerprint({
    operationId,
    plan,
  });

  try {
    await create(path, {
      operationId,
      plan,
      binding,
      nonce,
    });

    return freshReservation(result, nonce);
  } catch (error) {
    if (!hasNodeCode(error, "EEXIST")) {
      throw error;
    }
  }

  const stored = decodeIntent(await read(path));
  if (stored.binding !== binding) {
    throw new DeliveryMismatch();
  }

  return replayedReservation(result, stored.nonce);
}

/** The reservation indicates dispatch eligibility and supplies a receipt path and nonce. */
export type Intent = Awaited<ReturnType<typeof reserve>>;

/**
 * Format the single receipt location used for both publication and replay.
 * @param directory Draft directory or atomically published result directory.
 * @returns Path to its receipt file.
 */
function receiptPath(directory: string) {
  return join(directory, "receipt");
}

/** Publish a complete receipt by renaming its directory, removing drafts on failure. */
async function publishReceipt(intent: Intent, outcome: Outcome) {
  const draft = await mkdtemp(intent.result + ".");

  try {
    await create(receiptPath(draft), {
      nonce: intent.nonce,
      outcome,
    });

    // Rename exposes a complete receipt and cannot replace another nonempty directory.
    await rename(draft, intent.result);
  } catch (error) {
    await rm(draft, {
      recursive: true,
      force: true,
    });

    throw error;
  }
}

/** Concurrent recovery and the original writer can only publish the same result. */
export async function record(intent: Intent, outcome: Outcome) {
  try {
    await publishReceipt(intent, outcome);
  } catch (error) {
    /** The error indicates neither an existing path nor a nonempty directory. */
    function isNotReceiptCollision() {
      return !hasNodeCode(error, "ENOTEMPTY") && !hasNodeCode(error, "EEXIST");
    }

    if (isNotReceiptCollision()) {
      throw error;
    }

    if (!isDeepStrictEqual(await recorded(intent), outcome)) {
      throw new DeliveryMismatch();
    }
  }
}

/** Absence means unresolved, never permission to run the operation again. */
export async function recorded(intent: Intent) {
  const directory = await lstat(intent.result).catch(missingAsNull);

  if (!directory) {
    return null;
  }

  if (!directory.isDirectory()) {
    throw new DeliveryMismatch();
  }

  const receipt = decodeReceipt(await read(receiptPath(intent.result)));
  if (receipt.nonce !== intent.nonce) {
    throw new DeliveryMismatch();
  }

  return receipt.outcome;
}

/** A confirmed commit is durable even if the target later moves. */
export function integrated() {
  return {
    status: "integrated",
  } as const;
}

/** Record the exact obstruction established before changing the target. */
export function blocked(obstruction: typeof reason.Type) {
  return {
    status: "blocked",
    reason: obstruction,
  } as const;
}
