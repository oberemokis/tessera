import manifest from "../package.json" with { type: "json" };

/**
 * Explain why this runtime cannot be trusted to run Tessera.
 * Another version can pass many checks and still fail or hang in the rest, with unrelated errors.
 * @param actual Version of the running Bun, or undefined in another runtime.
 * @param required Exact version pinned in package.json.
 * @returns A message that names both versions, or undefined when they match.
 */
export function runtimeProblem(actual: string | undefined, required: string) {
  if (actual === required) {
    return undefined;
  }

  const found = actual === undefined ? "another runtime" : `Bun ${actual}`;

  return `Tessera needs Bun ${required}, but this is ${found}. Install Bun ${required} and put it first on PATH.`;
}

if (import.meta.main) {
  const problem = runtimeProblem(process.versions.bun, manifest.engines.bun);

  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  }
}
