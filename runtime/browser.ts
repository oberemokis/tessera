import { isDeepStrictEqual } from "node:util";
import { Data, Effect, Result } from "effect";
import {
  findElement,
  judgeAssertions,
  judgeCheck,
  type BrowserCheck,
  type BrowserResult,
  type Element,
  type Step,
} from "../core/browser.ts";
import type { Place } from "./adapters.ts";
import type { Gate } from "./browser-gate.ts";
import type { OutputClaim } from "./native-output.ts";

/** Name what a host can guarantee or do. Support is never a permission. */
export type BrowserCapability =
  /** A check gets a profile without the cookies and logins of anybody else. */
  | "isolated-profile"
  /** The host can take a picture of a page. */
  | "capture"
  /** The host can click and enter text. */
  | "interact";

/** Identify the browser that a check runs in. Another value in any field means another browser. */
export type HostIdentity = {
  /** Name the adapter as it is registered. */
  readonly adapter: string;

  /** Name the exact build of the host. */
  readonly build: string;

  /** Identify the running process of the host. A restart changes it. */
  readonly instance: string;

  /** Identify the profile that holds the cookies of the check. */
  readonly profile: string;
};

/** Identify the one page of a check. */
export type PageTarget = {
  /** Supply the browser that the page belongs to. */
  readonly identity: HostIdentity;

  /** Supply the stable ID that the host gave the page. It is never a title or a position. */
  readonly page: string;

  /** Supply the address of the top document, which is the shell of a gate. */
  readonly address: string;
};

/** Describe a page as the host sees it now. */
export type PageState = {
  /** Receive the current identity, page and address, to compare with the saved ones. */
  readonly target: PageTarget;

  /** Receive a value that changes when the top document is loaded again or left. */
  readonly generation: string;

  /** Receive whether the page is visible and has the focus. */
  readonly focused:
    /** The host knows the answer. */
    | boolean
    /** The host cannot tell. */
    | null;
};

/** Report why a host did not do what it was asked, without a text of the page or the system. */
export class BrowserFailure extends Data.TaggedError("BrowserFailure")<{
  /** Receive the cause. */
  readonly reason:
    /** The host offers no browser. */
    | "unavailable"
    /** The host cannot guarantee an isolated profile. */
    | "isolation"
    /** The page or its host is gone. */
    | "lost"
    /** The host, the profile or the page is not the saved one. */
    | "stale"
    /** The page left its address. */
    | "moved"
    /** The page did not have the focus that the capture needs. */
    | "unfocused"
    /** The host refused the operation. */
    | "refused"
    /** The answer was lost, so nobody knows whether the operation took effect. */
    | "uncertain";
}> {}

/** Describe an action on an element that was already found. */
export type PageAction =
  /** Click the element. */
  | {
      /** Mark a click. */
      readonly action: "click";
    }
  /** Enter a text into the element. */
  | {
      /** Mark an input. */
      readonly action: "fill";

      /** Supply the new content of the field. An empty text clears it. */
      readonly value: string;
    };

/** Say which page an operation wanted to open. It is saved before the page exists. */
export type PageIntent = {
  /** Identify the operation that owns the page. */
  readonly operationId: string;

  /** Supply the address of the shell. */
  readonly address: string;
};

/** Name the file with a picture. The file is only trusted after an output reader has checked it. */
export type PageCapture = {
  /** Supply the place whose directory is the capture root. The trusted host chooses it. */
  readonly place: Place;

  /** Supply what the host says about the file. */
  readonly claim: OutputClaim;
};

/**
 * Open, read, use, capture and close one page by its stable identity. There is no operation for an
 * upload, a permission of the page, the control of the desktop or a second address.
 */
export type BrowserAdapter = {
  /** List what this host supports. */
  readonly capabilities: ReadonlySet<BrowserCapability>;

  /** Say what the host needs in order to capture the right page. */
  readonly captureNeeds:
    /** The page must have the focus. A host that cannot tell counts as unfocused. */
    | "focus"
    /** The ID of the page is enough. */
    | "page";

  /** Identify the browser. This starts and opens nothing. */
  readonly identify: Effect.Effect<HostIdentity, BrowserFailure>;

  /** Open one page for the operation. After `uncertain` the page may exist, and `find` tells. */
  readonly open: (
    operationId: string,
    address: string,
  ) => Effect.Effect<PageTarget, BrowserFailure>;

  /** Read the current state of the page. This changes nothing and may be repeated. */
  readonly state: (target: PageTarget) => Effect.Effect<PageState, BrowserFailure>;

  /** Read the elements of the candidate frame only. This changes nothing and may be repeated. */
  readonly read: (target: PageTarget) => Effect.Effect<readonly Element[], BrowserFailure>;

  /** Act on an element by its handle from the last reading. After `uncertain` never repeat it. */
  readonly act: (
    target: PageTarget,
    ref: string,
    step: PageAction,
  ) => Effect.Effect<void, BrowserFailure>;

  /** Take a picture of the page and name its file. */
  readonly capture: (target: PageTarget) => Effect.Effect<PageCapture, BrowserFailure>;

  /** Find the own page of an `open` whose answer was lost, or give null. */
  readonly find: (intent: PageIntent) => Effect.Effect<PageTarget | null, BrowserFailure>;

  /** Close the page by its saved ID only. */
  readonly close: (target: PageTarget) => Effect.Effect<
    /** The page was open and is closed now. */
    | "closed"
    /** No page has this ID any more. */
    | "gone",
    BrowserFailure
  >;
};

/** Everything that a run learned. The caller adds the candidate and the stored files. */
export type CheckOutcome = Pick<
  BrowserResult,
  /** Receive the outcome of the whole check. */
  | "status"
  /** Receive what left the check open. A decided check has no such key. */
  | "reason"
  /** Receive the verdicts in the order of the check, or none if nothing was judged. */
  | "assertions"
  /** Receive how many requests and answers the gate refused. */
  | "gate"
  /** Receive what became of the page. Without an opened page this is `closed`. */
  | "cleanup"
> & {
  /** Receive the browser that ran the check, or null if it did not identify itself. */
  readonly host: HostIdentity | null;

  /** Receive the claimed picture, or null when there is none. */
  readonly capture: PageCapture | null;
};

/** Connect a run with the operation that its caller has recorded. */
export type CheckOperation = {
  /** Identify the operation. The host marks the page with it, so that a lost page can be found. */
  readonly operationId: string;

  /** Save the opened page. The first action waits until this has ended. */
  readonly opened: (target: PageTarget) => Effect.Effect<void>;
};

/**
 * Run one check behind an open gate. A failure of the host is an inconclusive outcome, so the
 * Effect itself does not fail. An action whose answer was lost ends the check and is not repeated.
 */
export type RunCheck = (
  adapter: BrowserAdapter,
  gate: Gate,
  check: BrowserCheck,
  operation: CheckOperation,
) => Effect.Effect<CheckOutcome>;

/** Wait at most this long until the page is loaded and shows its marker. */
const pageDeadline = "15 seconds";

/** Look for the marker again after this pause. */
const pagePause = "250 millis";

/** End a check for a cause that the runner finds and no host reports. */
class CheckStopped extends Data.TaggedError("CheckStopped")<{
  /** Receive the cause. */
  readonly reason:
    /** The marker was missing or ambiguous until the deadline. */
    | "marker"
    /** A foreign cookie proved that the profile is shared. */
    | "profile";
}> {}

/** Everything that the steps of one run share. */
type CheckRun = {
  /** Supply the host. */
  readonly adapter: BrowserAdapter;

  /** Supply the open gate before the candidate. */
  readonly gate: Gate;

  /** Supply what to do and what to expect. */
  readonly check: BrowserCheck;

  /** Supply the recorded operation. */
  readonly operation: CheckOperation;

  /** Supply the browser that identified itself before the page was opened. */
  readonly host: HostIdentity;
};

/** The page as it has to stay until the end of the check. */
type HeldPage = {
  /** Compare the identity, the page and the address with this target. */
  readonly target: PageTarget;

  /** Compare the load of the top document with this value. */
  readonly generation: string;
};

/** What a check learned from the page. */
type Findings = Pick<
  CheckOutcome,
  /** Receive the status before the refusals of the gate count. */
  | "status"
  /** Receive what left the check open. */
  | "reason"
  /** Receive the verdicts, or none if nothing was judged. */
  | "assertions"
  /** Receive the claimed picture, or null. */
  | "capture"
>;

/** What a check learned, and what became of its page. */
type PageReport = {
  /** Supply what the page showed. */
  readonly findings: Findings;

  /** Say whether the page is closed. */
  readonly cleanup: CheckOutcome["cleanup"];
};

/** End a check before anything was judged. */
function endedFindings(reason: NonNullable<CheckOutcome["reason"]>): Findings {
  return {
    status: "inconclusive",
    reason,
    assertions: [],
    capture: null,
  };
}

/** Report a check that has no page to close. */
function reportWithoutPage(reason: BrowserFailure["reason"]): PageReport {
  return {
    findings: endedFindings(reason),
    cleanup: "closed",
  };
}

/** Repeat a failed reading once. Only `state` and `read` may come here, as they change nothing. */
function repeatOnce<A>(reading: Effect.Effect<A, BrowserFailure>) {
  return reading.pipe(
    Effect.retry({
      times: 1,
    }),
  );
}

/** Say whether a page may be opened in this browser. */
type Admission =
  /** The browser identified itself and isolates its profile. */
  | {
      /** Mark a browser that may be used. */
      readonly _tag: "admitted";

      /** Supply its identity. */
      readonly host: HostIdentity;
    }
  /** Nothing may be opened. */
  | {
      /** Mark a browser that must not be used. */
      readonly _tag: "refused";

      /** Supply its identity, or null if it gave none. */
      readonly host: HostIdentity | null;

      /** Supply the cause. */
      readonly reason: BrowserFailure["reason"];
    };

/** Ask the browser who it is and demand an isolated profile. This opens nothing. */
function admitHost({ identify, capabilities }: BrowserAdapter): Effect.Effect<Admission> {
  /** Refuse a browser that did not identify itself. */
  function refuseUnknown({ reason }: BrowserFailure): Admission {
    return {
      _tag: "refused",
      host: null,
      reason,
    };
  }

  /** Admit a known browser only if its profile is isolated. */
  function judgeHost(host: HostIdentity): Admission {
    if (!capabilities.has("isolated-profile")) {
      return {
        _tag: "refused",
        host,
        reason: "isolation",
      };
    }

    return {
      _tag: "admitted",
      host,
    };
  }

  return identify.pipe(
    Effect.match({
      onFailure: refuseUnknown,
      onSuccess: judgeHost,
    }),
  );
}

/** Close a page by its saved ID. A failure is only reported, because it changes no verdict. */
function closePage(
  adapter: BrowserAdapter,
  target: PageTarget,
): Effect.Effect<CheckOutcome["cleanup"]> {
  /** The page may still be open. */
  function reportLeft(): CheckOutcome["cleanup"] {
    return "left";
  }

  /** The page is closed, now or already before. */
  function reportClosed(): CheckOutcome["cleanup"] {
    return "closed";
  }

  return adapter.close(target).pipe(
    Effect.match({
      onFailure: reportLeft,
      onSuccess: reportClosed,
    }),
  );
}

/** Say what the run wants to open. The address leads to the shell and never to the candidate. */
function intentOf({ gate, check, operation }: CheckRun): PageIntent {
  return {
    operationId: operation.operationId,
    address: gate.shell + check.path,
  };
}

/** Look once for the page of an `open` whose answer was lost, and close it. */
function closeLostPage(run: CheckRun): Effect.Effect<CheckOutcome["cleanup"]> {
  return Effect.gen(
    /** Without an answer the page may still be open. */
    function* findAndClose() {
      const found = yield* Effect.result(run.adapter.find(intentOf(run)));

      if (Result.isFailure(found)) {
        return "left";
      }

      return found.success === null ? "closed" : yield* closePage(run.adapter, found.success);
    },
  );
}

/** Report a page that did not open. Only a lost answer can leave one behind. */
function abandonOpen(run: CheckRun, { reason }: BrowserFailure): Effect.Effect<PageReport> {
  if (reason !== "uncertain") {
    return Effect.succeed(reportWithoutPage(reason));
  }

  /** Keep the lost answer as the reason, whatever became of the page. */
  function reportLostAnswer(cleanup: CheckOutcome["cleanup"]): PageReport {
    return {
      findings: endedFindings(reason),
      cleanup,
    };
  }

  return closeLostPage(run).pipe(Effect.map(reportLostAnswer));
}

/** Name what separates a page from the saved one, or give null when it is the same. */
function differenceOf({ target, generation }: HeldPage, state: PageState) {
  // The whole identity is compared, so that a field that is added later counts too.
  const isSameHost = isDeepStrictEqual(state.target.identity, target.identity);

  const isSamePage = isSameHost && state.target.page === target.page;

  if (!isSamePage) {
    return "stale";
  }

  const isInPlace = state.target.address === target.address && state.generation === generation;

  return isInPlace ? null : "moved";
}

/** Accept a state of the saved page and fail for a state of any other one. */
function requireSamePage(
  held: HeldPage,
  state: PageState,
): Effect.Effect<PageState, BrowserFailure> {
  const reason = differenceOf(held, state);

  if (reason === null) {
    return Effect.succeed(state);
  }

  return Effect.fail(
    new BrowserFailure({
      reason,
    }),
  );
}

/** Read the state of the page and fail unless it is still the saved one. */
function confirmPage(
  { adapter }: CheckRun,
  held: HeldPage,
): Effect.Effect<PageState, BrowserFailure> {
  /** Compare the fresh state with the saved page. */
  function compare(state: PageState) {
    return requireSamePage(held, state);
  }

  return repeatOnce(adapter.state(held.target)).pipe(Effect.flatMap(compare));
}

/** Save which load of the page the check belongs to. This must precede its first reading. */
function holdPage(
  { adapter, host }: CheckRun,
  target: PageTarget,
): Effect.Effect<HeldPage, BrowserFailure> {
  return Effect.gen(
    /** Take only the generation from the state, and compare everything else. */
    function* saveGeneration() {
      const state = yield* repeatOnce(adapter.state(target));

      const held: HeldPage = {
        target: {
          ...target,
          // The host may have restarted between its identification and the opening of the page.
          identity: host,
        },
        generation: state.generation,
      };

      yield* requireSamePage(held, state);

      return held;
    },
  );
}

/** Receive what a locator found on the page. */
type Finding = ReturnType<typeof findElement>;

/** Look for the marker once. It does not count before the gate has served the frame. */
function findMarker(
  { adapter, gate, check }: CheckRun,
  { target }: HeldPage,
): Effect.Effect<Finding, BrowserFailure | CheckStopped> {
  return Effect.gen(
    /** Read the log first, so that a load during the reading waits for the next look. */
    function* lookOnce() {
      const { loads, foreignCookies } = gate.log;

      if (foreignCookies > 0) {
        return yield* new CheckStopped({
          reason: "profile",
        });
      }

      const elements = yield* repeatOnce(adapter.read(target));

      return findElement(loads > 0 ? elements : [], check.marker);
    },
  );
}

/** Report that the expected page did not appear in time. */
function stopWithoutMarker() {
  return Effect.fail(
    new CheckStopped({
      reason: "marker",
    }),
  );
}

/** Wait until the page is loaded and shows exactly one marker. */
function awaitMarker(
  run: CheckRun,
  held: HeldPage,
): Effect.Effect<Finding, BrowserFailure | CheckStopped> {
  const look = findMarker(run, held);

  return Effect.gen(
    /** Look again after a pause. Only the deadline or a failure ends a vain search. */
    function* lookRepeatedly() {
      let marker = yield* look;

      while (marker._tag !== "one") {
        yield* Effect.sleep(pagePause);

        marker = yield* look;
      }

      return marker;
    },
  ).pipe(
    Effect.timeoutOrElse({
      duration: pageDeadline,
      orElse: stopWithoutMarker,
    }),
  );
}

/** Leave out the locator of a step, because the host acts on the element that was found. */
function actionOf(step: Step): PageAction {
  if (step.action === "click") {
    return {
      action: step.action,
    };
  }

  return {
    action: step.action,
    value: step.value,
  };
}

/** Find the only element of a step. A missing or an ambiguous one fails, so nothing is guessed. */
function requireElement(
  elements: readonly Element[],
  locator: Step["target"],
): Effect.Effect<Element, BrowserFailure> {
  const finding = findElement(elements, locator);

  if (finding._tag === "one") {
    return Effect.succeed(finding.element);
  }

  return Effect.fail(
    new BrowserFailure({
      reason: "stale",
    }),
  );
}

/** Perform one step on its only element, between two comparisons of the page. */
function performStep(
  run: CheckRun,
  held: HeldPage,
  step: Step,
): Effect.Effect<void, BrowserFailure> {
  return Effect.gen(
    /** Send the action once. After a lost answer nobody knows whether it took effect. */
    function* actOnce() {
      yield* confirmPage(run, held);

      const elements = yield* repeatOnce(run.adapter.read(held.target));

      const { ref } = yield* requireElement(elements, step.target);

      yield* run.adapter.act(held.target, ref, actionOf(step));

      yield* confirmPage(run, held);
    },
  );
}

/** Judge every assertion on one reading of the page. */
function judgePage(
  run: CheckRun,
  held: HeldPage,
): Effect.Effect<Findings["assertions"], BrowserFailure> {
  return Effect.gen(
    /** Trust the reading only if the page is still the same after it. */
    function* judgeReading() {
      const elements = yield* repeatOnce(run.adapter.read(held.target));

      yield* confirmPage(run, held);

      return judgeAssertions(elements, run.check.assertions);
    },
  );
}

/** Confirm the page and, if the host needs it for a picture, its focus. */
function confirmVisible(run: CheckRun, held: HeldPage): Effect.Effect<void, BrowserFailure> {
  return Effect.gen(
    /** Treat a host that cannot tell the focus like a page without it. */
    function* requireFocus() {
      const { focused } = yield* confirmPage(run, held);

      const lacksFocus = run.adapter.captureNeeds === "focus" && focused !== true;

      if (lacksFocus) {
        yield* new BrowserFailure({
          reason: "unfocused",
        });
      }
    },
  );
}

/** Receive what became of the picture of a check. */
type Picture =
  /** Receive the picture, or the cause of its absence. */
  | Result.Result<PageCapture, BrowserFailure>
  /** The check asked for no picture. */
  | null;

/** Take the picture that the check asks for. Its failure takes no verdict away. */
function takePicture(run: CheckRun, held: HeldPage): Effect.Effect<Picture> {
  if (!run.check.capture) {
    return Effect.succeed(null);
  }

  const capture = Effect.gen(
    /** Drop the picture unless the right page was visible before and after it. */
    function* captureBetween() {
      yield* confirmVisible(run, held);

      const picture = yield* run.adapter.capture(held.target);

      yield* confirmVisible(run, held);

      return picture;
    },
  );

  return Effect.result(capture);
}

/** Say what the judge of the check has to know about the picture. */
function captureState(picture: Picture) {
  if (picture === null) {
    return "unasked";
  }

  return Result.isSuccess(picture) ? "present" : "missing";
}

/** Combine the verdicts with the picture. A missing picture explains only an open check. */
function combineFindings(
  marker: Finding,
  verdicts: Findings["assertions"],
  picture: Picture,
): Findings {
  const status = judgeCheck({
    marker,
    verdicts,
    captured: captureState(picture),
  });

  const isTaken = picture !== null && Result.isSuccess(picture);

  const findings: Findings = {
    status,
    assertions: verdicts,
    capture: isTaken ? picture.success : null,
  };

  const lacksPicture = picture !== null && Result.isFailure(picture);

  // A decided check has no reason, so a failed assertion hides the missing picture.
  const isOpenWithoutPicture = lacksPicture && status === "inconclusive";

  if (isOpenWithoutPicture) {
    return {
      ...findings,
      reason: picture.failure.reason,
    };
  }

  return findings;
}

/** Work on the opened page until everything is judged. The page stays open. */
function examinePage(run: CheckRun, target: PageTarget): Effect.Effect<Findings> {
  /** Turn an expected failure into an open check. A defect passes. */
  function endCheck({ reason }: BrowserFailure | CheckStopped) {
    return Effect.succeed(endedFindings(reason));
  }

  return Effect.gen(
    /** Save the target before anything else, so that a crash cannot lose the page. */
    function* examine() {
      yield* run.operation.opened(target);

      const held = yield* holdPage(run, target);

      const marker = yield* awaitMarker(run, held);

      for (const step of run.check.steps) {
        yield* performStep(run, held, step);
      }

      const verdicts = yield* judgePage(run, held);

      const picture = yield* takePicture(run, held);

      return combineFindings(marker, verdicts, picture);
    },
  ).pipe(Effect.catch(endCheck));
}

/** Return an effect to the interruptibility it had outside of the protected region. */
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/** Open the page, examine it and close it, also after a defect or an interruption. */
function runOnPage(run: CheckRun): Effect.Effect<PageReport> {
  /** Let an interruption end the examination, but neither the opening nor the closing. */
  function protectPage(restore: Restore) {
    return Effect.gen(
      /** Send `open` once, and close exactly the page that it gave. */
      function* openExamineClose() {
        const { operationId, address } = intentOf(run);

        const opening = yield* Effect.result(run.adapter.open(operationId, address));

        if (Result.isFailure(opening)) {
          return yield* abandonOpen(run, opening.failure);
        }

        const target = opening.success;

        const examination = yield* Effect.exit(restore(examinePage(run, target)));

        const cleanup = yield* closePage(run.adapter, target);

        // A defect or an interruption goes on from here, now that the page is closed.
        const findings = yield* examination;

        const report: PageReport = {
          findings,
          cleanup,
        };

        return report;
      },
    );
  }

  return Effect.uninterruptibleMask(protectPage);
}

/** The refusal took a part of the page away. Any other refusal only protected something. */
function leavesGap({ kind }: Gate["log"]["refused"][number]) {
  return kind === "size" || kind === "count";
}

/** Leave a judged check open if its page was incomplete. The verdicts and any reason stay. */
function judgeRefusals(findings: Findings, { refused }: Gate["log"]): Findings {
  const isUndecided = refused.some(leavesGap) && findings.reason === undefined;

  if (!isUndecided) {
    return findings;
  }

  return {
    ...findings,
    status: "inconclusive",
    reason: "gate",
  };
}

/**
 * Run one check behind an open gate. The caller is asked to save the opened page before anything
 * acts on it. The page is closed in the end, whatever happens.
 * @param adapter The host that runs the browser.
 * @param gate The open gate before the candidate. It has to stay open during the whole run.
 * @param check What to do on the page and what to expect there.
 * @param operation The recorded operation that owns the page.
 * @returns The outcome. A failure of the host is an inconclusive one, and a defect stays a defect.
 */
export const runCheck: RunCheck = function runBrowserCheck(adapter, gate, check, operation) {
  return Effect.gen(
    /** Open nothing in a browser that was not admitted. */
    function* admitAndRun() {
      const admission = yield* admitHost(adapter);

      const { findings, cleanup } =
        admission._tag === "refused"
          ? reportWithoutPage(admission.reason)
          : yield* runOnPage({
              adapter,
              gate,
              check,
              operation,
              host: admission.host,
            });

      // Every reading is a new copy, so the reason and the count have to come from the same one.
      const { log } = gate;

      const outcome: CheckOutcome = {
        ...judgeRefusals(findings, log),
        gate: {
          refused: log.refused.length,
        },
        host: admission.host,
        cleanup,
      };

      return outcome;
    },
  );
};
