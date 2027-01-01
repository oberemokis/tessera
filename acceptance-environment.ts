/** What the acceptance programs take from their surroundings: variables and the state of a checkout. */
import { execFileSync } from "node:child_process";

/**
 * Copy variables of this process.
 * @param names Variables to copy. One that is not set is left out.
 * @returns An environment without any other variable.
 */
export function inherit(names: readonly string[]) {
  const environment: Record<string, string> = {};

  for (const name of names) {
    const value = process.env[name];

    if (value !== undefined) {
      environment[name] = value;
    }
  }

  return environment;
}

/**
 * Read the commit of a checkout and the status lines of its files. The caller decides what changes
 * mean.
 * @param root Directory of the checkout.
 * @returns The full ID of the commit as `revision`, and as `changes` one line for each changed or
 * untracked file, or an empty text. A failure of Git throws.
 */
export function readCheckout(root: string) {
  /** Run Git in the checkout and return its output without white space around it. */
  function git(...args: string[]) {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: inherit(["PATH", "HOME"]),
    }).trim();
  }

  return {
    revision: git("rev-parse", "HEAD"),
    changes: git("status", "--porcelain", "--untracked-files=all"),
  };
}
