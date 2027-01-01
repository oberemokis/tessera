/** What a live run writes: messages on the terminal and private files. */
import { renameSync, writeFileSync } from "node:fs";

/**
 * Print one message. A closed terminal refuses the write, and that must not end the program before
 * everything that it started is gone and its record is written.
 * @param message Text for the operator.
 * @param level Output to use: `log` for the standard output, `error` for the error output.
 */
export function tell(
  message: string,
  level:
    /** Report what the operator expects. */
    | "log"
    /** Report a problem. */
    | "error" = "log",
) {
  try {
    console[level](message);
  } catch {
    // Nobody can read the message any more, and the record states the end of the run.
  }
}

/**
 * Write a file that only this user can read. Its name appears together with its whole content, and an
 * earlier file of this name is replaced at once.
 * @param path Path of the file.
 * @param content Value to write as JSON.
 */
export function writePrivately(path: string, content: unknown) {
  const unfinished = `${path}.partial`;

  writeFileSync(unfinished, `${JSON.stringify(content, null, 2)}\n`, {
    mode: 0o600,
  });

  renameSync(unfinished, path);
}
