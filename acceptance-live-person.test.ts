import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema as S } from "effect";
import { describe, expect, it, test } from "vitest";
import type {
  ClientStep,
  DeliveryScope,
  DeliveryWrite,
  ReviewAnswer,
  Steps,
} from "./acceptance-contract.ts";
import {
  askPerson,
  type Expected,
  personalSteps,
  PlanRefused,
  readDelivery,
  readPlan,
  readReview,
  type Seen,
} from "./acceptance-live-person.ts";
import { controlledTerms } from "./acceptance-terms-fixture.ts";
import { DomainEvent } from "./core/vocabulary.ts";
import { sha256 } from "./digest.ts";
import { owner } from "./local-api-fixture.ts";

const expectedAnswer: Expected = {
  digest: "d".repeat(64),
  code: "controlled-code",
};

const finding = {
  description: "The change misses a case.",
  evidence: "The check does not run it.",
  blocking: true,
};

/** Describe one of the three questions with its right answer. */
type Reader = {
  /** Name the decision in the title of the suite. */
  readonly name: string;

  /** Read the text of an answer. */
  readonly read: (answer: string, expected: Expected) => unknown;

  /** Name the field that repeats the digest. */
  readonly digestKey: "digest" | "inputDigest";

  /** Supply the fields of the right answer. */
  readonly right: object;

  /** Supply what the reader returns for the right answer. */
  readonly accepted: unknown;
};

const readers: Reader[] = [
  {
    name: "plan",
    read: readPlan,
    digestKey: "digest",
    right: {
      digest: expectedAnswer.digest,
      code: expectedAnswer.code,
      decision: "approve",
    },
    accepted: "approve",
  },
  {
    name: "review",
    read: readReview,
    digestKey: "digest",
    right: {
      digest: expectedAnswer.digest,
      code: expectedAnswer.code,
      decision: "reject",
      findings: [finding],
    },
    accepted: {
      digest: expectedAnswer.digest,
      decision: "reject",
      findings: [finding],
    },
  },
  {
    name: "delivery",
    read: readDelivery,
    digestKey: "inputDigest",
    right: {
      inputDigest: expectedAnswer.digest,
      code: expectedAnswer.code,
      decision: "reject",
    },
    accepted: "reject",
  },
];

/** Name one answer that every reader has to ignore. */
type Fault = {
  /** Describe the fault in the title of the case. */
  readonly situation: string;

  /** Supply the text of the answer file. */
  readonly answer: string;
};

/** Spoil the right answer of a reader in each way that every reader has to refuse. */
function faultsOf({ right, digestKey }: Reader): Fault[] {
  return [
    {
      situation: "another digest",
      answer: JSON.stringify({
        ...right,
        [digestKey]: "0".repeat(64),
      }),
    },
    {
      situation: "no digest",
      // JSON text leaves out a member without a value.
      answer: JSON.stringify({
        ...right,
        [digestKey]: undefined,
      }),
    },
    {
      situation: "another code",
      answer: JSON.stringify({
        ...right,
        code: "another-code",
      }),
    },
    {
      situation: "no code",
      answer: JSON.stringify({
        ...right,
        code: undefined,
      }),
    },
    {
      situation: "an unknown decision",
      answer: JSON.stringify({
        ...right,
        decision: "rejected",
      }),
    },
    {
      situation: "an unknown field",
      answer: JSON.stringify({
        ...right,
        note: "No member of an answer.",
      }),
    },
    {
      situation: "text that is no JSON",
      answer: "approve",
    },
  ];
}

/** Expect this result of a reader. An ignored answer gives `undefined`. */
function expectVerdict(observed: unknown, verdict: unknown) {
  expect(observed).toEqual(verdict);
}

/** Check the right answer and every fault of one question. */
function judgesAnswers(reader: Reader) {
  /** Check the right answer, which is the positive control of every fault. */
  function acceptsRightAnswer() {
    const observed = reader.read(JSON.stringify(reader.right), expectedAnswer);

    expectVerdict(observed, reader.accepted);
  }

  /** Check that one spoiled answer is ignored. */
  function ignoresFault({ answer }: Fault) {
    expectVerdict(reader.read(answer, expectedAnswer), undefined);
  }

  it("accepts the right answer", acceptsRightAnswer);

  it.each(faultsOf(reader))("ignores an answer with $situation", ignoresFault);
}

describe.each(readers)("the answer to the $name", judgesAnswers);

/** Write findings whose JSON text has exactly this many characters. */
function findingsOfLength(length: number) {
  const bare = {
    ...finding,
    description: "",
  };

  const description = "x".repeat(length - JSON.stringify([bare]).length);

  return [
    {
      ...finding,
      description,
    },
  ];
}

/** Answer the review with these findings. */
function readFindings(findings: ReturnType<typeof findingsOfLength>) {
  const answer = JSON.stringify({
    ...expectedAnswer,
    decision: "reject",
    findings,
  });

  return readReview(answer, expectedAnswer);
}

/** Check the longest findings that an answer may hold. */
function acceptsLongestFindings() {
  const findings = findingsOfLength(1500);

  expectVerdict(readFindings(findings), {
    digest: expectedAnswer.digest,
    decision: "reject",
    findings,
  });
}

test("findings of exactly 1500 characters are accepted", acceptsLongestFindings);

/** Check findings with one character too many. */
function ignoresTooLongFindings() {
  expectVerdict(readFindings(findingsOfLength(1501)), undefined);
}

test("findings of 1501 characters are ignored", ignoresTooLongFindings);

/** Lend a private directory to one action and remove it at every end. */
async function inDirectory<A>(use: (directory: string) => Promise<A>) {
  const directory = mkdtempSync(join(tmpdir(), "tessera-live-person-"));

  try {
    return await use(directory);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** Receive one message of the program for the terminal. */
type Told = {
  /** Hold the text. */
  readonly message: string;

  /** Name the output that the program chose. */
  readonly level: "log" | "error";
};

/** Stand for the terminal: note every message and let the person react to it at once. */
function terminal(react: (told: Told) => void) {
  const told: Told[] = [];

  /** Receive a message as the program would print it. */
  function tell(message: string, level: Told["level"] = "log") {
    const received = {
      message,
      level,
    };

    told.push(received);

    react(received);
  }

  return {
    told,
    tell,
  };
}

/** Take the files and the code from the message that asks for a decision. */
function promptOf(message: string) {
  const [, request = ""] = /^ {2}Request: (.+)$/mu.exec(message) ?? [];

  const [, answer = ""] = /^ {2}Answer: {2}(.+)$/mu.exec(message) ?? [];

  const [, code = ""] = /^ {2}Code: {4}(.+)$/mu.exec(message) ?? [];

  return {
    request,
    answer,
    code,
  };
}

/** Write the answer file that a message names, with the code of that message. */
function writeAnswer(message: string, fields: object) {
  const { answer, code } = promptOf(message);

  writeFileSync(
    answer,
    JSON.stringify({
      ...fields,
      code,
    }),
  );
}

/** Let the person answer every question at once with these fields. */
function answersWith(fields: object) {
  return function react({ message, level }: Told) {
    if (level === "log") {
      writeAnswer(message, fields);
    }
  };
}

/** Supply one desk in a directory. Its waits end when the case runs out of time. */
function deskOf(
  directory: string,
  closing: AbortSignal,
  tell: ReturnType<typeof terminal>["tell"],
) {
  return {
    directory,
    account: "controlled-account",
    closing,
    tell,
  };
}

const planText = "Change the tracked file.";

const change = {
  base: "b".repeat(40),
  commit: "e".repeat(40),
  digest: "d".repeat(64),
  diff: "diff --git a/fixture.txt b/fixture.txt",
};

const decodeApprovalId = S.decodeUnknownSync(DomainEvent.members[1].fields.approvalId);

/** Build all terms of one write under the controlled authority, as the route freezes them. */
function scopeOf(inputDigest: string): DeliveryScope {
  const write: DeliveryWrite = {
    projectId: owner.projectId,
    approvalId: decodeApprovalId("APPROVAL-controlled"),
    action: "repository.write",
    target: "integration",
    candidate: change.commit,
    inputDigest,
  };

  return {
    ...controlledTerms().facts(write).live,
    ...write,
  };
}

const deliveryScope = scopeOf("9".repeat(64));

/** Receive the questions to the person. */
type Person = ReturnType<typeof askPerson>;

/** Describe one question with the answer of the person and what both sides must see. */
type Asked = {
  /** Name the decision. Both file names begin with it. */
  readonly name: "plan" | "review" | "delivery";

  /** Put the question. */
  readonly ask: (person: Person) => Promise<unknown>;

  /** Supply the answer without its code. */
  readonly answer: object;

  /** Supply what the question returns. */
  readonly returned: unknown;

  /** Supply what the request file holds. */
  readonly request: object;
};

const askedQuestions: Asked[] = [
  {
    name: "plan",
    ask: (person) => person.approvePlan(planText),
    answer: {
      digest: sha256(planText),
      decision: "reject",
    },
    returned: "reject",
    request: {
      notice: expect.stringContaining("code"),
      digest: sha256(planText),
      plan: planText,
    },
  },
  {
    name: "review",
    ask: (person) => person.review(change),
    answer: {
      digest: change.digest,
      decision: "reject",
      findings: [finding],
    },
    returned: {
      digest: change.digest,
      decision: "reject",
      findings: [finding],
    },
    request: {
      notice: expect.stringContaining("code"),
      digestNotice: expect.stringContaining("SHA-256"),
      ...change,
    },
  },
  {
    name: "delivery",
    ask: (person) => person.approveDelivery(deliveryScope),
    answer: {
      inputDigest: deliveryScope.inputDigest,
      decision: "approve",
    },
    returned: "approve",
    request: {
      notice: expect.stringContaining("code"),
      ...deliveryScope,
    },
  },
];

/** Ask one question at a desk where the person answers at once, and collect what both sides saw. */
async function askOnce(directory: string, question: Asked, closing: AbortSignal) {
  const screen = terminal(answersWith(question.answer));

  const person = askPerson(deskOf(directory, closing, screen.tell));

  const returned = await question.ask(person);

  const path = join(directory, `${question.name}-request.json`);

  const text = readFileSync(path, "utf8");

  const request: unknown = JSON.parse(text);

  return {
    directory,
    returned,
    told: screen.told,
    text,
    request,
    mode: statSync(path).mode & 0o777,
  };
}

/** Collect what one question showed. */
type Observed = Awaited<ReturnType<typeof askOnce>>;

/** Expect one message with the account, both files and a new code. */
function expectPrompt({ directory, told }: Observed, { name }: Asked) {
  const { code } = promptOf(told[0]?.message ?? "");

  const message = [
    "Waiting for controlled-account",
    `  Request: ${join(directory, `${name}-request.json`)}`,
    `  Answer:  ${join(directory, `${name}-answer.json`)}`,
    `  Code:    ${code}`,
  ].join("\n");

  expect(told).toEqual([
    {
      message,
      level: "log",
    },
  ]);

  expect(code).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u);
}

/** Expect the decision of the answer file. */
function expectReturned({ returned }: Observed, question: Asked) {
  expect(returned).toEqual(question.returned);
}

/** Expect a private request with the documented content, and the code on the terminal only. */
function expectRequest({ request, mode, text, told }: Observed, question: Asked) {
  const { code } = promptOf(told[0]?.message ?? "");

  expect(request).toEqual(question.request);

  expect(mode).toBe(0o600);

  // The terminal showed a code, so its absence from the file means something.
  expect(code).not.toBe("");

  expect(text).not.toContain(code);
}

/** Check one question from the message to the returned decision. */
function judgesQuestion(question: Asked) {
  /** Check what the terminal shows. */
  async function showsPrompt({ signal }: { readonly signal: AbortSignal }) {
    const observed = await inDirectory((directory) => askOnce(directory, question, signal));

    expectPrompt(observed, question);
  }

  /** Check the returned decision. */
  async function returnsDecision({ signal }: { readonly signal: AbortSignal }) {
    const observed = await inDirectory((directory) => askOnce(directory, question, signal));

    expectReturned(observed, question);
  }

  /** Check the request file. */
  async function writesRequest({ signal }: { readonly signal: AbortSignal }) {
    const observed = await inDirectory((directory) => askOnce(directory, question, signal));

    expectRequest(observed, question);
  }

  it("shows the account, both files and a code in one message", showsPrompt);

  it("returns the decision of the answer file", returnsDecision);

  it("writes a private request without the code", writesRequest);
}

describe.each(askedQuestions)("the question about the $name", judgesQuestion);

/**
 * Ask about the plan twice. At the second question the person gives the answer to the first one
 * again, and answers anew only after the program has reported it.
 */
async function askTwice(directory: string, closing: AbortSignal) {
  const prompts: string[] = [];

  /** Give the answer with the first code to each question, and a new one after an error. */
  function react({ message, level }: Told) {
    if (level === "error") {
      writeAnswer(prompts.at(-1) ?? "", {
        digest: sha256(planText),
        decision: "reject",
      });

      return;
    }

    prompts.push(message);

    const [first = message] = prompts;

    writeFileSync(
      promptOf(message).answer,
      JSON.stringify({
        digest: sha256(planText),
        decision: "approve",
        code: promptOf(first).code,
      }),
    );
  }

  const screen = terminal(react);

  const person = askPerson(deskOf(directory, closing, screen.tell));

  const first = await person.approvePlan(planText);

  const second = await person.approvePlan(planText);

  return {
    decisions: [first, second],
    codes: prompts.map((message) => promptOf(message).code),
    levels: screen.told.map(({ level }) => level),
  };
}

/** Expect two codes, and the second question to wait for its own answer. */
function expectOwnAnswers({ decisions, codes, levels }: Awaited<ReturnType<typeof askTwice>>) {
  expect(decisions).toEqual(["approve", "reject"]);

  expect(new Set(codes).size).toBe(2);

  expect(levels).toEqual(["log", "log", "error"]);
}

/** Check that an answer serves one question only. */
async function bindsAnswerToQuestion({ signal }: { readonly signal: AbortSignal }) {
  expectOwnAnswers(await inDirectory((directory) => askTwice(directory, signal)));
}

test(
  "a second question has its own code, which the answer to the first does not match",
  {
    timeout: 5000,
  },
  bindsAnswerToQuestion,
);

/** Leave an invalid answer for more than two looks of the program, which looks every second. */
const INVALID_FOR_MS = 2500;

/** Answer with an invalid text, and with a valid answer some time after the program reported it. */
async function answerInvalidFirst(directory: string, closing: AbortSignal) {
  let prompt = "";

  let isReported = false;

  /** Write the valid answer. */
  function correctAnswer() {
    writeAnswer(prompt, {
      digest: sha256(planText),
      decision: "approve",
    });
  }

  /** Write the invalid text at the question, and plan its correction at the first report. */
  function react({ message, level }: Told) {
    if (level === "error") {
      if (!isReported) {
        setTimeout(correctAnswer, INVALID_FOR_MS);
      }

      isReported = true;

      return;
    }

    prompt = message;

    writeFileSync(promptOf(message).answer, "approve");
  }

  const screen = terminal(react);

  const person = askPerson(deskOf(directory, closing, screen.tell));

  const returned = await person.approvePlan(planText);

  return {
    returned,
    errors: screen.told.filter(({ level }) => level === "error"),
    path: join(directory, "plan-answer.json"),
  };
}

/** Expect one report that names the file, and then the valid decision. */
function expectReportedOnce({
  returned,
  errors,
  path,
}: Awaited<ReturnType<typeof answerInvalidFirst>>) {
  expect(returned).toBe("approve");

  expect(errors).toEqual([
    {
      message: expect.stringContaining(path),
      level: "error",
    },
  ]);
}

/** Check that an invalid answer is reported and does not end the question. */
async function reportsInvalidAnswer({ signal }: { readonly signal: AbortSignal }) {
  expectReportedOnce(await inDirectory((directory) => answerInvalidFirst(directory, signal)));
}

test(
  "an invalid answer is reported once as an error, and the next valid one counts",
  {
    timeout: 10_000,
  },
  reportsInvalidAnswer,
);

/** Describe what happened to a request while the person read it. */
type LostRequest = {
  /** Describe the event. */
  readonly event: string;

  /** Let it happen to the file at this path. */
  readonly lose: (path: string) => void;
};

/** Put another plan in place of the one that the program wrote. */
function replaceRequest(path: string) {
  writeFileSync(
    path,
    JSON.stringify({
      plan: "Another plan.",
    }),
  );
}

const lostRequests: readonly LostRequest[] = [
  {
    event: "changed",
    lose: replaceRequest,
  },
  {
    event: "disappeared",
    lose: rmSync,
  },
];

/** Lose the request while the person reads it, then write an otherwise right answer. */
async function answerLostRequest(
  directory: string,
  closing: AbortSignal,
  lose: LostRequest["lose"],
) {
  /** Lose the request before answering it. */
  function react({ message, level }: Told) {
    if (level !== "log") {
      return;
    }

    lose(promptOf(message).request);

    writeAnswer(message, {
      digest: sha256(planText),
      decision: "approve",
    });
  }

  const person = askPerson(deskOf(directory, closing, terminal(react).tell));

  const [settled] = await Promise.allSettled([person.approvePlan(planText)]);

  return settled;
}

/** Expect the refusal of a request that is no longer the written one, instead of a decision. */
function expectChangedRequest(observed: Awaited<ReturnType<typeof answerLostRequest>>) {
  expect(observed).toMatchObject({
    status: "rejected",
    reason: {
      _tag: "RequestChanged",
    },
  });
}

/** Check that no decision counts for a request that the person did not receive. */
async function refusesLostRequest(
  { lose }: LostRequest,
  { signal }: { readonly signal: AbortSignal },
) {
  const observed = await inDirectory((directory) => answerLostRequest(directory, signal, lose));

  expectChangedRequest(observed);
}

test.for(lostRequests)(
  "an answer to a request whose file $event gives no decision",
  {
    timeout: 5000,
  },
  refusesLostRequest,
);

/** Ask at a desk that the program has already closed, while the person answers rightly at once. */
async function askClosedDesk(directory: string, reason: Error) {
  const screen = terminal(
    answersWith({
      digest: sha256(planText),
      decision: "approve",
    }),
  );

  const person = askPerson(deskOf(directory, AbortSignal.abort(reason), screen.tell));

  const [settled] = await Promise.allSettled([person.approvePlan(planText)]);

  return settled;
}

/** Expect the reason of the closing program instead of a decision. */
function expectClosed(observed: Awaited<ReturnType<typeof askClosedDesk>>, reason: Error) {
  expect(observed).toEqual({
    status: "rejected",
    reason,
  });

  expect(observed.status === "rejected" && observed.reason).toBe(reason);
}

/** Check that a closed desk takes no answer, even one that is already there. */
async function takesNoAnswerAfterClosing() {
  const reason = Error("The operator stopped the program");

  expectClosed(await inDirectory((directory) => askClosedDesk(directory, reason)), reason);
}

test(
  "a desk that closed before the question takes no answer and fails with the reason",
  {
    timeout: 5000,
  },
  takesNoAnswerAfterClosing,
);

/** Record what reaches the client and the person, in one list that keeps their order. */
function recordedRun(verdict: "approve" | "reject") {
  const events: unknown[] = [];

  const phases: Seen["phase"][] = [];

  const seen: Seen = {
    phase: "service",
    change: null,
    decisions: {
      plan: null,
      review: null,
      delivery: null,
    },
  };

  const review: ReviewAnswer = {
    digest: change.digest,
    decision: verdict,
    findings: [finding],
  };

  const client: Steps = {
    client: async (step) => {
      events.push(step);
    },
    read: async () => new Uint8Array([7]),
    review: () => Promise.reject(Error("The client must not judge the change")),
    approveDelivery: () => Promise.reject(Error("The client must not approve the delivery")),
  };

  const person: Person = {
    approvePlan: async (plan) => {
      events.push({
        asked: plan,
      });

      phases.push(seen.phase);

      return verdict;
    },
    review: async () => {
      phases.push(seen.phase);

      return review;
    },
    approveDelivery: async () => {
      phases.push(seen.phase);

      return verdict;
    },
  };

  return {
    events,
    phases,
    seen,
    review,
    steps: personalSteps(client, person, seen),
  };
}

const startStep: ClientStep = {
  _tag: "Start",
  runId: "RUN-1",
  executionId: "EXECUTION-1",
  issue: "alias#1",
  plan: planText,
};

const approveStep: ClientStep = {
  _tag: "Approve",
  runId: "RUN-1",
  executionId: "EXECUTION-1",
};

/** Start a run and try to approve its plan. */
async function startAndApprove(verdict: "approve" | "reject") {
  const { events, phases, seen, steps } = recordedRun(verdict);

  await steps.client(startStep);

  phases.push(seen.phase);

  const [approval] = await Promise.allSettled([steps.client(approveStep)]);

  return {
    approval,
    events,
    phases,
    finalPhase: seen.phase,
    decision: seen.decisions.plan,
  };
}

/** Expect that the client received the start only, and the refusal of the person. */
function expectRefusedPlan(observed: Awaited<ReturnType<typeof startAndApprove>>) {
  expect(observed.approval).toEqual({
    status: "rejected",
    reason: new PlanRefused(),
  });

  expect(observed.events).toEqual([
    startStep,
    {
      asked: planText,
    },
  ]);

  expect(observed.decision).toBe("reject");
}

/** Check that a refused plan reaches no client. */
async function sendsNoApproval() {
  expectRefusedPlan(await startAndApprove("reject"));
}

test("a refused plan sends no approval to the client", sendsNoApproval);

/** Expect the approval after the question, with the plan of the start, and the phases. */
function expectApprovedPlan(observed: Awaited<ReturnType<typeof startAndApprove>>) {
  expect(observed.approval.status).toBe("fulfilled");

  expect(observed.events).toEqual([
    startStep,
    {
      asked: planText,
    },
    approveStep,
  ]);

  expect(observed.phases).toEqual(["start", "approve"]);

  expect(observed.finalPhase).toBe("run");

  expect(observed.decision).toBe("approve");
}

/** Check that the client approves only what the person has approved. */
async function approvesAfterPerson() {
  expectApprovedPlan(await startAndApprove("approve"));
}

test("the client approves only after the person approved the started plan", approvesAfterPerson);

/** Read evidence, judge the change and answer for its delivery. */
async function followRoute(verdict: "approve" | "reject") {
  const { seen, phases, review, steps } = recordedRun(verdict);

  const bytes = await steps.read({
    ownerId: "reviewer",
    digest: "c".repeat(64),
  });

  phases.push(seen.phase);

  const reviewed = await steps.review(change);

  const reviewedPhase = seen.phase;

  const delivery = await steps.approveDelivery(deliveryScope);

  return {
    bytes,
    reviewed,
    review,
    delivery,
    phases,
    reviewedPhase,
    finalPhase: seen.phase,
    seen,
  };
}

/** Expect the answers of the person unchanged, noted with the change and the phases. */
function expectPassedAnswers(
  observed: Awaited<ReturnType<typeof followRoute>>,
  verdict: "approve" | "reject",
) {
  expect(observed.bytes).toEqual(new Uint8Array([7]));

  expect(observed.reviewed).toBe(observed.review);

  expect(observed.delivery).toBe(verdict);

  expect(observed.phases).toEqual(["evidence", "review", "approval"]);

  expect(observed.reviewedPhase).toBe("review");

  expect(observed.finalPhase).toBe("approval");

  expect(observed.seen.change).toEqual({
    base: change.base,
    commit: change.commit,
    digest: change.digest,
  });

  expect(observed.seen.decisions).toEqual({
    plan: null,
    review: verdict,
    delivery: verdict,
  });
}

const verdicts = ["approve", "reject"] as const;

/** Check that the steps pass an answer through and note it. */
async function passesAnswers(verdict: (typeof verdicts)[number]) {
  expectPassedAnswers(await followRoute(verdict), verdict);
}

test.each(verdicts)("the steps pass on and note the answer %s of the person", passesAnswers);
