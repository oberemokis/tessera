import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Data, Option, Schema as S, Struct } from "effect";
import type { Change, DeliveryScope, ReviewAnswer, Step, Steps } from "./acceptance-contract.ts";
import { writePrivately } from "./acceptance-live-output.ts";
import { sha256 } from "./digest.ts";
import { text } from "./evaluation/acceptance.ts";

/** Look for an answer this often. */
const ANSWER_POLL_MS = 1000;

/** Give up on the person after twelve hours. */
const MAX_WAIT_MS = 12 * 60 * 60 * 1000;

/**
 * Limit the findings of the reviewer as JSON text. The route takes more, but how much depends on the
 * characters. This limit always fits, so that no long review stops a run after all its work.
 */
const MAX_REVIEW_LENGTH = 1500;

/** Tell the reader of every request file where the code is, because the file must not hold it. */
const codeNotice =
  "The answer repeats the digest and a code. Only the terminal of the program shows the code.";

/** Tell the reviewer how to compute the digest of the change again. */
const changeDigestNotice =
  "The digest is the SHA-256 in hex of the sortedJson of an object with exactly base, commit and diff.";

/** Report that the person gave no valid answer in time. */
export class PersonSilent extends Data.TaggedError("PersonSilent") {}

/** Report that the person refused the plan, so no approval was sent. */
export class PlanRefused extends Data.TaggedError("PlanRefused") {}

/** Report that a request file no longer holds what the program wrote, so its answer cannot count. */
export class RequestChanged extends Data.TaggedError("RequestChanged") {}

/** Take one of the two verdicts. */
const Decision = S.Literals([
  /** Accept what was shown. */
  "approve",
  /** Refuse what was shown. */
  "reject",
]);

/** Receive one verdict. */
type Verdict = typeof Decision.Type;

/** Describe the file with the answer to the plan. */
const PlanText = S.Struct({
  /** Repeat the digest of the request. */
  digest: S.String,

  /** Repeat the code from the terminal. */
  code: S.String,

  /** State the verdict. */
  decision: Decision,
});

/** Describe the file with the answer of the reviewer. */
const ReviewText = S.Struct({
  /** Repeat the digest of the request. */
  digest: S.String,

  /** Repeat the code from the terminal. */
  code: S.String,

  /** State the verdict. */
  decision: Decision,

  /** List what the reviewer found, or nothing. */
  findings: S.Array(
    S.Struct({
      /** Say what is wrong. */
      description: text,

      /** Say what shows it. */
      evidence: text,

      /** Tell whether the finding alone refuses the change. */
      blocking: S.Boolean,
    }),
  ),
});

/** Describe the file with the answer of the approver. */
const DeliveryText = S.Struct({
  /** Repeat the input digest of the request. */
  inputDigest: S.String,

  /** Repeat the code from the terminal. */
  code: S.String,

  /** State the verdict. */
  decision: Decision,
});

/** Refuse an answer with an unknown or misspelled field. */
const strictly = {
  onExcessProperty: "error",
} as const;

const decodePlan = S.decodeUnknownOption(S.fromJsonString(PlanText), strictly);

const decodeReview = S.decodeUnknownOption(S.fromJsonString(ReviewText), strictly);

const decodeDelivery = S.decodeUnknownOption(S.fromJsonString(DeliveryText), strictly);

/** Identify one request. Its answer must repeat both values. */
export type Expected = {
  /** Identify what the person judges. The answer to the delivery calls it `inputDigest`. */
  readonly digest: string;

  /** Supply the random code that only the terminal shows. */
  readonly code: string;
};

/** Describe one decision that the person makes through two files. */
type Question<A> = {
  /** Name the decision. Both file names begin with it. */
  readonly name: string;

  /** Identify what the person judges. */
  readonly digest: string;

  /** Supply what the person judges. */
  readonly content: object;

  /** Read the text of an answer, or return nothing if it does not answer this request. */
  readonly read: (answer: string, expected: Expected) => A | undefined;
};

/** Say where the person answers and how long the program listens. */
type Desk = {
  /** Name the private directory of both files. */
  readonly directory: string;

  /** Name the account of the person for the terminal. No file repeats it. */
  readonly account: string;

  /** End every wait together with the program. */
  readonly closing: AbortSignal;

  /** Show one message to the person: a question as `log`, which is the default, or an `error`. */
  readonly tell: (message: string, level?: "log" | "error") => void;
};

/** Recognize an answer that repeats the digest and the code of this request. */
function answersRequest(answer: Expected, expected: Expected) {
  const isSameDigest = answer.digest === expected.digest;

  const isSameCode = answer.code === expected.code;

  return isSameDigest && isSameCode;
}

/**
 * Compare the answer to the plan with its request.
 * @param answer Text of the answer file.
 * @param expected Digest of the plan and code of the request.
 * @returns The verdict, or `undefined` if the text is invalid or answers another request.
 */
export function readPlan(answer: string, expected: Expected): Verdict | undefined {
  const decoded = Option.getOrUndefined(decodePlan(answer));

  if (!decoded) {
    return undefined;
  }

  return answersRequest(decoded, expected) ? decoded.decision : undefined;
}

/** Recognize findings that the route can store. */
function isShortEnough(findings: (typeof ReviewText.Type)["findings"]) {
  return JSON.stringify(findings).length <= MAX_REVIEW_LENGTH;
}

/**
 * Compare the answer of the reviewer with its request.
 * @param answer Text of the answer file.
 * @param expected Digest of the change and code of the request.
 * @returns The review for the route, or `undefined` if the text is invalid, has too long findings or
 * answers another request.
 */
export function readReview(answer: string, expected: Expected): ReviewAnswer | undefined {
  const decoded = Option.getOrUndefined(decodeReview(answer));

  if (!decoded) {
    return undefined;
  }

  const { digest, decision, findings } = decoded;

  const isUsable = answersRequest(decoded, expected) && isShortEnough(findings);

  if (!isUsable) {
    return undefined;
  }

  return {
    digest,
    decision,
    findings: [...findings],
  };
}

/**
 * Compare the answer of the approver with its request.
 * @param answer Text of the answer file.
 * @param expected Input digest of the write and code of the request.
 * @returns The verdict, or `undefined` if the text is invalid or answers another request.
 */
export function readDelivery(answer: string, expected: Expected): Verdict | undefined {
  const decoded = Option.getOrUndefined(decodeDelivery(answer));

  if (!decoded) {
    return undefined;
  }

  const { inputDigest, code, decision } = decoded;

  const given = {
    digest: inputDigest,
    code,
  };

  return answersRequest(given, expected) ? decision : undefined;
}

/** Read the file, or return nothing while it does not exist. */
function readAnswer(path: string) {
  if (!existsSync(path)) {
    return undefined;
  }

  try {
    return readFileSync(path, "utf8");
  } catch {
    // No decoder accepts an empty text, so an unreadable file is reported like an invalid one.
    return "";
  }
}

/** Recognize a text that exists and was not ignored before. */
function isNew(answer: string | undefined, ignored: string | undefined): answer is string {
  return answer !== undefined && answer !== ignored;
}

/** Predict the bytes that `writePrivately` writes for this content. */
function bytesOf(content: object) {
  return Buffer.from(`${JSON.stringify(content, null, 2)}\n`);
}

/** Recognize a file that holds exactly these bytes. A missing or unreadable file does not. */
function holdsExactly(path: string, written: Buffer) {
  try {
    return readFileSync(path).equals(written);
  } catch {
    return false;
  }
}

/** Wait for a valid answer. Each invalid text is reported once and then ignored. */
async function awaitAnswer<A>(
  path: string,
  accept: (answer: string) => A | undefined,
  { closing, tell }: Pick<Desk, "closing" | "tell">,
) {
  const deadline = Date.now() + MAX_WAIT_MS;

  let ignored: string | undefined;

  while (Date.now() < deadline) {
    // No answer counts after the end of the program, even one that is already there.
    closing.throwIfAborted();

    const answer = readAnswer(path);

    if (isNew(answer, ignored)) {
      const accepted = accept(answer);

      if (accepted !== undefined) {
        return accepted;
      }

      ignored = answer;

      tell(
        `Ignored: this file is invalid, too long or has another digest or code: ${path}`,
        "error",
      );
    }

    await delay(ANSWER_POLL_MS, undefined, {
      signal: closing,
    });
  }

  throw new PersonSilent();
}

/**
 * Ask the person for the three decisions of the route. The program itself never answers. The code
 * shows that the writer of an answer could read the terminal, but not who that was.
 * @param desk Directory of the files, account of the person, end of the program and its terminal.
 * @returns One question for each decision that belongs to the person. It fails with `PersonSilent`
 * without an answer in time, with `RequestChanged` if the request file changed before the answer,
 * and with an abort once `closing` ends the wait.
 */
export function askPerson({ directory, account, closing, tell }: Desk) {
  /** Write the request, show both files and a new code on the terminal, and wait. */
  function ask<A>({ name, digest, content, read }: Question<A>) {
    const request = join(directory, `${name}-request.json`);

    const answer = join(directory, `${name}-answer.json`);

    const code = randomUUID();

    const shown = {
      notice: codeNotice,
      ...content,
    };

    const written = bytesOf(shown);

    /** Accept only an answer to this question, and only while its request is the written one. */
    function accept(given: string) {
      const accepted = read(given, {
        digest,
        code,
      });

      // The digest of a delivery covers the write and its evidence, but not the approver, policy,
      // stage and expiry that the file also shows. The person could have judged other terms.
      if (accepted !== undefined && !holdsExactly(request, written)) {
        throw new RequestChanged();
      }

      return accepted;
    }

    writePrivately(request, shown);

    tell(
      [
        `Waiting for ${account}`,
        `  Request: ${request}`,
        `  Answer:  ${answer}`,
        `  Code:    ${code}`,
      ].join("\n"),
    );

    return awaitAnswer(answer, accept, {
      closing,
      tell,
    });
  }

  return {
    /** Show the exact text of the plan and wait for the verdict of its approver. */
    approvePlan: async (plan: string) => {
      const digest = sha256(plan);

      return ask({
        name: "plan",
        digest,
        content: {
          digest,
          plan,
        },
        read: readPlan,
      });
    },

    /** Show the frozen change and wait for the verdict of the reviewer. */
    review: async (change: Change) =>
      ask({
        name: "review",
        digest: change.digest,
        content: {
          digestNotice: changeDigestNotice,
          ...Struct.pick(change, ["digest", "base", "commit", "diff"]),
        },
        read: readReview,
      }),

    /** Show all frozen terms of the write and wait for the verdict of the approver. */
    approveDelivery: async (scope: DeliveryScope) =>
      ask({
        name: "delivery",
        digest: scope.inputDigest,
        content: scope,
        read: readDelivery,
      }),
  };
}

/** Name what the program saw begin last. */
export type Phase =
  /** Start OpenCode. */
  | "service"
  /** Wait for the model. */
  | "model"
  /** Open the issue server and connect the clients. */
  | "connect"
  /** Ask the person about the plan and let the other client approve it. */
  | "approve"
  /** Take a step of the route or the study. */
  | Step;

/** Collect what the steps of the route show, so that a failure keeps everything before it. */
export type Seen = {
  /** Name what began last. */
  phase: Phase;

  /** Identify the change that the person received. */
  change: Pick<Change, "base" | "commit" | "digest"> | null;

  /** Hold the three answers of the person. Each one is `null` until it is given. */
  readonly decisions: {
    /** Repeat the answer to the plan. */
    plan: Verdict | null;

    /** Repeat the answer to the change. */
    review: Verdict | null;

    /** Repeat the answer to the delivery. */
    delivery: Verdict | null;
  };
};

/**
 * Put the person in place of every decision of the route, and note what the program can see.
 * @param steps Steps of the connected clients. Only their start, approval and read are used.
 * @param person Questions to the person.
 * @param seen Receives the phase, the change and the three answers.
 * @returns The steps for the host program.
 */
export function personalSteps(
  steps: Steps,
  person: ReturnType<typeof askPerson>,
  seen: Seen,
): Steps {
  const { decisions } = seen;

  // The route starts the run before it asks for the approval, so the start always supplies this text.
  let plan = "";

  /** Ask the person about the plan. A refusal stops the route before the client sends anything. */
  async function requireApproval() {
    decisions.plan = await person.approvePlan(plan);

    if (decisions.plan === "reject") {
      // The run stays open at its gate and never works. The database serves only this one run of the
      // program, so nothing else meets the open run.
      throw new PlanRefused();
    }
  }

  return {
    /** Start the run, or approve its plan once the person has approved the same text. */
    async client(step) {
      if (step._tag === "Start") {
        seen.phase = "start";

        ({ plan } = step);

        await steps.client(step);

        return;
      }

      seen.phase = "approve";

      await requireApproval();

      await steps.client(step);

      seen.phase = "run";
    },

    /** Read evidence through both clients. */
    read(reference) {
      seen.phase = "evidence";

      return steps.read(reference);
    },

    /** Let the person judge the change. */
    async review(change) {
      seen.phase = "review";

      seen.change = Struct.pick(change, ["base", "commit", "digest"]);

      const answer = await person.review(change);

      decisions.review = answer.decision;

      return answer;
    },

    /** Let the person answer for exactly the frozen terms of the write. */
    async approveDelivery(scope) {
      seen.phase = "approval";

      decisions.delivery = await person.approveDelivery(scope);

      return decisions.delivery;
    },
  };
}
