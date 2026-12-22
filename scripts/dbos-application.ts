/** Versions stored by DBOS 5.7.0 before the workflow callbacks were extracted. */
const originalVersions = {
  /** Crash recovery uses one intent step followed by the provider dispatch. */
  "recovery-probe": "e9db60869427f7862f6ad71c935c966a",
  /** The stack check runs a single traced SQL step. */
  "tessera-stack-check": "9fbc5ea59573a5dee002075c1419f9c2",
};

/**
 * Keep pending checks recoverable across source edits. Change the version for incompatible steps.
 * @param name DBOS application that owns the pending work.
 * @param override Deployment version from DBOS__APPVERSION, if supplied.
 * @returns The application name and version used to claim its workflows.
 */
export function checkApplication(name: keyof typeof originalVersions, override?: string) {
  // Without a nonempty override, DBOS would hash the rewritten callbacks and skip pending work.
  return {
    name,
    applicationVersion: override || originalVersions[name],
  };
}
