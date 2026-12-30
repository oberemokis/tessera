import { Schema as S } from "effect";

/** Say who can read a repository, and with it every review and every comment in it. */
export const Visibility = S.Literals([
  /** Everybody can read it. */
  "public",
  /** Every account of the installation can read it. */
  "internal",
  /** Only chosen accounts can read it. */
  "private",
]);

/** Receive who can read a repository. */
export type Visibility = typeof Visibility.Type;
