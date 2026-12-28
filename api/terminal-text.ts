/**
 * Characters that can change what a terminal shows, although `JSON.stringify` prints them as they
 * are: delete and the C1 controls, the marks that change the direction of text, and the line and
 * paragraph separators.
 */
const terminalControls =
  /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/**
 * Spell one character as a JSON escape.
 *
 * @param character One UTF-16 code unit, as `terminalControls` matches it.
 * @returns A backslash, the letter `u` and four lowercase hexadecimal digits.
 */
function escapeCharacter(character: string) {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

/**
 * Escape the characters of a serialized JSON line that could change the display of a terminal.
 *
 * @param line One line from `JSON.stringify`, which already escapes U+0000 to U+001F.
 * @returns JSON that parses to the same value. Letters of every script stay as they are.
 */
export function escapeTerminalText(line: string): string {
  return line.replace(terminalControls, escapeCharacter);
}
