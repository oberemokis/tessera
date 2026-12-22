/** Node distinguishes system error names from numeric process exit codes. */
type NodeCode =
  /** System error name, such as ENOENT. */
  | string
  /** Numeric exit status reported by a child process. */
  | number;

/**
 * Match a Node error without coercing exit statuses to strings.
 * @param error Value thrown by a system call or child process.
 * @param code Expected error name or exit status.
 * @returns True only for an Error with exactly that code.
 */
export function hasNodeCode(error: unknown, code: NodeCode): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/**
 * Treat a missing filesystem entry as absent and propagate every other error unchanged.
 * @param error Failure from the entry lookup.
 * @returns Null only for ENOENT.
 */
export function missingAsNull(error: unknown) {
  if (hasNodeCode(error, "ENOENT")) {
    return null;
  }

  // A denied or broken path may still hold an entry. Reporting it as absent would hide the failure.
  throw error;
}
