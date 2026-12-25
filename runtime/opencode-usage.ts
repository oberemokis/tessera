import { Context, Effect, Schema as S } from "effect";
import type { NativeExtension } from "./adapters.ts";
import type { assignment } from "./opencode.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";

/** Require an amount that can be added up. A negative one would hide the use of another session. */
export const amount = S.Finite.check(S.isGreaterThanOrEqualTo(0));

/** Describe the fields of a session record that tell what the session has used by itself. */
export const usageFields = {
  /** Hold its cost in US dollars. It is 0 for a model without a price. */
  cost: amount,

  /** Hold its tokens by their kind. */
  tokens: S.Struct({
    /** Count the tokens sent to the model, without the cached ones. */
    input: amount,

    /** Count the tokens of the answers. */
    output: amount,

    /** Count the tokens of the reasoning. */
    reasoning: amount,

    /** Count the cached tokens. */
    cache: S.Struct({
      /** Count the tokens read from the cache. */
      read: amount,

      /** Count the tokens written to the cache. */
      write: amount,
    }),
  }),
};

/** Describe the report of one session. */
const usage = S.Struct(usageFields);

/** Receive the cost and the tokens of one session. */
export type Usage = typeof usage.Type;

/** Refuse numbers that are missing or cannot be added up. */
const decodeUsage = S.decodeUnknownEffect(usage);

/** Report what an operation has used, which the shared contract does not cover. */
export type UsageReader = {
  /**
   * Read what the session of the operation has used by itself, without its child sessions. The
   * outcome is unknown without a saved session and for unreadable numbers.
   */
  readonly read: (target: Target) => Effect.Effect<Usage, RuntimeFailure>;
};

/** Read the usage of an operation from the OpenCode service that runs it. */
export class UsageReport extends Context.Service<UsageReport, UsageReader>()(
  "tessera/opencode/UsageReport",
) {}

/**
 * Offer the usage report under the capability that negotiation must enable. The report only tells
 * what was used, so it cannot stand in for a hard budget.
 */
export const sessionUsage: NativeExtension<UsageReport, UsageReader> = {
  capability: "opencode/usage-report",
  service: UsageReport,
};

/** Everything that the adapter shares between its operations. */
type Assignment = ReturnType<typeof assignment>;

/** Borrow what the adapter owns, so that the report keeps its access rules and checks. */
type Transport = Pick<
  Assignment,
  /** Find the session of the target and refuse a changed one. */
  | "locate"
  /** Check access again before a result leaves the adapter. */
  | "confirm"
>;

/** Judge the service before the lookup opens the project. */
type Admission = Parameters<Assignment["locate"]>[2];

/**
 * Build the usage report of one adapter.
 * @param transport Lookup and access check of the adapter.
 * @param admit Gate of a restricted stage. Any other stage has none.
 * @returns The service that reads the report of one operation at a time.
 */
export function bindUsageReport({ locate, confirm }: Transport, admit?: Admission): UsageReader {
  /** Read the numbers from the same answer that proved the session. */
  const read = Effect.fn(function* (target: Target) {
    const located = yield* locate(target, "observe", admit);

    // Checked before the numbers are judged, because even an unreadable report is private once
    // access has ended.
    yield* confirm(target, "observe");

    if (!located) {
      return yield* uncertain;
    }

    return yield* decodeUsage(located.usage).pipe(Effect.mapError(unknownOperationOutcome));
  });

  return {
    read,
  };
}
