/**
 * Address a project below the API root of a GitLab installation. GitLab takes the whole path as one
 * segment with encoded slashes.
 * @param path Groups and name of the project, as a verified lookup returned them.
 * @returns The segments of the address. Each caller adds the ones of its own resource behind them.
 */
export function projectSegments(path: readonly string[]) {
  return ["projects", path.join("/")];
}
