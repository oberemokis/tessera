import { Cause, Data, Effect, Exit } from "effect";
import type { Direction } from "./acceptance-clients.ts";
import {
  type Installation,
  type Integrated,
  type Kept,
  type Rejected,
  RouteStopped,
  type Step,
  type StopReason,
} from "./acceptance-contract.ts";
import { writePrivately } from "./acceptance-live-output.ts";
import type { Phase, Seen } from "./acceptance-live-person.ts";
import type { RouteFailure } from "./acceptance.ts";
import type { RecordContent } from "./evaluation/acceptance.ts";

/** Let the OpenCode plugin start the run and the command line in Orca approve it. */
export const DIRECTION: Direction = "plugin";

/** Name the client behind each change that a person makes to the run in this direction. */
const clients = {
  start: "OpenCode plugin",
  approve: "command line in an Orca terminal",
};

/** Name what the program supplies itself, so that nobody takes it for a real service. */
const controlledParts = [
  "issue server",
  "project",
  "check",
  "study question and sources",
  "accounts and authority",
];

/** Report that the checkout is no longer the clean commit with which the run began. */
export class CheckoutChanged extends Data.TaggedError("CheckoutChanged") {}

/** Name an end of the run that is no failure. */
export type End =
  /** The model is listed, and a dry run ends there. */
  | "dry"
  /** Route and study were accepted. */
  | "accepted"
  /** The person refused the plan, the change or its delivery. */
  | "refused";

/** Name an end of the route that is no failure. */
type RouteEnd =
  /** The change reached the target branch. */
  | Integrated["_tag"]
  /** The person refused the change. */
  | Rejected["_tag"]
  /** The person refused the plan, so no work began. */
  | "PlanRefused"
  /** The person refused the delivery. */
  | "DeliveryRefused";

/** Describe the end of the route. */
export type RouteReport = {
  /** Name the end. */
  readonly outcome: RouteEnd;

  /** List the digests of the stored evidence that this end names. */
  readonly evidence: readonly string[];
};

/** Collect what the record needs, so that a failure keeps everything that came before it. */
export type Progress = Seen & {
  /** Hold the version of the running OpenCode. */
  openCode: string | null;

  /** Describe the end of the route. It stays `null` if the route failed or never began. */
  route: RouteReport | null;

  /** Name the digest of the accepted study. */
  study: string | null;

  /** Count the model requests of each session. */
  requests: ReadonlyMap<string, number>;

  /**
   * Tell whether every session was stopped and then counted. A run that ended before its first
   * session has no count.
   */
  requestsComplete: boolean;

  /** Name every kind of item that the file of kept items holds. */
  readonly kept: Set<Kept["_tag"]>;
};

/** Describe how the run ended. */
export type EndReport = {
  /** Name the end. Only `accepted` proves something. */
  readonly outcome:
    /** The run ended as planned. */
    | End
    /** Something stopped the run. */
    | "failed"
    /** A signal of the operator stopped the run. */
    | "interrupted";

  /** Explain a stop without any text of its error. Another end has no explanation. */
  readonly failure: {
    /** Name the kind of the error. */
    readonly tag: string;

    /** Name the step that the host program did not finish, if the host program stopped. */
    readonly step: Step | null;

    /** Repeat its reason. */
    readonly reason: StopReason | null;

    /** Name what the program saw begin last. */
    readonly lastSeen: Phase;
  } | null;

  /** Tell whether the last check still found the clean commit with which the run began. */
  readonly checkoutUnchanged: boolean;

  /** Name the kind of the error that the cleanup of the services left, and never its message. */
  readonly releaseFailure: string | null;
};

/** Hold the part of the description that one error, or none, decides. */
type Outcome = Pick<EndReport, "outcome" | "failure">;

/** Receive the three ends of a run and what surrounded them. */
type Ends = {
  /** Supply the end of the work, from the first service to the accepted study. */
  readonly work: Exit.Exit<End, unknown>;

  /** Supply the end of the scope with every service. */
  readonly release: Exit.Exit<unknown, unknown>;

  /** Supply the end of the last check of the checkout. */
  readonly checkout: Exit.Exit<unknown, unknown>;

  /** Tell whether a signal had arrived when the work ended. */
  readonly isStopped: boolean;

  /** Name what the program saw begin last. */
  readonly lastSeen: Phase;
};

/** Supply everything that the record states about one run. */
export type RunFacts = {
  /** Name the commit of the program. */
  readonly revision: string;

  /** State when the run began, in ISO 8601. */
  readonly startedAt: string;

  /** State when everything that the run started was gone, in ISO 8601. */
  readonly endedAt: string;

  /** Describe the end. */
  readonly end: EndReport;

  /**
   * Name the version of each program, or `null` if the program did not tell. OpenCode tells its own
   * once it runs, so `progress` holds that one.
   */
  readonly versions: Omit<(typeof RecordContent.Encoded)["versions"], "openCode">;

  /** Name the provider and the model of every session, with a slash between them. */
  readonly model: string;

  /** Repeat the limit of model requests. */
  readonly limit: number;

  /** Describe the route with its target, or supply `null` if the run had no project yet. */
  readonly route: ReturnType<typeof reportRoute> | null;

  /** Supply what the run showed. */
  readonly progress: Omit<Progress, "route">;
};

/** Receive an error that names its kind. */
type Tagged = {
  /** Name the kind. */
  readonly _tag: string;
};

/** Receive an error around the one that caused it. */
type Wrapper = Tagged & {
  /** Supply the original error. */
  readonly cause: Tagged;
};

/** Recognize an error that names its kind. */
function isTagged(error: unknown): error is Tagged {
  return (
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
  );
}

/** Recognize the error that Effect wraps around the error of a rejected promise. */
function isWrapper(error: Tagged): error is Wrapper {
  return "cause" in error && isTagged(error.cause);
}

/**
 * Name the kind of an error and never its message, which can hold private text.
 * @param error Anything that a program can fail with.
 * @returns Its tag, followed by the tag of its cause if it has one.
 */
export function tagOf(error: unknown) {
  if (!isTagged(error)) {
    return "Untagged";
  }

  return isWrapper(error) ? `${error._tag}/${error.cause._tag}` : error._tag;
}

/**
 * Begin with nothing seen and no answer given.
 * @returns A new collection, which the run fills.
 */
export function emptyProgress(): Progress {
  return {
    phase: "service",
    openCode: null,
    change: null,
    decisions: {
      plan: null,
      review: null,
      delivery: null,
    },
    route: null,
    study: null,
    requests: new Map(),
    requestsComplete: false,
    kept: new Set(),
  };
}

/** Recognize the stop that follows a refused delivery. */
function isRefusedDelivery(failure: RouteFailure, { delivery }: Progress["decisions"]) {
  return failure instanceof RouteStopped && failure.at === "approval" && delivery === "reject";
}

/**
 * Name the refusal of the person that ended the route.
 * @param failure Failure of the route.
 * @param decisions Answers that the person gave.
 * @returns The end of the route, or `undefined` for a real failure.
 */
export function refusalOf(
  failure: RouteFailure,
  decisions: Progress["decisions"],
): RouteEnd | undefined {
  // The route does nothing more after a refused plan, so no other failure can follow it.
  if (decisions.plan === "reject") {
    return "PlanRefused";
  }

  return isRefusedDelivery(failure, decisions) ? "DeliveryRefused" : undefined;
}

/** Name the stored bytes of one piece of evidence. */
function digestOf({ digest }: Rejected["reference"]) {
  return digest;
}

/**
 * Describe a route that ended with a delivered or a refused change.
 * @param end Result of the host program, of which only the tag and the evidence are read.
 * @returns The end with the digests of its evidence.
 */
export function describeRoute(
  end: Pick<Integrated, "_tag" | "references"> | Rejected,
): RouteReport {
  const references = end._tag === "Integrated" ? end.references : [end.reference];

  return {
    outcome: end._tag,
    evidence: references.map(digestOf),
  };
}

/**
 * Describe the route with the present target, which can have moved before a failure.
 * @param route End of the route, or `null` if it failed or never began.
 * @param target Commit that the target branch names now, or `null` if Git does not tell.
 * @returns The part of the record. Without an end and with a kept delivery, only the failure or the
 * branch itself tells whether the change was delivered.
 */
export function reportRoute(route: RouteReport | null, target: string | null) {
  return {
    outcome: route?.outcome ?? null,
    target,
    evidence: route?.evidence ?? [],
  };
}

/** Describe an end that is no failure. */
function describeSuccess(outcome: End): Outcome {
  return {
    outcome,
    failure: null,
  };
}

/**
 * Describe a failure without any text of its error. Only a stop of the host program names the step
 * and its reason.
 */
function describeFailure(error: unknown, lastSeen: Phase): Outcome {
  const stopped = error instanceof RouteStopped ? error : null;

  return {
    outcome: "failed",
    failure: {
      tag: tagOf(error),
      step: stopped?.at ?? null,
      reason: stopped?.reason ?? null,
      lastSeen,
    },
  };
}

/** Describe a run that a signal ended like a failure, with an outcome of its own. */
function describeInterruption(error: unknown, lastSeen: Phase): Outcome {
  return {
    ...describeFailure(error, lastSeen),
    outcome: "interrupted",
  };
}

/** Let the first failed end decide: the work, then the checkout, then the cleanup. */
function describeOutcome({ work, release, checkout, isStopped, lastSeen }: Ends): Outcome {
  // The step and the reason tell the operator what to inspect, so nothing may hide them.
  if (Exit.isFailure(work)) {
    const error = Cause.squash(work.cause);

    return isStopped ? describeInterruption(error, lastSeen) : describeFailure(error, lastSeen);
  }

  // The revision of the record no longer names the code, which matters more than a failed cleanup.
  if (Exit.isFailure(checkout)) {
    return describeFailure(new CheckoutChanged(), lastSeen);
  }

  if (Exit.isFailure(release)) {
    return describeFailure(Cause.squash(release.cause), lastSeen);
  }

  return describeSuccess(work.value);
}

/** Name the kind of the error or defect that an end holds, or nothing after a success. */
function failureTagOf(end: Exit.Exit<unknown, unknown>) {
  return Exit.isFailure(end) ? tagOf(Cause.squash(end.cause)) : null;
}

/**
 * Describe how a run ended, without any text of its errors.
 * @param ends Ends of the work, of the cleanup and of the last check of the checkout.
 * @returns The end for the record. It is no failure only if all three succeeded, also after a
 * signal that came too late to stop the work.
 */
export function describeEnd(ends: Ends): EndReport {
  return {
    ...describeOutcome(ends),
    checkoutUnchanged: Exit.isSuccess(ends.checkout),
    releaseFailure: failureTagOf(ends.release),
  };
}

/** Describe the model requests of one session. */
function describeRequests([session, count]: readonly [string, number]) {
  return {
    session,
    count,
  };
}

/**
 * Build the whole record. It names no path, address, account or text of the model.
 * @param facts Everything that the run showed. The function reads nothing else.
 * @returns The content of `record.json`, which the checker of the matrix can decode.
 */
export function buildRecord({
  revision,
  startedAt,
  endedAt,
  end,
  versions,
  model,
  limit,
  route,
  progress,
}: RunFacts) {
  const record = {
    schemaVersion: 1 as const,
    revision,
    startedAt,
    endedAt,
    ...end,
    versions: {
      ...versions,
      openCode: progress.openCode,
    },
    model,
    limit,
    clients,
    change: progress.change,
    decisions: progress.decisions,
    route,
    deliveryKept: progress.kept.has("Delivery"),
    study: progress.study,
    requests: Array.from(progress.requests, describeRequests),
    requestsComplete: progress.requestsComplete,
    // Everybody who reads the terminal and writes the directory can answer, so no person is named.
    answerChannel: "files",
    controlled: controlledParts,
  };

  return record satisfies typeof RecordContent.Encoded;
}

/**
 * Keep every item of the host program in one private file. A cleanup or an inspection after a lost
 * program has nothing else to begin with.
 * @param path Path of the file. It always holds the complete list as JSON.
 * @param kept Receives the kind of each item once the file holds it.
 * @returns The function for `Installation.keep`. It rejects if the file cannot be written.
 */
export function keepInFile(path: string, kept: Progress["kept"]): Installation["keep"] {
  const items: Kept[] = [];

  return function keep(item) {
    /** Replace the file with the longer list, then note what it holds. */
    function store() {
      items.push(item);

      writePrivately(path, items);

      kept.add(item._tag);
    }

    // A failed write becomes a rejection, which ends the route before its next effect.
    return Effect.runPromise(Effect.sync(store));
  };
}
