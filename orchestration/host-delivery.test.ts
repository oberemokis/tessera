import { Effect, Result } from "effect";
import { expect, test } from "vitest";
import type { HostEvidence } from "../core/host-operation.ts";
import { AccessDenied } from "../policies/access.ts";
import type { WriteAnswer, WriteRequest, WritingApi } from "../runtime/repository-host.ts";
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

  /** Keep the request and give the fixed result. */
  function write(sent: WriteRequest) {
    writes.push(sent);

    return result;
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

/** A write that fails was never sent, so the progress learns nothing. */
async function forgetFailedWrite() {
  const refusal = new AccessDenied({
    reason: "grant",
  });

  const { api, writes } = writingApi(Effect.fail(refusal));

  const progress = freshProgress();

  const approval = approvalCheck(true);

  const sent = await sendTo(api, approval.mayStillSend, progress);

  expect(sent).toEqual(Result.fail(refusal));

  expect(writes.length).toBe(1);

  expect(progress.answer).toBeNull();
}

test("keeps no answer after a write that fails with a refusal", forgetFailedWrite);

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

  expect(Result.isFailure(sent)).toBe(true);

  expect(writes).toEqual([]);

  expect(progress.answer).toBeNull();
}

test("sends nothing when the approval no longer covers the write", holdUnapprovedWrite);
