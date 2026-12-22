import { execFileSync } from "node:child_process";

/**
 * Run Git synchronously with a fixture home and no system or inherited repository configuration.
 * @param home - Directory used for HOME, independent of the working directory.
 * @param cwd - Directory in which Git resolves relative paths.
 * @param args - Subcommand and arguments in execution order.
 * @returns Untrimmed UTF-8 stdout. A failed command throws.
 */
export function fixtureGit(home: string, cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

/**
 * Run a Git command with the fixture repository as its own home.
 * @param cwd - Working directory and isolated Git home.
 * @param args - Subcommand and arguments in execution order.
 * @returns Trimmed UTF-8 stdout. A failed command throws.
 */
export function repositoryGit(cwd: string, ...args: string[]) {
  return fixtureGit(cwd, cwd, ...args).trim();
}
