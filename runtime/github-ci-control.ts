import { Effect, Option, Result, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  CiAction,
  CiConclusion,
  CiLimits,
  CiPhase,
  CiReason,
  CiRun,
} from "../policies/ci-control.ts";
import type { CiProvider, CiWorkflow, LaunchTerms } from "./ci-control.ts";
import {
  HostId,
  readReport,
  repositoryFailure,
  type RepositoryApi,
  type RepositoryFailure,
  type WriteRequest,
} from "./repository-host.ts";
import { orAbsent, requireDecoded } from "./review-request.ts";

/** Receive a repository, of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Decode a workflow. Its name is left out, because two workflows can share one. */
const decodeWorkflow = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the identifier of the workflow. */
    id: HostId,

    /** Receive the path of the definition. */
    path: S.String,

    /** Receive the state. GitHub has several words for a workflow that it does not start. */
    state: S.String,
  }),
);

/** Decode a branch with its present commit. */
const decodeBranch = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the full name, which tells a branch from a tag. */
    ref: S.String,

    /** Receive the object that the name points at. */
    object: S.Struct({
      /** Receive the type. A branch always points at a commit. */
      type: S.Literal("commit"),

      /** Receive the complete commit ID. */
      sha: Revision,
    }),
  }),
);

/** Receive one file with its bytes. A directory and a link have another type. */
const GithubFile = S.Struct({
  /** Receive the type of the entry. */
  type: S.Literal("file"),

  /** Receive the encoding. GitHub names another one if it leaves out the bytes of a large file. */
  encoding: S.Literal("base64"),

  /** Receive the path within the repository. */
  path: S.String,

  /** Receive the number of bytes before the encoding. */
  size: S.Int,

  /** Receive the encoded bytes, which GitHub breaks into lines. */
  content: S.String,
});

/** Receive one decoded file. */
type GithubFile = typeof GithubFile.Type;

const decodeFile = S.decodeUnknownEffect(GithubFile);

/** Decode the answer to a start. Without an ID it proves no run. */
const decodeStarted = S.decodeUnknownOption(
  S.Struct({
    /** Receive the identifier of the new run. */
    workflow_run_id: HostId,
  }),
);

/** Receive one attempt of a run. Its title is left out, because it never identifies a run. */
const GithubRun = S.Struct({
  /** Receive the identifier of the run, which all its attempts share. */
  id: HostId,

  /** Receive the number of the attempt, which is positive like an identifier. */
  run_attempt: HostId,

  /** Receive the commit that the run uses. */
  head_sha: Revision,

  /** Receive the short name of the branch that the run started from. */
  head_branch: S.String,

  /** Receive the identifier of the workflow. */
  workflow_id: HostId,

  /** Receive the status. GitHub can add words that this provider does not know. */
  status: S.String,

  /** Receive the conclusion, or null before the end. */
  conclusion: S.NullOr(S.String),

  /** Receive the repository that contains the run. */
  repository: Identified,

  /**
   * Receive the repository that contains the commit. GitHub sends null for a deleted fork, which is
   * refused here. The repository of the run in its place would hide that the commit is foreign.
   */
  head_repository: Identified,
});

/** Receive one decoded attempt. */
type GithubRun = typeof GithubRun.Type;

const decodeRun = S.decodeUnknownEffect(GithubRun);

/** Name the only state in which GitHub starts a workflow. */
const activeState = "active";

/** Begin the full name of every branch. The name of a tag begins in another way. */
const branchPrefix = "refs/heads/";

/** Match the alphabet of Base64 with its padding. The decoder would skip any other character. */
const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Translate each status. GitHub documents none between an accepted cancellation and the end. */
const phases: ReadonlyMap<string, CiPhase> = new Map<string, CiPhase>([
  ["queued", "queued"],
  ["waiting", "queued"],
  ["pending", "queued"],
  ["requested", "queued"],
  ["in_progress", "running"],
  ["completed", "completed"],
]);

/** Translate each conclusion with a meaning of its own. Any other one is "other". */
const conclusions: ReadonlyMap<string, CiConclusion> = new Map<string, CiConclusion>([
  ["success", "success"],
  ["failure", "failure"],
]);

/** Name the conclusion of a canceled run. The shared form has a phase for it and no conclusion. */
const canceledConclusion = "cancelled";

/** Say what GitHub cannot limit. Its routes name a run, so they can reach a later attempt. */
const githubLimits: CiLimits = new Map<CiAction, CiReason>([
  ["ci.retry", "attemptUnbound"],
  ["ci.cancel", "attemptUnbound"],
]);

/** Address a repository. */
function repositorySegments(path: readonly string[]) {
  return ["repos", ...path];
}

/** Address a workflow. */
function workflowSegments(path: readonly string[], id: string) {
  return [...repositorySegments(path), "actions", "workflows", id];
}

/** Address a branch. Each part of its name is a segment, because a segment hides its slashes. */
function branchSegments(path: readonly string[], ref: string) {
  return [...repositorySegments(path), "git", "ref", "heads", ...ref.split("/")];
}

/** Address a file. Each part of its path is a segment. */
function fileSegments(path: readonly string[], file: string) {
  return [...repositorySegments(path), "contents", ...file.split("/")];
}

/** Address one attempt of a run. */
function attemptSegments(path: readonly string[], id: string, attempt: number) {
  return [...repositorySegments(path), "actions", "runs", id, "attempts", String(attempt)];
}

/** Name a branch in full, so that a tag with the same short name is never meant. */
function fullName(ref: string) {
  return branchPrefix + ref;
}

/** Detect a whole Base64 text. Its groups have four characters each. */
function isBase64(text: string) {
  return text.length % 4 === 0 && base64Pattern.test(text);
}

/** Decode a text that was checked before. */
function bytesOf(encoded: string): Uint8Array {
  return Buffer.from(encoded, "base64");
}

/** Read the encoded bytes of a file, or return nothing if they are damaged or not complete. */
function encodedBytes({ content, size }: GithubFile) {
  const encoded = content.replaceAll("\n", "");

  if (!isBase64(encoded)) {
    return undefined;
  }

  return bytesOf(encoded).byteLength === size ? encoded : undefined;
}

/** Detect the end through a cancellation, which GitHub shows as a conclusion. */
function isCanceled({ status, conclusion }: GithubRun) {
  return phases.get(status) === "completed" && conclusion === canceledConclusion;
}

/** Translate how far a run is. */
function phaseOf(run: GithubRun): CiPhase {
  return isCanceled(run) ? "canceled" : (phases.get(run.status) ?? "unknown");
}

/** Translate how a run ended. A canceled run and one without a conclusion have no result. */
function conclusionOf(run: GithubRun): CiRun["conclusion"] {
  if (isCanceled(run)) {
    return null;
  }

  return run.conclusion === null ? null : (conclusions.get(run.conclusion) ?? "other");
}

/** Translate an attempt into the shared form. */
function toRun(run: GithubRun): CiRun {
  return {
    id: String(run.id),
    attempt: run.run_attempt,
    revision: run.head_sha,
    ref: run.head_branch,
    workflowId: String(run.workflow_id),
    repositoryId: String(run.repository.id),
    sourceRepositoryId: String(run.head_repository.id),
    phase: phaseOf(run),
    conclusion: conclusionOf(run),
  };
}

/** Compare a shown run with the requested attempt. */
function isRequestedAttempt(run: CiRun, id: string, attempt: number) {
  return run.id === id && run.attempt === attempt;
}

/** Build the start of a workflow. GitHub names the new run only if the write asks for it. */
function launch(path: readonly string[], { workflowId, ref, inputs }: LaunchTerms): WriteRequest {
  return {
    method: "POST",
    segments: [...workflowSegments(path, workflowId), "dispatches"],
    body: {
      ref: fullName(ref),
      inputs,
      return_run_details: true,
    },
  };
}

/** Read the identifier of the started run, or return nothing for another form. */
function launched(body: unknown) {
  const started = decodeStarted(body);

  return Option.isSome(started) ? String(started.value.workflow_run_id) : undefined;
}

/**
 * Speak the wire format of GitHub Actions of one installation.
 * @param instance Configured installation, which every failure names.
 * @returns The wire format of its workflows and runs. It can build a start and no other write.
 */
export function githubCi(instance: RepositoryInstance): CiProvider {
  /** Refuse an answer without quoting it. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Refuse a path that is not an owner and a name. */
  function requireRepository(path: readonly string[]): Result.Result<void, RepositoryFailure> {
    // A further segment would address another resource of the API.
    return path.length === 2 ? Result.succeed(undefined) : Result.fail(invalidReport());
  }

  /** Read a workflow and refuse an answer that shows another one. */
  const workflow = Effect.fn(function* (api: RepositoryApi, path: readonly string[], id: string) {
    yield* Effect.fromResult(requireRepository(path));

    const found = yield* readReport(api, instance, workflowSegments(path, id), decodeWorkflow);

    const shown: CiWorkflow = {
      id: String(found.id),
      path: found.path,
      active: found.state === activeState,
    };

    if (shown.id !== id) {
      return yield* invalidReport();
    }

    return shown;
  });

  /** Read the present commit of a branch that exists. */
  const readTip = Effect.fn(function* (api: RepositoryApi, path: readonly string[], ref: string) {
    yield* Effect.fromResult(requireRepository(path));

    const found = yield* readReport(api, instance, branchSegments(path, ref), decodeBranch);

    // A host can answer with a name that only begins like the wanted one.
    if (found.ref !== fullName(ref)) {
      return yield* invalidReport();
    }

    return found.object.sha;
  });

  /** Read the present commit of a branch, or null if the branch is absent. */
  function tip(api: RepositoryApi, path: readonly string[], ref: string) {
    return orAbsent(readTip(api, path, ref));
  }

  /** Read the encoded bytes of a file that exists at a commit. */
  const readEncoded = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    file: string,
    revision: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    // Without the commit GitHub would answer from the default branch.
    const { body } = yield* api.get(fileSegments(path, file), {
      ref: revision,
    });

    const found = yield* decodeFile(body).pipe(Effect.mapError(invalidReport));

    if (found.path !== file) {
      return yield* invalidReport();
    }

    return yield* Effect.fromResult(requireDecoded(instance, encodedBytes(found)));
  });

  /** Read the exact bytes of a file at a commit, or null if the commit does not contain it. */
  const definition = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    file: string,
    revision: string,
  ) {
    // The absence is decided on the checked text, so the bytes are made only afterwards.
    const encoded = yield* orAbsent(readEncoded(api, path, file, revision));

    return encoded === null ? null : bytesOf(encoded);
  });

  /** Read one attempt and refuse an answer that shows another run or another attempt. */
  const run = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    id: string,
    attempt: number,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const segments = attemptSegments(path, id, attempt);

    const shown = toRun(yield* readReport(api, instance, segments, decodeRun));

    if (!isRequestedAttempt(shown, id, attempt)) {
      return yield* invalidReport();
    }

    return shown;
  });

  return {
    provider: "github",
    limits: githubLimits,
    workflow,
    tip,
    definition,
    launch,
    launched,
    run,
  };
}
