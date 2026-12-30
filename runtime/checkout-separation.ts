import { posix, win32 } from "node:path";
import { comparedName, directoriesAbove, realPath, variableValues } from "./opencode-settings.ts";

/**
 * List a path itself and every directory that its spelling names on the way.
 * @param path Absolute path, which can lead through links.
 * @returns The path, then its parent directories from the nearest one to the root.
 */
function pathSteps(path: string) {
  return [path, ...directoriesAbove(path)];
}

/**
 * Tell whether a path can lead into a directory. Both its spelling and the place that its links
 * lead to count, because whoever works in the directory can point a link there elsewhere. An
 * unresolved path cannot disprove anything.
 * @param path Absolute path to judge, which can lead through links.
 * @param directory Absolute directory that it must not lead into.
 * @returns True if the path is spelled through the directory, if it leads to the directory or below
 * it, or if one of the two cannot be resolved.
 */
export function mayLieWithin(path: string, directory: string): boolean {
  const place = realPath(path);

  const root = realPath(directory);

  if (place === undefined) {
    return true;
  }

  /** The step is the directory, however it is spelled. */
  function isDirectory(step: string) {
    return realPath(step) === root;
  }

  return root === undefined || [...pathSteps(path), ...pathSteps(place)].some(isDirectory);
}

/** Choose the path rules of a platform, which can differ from those of this process. */
function pathRules(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

/** The path means one place for every process, and that place lies outside of the checkout. */
function isOutside(path: string, checkout: string, platform: NodeJS.Platform) {
  return pathRules(platform).isAbsolute(path) && !mayLieWithin(path, checkout);
}

/** List the entries that work on the project cannot fill with programs, in their given order. */
function safeEntries(searchPath: string, checkout: string, platform: NodeJS.Platform) {
  const { delimiter } = pathRules(platform);

  /** The project cannot change what lies in this directory. */
  function isSafe(entry: string) {
    return isOutside(entry, checkout, platform);
  }

  return searchPath.split(delimiter).filter(isSafe);
}

/** Join the safe entries of a search path again, and refuse one that has none. */
function safeSearchPath(searchPath: string, checkout: string, platform: NodeJS.Platform) {
  const entries = safeEntries(searchPath, checkout, platform);

  // An empty text would mean the working directory.
  if (entries.length === 0) {
    throw new Error("The search for programs would have no safe directory");
  }

  return entries.join(pathRules(platform).delimiter);
}

/** The variables that lead a Windows process to its command interpreter and system programs. */
const windowsPlaces: readonly string[] = ["COMSPEC", "SYSTEMROOT", "WINDIR"];

/**
 * Require what a Windows process needs to find programs. The parent process adds its own value for
 * an absent variable, and nobody would have judged that one.
 */
function requireWindowsVariables(environment: NodeJS.ProcessEnv, checkout: string) {
  /** No spelling of the name has a value. */
  function isAbsent(name: string) {
    return variableValues(environment, name, "win32").length === 0;
  }

  /** The project cannot change the place that this value names. */
  function isSafe(value: string) {
    return isOutside(value, checkout, "win32");
  }

  /** At least one spelling of the name leads to a place that the project may change. */
  function mayLeadInside(name: string) {
    return !variableValues(environment, name, "win32").every(isSafe);
  }

  if (["PATH", ...windowsPlaces].some(isAbsent)) {
    throw new Error("A variable that the platform needs is absent");
  }

  if (windowsPlaces.some(mayLeadInside)) {
    throw new Error("A variable that the platform needs may lead into the checkout");
  }
}

/**
 * Keep the variables of a process from leading it to programs in the checkout. OpenCode 2.5.1 finds
 * a server that is named without a path through such an entry of `PATH`, also through a relative
 * one, as observed on macOS.
 * @param environment Given environment, which stays unchanged.
 * @param checkout Absolute path of the checkout.
 * @param platform Platform of the process. Its path rules, separator and comparison of names count,
 * not those of this process. Any other than Windows counts as Unix.
 * @returns The same variables. `PATH` has only its absolute entries outside of the checkout, in
 * their given order. Outside of Windows an absent `PATH` stays absent, and another spelling of the
 * name is an ordinary variable.
 * @throws An `Error` without a name or value when a given `PATH` has no such entry. On Windows also
 * when `PATH`, `COMSPEC`, `SYSTEMROOT` or `WINDIR` is absent, or when one of the last three is
 * relative or may lie in the checkout.
 */
export function separatedEnvironment(
  environment: NodeJS.ProcessEnv,
  checkout: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    requireWindowsVariables(environment, checkout);
  }

  /** Change only a search path that has a value. */
  function separateVariable([name, value]: [string, string | undefined]): [
    string,
    string | undefined,
  ] {
    const isSearchPath = value !== undefined && comparedName(name, platform) === "PATH";

    return [name, isSearchPath ? safeSearchPath(value, checkout, platform) : value];
  }

  return Object.fromEntries(Object.entries(environment).map(separateVariable));
}
