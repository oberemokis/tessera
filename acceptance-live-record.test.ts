import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit, Result } from "effect";
import { expect, test } from "vitest";
import { type Integrated, type Kept, type Rejected, stoppedAt } from "./acceptance-contract.ts";
import {
  buildRecord,
  describeEnd,
  describeRoute,
  emptyProgress,
  type End,
  type EndReport,
  keepInFile,
  type Progress,
  refusalOf,
  reportRoute,
  type RouteReport,
  type RunFacts,
} from "./acceptance-live-record.ts";
import type { RouteFailure } from "./acceptance.ts";
import { HarnessBlocked } from "./core/harness.ts";
import { sha256 } from "./digest.ts";
import { type Claim, checkMatrix, decodeRecord, type Row } from "./evaluation/acceptance.ts";

const revision = "a".repeat(40);

const commit = "e".repeat(40);

const evidenceDigest = "c".repeat(64);

const studyDigest = "f".repeat(64);

const recordPath = "evaluation/acceptance-live.json";

/** Stand for a text that no record may repeat. */
const privateText = "private words of an error message";

/** Stand for a second text that no record may repeat. */
const causeText = "private words of the cause";

/** Lend a private directory to one action and remove it at every end. */
async function inDirectory<A>(use: (directory: string) => Promise<A>) {
  const directory = mkdtempSync(join(tmpdir(), "tessera-live-record-"));

  try {
    return await use(directory);
  } finally {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  }
}

/** Supply the facts of an accepted run from plain values. A case can replace any of them. */
function factsOf(changes: Partial<RunFacts> = {}): RunFacts {
  return {
    revision,
    startedAt: "2027-01-01T08:00:00.000Z",
    endedAt: "2027-01-01T09:00:00.000Z",
    end: {
      outcome: "accepted",
      failure: null,
      checkoutUnchanged: true,
      releaseFailure: null,
    },
    versions: {
      bun: "1.0.0",
      node: "2.0.0",
      git: "3.0.0",
      postgres: "4.0.0",
      orca: "5.0.0",
    },
    model: "claude-agent/controlled",
    limit: 40,
    route: reportRoute(
      {
        outcome: "Integrated",
        evidence: [evidenceDigest],
      },
      commit,
    ),
    progress: emptyProgress(),
    ...changes,
  };
}

/** Describe what a run has seen once its change and its study were accepted. */
function acceptedProgress(): Progress {
  const progress: Progress = {
    ...emptyProgress(),
    openCode: "6.0.0",
    change: {
      base: "b".repeat(40),
      commit,
      digest: "d".repeat(64),
    },
    decisions: answered("approve", "approve", "approve"),
    study: studyDigest,
    requests: new Map([["session-1", 3]]),
    requestsComplete: true,
  };

  progress.kept.add("Delivery");

  return progress;
}

/** Name the row that the live run proves for one claim. */
function liveId(shows: Claim) {
  return `AC-01/live-${shows}`;
}

/** Require the live row of one claim. */
function requirementOf(shows: Claim) {
  return {
    id: liveId(shows),
    shows,
  };
}

/** Build the live row whose record must show this claim. */
function liveRow(shows: Claim, digest: string): Row {
  return {
    id: liveId(shows),
    criterion: "AC-01",
    claim: `The record shows the ${shows}.`,
    run: "live",
    proof: {
      kind: "record",
      path: recordPath,
      digest,
      shows,
    },
    limit: "Plain values stand for a run.",
  };
}

const claims: Claim[] = ["installation", "route", "study"];

/** Serialize a record and let the checker judge the three live rows by its bytes. */
function judgeSerialized(record: ReturnType<typeof buildRecord>) {
  const text = JSON.stringify(record);

  const digest = sha256(text);

  /** Build the row of one claim for these bytes. */
  function rowOf(shows: Claim) {
    return liveRow(shows, digest);
  }

  return checkMatrix(
    claims.map(rowOf),
    {
      required: claims.map(requirementOf),
      cases: [],
      records: [
        {
          path: recordPath,
          digest,
          ...decodeRecord(text),
        },
      ],
    },
    revision,
  );
}

/** Expect all three live rows to pass without a gap. */
function expectLiveRowsPassed(observed: ReturnType<typeof checkMatrix>) {
  expect(observed).toEqual(
    Result.succeed({
      passed: ["AC-01/live-installation", "AC-01/live-route", "AC-01/live-study"],
      gaps: [],
    }),
  );
}

/** Check that the checker accepts the serialized record of an accepted run. */
function provesLiveRows() {
  const record = buildRecord(
    factsOf({
      progress: acceptedProgress(),
    }),
  );

  expectLiveRowsPassed(judgeSerialized(record));
}

test(
  "the record of an accepted run proves the route, the study and the installation",
  provesLiveRows,
);

/** Receive the answers of the person as the record holds them. */
type Decisions = Progress["decisions"];

/** Collect the three answers of the person. */
function answered(
  plan: Decisions["plan"],
  review: Decisions["review"],
  delivery: Decisions["delivery"],
): Decisions {
  return {
    plan,
    review,
    delivery,
  };
}

const otherDigest = "9".repeat(64);

const targetCommit = "7".repeat(40);

/** Describe a run in which every member of the record has a value of its own. */
function wholeFacts(): RunFacts {
  return factsOf({
    end: {
      outcome: "failed",
      failure: {
        tag: "RouteStopped",
        step: "review",
        reason: "NotAccepted",
        lastSeen: "approval",
      },
      checkoutUnchanged: false,
      releaseFailure: "SessionsNotStopped",
    },
    limit: 41,
    route: reportRoute(
      {
        outcome: "Rejected",
        evidence: [evidenceDigest, otherDigest],
      },
      targetCommit,
    ),
    progress: {
      ...acceptedProgress(),
      phase: "evidence",
      decisions: answered("approve", "reject", null),
      requests: new Map([
        ["session-1", 3],
        ["session-2", 5],
      ]),
      requestsComplete: false,
    },
  });
}

/** Expect every member of the record. */
function expectWholeRecord(observed: ReturnType<typeof buildRecord>) {
  expect(observed).toEqual({
    schemaVersion: 1,
    revision,
    startedAt: "2027-01-01T08:00:00.000Z",
    endedAt: "2027-01-01T09:00:00.000Z",
    outcome: "failed",
    failure: {
      tag: "RouteStopped",
      step: "review",
      reason: "NotAccepted",
      lastSeen: "approval",
    },
    checkoutUnchanged: false,
    releaseFailure: "SessionsNotStopped",
    versions: {
      bun: "1.0.0",
      node: "2.0.0",
      git: "3.0.0",
      postgres: "4.0.0",
      orca: "5.0.0",
      openCode: "6.0.0",
    },
    model: "claude-agent/controlled",
    limit: 41,
    clients: {
      start: "OpenCode plugin",
      approve: "command line in an Orca terminal",
    },
    change: {
      base: "b".repeat(40),
      commit,
      digest: "d".repeat(64),
    },
    decisions: {
      plan: "approve",
      review: "reject",
      delivery: null,
    },
    route: {
      outcome: "Rejected",
      target: targetCommit,
      evidence: [evidenceDigest, otherDigest],
    },
    deliveryKept: true,
    study: studyDigest,
    requests: [
      {
        session: "session-1",
        count: 3,
      },
      {
        session: "session-2",
        count: 5,
      },
    ],
    requestsComplete: false,
    answerChannel: "files",
    controlled: [
      "issue server",
      "project",
      "check",
      "study question and sources",
      "accounts and authority",
    ],
  });
}

/** Check the whole record of fixed facts. */
function holdsEveryFact() {
  expectWholeRecord(buildRecord(wholeFacts()));
}

test("the record holds every fact of the run and nothing else", holdsEveryFact);

/** Supply what the description reads of a delivered change: its tag and two pieces of evidence. */
const deliveredChange: Pick<Integrated, "_tag" | "references"> = {
  _tag: "Integrated",
  references: [
    {
      ownerId: "operator",
      digest: evidenceDigest,
    },
    {
      ownerId: "reviewer",
      digest: otherDigest,
    },
  ],
};

/** Expect this end of the route. */
function expectRoute(observed: RouteReport, route: RouteReport) {
  expect(observed).toEqual(route);
}

/** Check the description of a delivered change. */
function describesDeliveredChange() {
  expectRoute(describeRoute(deliveredChange), {
    outcome: "Integrated",
    evidence: [evidenceDigest, otherDigest],
  });
}

test(
  "a delivered change is described with every digest of its evidence in order",
  describesDeliveredChange,
);

/** Pair a failure of the route and the answers with the refusal that they show. */
type RefusalCase = {
  /** Describe the end in the title of the case. */
  readonly situation: string;

  /** Supply the failure of the route. */
  readonly failure: RouteFailure;

  /** Supply the answers of the person. */
  readonly decisions: Decisions;

  /** Name the expected refusal, or nothing for a real failure. */
  readonly refusal: ReturnType<typeof refusalOf>;
};

const refusalCases: RefusalCase[] = [
  {
    situation: "a refused plan",
    failure: stoppedAt("start", "NotAccepted"),
    decisions: answered("reject", null, null),
    refusal: "PlanRefused",
  },
  {
    situation: "a refused delivery",
    failure: stoppedAt("approval", "NotAccepted"),
    decisions: answered("approve", "approve", "reject"),
    refusal: "DeliveryRefused",
  },
  {
    situation: "a stop at approval after an approved delivery",
    failure: stoppedAt("approval", "NotAccepted"),
    decisions: answered("approve", "approve", "approve"),
    refusal: undefined,
  },
  {
    situation: "a stop at approval before an answer",
    failure: stoppedAt("approval", "NotAccepted"),
    decisions: answered("approve", "approve", null),
    refusal: undefined,
  },
  {
    situation: "an error of the product after a refused delivery",
    // The route passes this error on, so it is no stop of the host program.
    failure: new HarnessBlocked({
      reason: "Uncertain",
    }),
    decisions: answered("approve", "approve", "reject"),
    refusal: undefined,
  },
];

/** Expect this refusal of the person, or none. */
function expectRefusal(observed: ReturnType<typeof refusalOf>, refusal: RefusalCase["refusal"]) {
  expect(observed).toBe(refusal);
}

/** Check which ends count as a refusal of the person. */
function namesRefusal({ failure, decisions, refusal }: RefusalCase) {
  expectRefusal(refusalOf(failure, decisions), refusal);
}

test.each(refusalCases)("$situation gives the refusal $refusal", namesRefusal);

/** Check the description of a change that the reviewer refused. */
function describesRefusedChange() {
  const rejected: Rejected = {
    _tag: "Rejected",
    reference: {
      ownerId: "reviewer",
      digest: evidenceDigest,
    },
  };

  expectRoute(describeRoute(rejected), {
    outcome: "Rejected",
    evidence: [evidenceDigest],
  });
}

test(
  "a change that the reviewer refused is described with the digest of the review",
  describesRefusedChange,
);

/** Receive everything that `describeEnd` judges. */
type Ends = Parameters<typeof describeEnd>[0];

/** Describe a run in which everything succeeded. A case can replace any end. */
function endsOf(changes: Partial<Ends> = {}): Ends {
  return {
    work: Exit.succeed<End>("accepted"),
    release: Exit.succeed(undefined),
    checkout: Exit.succeed(undefined),
    isStopped: false,
    lastSeen: "evidence",
    ...changes,
  };
}

/** Make an error with a tag and a private message. */
function taggedError(tag: string, message = privateText) {
  return Object.assign(Error(message), {
    _tag: tag,
  });
}

const changedCheckout = Exit.fail(taggedError("CheckoutError"));

const brokenRelease = Exit.fail(taggedError("ReleaseError"));

/** Pair the ends of a run with their description. */
type EndCase = {
  /** Describe the ends in the title of the case. */
  readonly situation: string;

  /** Replace the ends in which everything succeeded. */
  readonly changes: Partial<Ends>;

  /** Supply the expected description. */
  readonly expected: EndReport;
};

const endCases: EndCase[] = [
  {
    situation: "a dry run",
    changes: {
      work: Exit.succeed<End>("dry"),
    },
    expected: {
      outcome: "dry",
      failure: null,
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "an accepted run",
    changes: {},
    expected: {
      outcome: "accepted",
      failure: null,
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "a refusal",
    changes: {
      work: Exit.succeed<End>("refused"),
    },
    expected: {
      outcome: "refused",
      failure: null,
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "a signal after everything succeeded",
    changes: {
      isStopped: true,
    },
    expected: {
      outcome: "accepted",
      failure: null,
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "a stop of the host program",
    changes: {
      work: Exit.fail(stoppedAt("commit", "WorkChanged")),
      lastSeen: "commit",
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "RouteStopped",
        step: "commit",
        reason: "WorkChanged",
        lastSeen: "commit",
      },
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "an open delivery and a changed checkout",
    changes: {
      work: Exit.fail(stoppedAt("delivery", "Uncertain")),
      checkout: changedCheckout,
      lastSeen: "approval",
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "RouteStopped",
        step: "delivery",
        reason: "Uncertain",
        lastSeen: "approval",
      },
      checkoutUnchanged: false,
      releaseFailure: null,
    },
  },
  {
    situation: "a signal that stops the work",
    changes: {
      work: Exit.fail(taggedError("Stopped")),
      isStopped: true,
      lastSeen: "review",
    },
    expected: {
      outcome: "interrupted",
      failure: {
        tag: "Stopped",
        step: null,
        reason: null,
        lastSeen: "review",
      },
      checkoutUnchanged: true,
      releaseFailure: null,
    },
  },
  {
    situation: "a signal and a changed checkout",
    changes: {
      work: Exit.fail(taggedError("Stopped")),
      checkout: changedCheckout,
      isStopped: true,
      lastSeen: "run",
    },
    expected: {
      outcome: "interrupted",
      failure: {
        tag: "Stopped",
        step: null,
        reason: null,
        lastSeen: "run",
      },
      checkoutUnchanged: false,
      releaseFailure: null,
    },
  },
  {
    situation: "a failed work and a failed cleanup",
    changes: {
      work: Exit.fail(stoppedAt("testing", "NotAccepted")),
      release: brokenRelease,
      lastSeen: "testing",
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "RouteStopped",
        step: "testing",
        reason: "NotAccepted",
        lastSeen: "testing",
      },
      checkoutUnchanged: true,
      releaseFailure: "ReleaseError",
    },
  },
  {
    situation: "a changed checkout only",
    changes: {
      checkout: changedCheckout,
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "CheckoutChanged",
        step: null,
        reason: null,
        lastSeen: "evidence",
      },
      checkoutUnchanged: false,
      releaseFailure: null,
    },
  },
  {
    situation: "a changed checkout and a failed cleanup",
    changes: {
      checkout: changedCheckout,
      release: brokenRelease,
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "CheckoutChanged",
        step: null,
        reason: null,
        lastSeen: "evidence",
      },
      checkoutUnchanged: false,
      releaseFailure: "ReleaseError",
    },
  },
  {
    situation: "a failed cleanup only",
    changes: {
      release: brokenRelease,
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "ReleaseError",
        step: null,
        reason: null,
        lastSeen: "evidence",
      },
      checkoutUnchanged: true,
      releaseFailure: "ReleaseError",
    },
  },
  {
    situation: "a cleanup that ends with a defect",
    changes: {
      release: Exit.die(taggedError("ReleaseDefect")),
    },
    expected: {
      outcome: "failed",
      failure: {
        tag: "ReleaseDefect",
        step: null,
        reason: null,
        lastSeen: "evidence",
      },
      checkoutUnchanged: true,
      releaseFailure: "ReleaseDefect",
    },
  },
];

/** Expect this description of an end. */
function expectEnd(observed: EndReport, expected: EndReport) {
  expect(observed).toEqual(expected);
}

/** Check the description of one end. */
function describesEnd({ changes, expected }: EndCase) {
  expectEnd(describeEnd(endsOf(changes)), expected);
}

test.each(endCases)("$situation is described by all ends of the run", describesEnd);

/** Pair ends whose errors hold private text with the kinds that the record may hold. */
type PrivateCase = {
  /** Describe the error in the title of the case. */
  readonly situation: string;

  /** Replace the ends in which everything succeeded. */
  readonly changes: Partial<Ends>;

  /** Name the kind of the failure. */
  readonly tag: string;

  /** Name the kind of the error of the cleanup, if it failed. */
  readonly releaseFailure: string | null;
};

const privateCases: PrivateCase[] = [
  {
    situation: "a tagged error",
    changes: {
      work: Exit.fail(taggedError("Broken")),
    },
    tag: "Broken",
    releaseFailure: null,
  },
  {
    situation: "a wrapper around a cause",
    changes: {
      work: Exit.fail(
        Object.assign(taggedError("Outer"), {
          cause: taggedError("Inner", causeText),
        }),
      ),
    },
    tag: "Outer/Inner",
    releaseFailure: null,
  },
  {
    situation: "an error without a tag",
    changes: {
      work: Exit.fail(Error(privateText)),
    },
    tag: "Untagged",
    releaseFailure: null,
  },
  {
    situation: "a failed cleanup",
    changes: {
      release: brokenRelease,
    },
    tag: "ReleaseError",
    releaseFailure: "ReleaseError",
  },
];

/** Expect the kinds of the errors in the record and no text of any message. */
function expectHidden(
  record: ReturnType<typeof buildRecord>,
  { tag, releaseFailure }: PrivateCase,
) {
  expect(record).toMatchObject({
    failure: {
      tag,
    },
    releaseFailure,
  });

  const text = JSON.stringify(record);

  expect(text).not.toContain(privateText);

  expect(text).not.toContain(causeText);
}

/** Check the whole record of a failure whose messages hold private text. */
function hidesMessages(privateCase: PrivateCase) {
  const end = describeEnd(endsOf(privateCase.changes));

  const record = buildRecord(
    factsOf({
      end,
    }),
  );

  expectHidden(record, privateCase);
}

test.each(privateCases)("the record of $situation holds its kind and no message", hidesMessages);

/** Pair the kind of a kept item with what the record tells about the delivery. */
type DeliveryCase = {
  /** Describe the kept item in the title of the case. */
  readonly situation: string;

  /** Name the kind of the item. */
  readonly kind: Kept["_tag"];

  /** State whether the record names a kept delivery. */
  readonly isDeliveryKept: boolean;
};

const deliveryCases: DeliveryCase[] = [
  {
    situation: "kept the delivery",
    kind: "Delivery",
    isDeliveryKept: true,
  },
  {
    situation: "kept only the run",
    kind: "Run",
    isDeliveryKept: false,
  },
];

/** Expect what the record tells about the delivery. */
function expectDelivery(observed: boolean, isDeliveryKept: boolean) {
  expect(observed).toBe(isDeliveryKept);
}

/** Check the record of a program that failed after it kept one item. */
function tellsKeptDelivery({ kind, isDeliveryKept }: DeliveryCase) {
  const progress = emptyProgress();

  progress.kept.add(kind);

  const record = buildRecord(
    factsOf({
      end: {
        outcome: "failed",
        failure: {
          tag: "RouteStopped",
          step: "evidence",
          reason: "NotAccepted",
          lastSeen: "evidence",
        },
        checkoutUnchanged: true,
        releaseFailure: null,
      },
      progress,
    }),
  );

  expectDelivery(record.deliveryKept, isDeliveryKept);
}

test.each(deliveryCases)(
  "a program that $situation and failed later records deliveryKept as $isDeliveryKept",
  tellsKeptDelivery,
);

const key = {
  projectId: "PROJECT-1",
  runId: "RUN-1",
  executionId: "EXECUTION-1",
};

const runItem: Kept = {
  _tag: "Run",
  key,
};

const harnessItem: Kept = {
  _tag: "Harness",
  key,
};

/** Keep two items and read back what the file and the marks hold. */
async function keepTwoItems(directory: string) {
  const path = join(directory, "kept.json");

  const kept: Progress["kept"] = new Set();

  const keep = keepInFile(path, kept);

  await keep(runItem);

  await keep(harnessItem);

  const content: unknown = JSON.parse(readFileSync(path, "utf8"));

  return {
    content,
    mode: statSync(path).mode & 0o777,
    kept,
  };
}

/** Expect the complete list in a private file and a mark for each kind. */
function expectStored(observed: Awaited<ReturnType<typeof keepTwoItems>>) {
  expect(observed).toEqual({
    content: [runItem, harnessItem],
    mode: 0o600,
    kept: new Set(["Run", "Harness"]),
  });
}

/** Check the file and the marks after two items. */
async function storesItems() {
  expectStored(await inDirectory(keepTwoItems));
}

test("kept items are written to a private file and then marked as kept", storesItems);

/** Keep an item in a file that cannot be written, because its directory does not exist. */
async function keepUnwritably(directory: string) {
  const kept: Progress["kept"] = new Set();

  const keep = keepInFile(join(directory, "missing", "kept.json"), kept);

  const [settled] = await Promise.allSettled([keep(runItem)]);

  return {
    status: settled.status,
    kept,
  };
}

/** Expect a rejection without any mark. */
function expectUnmarked(observed: Awaited<ReturnType<typeof keepUnwritably>>) {
  expect(observed).toEqual({
    status: "rejected",
    kept: new Set(),
  });
}

/** Check that a failed write leaves the item unmarked. */
async function leavesUnwrittenUnmarked() {
  expectUnmarked(await inDirectory(keepUnwritably));
}

test(
  "an item that the file cannot hold is rejected and not marked as kept",
  leavesUnwrittenUnmarked,
);
