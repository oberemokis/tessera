/**
 * Match a character that a reader cannot see, apart from a line break and a tab. This also refuses
 * an emoji that is joined with U+200D or styled with a variation selector. That is intended: the
 * same characters can hide a word or split a credential.
 */
const hiddenCharacter = /(?![\n\t])[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\p{DI}]/u;

/**
 * Detect a character that the approver of a text could not see. A carriage return and half of a
 * surrogate pair count as hidden.
 * @param text Text that a person approves before it is published.
 * @returns Whether the text contains such a character.
 */
export function hidesCharacters(text: string): boolean {
  return hiddenCharacter.test(text);
}
