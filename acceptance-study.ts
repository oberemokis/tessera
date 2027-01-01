import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Effect, Schema as S } from "effect";
import {
  type Accounts,
  type Installation,
  stoppedAt,
  type Studied,
  type StudyRequest,
} from "./acceptance-contract.ts";
import {
  operatorEvidence,
  requireReadable,
  sortedJson,
  storeBytes,
  storeText,
} from "./acceptance-evidence.ts";
import {
  type ExecutionStart,
  fitsStorage,
  type LeafWork,
  MAX_TEXT_LENGTH,
  onlyLeaf,
  requireOutput,
  runLeaf,
  storingWork,
} from "./acceptance-execution.ts";
import { differsFrom, type ProjectState, readCleanProject } from "./acceptance-project.ts";
import { agentGrants } from "./core/harness.ts";
import { StageId } from "./core/vocabulary.ts";
import { sha256 } from "./digest.ts";
import { readRegularFile } from "./runtime/regular-file.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import { ResearchFindings, ResearchProtocol, researchRoute } from "./workflows/research.ts";

/** Stop the agent after ten minutes. */
const AGENT_TIMEOUT_MS = 600000;

/** Limit the findings, because the input of the storing tool holds 4,096 characters with escapes. */
const MAX_FINDINGS_LENGTH = 2500;

/**
 * Tell the agent how to answer. The harness keeps only a reference to the work of an agent, so the
 * findings have to arrive in a file.
 */
const instructions = `Answer the question of the objective from its sources alone.

The brief of the objective is a JSON object. "question" holds the question. Each entry of "sources" names one document by "ownerId" and "digest", and its "path" is the absolute path of a copy. "findings" is the absolute path of the file that you write.

1. Read every source completely.
2. Write one JSON object to the path in "findings", and nothing else into that file.
3. Do not create, change or delete any other file.

The object has exactly these properties:
- "schemaVersion": the number 1.
- "approaches": one or more texts. Each describes a way to answer the question.
- "findings": one or more objects with a "claim", which is a text, and "citations", which are one or more objects. Each citation has a "source", which is an object with exactly "ownerId" and "digest", and a "locator", which is a text that names the cited passage.
- "uncertainties": a list of texts. It can be empty.
- "hypotheses": one or more texts. Each states something that a test can refute.

Cite every source at least once, and copy its "ownerId" and "digest" exactly. No text is empty or has white space at its start or end. Without spaces between its parts, the whole object has at most ${MAX_FINDINGS_LENGTH} characters.`;

/** Keep one document as it was read, with the copy that the agent reads. */
type PinnedSource = {
  /** Name the bytes as the store does. */
  readonly reference: Reference;

  /** Supply the bytes. */
  readonly bytes: Uint8Array;

  /** Supply the absolute path of the copy. */
  readonly path: string;
};

/** Describe the study as the research route expects it. */
type Protocol = typeof ResearchProtocol.Type;

/** Receive one answer of the research route. */
type Answer = ReturnType<typeof researchRoute>;

/** Receive the request that the checked output has to answer. */
type ReadyAnswer = Extract<
  Answer,
  {
    /** Select the study that waits for findings. */
    readonly status: "ready";
  }
>;

/** Receive the accepted study. */
type AcceptedAnswer = Extract<
  Answer,
  {
    /** Select the study whose findings cite every source. */
    readonly status: "accepted";
  }
>;

const strict = {
  onExcessProperty: "error",
} as const;

const decodeStage = S.decodeUnknownSync(StageId);

const decodeProtocol = S.decodeUnknownEffect(ResearchProtocol, strict);

const decodeFindings = S.decodeUnknownEffect(S.fromJsonString(ResearchFindings), strict);

/** Report findings that are missing, malformed or refused by the research route. */
function notAccepted(cause?: unknown) {
  return stoppedAt("study", "NotAccepted", cause);
}

/** Require an empty directory, because a file of an earlier study could be taken for a new one. */
const requireEmpty = Effect.fn(function* ({ directory }: StudyRequest) {
  /** List what the directory holds. */
  function listEntries() {
    return readdir(directory);
  }

  const entries = yield* Effect.tryPromise(listEntries);

  if (entries.length > 0) {
    return yield* stoppedAt("study", "Misconfigured");
  }
});

/** Read one document. This one read serves the store and the copy, so they cannot differ. */
const readSource = Effect.fn(function* (
  { accounts, study }: Installation,
  document: string,
  index: number,
) {
  /** Read all bytes. */
  function readBytes() {
    return readFile(document);
  }

  const bytes = yield* Effect.tryPromise(readBytes);

  const reference = {
    ownerId: accounts.operatorId,
    digest: sha256(bytes),
  };

  return {
    reference,
    bytes,
    path: join(study.directory, `source-${index + 1}${extname(document)}`),
  } satisfies PinnedSource;
});

/** Name the bytes of one source alone, because all sources have the same owner. */
function digestOf({ reference }: PinnedSource) {
  return reference.digest;
}

/** Recognize two sources with equal bytes, which would have the same reference. */
function hasEqualSources(pinned: readonly PinnedSource[]) {
  return new Set(pinned.map(digestOf)).size < pinned.length;
}

/** Read all documents, and stop if the findings could not tell two of them apart. */
const readSources = Effect.fn(function* (installation: Installation) {
  /** Read the next document. */
  function readNext(document: string, index: number) {
    return readSource(installation, document, index);
  }

  const pinned = yield* Effect.forEach(installation.study.sources, readNext);

  if (hasEqualSources(pinned)) {
    return yield* stoppedAt("study", "Misconfigured");
  }

  return pinned;
});

/** Store one document and copy it for the agent. */
const storeSource = Effect.fn(function* (accounts: Accounts, { bytes, path }: PinnedSource) {
  /** Create the copy. Another program can write its own file there, and that file must survive. */
  function createCopy() {
    return writeFile(path, bytes, {
      flag: "wx",
    });
  }

  yield* storeBytes(operatorEvidence(accounts), bytes);

  yield* Effect.tryPromise(createCopy);
});

/** Name the stored bytes of one source. */
function storedSource({ reference }: PinnedSource) {
  return reference;
}

/** Name the stored bytes of all sources, as the findings have to cite them. */
function storedSources(pinned: readonly PinnedSource[]) {
  return pinned.map(storedSource);
}

/** Describe one source for the agent. */
function copiedSource({ reference, path }: PinnedSource) {
  return {
    ...reference,
    path,
  };
}

/** Describe all sources for the agent, each with the path of its copy. */
function copiedSources(pinned: readonly PinnedSource[]) {
  return pinned.map(copiedSource);
}

/** Describe the study in a run of its own, at the present commit of the project. */
function describeStudy(
  { accounts, study }: Installation,
  { content }: ProjectState,
  pinned: readonly PinnedSource[],
) {
  return decodeProtocol({
    schemaVersion: 1,
    protocolVersion: 1,
    projectId: accounts.projectId,
    runId: `RUN-${randomUUID()}`,
    revision: content.head,
    question: study.question,
    sources: storedSources(pinned),
  });
}

/** Read every source again, because access can end at any time, then ask the research route. */
const consultRoute = Effect.fn(function* (
  accounts: Accounts,
  protocol: Protocol,
  result:
    /** Supply the checked output with its findings. */
    | AcceptedAnswer["artifact"]["result"]
    /** Ask for the request. */
    | null,
) {
  /** Ask the route, which throws if a citation is missing or names an undeclared source. */
  function askRoute() {
    return researchRoute({
      protocol,
      verified: protocol.sources,
      result,
    });
  }

  yield* requireReadable(accounts, protocol.sources);

  return yield* Effect.try({
    try: askRoute,
    catch: notAccepted,
  });
});

/** Obtain the request, which names producer and revision of the checked output. */
const requestFindings = Effect.fn(function* (accounts: Accounts, protocol: Protocol) {
  const answer = yield* consultRoute(accounts, protocol, null);

  if (answer.status !== "ready") {
    return yield* notAccepted();
  }

  return answer;
});

/** Write the brief of the agent, and stop if the harness would refuse it as too long. */
const writeBrief = Effect.fn(function* (
  { question }: StudyRequest,
  pinned: readonly PinnedSource[],
  findings: string,
) {
  const brief = JSON.stringify({
    question,
    sources: copiedSources(pinned),
    findings,
  });

  if (brief.length > MAX_TEXT_LENGTH) {
    return yield* stoppedAt("study", "Misconfigured");
  }

  return brief;
});

/** Describe the harness whose only agent answers the question. */
function researchWork({ revision }: Protocol, brief: string): LeafWork {
  return {
    revision,
    brief,
    timeoutMs: AGENT_TIMEOUT_MS,
    leaf: {
      ...onlyLeaf,
      _tag: "agent",
      id: decodeStage(`STAGE-${randomUUID()}`),
      grants: agentGrants,
      instructions,
    },
  };
}

/** Count a project that cannot be read as unchanged, so that the first failure is reported. */
function asUnchanged() {
  return false;
}

/**
 * Run the agent, then require that it finished and left the project as it was before. A changed
 * project is the more important news, so it wins over every other end and over every failure.
 */
const runAgent = Effect.fn(function* (
  installation: Installation,
  start: ExecutionStart,
  work: LeafWork,
  before: ProjectState,
) {
  /** Compare the project as the agent left it. */
  function compareProject() {
    return differsFrom(installation.project, before);
  }

  /** Compare the project after a failure, which must stay visible. */
  function compareAfterFailure() {
    return compareProject().catch(asUnchanged);
  }

  /** Replace a failure only if the project changed. */
  const reportChange = Effect.fn(function* (failure: unknown) {
    const explainsFailure = yield* Effect.promise(compareAfterFailure);

    if (explainsFailure) {
      return yield* stoppedAt("study", "WorkChanged", failure);
    }
  });

  // An interruption is no failure, so it ends the study without a comparison.
  const result = yield* runLeaf(installation, start, work).pipe(Effect.tapError(reportChange));

  const hasChanged = yield* Effect.tryPromise(compareProject);

  if (hasChanged) {
    // The stop hides how the harness ended, and the host must know whether it is still open.
    return yield* stoppedAt("study", "WorkChanged", result);
  }

  yield* requireOutput(result, "study", "RunEnded");
});

/** Recognize findings within the limit of the instructions and of the storing tool. */
function isShortEnough(findings: typeof ResearchFindings.Type) {
  return sortedJson(findings).length <= MAX_FINDINGS_LENGTH && fitsStorage(findings);
}

/**
 * Read the file of the agent. A missing, linked, special or too long file counts like a malformed
 * one.
 */
const readFindings = Effect.fn(function* (path: string) {
  /** Read the whole file, which throws for a link, a special file or a too long one. */
  function readWhole() {
    // A link can lead to any file that the host may read, and the study would publish its text.
    if (lstatSync(path).isSymbolicLink()) {
      throw Error("A link stands in place of the findings");
    }

    return readRegularFile(path).toString("utf8");
  }

  const text = yield* Effect.try({
    try: readWhole,
    catch: notAccepted,
  });

  const findings = yield* Effect.mapError(decodeFindings(text), notAccepted);

  if (!isShortEnough(findings)) {
    return yield* notAccepted();
  }

  return findings;
});

/** Store the findings in a second execution, whose output the research route can check. */
const storeFindings = Effect.fn(function* (
  installation: Installation,
  start: ExecutionStart,
  request: ReadyAnswer,
  artifact: typeof ResearchFindings.Type,
) {
  const result = yield* runLeaf(installation, start, storingWork("study", request, artifact));

  return {
    output: yield* requireOutput(result, "study", "NotAccepted"),
    artifact,
  };
});

/** Let the research route judge the findings, and store the artifact that it accepts. */
const acceptFindings = Effect.fn(function* (
  accounts: Accounts,
  protocol: Protocol,
  result: AcceptedAnswer["artifact"]["result"],
) {
  const answer = yield* consultRoute(accounts, protocol, result);

  if (answer.status !== "accepted") {
    return yield* notAccepted();
  }

  const { artifact } = answer;

  const reference = yield* storeText(operatorEvidence(accounts), sortedJson(artifact));

  if (reference.digest !== answer.reference) {
    return yield* notAccepted();
  }

  return {
    artifact,
    reference,
  } satisfies Studied;
});

/**
 * Answer one research question in a run of its own, without a lease, a branch or an approval. It can
 * stop at `study` for these reasons:
 *
 * - `Misconfigured`: the directory is not empty, two sources have equal bytes, or the brief of the
 *   agent is too long. Nothing is stored before these checks.
 * - `WorkChanged`: the project has uncommitted changes, which is checked first, or it changed
 *   while the agent worked, whatever the end of the agent. Then `cause` tells this end: the failure
 *   of the harness, or an object whose `_tag` is `Succeeded`, `Ended` or `StillActive`.
 * - `RunEnded`: the agent ended without a checked output.
 * - `StillActive`: a harness of the study is still open.
 * - `NotAccepted`: the findings are missing, a link, malformed, too long or refused, or were not
 *   stored.
 *
 * The project counts as changed if its commit, a ref, its status or its Git settings differ: the
 * configuration, the attributes and exclusions in its Git directory, and the hooks there. The
 * comparison does not see files that Git ignores by the rules of the project.
 * @param installation Trusted hosts, project and question.
 * @returns The accepted findings with the reference of the stored artifact.
 */
export const acceptStudy = Effect.fn(function* (installation: Installation) {
  const { accounts, project, study } = installation;

  const before = yield* readCleanProject(project);

  yield* requireEmpty(study);

  const pinned = yield* readSources(installation);

  // Nothing can prepare a file under a name that did not exist before this study.
  const path = join(study.directory, `findings-${randomUUID()}.json`);

  const brief = yield* writeBrief(study, pinned, path);

  for (const source of pinned) {
    yield* storeSource(accounts, source);
  }

  const protocol = yield* describeStudy(installation, before, pinned);

  const request = yield* requestFindings(accounts, protocol);

  const start: ExecutionStart = {
    run: protocol,
    taskId: `TASK-${randomUUID()}`,
    evidence: protocol.sources,
  };

  yield* runAgent(installation, start, researchWork(protocol, brief), before);

  const findings = yield* readFindings(path);

  const result = yield* storeFindings(installation, start, request, findings);

  return yield* acceptFindings(accounts, protocol, result);
});

/** Name every failure of the study. Errors of the product keep their own types. */
export type StudyFailure = Effect.Error<ReturnType<typeof acceptStudy>>;
