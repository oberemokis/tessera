import { dirname, join } from "node:path";
import { sha256 } from "../digest.ts";
import { approvedInstructions, isWithoutLinks, type RestrictedRoute } from "./opencode-settings.ts";
import { readRegularFile } from "./regular-file.ts";

/**
 * Count a file that is not the approved one. With any number of loaded copies the total is never
 * one.
 */
const refusedCount = 2;

/** The instruction lies directly in the root of the checkout. */
function isInRoot([path]: readonly [string, string]) {
  return dirname(path) === ".";
}

/** List the approved instructions of the checkout root with their digests. */
function rootInstructions(route: RestrictedRoute) {
  return [...approvedInstructions(route)].filter(isInRoot);
}

/** Read the present text of one instruction and compare its bytes with the approved digest. */
function approvedText(
  checkout: string,
  path: string,
  digest: string,
):
  /** The approved text. */
  | string
  /** The file is missing, unreadable, changed or in another place. */
  | undefined {
  try {
    const bytes = readRegularFile(join(checkout, path));

    const isApproved = sha256(bytes) === digest && isWithoutLinks(checkout, path);

    return isApproved ? bytes.toString("utf8") : undefined;
  } catch {
    // The error can name the path, so only the fact of the failure leaves this function.
    return undefined;
  }
}

/**
 * Write a text as it stands inside a JSON string.
 * @param text Text of an instruction.
 * @returns The escaped text without the quotes around it.
 */
function escapedText(text: string) {
  return JSON.stringify(text).slice(1, -1);
}

/**
 * Count the copies of a text in the payload, both as it is and inside a JSON string.
 * @param payload Exact text of the submission.
 * @param text Approved text of an instruction.
 * @returns The number of copies that do not overlap. An empty text counts as one copy.
 */
function countCopies(payload: string, text: string) {
  // No payload can show whether it holds an empty text, and the model misses nothing without it.
  if (text === "") {
    return 1;
  }

  // Cutting the escaped copies out first counts a text once if JSON leaves it unchanged.
  const rest = payload.split(escapedText(text));

  /** Count the copies in the text as it is between two escaped ones. */
  function countRaw(total: number, piece: string) {
    return total + piece.split(text).length - 1;
  }

  return rest.reduce(countRaw, rest.length - 1);
}

/**
 * Count how often a submission itself supplies each approved instruction of the checkout root.
 * Reads the files of the checkout. Instructions below the root get no entry, because only a read
 * brings them into a session.
 * @param route Approved route.
 * @param checkout Absolute path of the checkout.
 * @param payload Exact text of the submission.
 * @returns The number of copies by the path in the checkout. An empty file counts as supplied once.
 * A file that is not the approved one gets a count above one, which no session can pass.
 */
export function suppliedCounts(
  route: RestrictedRoute,
  checkout: string,
  payload: string,
): ReadonlyMap<string, number> {
  /** Pair one instruction with the number of its copies. */
  function countInstruction([path, digest]: readonly [string, string]): [string, number] {
    const text = approvedText(checkout, path, digest);

    return [path, text === undefined ? refusedCount : countCopies(payload, text)];
  }

  return new Map(rootInstructions(route).map(countInstruction));
}
