import { Schema as S } from "effect";

/** Require an ID with at least one character other than whitespace. */
export const identifier = S.String.check(S.isPattern(/\S/u));
