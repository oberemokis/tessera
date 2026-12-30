import { Deferred, Effect, Fiber, Result } from "effect";
import { expect, test } from "vitest";
import type { HostEvidence } from "../core/host-operation.ts";
import { AccessDenied } from "../policies/access.ts";
import type {
  ReadRefusal,
  WriteAnswer,
  WriteRequest,
  WritingApi,
} from "../runtime/repository-host.ts";
import { sendPrepared, type WriteProgress } from "./host-delivery.ts";

/** Name the effect that the accepted body shows. */
const effect: HostEvidence = {
  operationId: "a".repeat(64),
  effectId: "effect-1",
  principalId: "7",
  repositoryId: "101",
  locator: "issues/1",
  revision: null,
  payloadDigest: "b".repeat(64),
};

const request: WriteRequest = {
  method: "POST",
  segments: ["comments"],
  body: {},
};

/** Describe a first answer of the host and what the progress then holds. */
type FirstAnswer = {
  /** Name the answer in the case title. */
  readonly name: string;

  /** Supply the answer of the write. */
  readonly answer: WriteAnswer;

  /** Supply what the progress holds after it. */
  readonly kept: WriteProgress["answer"];
};

const firstAnswers: readonly FirstAnswer[] = [
  {
    name: "unknown",
    answer: {
      outcome: "unknown",
    },
    kept: "unknown",
  },
  {
    name: "rejected",
    answer: {
      outcome: "rejected",
      status: 422,
    },
    kept: "rejected",
  },
  {
    name: "an effect",
    answer: {
      outcome: "accepted",
      body: {},
    },
    kept: effect,
  },
];

/** Count the writes of a destination that gives one fixed result. */
function writingApi(result: Effect.Effect<WriteAnswer, AccessDenied>) {
  const writes: WriteRequest[] = [];

  /** Confirm first, then keep the request and give the fixed result, as the destination does. */
  function write(sent: WriteRequest, confirm: Effect.Effect<void, ReadRefusal>) {
    /** Keep the request that passed its confirmation. */
    function send() {
      writes.push(sent);

      return result;
    }

    return confirm.pipe(Effect.andThen(Effect.suspend(send)));
  }

  /** Refuse every read, because a delivery of one write reads nothing. */
  function get() {
    return Effect.die(Error("The delivery must not read"));
  }

  const api: WritingApi = {
    get,
    write,
  };

  return {
    api,
    writes,
  };
}

/** Count how often the approval is asked for. */
function approvalCheck(allowed: boolean) {
  const asked: boolean[] = [];

  /** Note the question and give the fixed permission. */
  function ask() {
    asked.push(allowed);

    return allowed;
  }

  return {
    mayStillSend: Effect.sync(ask),
    asked,
  };
}

/** Read the effect from any accepted body. */
function learn() {
  return effect;
}

/** Send once and keep the failure as a value. */
function sendTo(api: WritingApi, mayStillSend: Effect.Effect<boolean>, progress: WriteProgress) {
  const call = sendPrepared(api, request, mayStillSend, progress, learn);

  return Effect.runPromise(Effect.result(call));
}

/** Start with nothing learned. */
function freshProgress(): WriteProgress {
  return {
    answer: null,
  };
}

test.each(firstAnswers)(
  "sends nothing twice after a first answer of $name",
  /** The first call with the same progress is the control. */
  async function refuseSecondSend({ answer, kept }) {
    const { api, writes } = writingApi(Effect.succeed(answer));

    const progress = freshProgress();

    const first = approvalCheck(true);

    const second = approvalCheck(true);

    const sent = await sendTo(api, first.mayStillSend, progress);

    const repeated = await sendTo(api, second.mayStillSend, progress);

    expect([Result.isSuccess(sent), Result.isFailure(repeated)]).toEqual([true, true]);

    expect(writes).toEqual([request]);

    expect([first.asked.length, second.asked.length]).toEqual([1, 0]);

    expect(progress.answer).toEqual(kept);
  },
);

/** Receive the end of one delivery as a value. */
type Sent = Awaited<ReturnType<typeof sendTo>>;

/** Require that a failed write ends the call with its refusal and leaves no answer to keep. */
function expectFailedWriteForgotten(
  sent: Sent,
  refusal: AccessDenied,
  writes: readonly WriteRequest[],
  progress: WriteProgress,
) {
  expect(sent).toEqual(Result.fail(refusal));

  expect(writes.length).toBe(1);

  expect(progress.answer).toBeNull();
}

/** A write that fails was never sent, so the progress learns nothing. */
async function forgetFailedWrite() {
  const refusal = new AccessDenied({
    reason: "grant",
  });

  const { api, writes } = writingApi(Effect.fail(refusal));

  const progress = freshProgress();

  const approval = approvalCheck(true);

  const sent = await sendTo(api, approval.mayStillSend, progress);

  expectFailedWriteForgotten(sent, refusal, writes, progress);
}

test("keeps no answer after a write that fails with a refusal", forgetFailedWrite);

/** Require a failed call that wrote nothing and left no answer to keep. */
function expectWriteHeld(sent: Sent, writes: readonly WriteRequest[], progress: WriteProgress) {
  expect(Result.isFailure(sent)).toBe(true);

  expect(writes).toEqual([]);

  expect(progress.answer).toBeNull();
}

/** The check of the approval comes before the write. */
async function holdUnapprovedWrite() {
  const { api, writes } = writingApi(
    Effect.succeed({
      outcome: "unknown",
    }),
  );

  const progress = freshProgress();

  const approval = approvalCheck(false);

  const sent = await sendTo(api, approval.mayStillSend, progress);

  expectWriteHeld(sent, writes, progress);
}

test("sends nothing when the approval no longer covers the write", holdUnapprovedWrite);

/** Send to a sound destination and to one that refuses first, and receive what both calls left. */
async function sendToSoundAndRefusing() {
  const refusal = new AccessDenied({
    reason: "grant",
  });

  const { api } = writingApi(
    Effect.succeed({
      outcome: "unknown",
    }),
  );

  /** Refuse before the confirmation, as access facts that no longer cover the target do. */
  function refuseEarly() {
    return Effect.fail(refusal);
  }

  const refusing: WritingApi = {
    get: api.get,
    write: refuseEarly,
  };

  const sound = approvalCheck(true);

  const unneeded = approvalCheck(true);

  const sent = await sendTo(api, sound.mayStillSend, freshProgress());

  const progress = freshProgress();

  const refused = await sendTo(refusing, unneeded.mayStillSend, progress);

  const questions = [sound.asked.length, unneeded.asked.length];

  return {
    sent,
    refused,
    refusal,
    questions,
    progress,
  };
}

/**
 * Require a sound call that succeeds and a refused call that never asks for the approval. The
 * questions are those of the sound call and of the refused one.
 */
function expectRefusalWithoutQuestion({
  sent,
  refused,
  refusal,
  questions,
  progress,
}: Awaited<ReturnType<typeof sendToSoundAndRefusing>>) {
  expect(Result.isSuccess(sent)).toBe(true);

  expect(refused).toEqual(Result.fail(refusal));

  expect(questions).toEqual([1, 0]);

  expect(progress.answer).toBeNull();
}

/** A destination can refuse the write by itself, before anyone needs to ask for the approval. */
async function spareApprovalQuestion() {
  const observed = await sendToSoundAndRefusing();

  expectRefusalWithoutQuestion(observed);
}

test("asks for no approval when the destination refuses the write first", spareApprovalQuestion);

/** Require one write by the second call, after a first call that keeps no answer. */
function expectOneSendAfterRefusal(
  refused: Sent,
  sent: Sent,
  kept: WriteProgress["answer"],
  writes: readonly WriteRequest[],
  progress: WriteProgress,
) {
  expect(Result.isFailure(refused)).toBe(true);

  expect(Result.isSuccess(sent)).toBe(true);

  expect(kept).toBeNull();

  expect(writes).toEqual([request]);

  expect(progress.answer).toBe("unknown");
}

/** Only the refused start is taken back, so the same delivery can still use its one write. */
async function sendAfterRefusedConfirmation() {
  const { api, writes } = writingApi(
    Effect.succeed({
      outcome: "unknown",
    }),
  );

  const progress = freshProgress();

  const withheld = approvalCheck(false);

  const allowed = approvalCheck(true);

  const refused = await sendTo(api, withheld.mayStillSend, progress);

  const kept = progress.answer;

  const sent = await sendTo(api, allowed.mayStillSend, progress);

  expectOneSendAfterRefusal(refused, sent, kept, writes, progress);
}

test("sends once with the same progress after a refused approval", sendAfterRefusedConfirmation);

/** Require one write by the first call and a second call that fails without a question. */
function expectOnlyFirstSent(
  first: Sent,
  second: Sent,
  asked: readonly boolean[],
  writes: readonly WriteRequest[],
  progress: WriteProgress,
) {
  expect(writes).toEqual([request]);

  expect(Result.isSuccess(first)).toBe(true);

  expect(Result.isFailure(second)).toBe(true);

  expect(asked).toEqual([]);

  expect(progress.answer).toEqual(effect);
}

/** A second call can start while the first one still waits for its approval. */
async function refuseOverlappingSend() {
  const { api, writes } = writingApi(
    Effect.succeed({
      outcome: "accepted",
      body: {},
    }),
  );

  const progress = freshProgress();

  const other = approvalCheck(true);

  /** Let the second call run while the first one waits for its approval. */
  function* overlapCalls() {
    const asked = yield* Deferred.make<void>();

    const released = yield* Deferred.make<void>();

    const slowApproval = Deferred.succeed(asked, undefined).pipe(
      Effect.andThen(Deferred.await(released)),
      Effect.as(true),
    );

    const running = yield* Effect.forkChild(
      Effect.result(sendPrepared(api, request, slowApproval, progress, learn)),
    );

    yield* Deferred.await(asked);

    const second = yield* Effect.result(
      sendPrepared(api, request, other.mayStillSend, progress, learn),
    );

    yield* Deferred.succeed(released, undefined);

    const first = yield* Fiber.join(running);

    return {
      first,
      second,
    };
  }

  const { first, second } = await Effect.runPromise(Effect.gen(overlapCalls));

  expectOnlyFirstSent(first, second, other.asked, writes, progress);
}

test("sends once when a second call starts while the first one waits", refuseOverlappingSend);
