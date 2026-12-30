/**
 * Address a repository below the API root of a GitHub installation.
 * @param path Owner and name of the repository, as a verified lookup returned them.
 * @returns The segments of the address. Each caller adds the ones of its own resource behind them.
 */
export function repositorySegments(path: readonly string[]) {
  return ["repos", ...path];
}
