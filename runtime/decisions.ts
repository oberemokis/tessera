import type { Effect } from "effect";
import type { Found, NativeRequest, Reply } from "../core/decision.ts";
import type { RuntimeFailure } from "./runtime.ts";

/** Supply one claimed reply as it goes to the native side. */
export type SentReply = {
  /** Name the request that the reply belongs to, under the instance that opened it. */
  readonly request: NativeRequest;

  /** Supply the reply exactly as it was claimed. */
  readonly reply: Reply;

  /** Supply the UUID that was saved with the intent. Sending the reply again repeats it. */
  readonly retry: string;
};

/** Name a request for which Tessera holds no reply. */
type UnansweredRequest = {
  /** Name the request under the instance that opened it. */
  readonly request: NativeRequest;
};

/** Receive what one session holds open. */
type OpenRequests = {
  /** List the requests that Tessera can show and answer. */
  readonly requests: readonly NativeRequest[];

  /** Count the open requests that only the host can show. Their text stays there. */
  readonly hostOnly: number;
};

/** Receive what the native side reports about one request. */
type NativeFinding = {
  /** Name the reported outcome. */
  readonly found: Found;

  /** The report comes from the instance that opened the request. */
  readonly sameInstance: boolean;
};

/**
 * Reach the pending decisions of one native session. The adapter is bound to one run, its place and
 * its session before anybody calls it, and it checks the access around each native read.
 */
export type DecisionAdapter = {
  /** List the kinds of reply that this adapter can really send. */
  readonly replies: ReadonlySet<Reply["kind"]>;

  /** List the requests that the session holds open now. A failure never means that none wait. */
  readonly list: Effect.Effect<OpenRequests, RuntimeFailure>;

  /** Ask what became of one request without changing it. */
  readonly find: (
    sent:
      /** Compare the native outcome with this reply. */
      | SentReply
      /** Ask about a request before anybody claimed a reply. */
      | UnansweredRequest,
  ) => Effect.Effect<NativeFinding, RuntimeFailure>;

  /**
   * Send a claimed reply once. Neither a success nor a failure is an outcome: after a failure the
   * reply may still have taken effect. Only `find` tells what happened.
   */
  readonly reply: (sent: SentReply) => Effect.Effect<void, RuntimeFailure>;
};
