/**
 * Capture a synchronous throw so its identity can be compared.
 * @param action Operation expected to throw.
 * @returns The thrown value, or a marker text if the action returned.
 */
export function thrownBy(action: () => unknown) {
  try {
    action();
  } catch (error) {
    return error;
  }

  // Returning undefined here would make a normal return look like a thrown undefined.
  return "nothing was thrown";
}
