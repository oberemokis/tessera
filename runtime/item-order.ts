/**
 * Order two items of one kind, the newest first. A host raises the identifier with every new item.
 * The identifiers are compared as numbers, because as text 999 would come before 1000.
 * @param left Identifier of one item.
 * @param right Identifier of the other item.
 * @returns A negative number if the left item is newer, a positive one if the right item is, and
 * zero for equal identifiers.
 */
export function compareNewest(left: bigint, right: bigint) {
  return Number(right - left);
}
