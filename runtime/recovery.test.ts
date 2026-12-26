import { Schema as S } from "effect";
import { expect, test } from "vitest";
import { OperationId } from "../core/vocabulary.ts";
import {
  decideRecovery,
  type RecoveryDecision,
  type RecoveryFact,
  type SavedBinding,
} from "./recovery.ts";
import type { WorkDecision } from "./work.ts";

/** Decode the name of an operation. */
function operation(name: string) {
  return S.decodeUnknownSync(OperationId)(name);
}

const unchecked: SavedBinding = {
  adapter: "opencode",
  operationId: operation("OP-1"),
  session: "session-1",
  checkout: "checkout-1",
  directory: "/work/run-1",
};

const savedCandidate = "checkpoint-1";

const saved: SavedBinding = {
  ...unchecked,
  candidate: savedCandidate,
};

const ended: WorkDecision = {
  decision: "advance",
  result: "completed",
  check: "passed",
};

/** State what one source reported with one event. */
function fact(
  source: RecoveryFact["source"],
  event: RecoveryFact["event"],
  claims: Partial<SavedBinding> = {},
): RecoveryFact {
  return {
    ...claims,
    source,
    event,
  };
}

/** Report on a clean reconnect of OpenCode. */
function hostFact(claims: Partial<SavedBinding>) {
  return fact("opencode", "reconnect", claims);
}

/** State what Tessera itself found on the same reconnect. */
function tesseraFact(claims: Partial<SavedBinding>) {
  return fact("tessera", "reconnect", claims);
}

const hostProof = hostFact({
  operationId: saved.operationId,
  session: saved.session,
  directory: saved.directory,
});

const checkoutProof = tesseraFact({
  checkout: saved.checkout,
});

const exact: readonly RecoveryFact[] = [hostProof, checkoutProof];

/** Write out an expected reattachment, which carries no reason. */
function reattached(candidate: RecoveryDecision["candidate"], release: boolean): RecoveryDecision {
  return {
    attach: "reattach",
    candidate,
    release,
  };
}

/** Write out an expected refusal of an inspection that says nothing about a candidate. */
function refused(reason: NonNullable<RecoveryDecision["reason"]>): RecoveryDecision {
  return {
    attach: "refuse",
    reason,
    candidate: "unproven",
    release: false,
  };
}

/** Fail unless the inspection of an ended attempt leads to exactly the expected decision. */
function expectDecision(
  facts: readonly RecoveryFact[],
  expected: RecoveryDecision,
  work: WorkDecision = ended,
  binding: SavedBinding = saved,
) {
  expect(decideRecovery(binding, facts, work)).toStrictEqual(expected);
}

// Match: the four facts prove the binding only together.
test.each([
  {
    missing: "the operation",
    facts: [
      hostFact({
        session: saved.session,
        directory: saved.directory,
      }),
      checkoutProof,
    ],
  },
  {
    missing: "the session",
    facts: [
      hostFact({
        operationId: saved.operationId,
        directory: saved.directory,
      }),
      checkoutProof,
    ],
  },
  {
    missing: "the checkout",
    facts: [hostProof],
  },
  {
    missing: "the directory",
    facts: [
      hostFact({
        operationId: saved.operationId,
        session: saved.session,
      }),
      checkoutProof,
    ],
  },
  {
    missing: "every fact",
    facts: [],
  },
])(
  "refuses an inspection without $missing",
  /** Refuse the incomplete proof and reattach on the complete one. */
  function requiresPositiveProof({ facts }) {
    expectDecision(facts, refused("unproven"));

    expectDecision(exact, reattached("unproven", true));
  },
);

/** One field of the binding, reported once with another value and once with the saved one. */
type Mismatch = {
  /** Name the field for the title of a test. */
  readonly field: string;

  /** The report that contradicts the saved binding. */
  readonly foreign: RecoveryFact;

  /** The same report with the saved value. */
  readonly own: RecoveryFact;

  /** The reason that the contradiction gives. */
  readonly reason: NonNullable<RecoveryDecision["reason"]>;
};

const otherAdapter: Mismatch = {
  field: "adapter",
  foreign: tesseraFact({
    adapter: "orca",
  }),
  own: tesseraFact({
    adapter: saved.adapter,
  }),
  reason: "other-adapter",
};

const otherOperation: Mismatch = {
  field: "operation",
  foreign: hostFact({
    operationId: operation("OP-2"),
  }),
  own: hostFact({
    operationId: saved.operationId,
  }),
  reason: "other-operation",
};

const otherSession: Mismatch = {
  field: "session",
  foreign: hostFact({
    session: "session-2",
  }),
  own: hostFact({
    session: saved.session,
  }),
  reason: "other-session",
};

const otherCheckout: Mismatch = {
  field: "checkout",
  foreign: tesseraFact({
    checkout: "checkout-2",
  }),
  own: checkoutProof,
  reason: "other-checkout",
};

const otherDirectory: Mismatch = {
  field: "directory",
  foreign: hostFact({
    directory: "/work/run-2",
  }),
  own: hostFact({
    directory: saved.directory,
  }),
  reason: "moved",
};

// Mismatch: one contradiction outweighs matches and gaps.
test.each([otherAdapter, otherOperation, otherSession, otherCheckout, otherDirectory])(
  "refuses another $field",
  /** Let one foreign report win over repeated matches and over missing facts. */
  function refusesForeignValue({ foreign, own, reason }) {
    expectDecision([...exact, foreign], refused(reason));

    expectDecision([foreign, ...exact, ...exact], refused(reason));

    expectDecision([foreign], refused(reason));

    expectDecision([...exact, own], reattached("unproven", true));
  },
);

test.each([
  {
    first: otherAdapter,
    second: otherOperation,
  },
  {
    first: otherOperation,
    second: otherSession,
  },
  {
    first: otherSession,
    second: otherCheckout,
  },
  {
    first: otherCheckout,
    second: otherDirectory,
  },
])(
  "names another $first.field before another $second.field",
  /** Give the reason that stands first in the list, whichever report arrives first. */
  function ranksReasons({ first, second }) {
    expectDecision([...exact, first.foreign, second.foreign], refused(first.reason));

    expectDecision([second.foreign, first.foreign, ...exact], refused(first.reason));

    expectDecision([...exact, first.own, second.own], reattached("unproven", true));
  },
);

/** A host whose translator reports facts. */
type Host = Exclude<
  RecoveryFact["source"],
  /** Tessera is no host. */
  "tessera"
>;

const hosts: readonly Host[] = ["opencode", "orca"];

/** List every order of the facts of one inspection. */
function ordersOf(facts: readonly RecoveryFact[]): RecoveryFact[][] {
  if (facts.length === 0) {
    return [[]];
  }

  /** Put one fact first and arrange the others behind it. */
  function startingWith(first: RecoveryFact, position: number) {
    /** Place the chosen fact before one order of the others. */
    function behindFirst(others: RecoveryFact[]) {
      return [first, ...others];
    }

    return ordersOf(facts.toSpliced(position, 1)).map(behindFirst);
  }

  return facts.flatMap(startingWith);
}

// Order: each fact of the three events is needed, so no order or host may drop one.
test.each([
  {
    situation: "a proof that is spread over the events",
    inspect:
      /** Let each event prove a part of the binding. */
      function spreadProof(host: Host) {
        return [
          fact(host, "reconnect", {
            session: saved.session,
            directory: saved.directory,
          }),
          fact("tessera", "replacement", {
            checkout: saved.checkout,
          }),
          fact(host, "exit-uncertain", {
            operationId: saved.operationId,
          }),
        ];
      },
    decision: reattached("unproven", false),
  },
  {
    situation: "three mismatches",
    inspect:
      /** Let each event contradict another field. */
      function contradictions(host: Host) {
        return [
          fact(host, "reconnect", {
            operationId: saved.operationId,
            session: saved.session,
            directory: "/work/run-2",
          }),
          fact("tessera", "replacement", {
            checkout: "checkout-2",
          }),
          fact(host, "exit-uncertain", {
            session: "session-2",
          }),
        ];
      },
    decision: refused("other-session"),
  },
  {
    situation: "the same events without the mismatches",
    inspect:
      /** Report the saved values where the refused inspection had others. */
      function corrected(host: Host) {
        return [
          fact(host, "reconnect", {
            operationId: saved.operationId,
            session: saved.session,
            directory: saved.directory,
          }),
          fact("tessera", "replacement", {
            checkout: saved.checkout,
          }),
          fact(host, "exit-uncertain", {
            session: saved.session,
          }),
        ];
      },
    decision: reattached("unproven", false),
  },
  {
    situation: "a matching and a changed candidate",
    inspect:
      /** Let two events disagree about the candidate. */
      function disagreement(host: Host) {
        return [
          fact(host, "reconnect", {
            operationId: saved.operationId,
            session: saved.session,
            directory: saved.directory,
          }),
          fact("tessera", "replacement", {
            checkout: saved.checkout,
            candidate: "checkpoint-2",
          }),
          fact("tessera", "exit-uncertain", {
            candidate: savedCandidate,
          }),
        ];
      },
    decision: reattached("changed", false),
  },
])(
  "decides equally in every order and for both hosts on $situation",
  /** Replay the three events of each host in all orders. */
  function ignoresOrderAndHost({ inspect, decision }) {
    for (const host of hosts) {
      const orders = ordersOf(inspect(host));

      expect(orders).toHaveLength(6);

      for (const order of orders) {
        expectDecision(order, decision);
      }
    }
  },
);

const sameCandidate = tesseraFact({
  candidate: savedCandidate,
});

const changedCandidate = tesseraFact({
  candidate: "checkpoint-2",
});

const replacedWithSame = fact("tessera", "replacement", {
  candidate: savedCandidate,
});

const replacedWithOther = fact("tessera", "replacement", {
  candidate: "checkpoint-2",
});

/** One inspection of an attached binding and what it says about the candidate. */
type CandidateCase = {
  /** Describe the reports for the title of a test. */
  readonly situation: string;

  /** The binding that is inspected. */
  readonly binding: SavedBinding;

  /** The facts beside the proof of the binding. */
  readonly reports: readonly RecoveryFact[];

  /** The expected state of the candidate. */
  readonly candidate: RecoveryDecision["candidate"];
};

// Candidate: it is judged apart from the attachment, which stays with the own work.
test.each<CandidateCase>([
  {
    situation: "the saved ID",
    binding: saved,
    reports: [sameCandidate],
    candidate: "valid",
  },
  {
    situation: "another ID",
    binding: saved,
    reports: [changedCandidate],
    candidate: "changed",
  },
  {
    situation: "another ID beside the saved one",
    binding: saved,
    reports: [sameCandidate, changedCandidate],
    candidate: "changed",
  },
  {
    situation: "no fact about it",
    binding: saved,
    reports: [],
    candidate: "unproven",
  },
  {
    situation: "a binding that saved none",
    binding: unchecked,
    reports: [sameCandidate],
    candidate: "unproven",
  },
  {
    situation: "the saved ID from a replacement alone",
    binding: saved,
    reports: [replacedWithSame],
    candidate: "unproven",
  },
  {
    situation: "the saved ID from a replacement and a reconnect",
    binding: saved,
    reports: [replacedWithSame, sameCandidate],
    candidate: "valid",
  },
  {
    situation: "another ID from a replacement",
    binding: saved,
    reports: [replacedWithOther],
    candidate: "changed",
  },
])(
  "reports the candidate as $candidate with $situation",
  /** Reattach the own work and judge only its candidate. */
  function judgesCandidate({ binding, reports, candidate }) {
    expectDecision([...exact, ...reports], reattached(candidate, true), ended, binding);
  },
);

// Release: an ended attempt gives its checkout back, an open or uncertain one keeps it.
test.each<{
  /** Describe the work for the title of a test. */
  readonly state: string;

  /** What the stage attempt may do. */
  readonly work: WorkDecision;

  /** The lease may be released. */
  readonly release: boolean;
}>([
  {
    state: "a completed attempt",
    work: ended,
    release: true,
  },
  {
    state: "a failed attempt",
    work: {
      decision: "advance",
      result: "failed",
      check: "failed",
    },
    release: true,
  },
  {
    state: "a cancelled attempt",
    work: {
      decision: "advance",
      result: "cancelled",
      check: "none",
    },
    release: true,
  },
  {
    state: "a waiting attempt",
    work: {
      decision: "wait",
      keys: ["turn"],
    },
    release: false,
  },
  {
    state: "a blocked attempt",
    work: {
      decision: "block",
      key: "turn",
      reason: "exit-unproven",
      next: "confirm-exit",
    },
    release: false,
  },
])(
  "sets release to $release for $state",
  /** Reattach in each case and let the work decide about the lease. */
  function followsWork({ work, release }) {
    expectDecision(exact, reattached("unproven", release), work);
  },
);

/** Report the same facts as if each had arrived with a clean reconnect. */
function asReconnect(facts: readonly RecoveryFact[]) {
  /** Keep the source and the claims of one fact. */
  function reconnected(reported: RecoveryFact): RecoveryFact {
    return {
      ...reported,
      event: "reconnect",
    };
  }

  return facts.map(reconnected);
}

/** One inspection that reports an uncertain exit. */
type UncertainCase = {
  /** Describe the report for the title of a test. */
  readonly situation: string;

  /** The facts of the inspection. */
  readonly facts: readonly RecoveryFact[];

  /** The expected state of the candidate. */
  readonly candidate: RecoveryDecision["candidate"];
};

test.each<UncertainCase>([
  {
    situation: "a host adds it to a complete proof",
    facts: [...exact, fact("orca", "exit-uncertain")],
    candidate: "unproven",
  },
  {
    situation: "Tessera reports it before a complete proof",
    facts: [fact("tessera", "exit-uncertain"), ...exact],
    candidate: "unproven",
  },
  {
    situation: "it repeats the whole proof",
    facts: [
      ...exact,
      fact("opencode", "exit-uncertain", {
        operationId: saved.operationId,
        session: saved.session,
        directory: saved.directory,
      }),
    ],
    candidate: "unproven",
  },
  {
    situation: "the candidate is valid",
    facts: [...exact, sameCandidate, fact("opencode", "exit-uncertain")],
    candidate: "valid",
  },
])(
  "keeps the lease after an uncertain exit when $situation",
  /** Hold the lease and release it once the same facts carry no uncertain exit. */
  function keepsLease({ facts, candidate }) {
    expectDecision(facts, reattached(candidate, false));

    expectDecision(asReconnect(facts), reattached(candidate, true));
  },
);

// Identity: a session ID counts only together with the adapter that saved it.
test(
  "refuses an equal session ID of another adapter",
  /** Keep every other value and change only the adapter. */
  function keepsAdapter() {
    const orcaProof = fact("orca", "reconnect", {
      operationId: saved.operationId,
      session: saved.session,
      directory: saved.directory,
    });

    const orcaAdapter = tesseraFact({
      adapter: "orca",
      checkout: saved.checkout,
    });

    const savedAdapter = tesseraFact({
      adapter: saved.adapter,
      checkout: saved.checkout,
    });

    expectDecision([orcaProof, orcaAdapter], refused("other-adapter"));

    expectDecision([hostProof, savedAdapter], reattached("unproven", true));
  },
);

/** Tell whether a fact names an adapter. */
function namesAdapter({ adapter }: RecoveryFact) {
  return adapter !== undefined;
}

test(
  "reattaches on facts that name no adapter",
  /** A changed default is no fact, so the saved adapter stays without being reported. */
  function ignoresDefaults() {
    expect(exact.some(namesAdapter)).toBe(false);

    expectDecision(exact, reattached("unproven", true));
  },
);

/** A defective inspection and the reason for its refusal. */
type RefusalCase = {
  /** Describe the defect for the title of a test. */
  readonly defect: string;

  /** The facts of the refused inspection. */
  readonly inspection: readonly RecoveryFact[];

  /** The expected reason. */
  readonly reason: NonNullable<RecoveryDecision["reason"]>;
};

// Two inspections: a refusal leaves nothing behind.
test.each<RefusalCase>([
  {
    defect: "another session",
    inspection: [...exact, otherSession.foreign],
    reason: "other-session",
  },
  {
    defect: "a moved directory",
    inspection: [...exact, otherDirectory.foreign],
    reason: "moved",
  },
  {
    defect: "a missing checkout",
    inspection: [hostProof],
    reason: "unproven",
  },
])(
  "reattaches after a refusal for $defect",
  /** Inspect the same binding twice, before and after it is restored. */
  function forgetsRefusal({ inspection, reason }) {
    const binding = {
      ...saved,
    };

    expectDecision(inspection, refused(reason), ended, binding);

    expectDecision(exact, reattached("unproven", true), ended, binding);

    expect(binding).toStrictEqual(saved);
  },
);
