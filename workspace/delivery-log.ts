import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Data, Schema as S } from "effect";
import type { OperationId } from "../core/vocabulary.ts";
import { fingerprint } from "../workflows/artifacts.ts";
import type { DeliveryPlan } from "./delivery-plan.ts";

const reason = S.Literals([
  "Target",
  "Candidate",
  "Conflict",
  "Occupied",
  "Specification",
  "Private",
]);
const outcome = S.Union([
  S.Struct({ status: S.Literal("integrated") }),
  S.Struct({ status: S.Literal("blocked"), reason }),
]);

const decodeIntent = S.decodeUnknownSync(
  S.Struct({ nonce: S.String.check(S.isUUID()), binding: S.String }),
);
const decodeReceipt = S.decodeUnknownSync(S.Struct({ nonce: S.String, outcome }));

export type Outcome = typeof outcome.Type;
export class DeliveryMismatch extends Data.TaggedError("DeliveryMismatch") {}

function fileError(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

async function read(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1) throw new DeliveryMismatch();

  const contents: unknown = JSON.parse(await readFile(path, "utf8"));

  return contents;
}

function create(path: string, value: unknown) {
  return writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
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
  const binding = fingerprint({ operationId, plan });

  try {
    await create(path, { operationId, plan, binding, nonce });

    return { fresh: true, result, nonce };
  } catch (error) {
    if (!fileError(error, "EEXIST")) throw error;
  }

  const stored = decodeIntent(await read(path));
  if (stored.binding !== binding) throw new DeliveryMismatch();

  return { fresh: false, result, nonce: stored.nonce };
}

export type Intent = Awaited<ReturnType<typeof reserve>>;

async function publishReceipt(intent: Intent, outcome: Outcome) {
  const draft = await mkdtemp(intent.result + ".");

  try {
    await create(join(draft, "receipt"), { nonce: intent.nonce, outcome });

    // Rename exposes a complete receipt and cannot replace another nonempty directory.
    await rename(draft, intent.result);
  } catch (error) {
    await rm(draft, { recursive: true, force: true });
    throw error;
  }
}

/** Concurrent recovery and the original writer can only publish the same result. */
export async function record(intent: Intent, outcome: Outcome) {
  try {
    await publishReceipt(intent, outcome);
  } catch (error) {
    if (!fileError(error, "ENOTEMPTY") && !fileError(error, "EEXIST")) throw error;

    if (!isDeepStrictEqual(await recorded(intent), outcome)) throw new DeliveryMismatch();
  }
}

/** Absence means unresolved, never permission to run the operation again. */
export async function recorded(intent: Intent) {
  const directory = await lstat(intent.result).catch((error) => {
    if (fileError(error, "ENOENT")) return null;

    throw error;
  });

  if (!directory) return null;
  if (!directory.isDirectory()) throw new DeliveryMismatch();

  const receipt = decodeReceipt(await read(join(intent.result, "receipt")));
  if (receipt.nonce !== intent.nonce) throw new DeliveryMismatch();

  return receipt.outcome;
}
