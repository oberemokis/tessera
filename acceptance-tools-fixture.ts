/** The tools that store the artifacts of the host program in a test, and the judge of their output. */
import { Effect, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import type { Accounts } from "./acceptance.ts";
import { type Audience, operatorEvidence, storeText } from "./acceptance-evidence.ts";
import type { Evaluation } from "./core/harness.ts";
import { type Bound, builtin } from "./orchestration/tools.ts";
import { agentContract, createRegistry, type Registration } from "./runtime/adapters.ts";

/** Carry the exact bytes of one artifact. The harness limits the whole input to 4,096 characters. */
const StoredText = S.Struct({
  /** Supply the text to store. */
  content: S.NonEmptyString,
});

/** Name the stored bytes. */
const StoredReference = S.Struct({
  /** Receive the owner of the bytes. */
  ownerId: S.String,

  /** Receive their SHA-256 hex digest. */
  digest: S.String,
});

/** List the steps of the host program that store an artifact through a tool. */
const storingSteps = ["requirements", "development", "testing", "review", "study"] as const;

/** Name one of these steps. */
type StoringStep = (typeof storingSteps)[number];

/** Let the reviewer own the review. Operator and approver can read it. */
function reviewerEvidence({ projectId, operatorId, approverId, reviewerId }: Accounts): Audience {
  /** Leave out the owner, so that a reviewer who also approves is named only once. */
  function isOtherAccount(accountId: string) {
    return accountId !== reviewerId;
  }

  return {
    projectId,
    ownerId: reviewerId,
    readerIds: [operatorId, approverId].filter(isOtherAccount),
  };
}

/** Leave everything but the review to the operator. */
function audienceOf(step: StoringStep, accounts: Accounts) {
  return step === "review" ? reviewerEvidence(accounts) : operatorEvidence(accounts);
}

/** Build the tool `acceptance-<step>`. Equal bytes keep their reference, so a call can be repeated. */
function storingTool(step: StoringStep, audience: Audience, sql: SqlClient.SqlClient) {
  return builtin(
    {
      id: `acceptance-${step}`,
      version: "1",
      description: `Store the artifact of the step ${step}.`,
      capability: "artifact.store",
      timeoutMs: 10000,
      cache: "pure",
      input: StoredText,
      output: StoredReference,
    },
    /** Store the exact text for the audience of the step. */
    function storeContent({ content }) {
      return storeText(audience, content).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    },
  );
}

/** Register a tool under a contract with its own name. */
function registerTool(tool: Bound): Registration<Bound> {
  return {
    adapter: "controlled",
    contract: {
      id: tool.id,
      version: agentContract.version,
    },
    support: {
      capabilities: [],
      unverified: [],
      preparation: "isolated",
    },

    /** Stay equal across reconnects, so that a saved binding finds its tool again. */
    identity: () => [tool.id, tool.version],

    implementation: tool,
  };
}

/**
 * Register the storing tool of every step.
 * @param accounts Accounts that own and read the artifacts. The reviewer can also be the approver.
 * @param sql Connection through which the tools store.
 * @returns The registry for the operations of a harness. It throws if two tools collide.
 */
export function storingRegistry(accounts: Accounts, sql: SqlClient.SqlClient) {
  /** Register the tool of one step for its audience. */
  function registerStep(step: StoringStep) {
    return registerTool(storingTool(step, audienceOf(step, accounts), sql));
  }

  return Result.getOrThrow(createRegistry(storingSteps.map(registerStep)));
}

const decodeStored = S.decodeUnknownResult(S.fromJsonString(StoredReference));

/** Pass a check with the digest of the stored bytes. */
function passedAs({ digest }: typeof StoredReference.Type) {
  return {
    status: "passed",
    reference: digest,
  };
}

/** Fail a check whose tool returned no digest. */
function notStored() {
  return {
    status: "failed",
    reference: "not-stored",
  };
}

/**
 * Judge a check by the output of its storing tool.
 * @param evaluation Evaluation whose observation is the output of the tool as JSON text.
 * @returns A passed check with the digest that the tool returned, or a failed one without a digest.
 */
export function judgeStored({ observation }: Evaluation) {
  const stored = decodeStored(observation);

  return stored._tag === "Success" ? passedAs(stored.success) : notStored();
}
