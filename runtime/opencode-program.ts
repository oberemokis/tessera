import type { OpenCodeClient } from "@opencode/client";
import { Data, Effect, Predicate, Schema as S } from "effect";
import { browserCode } from "./opencode-browser-code.ts";

/** The automation calls that run one program and remove it again. */
export type AutomationCalls = Pick<
  OpenCodeClient["experimental"]["automation"],
  /** Save a program without running it. */
  | "create"
  /** Run a saved program once. */
  | "run"
  /** Read what became of a program. */
  | "get"
  /** Remove a program. */
  | "delete"
>;

/** End a call without a usable answer. Nothing of the service but one word is kept. */
export class CallFailed extends Data.TaggedError("CallFailed")<{
  /** Receive the word of the cause, or an empty text if no known word explains it. */
  readonly word: string;
}> {}

/** Allow 35 seconds for a run, in milliseconds. The service itself ends a program after 30. */
const runLimit = 35_000;

/** Allow 10 seconds for every other request, in milliseconds. */
const requestLimit = 10_000;

/** End a call with this word. */
function failedCall(word: string) {
  return new CallFailed({
    word,
  });
}

/** Drop the cause of a missing or unusable answer, because it can quote the service. */
function withoutWord() {
  return failedCall("");
}

/** Explain why no program was saved. In every case nothing was run. */
function explainCreation(cause?: unknown) {
  // The service refuses with this tag while no desktop shows the session.
  const isForbidden = Predicate.hasProperty(cause, "_tag") && cause._tag === "ForbiddenError";

  return failedCall(isForbidden ? "denied" : "unsent");
}

/** One request to the service, with the way to check its answer. */
type ServiceCall<A> = {
  /** Send the request. It has to pass the signal on, so that the limit can abort it. */
  readonly request: (signal: AbortSignal) => Promise<unknown>;

  /** Check the answer. */
  readonly readAnswer: (answer: unknown) => Effect.Effect<A, unknown>;

  /** Supply the limit in milliseconds. The default is 10 seconds. */
  readonly limit?: number;

  /** Explain a missing or unusable answer. A limit has no cause. The default is the empty word. */
  readonly explain?: (cause?: unknown) => CallFailed;
};

/**
 * Send one request once and check its answer. The request is built when the Effect runs.
 * @param call The request, the check of its answer, its limit and the explanation of a failure.
 * @returns The checked answer. A refusal, the end of the limit and an answer of another form fail
 * with the word of the explanation.
 */
export function askService<A>({
  request,
  readAnswer,
  limit = requestLimit,
  explain = withoutWord,
}: ServiceCall<A>): Effect.Effect<A, CallFailed> {
  /** Count the end of the limit as no answer. */
  function endAtLimit() {
    return Effect.fail(explain());
  }

  /** Check an answer that arrived in time. */
  function checkAnswer(answer: unknown) {
    return readAnswer(answer).pipe(Effect.mapError(explain));
  }

  return Effect.tryPromise({
    try: request,
    catch: explain,
  }).pipe(
    // This runs the request in a fiber of its own, so the limit also ends an uninterruptible call.
    Effect.timeoutOrElse({
      duration: limit,
      orElse: endAtLimit,
    }),
    Effect.flatMap(checkAnswer),
  );
}

/** Say which session runs the programs. */
export type ProgramSession = {
  /** Reach the automations of the service. */
  readonly automation: AutomationCalls;

  /** Identify the session that the desktop shows. */
  readonly sessionID: string;
};

/** One program of the closed list with its data. */
export type Program<A> = {
  /** Name the program. Its code is constant. */
  readonly name: keyof typeof browserCode;

  /** Supply the data. No text of a check goes anywhere else. */
  readonly args: Readonly<Record<string, string>>;

  /** Check the state that the program returned. */
  readonly readState: (state: unknown) => Effect.Effect<A, unknown>;
};

/** Read the row of a program that was saved. */
const readCreated = S.decodeUnknownEffect(
  S.Struct({
    /** Identify the row. */
    id: S.String,
  }),
);

/** What the service saved about the run of a program. */
const Row = S.Struct({
  /** Receive how the program ended. Without this key nobody knows whether it did. */
  lastOutcome: S.optionalKey(S.String),

  /** Receive the message of a failed program. */
  lastOutput: S.optionalKey(S.String),

  /** Receive the unchecked state of a program that succeeded. */
  state: S.optionalKey(S.Unknown),
});

/** Receive what the service saved about the run of a program. */
type Row = typeof Row.Type;

/** Read a row after the run of its program. */
const readRow = S.decodeUnknownEffect(Row);

/** Accept every answer of a request that only confirms its success. */
const readConfirmation = S.decodeUnknownEffect(S.Unknown);

/** Save a program. This sends nothing to the browser. */
function createRow({ automation, sessionID }: ProgramSession, { name, args }: Program<unknown>) {
  /** Choose a moment that never comes, so that only `run` starts the program. */
  function create(signal: AbortSignal) {
    return automation.create(
      {
        sessionID,
        name: `tessera-browser-${name}`,
        trigger: {
          type: "at",
          at: "2099-01-01T00:00:00Z",
        },
        action: {
          type: "code",
          code: browserCode[name],
          args,
        },
      },
      {
        signal,
      },
    );
  }

  return askService({
    request: create,
    readAnswer: readCreated,
    explain: explainCreation,
  });
}

/** Run a saved program once and read its row. After a lost answer, ask once what was saved. */
function runRow(
  { automation }: ProgramSession,
  automationID: string,
): Effect.Effect<Row, CallFailed> {
  /** Start the program and wait for its end. Nothing may send this again. */
  function run(signal: AbortSignal) {
    return automation.run(
      {
        automationID,
      },
      {
        signal,
      },
    );
  }

  /** Read the row, which changes nothing. */
  function get(signal: AbortSignal) {
    return automation.get(
      {
        automationID,
      },
      {
        signal,
      },
    );
  }

  /** Ask for the saved outcome. */
  function readSaved() {
    return askService({
      request: get,
      readAnswer: readRow,
    });
  }

  return askService({
    request: run,
    readAnswer: readRow,
    limit: runLimit,
  }).pipe(Effect.catch(readSaved));
}

/** Remove a row. A failure is dropped, because the outcome of the program is already known. */
function removeRow({ automation }: ProgramSession, automationID: string) {
  /** Delete the row by its ID. */
  function remove(signal: AbortSignal) {
    return automation.delete(
      {
        automationID,
      },
      {
        signal,
      },
    );
  }

  return Effect.result(
    askService({
      request: remove,
      readAnswer: readConfirmation,
    }),
  );
}

/** Match the word of the browser. Only the beginning counts, because the rest is free text. */
const wordForm = /^Error: \[browser\.([a-z_]+)\]/u;

/** Read the word of a failed program and drop the rest of its message. */
function wordOf(output: string) {
  if (output.startsWith("Permission denied: browser")) {
    return "denied";
  }

  const [, word] = wordForm.exec(output) ?? [];

  if (word !== undefined) {
    return word;
  }

  return output.includes("exceeded the 32768-byte output limit") ? "too_large" : "";
}

/** Give the checked state of a program that succeeded, or fail with the word of its message. */
function judgeRow<A>(
  { lastOutcome, lastOutput = "", state }: Row,
  readState: Program<A>["readState"],
): Effect.Effect<A, CallFailed> {
  if (lastOutcome === "fired") {
    return readState(state).pipe(Effect.mapError(withoutWord));
  }

  return Effect.fail(failedCall(lastOutcome === "failed" ? wordOf(lastOutput) : ""));
}

/**
 * Save one program, run it once, read its outcome and remove it. Nothing is repeated.
 * @param session The session whose desktop runs the program.
 * @param program The program of the closed list, its data and the check of its state.
 * @returns The checked state, or the word of the failure. The words `denied` and `unsent` say that
 * nothing was run. After the empty word nobody knows whether the program took effect.
 */
export function runProgram<A>(
  session: ProgramSession,
  program: Program<A>,
): Effect.Effect<A, CallFailed> {
  return Effect.gen(
    /** Keep a row without an outcome. Deleting it would hide a program that may still run. */
    function* runOnce() {
      const { id } = yield* createRow(session, program);

      const row = yield* runRow(session, id);

      if (row.lastOutcome === undefined) {
        return yield* withoutWord();
      }

      yield* removeRow(session, id);

      return yield* judgeRow(row, program.readState);
    },
  );
}
