import { posix } from "node:path";
import { Effect, Option, Schema as S } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { sha256 } from "../digest.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  CiAction,
  CiConclusion,
  CiDecision,
  CiLimits,
  CiPhase,
  CiReason,
  CiRun,
} from "../policies/ci-control.ts";
import type { CiProvider, CiWorkflow, LaunchTerms } from "./ci-control.ts";
import { githubCi } from "./github-ci-control.ts";
import {
  HostId,
  readReport,
  repositoryFailure,
  type RepositoryApi,
  type RepositoryHost,
  type WriteRequest,
} from "./repository-host.ts";
import {
  firstSite,
  routes,
  success,
  type Answer,
  type LoopbackServer,
  type ReceivedRequest,
  type repositoryServers,
} from "./repository-host-fixture.ts";
import { orAbsent } from "./review-request.ts";
import { reviewTarget, type ReviewSite, type WriteMode } from "./review-request-fixture.ts";

/** Select the wire format of the host that runs the workflows. */
export type CiForm =
  /** The host answers like GitHub. */
  | "github"
  /** The host answers in a form of this fixture, which stands for no real product. */
  | "controlled";

/** Name the repository that contains the workflow. It is the sample repository of every server. */
export const ciSite: ReviewSite = reviewTarget;

/** Name the only workflow of the host. */
export const ciWorkflow = {
  id: "466375730",
  path: ".github/workflows/inert.yml",
} as const;

/** Name the commit of each branch before a test moves it. */
export const ciRevisions = {
  main: "a".repeat(40),
  feature: "b".repeat(40),
} as const;

/** Supply the definition of the workflow, whose only reference names a full commit. */
export const ciDefinition = `name: inert
on:
  workflow_dispatch:
    inputs:
      operation:
        type: string
        required: true
      mode:
        type: choice
        default: pass
        options: [pass, fail-once, slow]
permissions:
  contents: read
jobs:
  inert:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${"c".repeat(40)}
      - run: echo inert
`;

/** List the inputs that the workflow declares. */
const declaredInputs: readonly string[] = ["operation", "mode"];

/** List the modes that the workflow accepts. The rule of the decision is narrower. */
const declaredModes: readonly string[] = ["pass", "fail-once", "slow"];

/** Number the first run beyond 32 bits, as GitHub does today. */
const firstRunId = 51_600_000_001;

/** Hold one run as the host stores it, with its newest attempt. */
export type ForgeRun = {
  /** Supply the identifier that the run shows. */
  readonly id: string;

  /** Supply the number of the newest attempt. The first one is 1. */
  readonly attempt: number;

  /** Supply the commit that the run uses. */
  readonly revision: string;

  /** Supply the short name of the branch that the run started from. */
  readonly ref: string;

  /** Identify the workflow. */
  readonly workflowId: string;

  /** Identify the repository that contains the run. */
  readonly repositoryId: string;

  /** Identify the repository that contains the commit. */
  readonly sourceRepositoryId: string;

  /** Say how far the run is. */
  readonly phase: CiPhase;

  /** Say how the run ended. */
  readonly conclusion:
    /** The run has this result. */
    | CiConclusion
    /** The run has no result. */
    | null;
};

/** Say what the host does with a launch. The choices are the same as for any other write. */
export type LaunchMode = WriteMode;

/** Describe what a launch asks for, apart from the wire format. */
type Launch = {
  /** Supply the short name of the branch. */
  readonly ref: string;

  /** Supply the value of each input. */
  readonly inputs: Readonly<Record<string, string>>;
};

/** Translate the state of the host into one wire format. Every route is below the API root. */
type CiWire = {
  /** Name the route of the workflow. */
  readonly workflowRoute: string;

  /** Name the route that starts the workflow. */
  readonly launchRoute: string;

  /** Name the route of one branch. */
  readonly branchRoute: (ref: string) => string;

  /** Name the route of the definition at one commit. */
  readonly definitionRoute: (revision: string) => string;

  /** Name the route of one attempt. A format without attempts in its routes ignores the number. */
  readonly runRoute: (id: string, attempt: number) => string;

  /** Show the workflow. */
  readonly showWorkflow: (workflow: CiWorkflow) => unknown;

  /** Show a branch with its present commit. */
  readonly showBranch: (ref: string, revision: string) => unknown;

  /** Show the text of the definition. */
  readonly showDefinition: (text: string) => unknown;

  /** Show the newest attempt of a run. */
  readonly showRun: (run: ForgeRun) => unknown;

  /** Read the body of a launch. A body in another form throws, so that the test fails loudly. */
  readonly readLaunch: (body: unknown) => Launch;

  /** Answer a launch with the assigned identifier and the commit of the new run. */
  readonly answerStarted: (id: string, revision: string) => Answer;
};

/** Name a phase that neither wire format documents. */
const undocumentedPhase = "hibernating";

/** Encode one path segment, ignoring the position that a collection passes along. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/** Encode each part of a name alone, so that its slashes keep separating segments. */
function encodeParts(name: string) {
  return name.split("/").map(encodeSegment).join("/");
}

/** Decode the start of a workflow in GitHub's form. */
const decodeDispatch = S.decodeUnknownSync(
  S.Struct({
    /** Receive the full name of the branch. */
    ref: S.String,

    /** Receive the value of each input. */
    inputs: S.Record(S.String, S.String),

    /** Receive the wish for the ID of the run. GitHub otherwise answers without a body. */
    return_run_details: S.Literal(true),
  }),
  {
    onExcessProperty: "error",
  },
);

const branchPrefix = "refs/heads/";

/** Read a launch in GitHub's form. A short name throws, because it could also name a tag. */
function dispatchedLaunch(body: unknown): Launch {
  const { ref, inputs } = decodeDispatch(body);

  if (!ref.startsWith(branchPrefix)) {
    throw Error("The launch does not name a branch by its full name");
  }

  return {
    ref: ref.slice(branchPrefix.length),
    inputs,
  };
}

/** Show the workflow as GitHub does, together with a name that Tessera does not read. */
function shownWorkflow({ id, path, active }: CiWorkflow) {
  return {
    id: Number(id),
    name: "inert",
    path,
    state: active ? "active" : "disabled_manually",
  };
}

/** Show a branch as GitHub does. */
function shownBranch(ref: string, revision: string) {
  return {
    ref: branchPrefix + ref,
    object: {
      type: "commit",
      sha: revision,
    },
  };
}

/** Encode bytes as GitHub does, with a line break after every 60 characters and at the end. */
function wrappedBase64(bytes: Buffer) {
  return bytes.toString("base64").replaceAll(/.{1,60}/gu, "$&\n");
}

/** Show the definition as GitHub does. The size counts bytes, not characters. */
function shownContent(text: string) {
  const bytes = Buffer.from(text, "utf8");

  return {
    type: "file",
    encoding: "base64",
    size: bytes.byteLength,
    name: posix.basename(ciWorkflow.path),
    path: ciWorkflow.path,
    content: wrappedBase64(bytes),
  };
}

/** Spell each phase as GitHub does. It documents no phase between a cancellation and the end. */
const githubStatuses: Readonly<Record<CiPhase, string>> = {
  queued: "queued",
  running: "in_progress",
  stopping: undocumentedPhase,
  completed: "completed",
  canceled: "completed",
  unknown: undocumentedPhase,
};

/** Spell each result as GitHub does. */
const githubConclusions: Readonly<Record<CiConclusion, string>> = {
  success: "success",
  failure: "failure",
  other: "neutral",
};

/** Spell the result of a run as GitHub does, where a cancellation is a result and not a phase. */
function githubConclusion({ phase, conclusion }: ForgeRun) {
  if (phase === "canceled") {
    return "cancelled";
  }

  return conclusion === null ? null : githubConclusions[conclusion];
}

/** Show an attempt as GitHub does. The title is the same for every run, so it identifies none. */
function shownAttempt(run: ForgeRun) {
  return {
    id: Number(run.id),
    run_attempt: run.attempt,
    display_title: "inert",
    head_sha: run.revision,
    head_branch: run.ref,
    event: "workflow_dispatch",
    workflow_id: Number(run.workflowId),
    status: githubStatuses[run.phase],
    conclusion: githubConclusion(run),
    repository: {
      id: Number(run.repositoryId),
    },
    head_repository: {
      id: Number(run.sourceRepositoryId),
    },
  };
}

/** Speak GitHub's form on one server, whose addresses the answer to a launch contains. */
function githubWire({ origin, apiRoot }: LoopbackServer): CiWire {
  const repository = routes.github.repository(ciSite.path);

  const workflowRoute = `${repository}/actions/workflows/${ciWorkflow.id}`;

  /** Name the route of one branch, which a tag with the same name does not share. */
  function branchRoute(ref: string) {
    return `${repository}/git/ref/heads/${encodeParts(ref)}`;
  }

  /** Name the route of the definition at one commit. */
  function definitionRoute(revision: string) {
    return `${repository}/contents/${encodeParts(ciWorkflow.path)}?ref=${revision}`;
  }

  /** Name the route of one attempt. */
  function runRoute(id: string, attempt: number) {
    return `${repository}/actions/runs/${id}/attempts/${attempt}`;
  }

  /** Answer with the ID of the run and its two addresses. GitHub does not name the commit. */
  function answerStarted(id: string) {
    const run = `actions/runs/${id}`;

    return success({
      workflow_run_id: Number(id),
      run_url: `${apiRoot}${repository}/${run}`,
      html_url: `${origin}/${ciSite.path.join("/")}/${run}`,
    });
  }

  return {
    workflowRoute,
    launchRoute: `${workflowRoute}/dispatches`,
    branchRoute,
    definitionRoute,
    runRoute,
    showWorkflow: shownWorkflow,
    showBranch: shownBranch,
    showDefinition: shownContent,
    showRun: shownAttempt,
    readLaunch: dispatchedLaunch,
    answerStarted,
  };
}

/** Decode the start of a workflow in the second form. */
const decodeControlledLaunch = S.decodeUnknownSync(
  S.Struct({
    /** Receive the short name of the branch. */
    head: S.String,

    /** Receive the value of each input. */
    variables: S.Record(S.String, S.String),
  }),
  {
    onExcessProperty: "error",
  },
);

/** Read a launch in the second form. */
function controlledLaunch(body: unknown): Launch {
  const { head, variables } = decodeControlledLaunch(body);

  return {
    ref: head,
    inputs: variables,
  };
}

/** Show the workflow in the second form. */
function shownPipeline({ id, path, active }: CiWorkflow) {
  return {
    pipeline: id,
    file: path,
    enabled: active,
  };
}

/** Show a branch in the second form, which does not repeat its name. */
function shownHead(_ref: string, revision: string) {
  return {
    commit: revision,
  };
}

/** Show the definition in the second form. */
function shownFile(text: string) {
  return {
    text,
  };
}

/** Spell each phase before the end in the second form, together with a cancellation. */
const controlledPhases: Readonly<
  Record<
    Exclude<
      CiPhase,
      /** The second form spells the result instead of this phase. */
      "completed"
    >,
    string
  >
> = {
  queued: "waiting",
  running: "working",
  stopping: "canceling",
  canceled: "canceled",
  unknown: undocumentedPhase,
};

/** Spell each result in the second form. */
const controlledResults: Readonly<Record<CiConclusion, string>> = {
  success: "passed",
  failure: "failed",
  other: "skipped",
};

/** Spell the phase and the result in one word, as the second form does. */
function controlledPhase({ phase, conclusion }: ForgeRun) {
  if (phase !== "completed") {
    return controlledPhases[phase];
  }

  // This form has no word for an end without a result, so it shows one that nobody documents.
  return conclusion === null ? undocumentedPhase : controlledResults[conclusion];
}

/** Show the newest attempt of a run in the second form. */
function shownLaunch(run: ForgeRun) {
  return {
    id: run.id,
    try: run.attempt,
    sha: run.revision,
    head: run.ref,
    pipeline: run.workflowId,
    store: run.repositoryId,
    origin: run.sourceRepositoryId,
    phase: controlledPhase(run),
  };
}

/** Answer a launch in the second form, which also names the commit of the run. */
function answerLaunched(id: string, revision: string): Answer {
  return {
    status: 201,
    headers: {},
    body: {
      id,
      sha: revision,
    },
  };
}

/** Speak the second form, whose routes put a whole name into one segment. */
function controlledWire(): CiWire {
  const store = routes.controlled.repository(ciSite.path);

  const workflowRoute = `${store}/pipelines/${ciWorkflow.id}`;

  /** Name the route of one branch. */
  function branchRoute(ref: string) {
    return `${store}/heads/${encodeURIComponent(ref)}`;
  }

  /** Name the route of the definition at one commit. */
  function definitionRoute(revision: string) {
    return `${store}/files/${encodeURIComponent(ciWorkflow.path)}?at=${revision}`;
  }

  /** Name the route of a run, which always shows its newest attempt. */
  function runRoute(id: string) {
    return `${store}/launches/${id}`;
  }

  return {
    workflowRoute,
    launchRoute: `${workflowRoute}/launches`,
    branchRoute,
    definitionRoute,
    runRoute,
    showWorkflow: shownPipeline,
    showBranch: shownHead,
    showDefinition: shownFile,
    showRun: shownLaunch,
    readLaunch: controlledLaunch,
    answerStarted: answerLaunched,
  };
}

/** Decode the workflow in the second form. */
const decodePipeline = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the identifier of the workflow. */
    pipeline: S.String,

    /** Receive the path of the definition. */
    file: S.String,

    /** Receive whether the host would start the workflow. */
    enabled: S.Boolean,
  }),
);

/** Decode a branch in the second form. */
const decodeHead = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the present commit. */
    commit: Revision,
  }),
);

/** Decode a file in the second form. */
const decodeFile = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the whole text. */
    text: S.String,
  }),
);

/** Decode the answer to a launch in the second form. */
const decodeStarted = S.decodeUnknownOption(
  S.Struct({
    /** Receive the identifier of the new run. */
    id: S.String,

    /** Receive the commit that the run uses. */
    sha: Revision,
  }),
);

/** Receive one run in the second form. */
const ControlledRun = S.Struct({
  /** Receive the identifier of the run. */
  id: S.String,

  /** Receive the number of the newest attempt, which is positive like an identifier. */
  try: HostId,

  /** Receive the commit that the run uses. */
  sha: Revision,

  /** Receive the short name of the branch that the run started from. */
  head: S.String,

  /** Receive the identifier of the workflow. */
  pipeline: S.String,

  /** Receive the identifier of the repository that contains the run. */
  store: S.String,

  /** Receive the identifier of the repository that contains the commit. */
  origin: S.String,

  /** Receive the phase or the result. The host can add words that this provider does not know. */
  phase: S.String,
});

/** Receive one decoded run in the second form. */
type ControlledRun = typeof ControlledRun.Type;

const decodeRun = S.decodeUnknownEffect(ControlledRun);

/** Hold what one word of the second form says about a run. */
type RunState = Pick<
  CiRun,
  /** Say how far the run is. */
  | "phase"
  /** Say how the run ended. */
  | "conclusion"
>;

/** Pair a phase with a result. Only a completed run has one. */
function stateOf(phase: CiPhase, conclusion: RunState["conclusion"] = null): RunState {
  return {
    phase,
    conclusion,
  };
}

/** Translate each word of the second form. It stays apart from the words that the host uses. */
const controlledStates: ReadonlyMap<string, RunState> = new Map([
  ["waiting", stateOf("queued")],
  ["working", stateOf("running")],
  ["canceling", stateOf("stopping")],
  ["canceled", stateOf("canceled")],
  ["passed", stateOf("completed", "success")],
  ["failed", stateOf("completed", "failure")],
  ["skipped", stateOf("completed", "other")],
]);

/** Translate a run of the second form into the shared one. */
function toRun(run: ControlledRun): CiRun {
  return {
    id: run.id,
    attempt: run.try,
    revision: run.sha,
    ref: run.head,
    workflowId: run.pipeline,
    repositoryId: run.store,
    sourceRepositoryId: run.origin,
    ...(controlledStates.get(run.phase) ?? stateOf("unknown")),
  };
}

/** Compare a shown run with the requested attempt, because the route does not name the attempt. */
function isRequestedAttempt(run: ControlledRun, id: string, attempt: number) {
  return run.id === id && run.try === attempt;
}

/** Say what the second host cannot limit. It has the same limits as GitHub. */
const controlledLimits: CiLimits = new Map<CiAction, CiReason>([
  ["ci.retry", "attemptUnbound"],
  ["ci.cancel", "attemptUnbound"],
]);

/** Address a repository in the second form. */
function storeSegments(path: readonly string[]) {
  return ["stores", ...path];
}

/** Build the start of a workflow in the second form. */
function launchRequest(
  path: readonly string[],
  { workflowId, ref, inputs }: LaunchTerms,
): WriteRequest {
  return {
    method: "POST",
    segments: [...storeSegments(path), "pipelines", workflowId, "launches"],
    body: {
      head: ref,
      variables: inputs,
    },
  };
}

/** Read the identifier of a started run, or return nothing for another form. */
function launchedRun(body: unknown) {
  const started = decodeStarted(body);

  return Option.isSome(started) ? started.value.id : undefined;
}

/**
 * Implement the provider contract for the second form. It is a double: it proves that the contract
 * does not depend on GitHub, and it certifies no other host.
 */
function controlledCi(instance: RepositoryInstance): CiProvider {
  /** Hide the decoding error, which can quote the body. */
  function invalidReport() {
    return repositoryFailure(instance, "InvalidReport");
  }

  /** Read the workflow and refuse an answer that shows another one. */
  const workflow = Effect.fn(function* (api: RepositoryApi, path: readonly string[], id: string) {
    const segments = [...storeSegments(path), "pipelines", id];

    const { pipeline, file, enabled } = yield* readReport(api, instance, segments, decodePipeline);

    if (pipeline !== id) {
      return yield* invalidReport();
    }

    const shown: CiWorkflow = {
      id: pipeline,
      path: file,
      active: enabled,
    };

    return shown;
  });

  /** Read the present commit of a branch that exists. */
  const readHead = Effect.fn(function* (api: RepositoryApi, path: readonly string[], ref: string) {
    const segments = [...storeSegments(path), "heads", ref];

    const { commit } = yield* readReport(api, instance, segments, decodeHead);

    return commit;
  });

  /** Read the present commit of a branch, or null if the branch is absent. */
  function tip(api: RepositoryApi, path: readonly string[], ref: string) {
    return orAbsent(readHead(api, path, ref));
  }

  /** Read the text of a file that exists. */
  const readText = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    file: string,
    revision: string,
  ) {
    const { body } = yield* api.get([...storeSegments(path), "files", file], {
      at: revision,
    });

    const { text } = yield* decodeFile(body).pipe(Effect.mapError(invalidReport));

    return text;
  });

  /** Read the bytes of a file, or null if the commit does not contain it. */
  const definition = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    file: string,
    revision: string,
  ) {
    const text = yield* orAbsent(readText(api, path, file, revision));

    return text === null ? null : new TextEncoder().encode(text);
  });

  /** Read a run and refuse an answer that shows another run or another attempt. */
  const run = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    id: string,
    attempt: number,
  ) {
    const segments = [...storeSegments(path), "launches", id];

    const shown = yield* readReport(api, instance, segments, decodeRun);

    if (!isRequestedAttempt(shown, id, attempt)) {
      return yield* invalidReport();
    }

    return toRun(shown);
  });

  return {
    provider: "controlled",
    limits: controlledLimits,
    workflow,
    tip,
    definition,
    launch: launchRequest,
    launched: launchedRun,
    run,
  };
}

/** Answer with a problem, whose text Tessera does not read. */
function problem(status: number, message: string): Answer {
  return {
    status,
    headers: {},
    body: {
      message,
    },
  };
}

/** Answer with an outage, which proves nothing about the request before it. */
function outage() {
  return problem(502, "Bad Gateway");
}

/** Refuse a launch for its content. */
function unprocessable() {
  return problem(422, "Validation Failed");
}

/** Say that a resource does not exist. */
function notFound() {
  return problem(404, "Not Found");
}

/** Match an input that the workflow does not declare. */
function isUndeclared(name: string) {
  return !declaredInputs.includes(name);
}

/** Detect a mode that the workflow does not offer. A missing one takes the default. */
function hasUnknownMode({ mode }: Launch["inputs"]) {
  return mode !== undefined && !declaredModes.includes(mode);
}

/** Detect inputs that the host refuses. It does not know the narrower rule of a decision. */
function hasUnfitInputs(inputs: Launch["inputs"]) {
  return Object.keys(inputs).some(isUndeclared) || hasUnknownMode(inputs);
}

/** Do nothing before a launch. */
function keepState() {}

/** Let a read of a run pass without a wait. */
function passAtOnce() {
  return Promise.resolve();
}

/**
 * Keep the workflow, its branches and its runs behind one controlled server and answer from their
 * present state.
 * @param server Server that answers the requests.
 * @param wire Wire format of the requests and the answers.
 * @returns Functions that change and read the state.
 */
function ciForge(server: LoopbackServer, wire: CiWire) {
  const branches = new Map<string, string>();

  // A commit without an entry has no definition of its own. Null says that it has no such file.
  const definitions = new Map<string, string | null>();

  // The key is the assigned identifier, also for a run that a test lets show another one.
  const runs = new Map<string, ForgeRun>();

  let workflow: CiWorkflow = {
    ...ciWorkflow,
    active: true,
  };

  let mode: LaunchMode = "answer";

  let distortion: Partial<ForgeRun> = {};

  let beforeLaunch: () => void = keepState;

  let beforeRunRead: () => Promise<void> = passAtOnce;

  /** Read a stored run. A test that names an unknown one is wrong. */
  function stored(id: string) {
    const run = runs.get(id);

    if (!run) {
      throw Error("The host has no such run");
    }

    return run;
  }

  /** Serve the definition at one commit. */
  function serveDefinition(revision: string) {
    /** Read the definition when the request arrives. */
    function readDefinition() {
      const text = definitions.get(revision) ?? null;

      return text === null ? notFound() : success(wire.showDefinition(text));
    }

    server.answerWith(wire.definitionRoute(revision), readDefinition);
  }

  /** Set the workflow file at a commit, or remove it with null. */
  function define(revision: string, text: string | null) {
    definitions.set(revision, text);

    serveDefinition(revision);
  }

  /** Give a commit the definition of the commit before it, unless it has one of its own. */
  function inheritDefinition(revision: string, previous: string) {
    if (!definitions.has(revision)) {
      define(revision, definitions.get(previous) ?? null);
    }
  }

  /** Serve one branch. */
  function serveBranch(ref: string) {
    /** Read the branch when the request arrives. */
    function readBranch() {
      const revision = branches.get(ref);

      return revision === undefined ? notFound() : success(wire.showBranch(ref, revision));
    }

    server.answerWith(wire.branchRoute(ref), readBranch);
  }

  /** Put a branch at a commit, or remove it with null. A new branch inherits no definition. */
  function moveBranch(ref: string, revision: string | null) {
    const previous = branches.get(ref);

    if (revision === null) {
      branches.delete(ref);
    } else {
      inheritDefinition(revision, previous ?? revision);

      branches.set(ref, revision);
    }

    serveBranch(ref);
  }

  /** Change what the workflow shows. Its routes stay, so that a wrong identifier is visible. */
  function changeWorkflow(changes: Partial<CiWorkflow>) {
    workflow = {
      ...workflow,
      ...changes,
    };
  }

  /** Serve the present attempt of a run. An earlier attempt is then no longer found. */
  function serveRun(id: string) {
    const { attempt } = stored(id);

    /** Read the attempt when the request arrives, or once the test releases a held read. */
    async function readAttempt() {
      await beforeRunRead();

      const run = stored(id);

      return run.attempt === attempt ? success(wire.showRun(run)) : notFound();
    }

    server.answerLater(wire.runRoute(id, attempt), readAttempt);
  }

  /**
   * Hold the answer to every read of a run until the test releases it. A later read then passes at
   * once.
   */
  function holdRuns() {
    const arrival = Promise.withResolvers<void>();

    const passage = Promise.withResolvers<void>();

    /** Report the read, then keep its answer back. */
    function waitForRelease() {
      arrival.resolve();

      return passage.promise;
    }

    beforeRunRead = waitForRelease;

    /** Let every held read and every later one pass. A second call changes nothing. */
    function release() {
      passage.resolve();
    }

    return {
      /** Wait until the first read stands at the host. */
      arrived: arrival.promise,

      release,
    };
  }

  /** Change a run by its assigned identifier. */
  function setRun(id: string, changes: Partial<ForgeRun>) {
    runs.set(id, {
      ...stored(id),
      ...changes,
    });

    serveRun(id);
  }

  /** Create the next run and return its assigned identifier, which a distortion does not change. */
  function startRun(ref: string, revision: string) {
    const id = String(firstRunId + runs.size);

    runs.set(id, {
      id,
      attempt: 1,
      revision,
      ref,
      workflowId: workflow.id,
      repositoryId: ciSite.repositoryId,
      sourceRepositoryId: ciSite.repositoryId,
      phase: "queued",
      conclusion: null,
      ...distortion,
    });

    serveRun(id);

    return id;
  }

  /** Answer a launch that was carried out, as the mode says. */
  function answerCarriedOut(id: string): Answer {
    if (mode === "lose") {
      return outage();
    }

    return mode === "garble" ? success({}) : wire.answerStarted(id, stored(id).revision);
  }

  /** Start a run at the present commit of the branch, or refuse the launch without an effect. */
  function carryOut({ ref, inputs }: Launch): Answer {
    const revision = branches.get(ref);

    if (revision === undefined) {
      return unprocessable();
    }

    if (hasUnfitInputs(inputs)) {
      return unprocessable();
    }

    return answerCarriedOut(startRun(ref, revision));
  }

  /** Receive a launch and carry it out, unless the mode forbids it. */
  function receiveLaunch({ body }: ReceivedRequest): Answer {
    const requested: unknown = JSON.parse(body);

    const launch = wire.readLaunch(requested);

    // The step can move the branch, as another client could between the last read and the start.
    beforeLaunch();

    if (mode === "reject") {
      return unprocessable();
    }

    return mode === "drop" ? outage() : carryOut(launch);
  }

  /** Read the workflow when the request arrives. */
  function readWorkflow() {
    return success(wire.showWorkflow(workflow));
  }

  /** Choose what happens to every later launch. */
  function control(next: LaunchMode) {
    mode = next;
  }

  /** Replace fields of every run that a later launch creates. */
  function distort(changes: Partial<ForgeRun>) {
    distortion = changes;
  }

  /** Run a step when a launch arrives and before it is carried out. */
  function onLaunch(step: () => void) {
    beforeLaunch = step;
  }

  /** Recognize a request that can change something. */
  function isWrite({ method }: ReceivedRequest) {
    return method !== "GET";
  }

  /** List the writes that arrived, whether or not they were carried out. */
  function launches() {
    return server.requests().filter(isWrite);
  }

  /** List every run in the order of its creation. */
  function list(): readonly ForgeRun[] {
    return [...runs.values()];
  }

  server.answerWith(wire.workflowRoute, readWorkflow);

  server.answerWrite("POST", wire.launchRoute, receiveLaunch);

  define(ciRevisions.main, ciDefinition);

  define(ciRevisions.feature, ciDefinition);

  moveBranch("main", ciRevisions.main);

  moveBranch("feature/one", ciRevisions.feature);

  return {
    moveBranch,
    define,
    changeWorkflow,
    setRun,
    holdRuns,
    control,
    distort,
    onLaunch,
    launches,
    runs: list,
    requests: server.requests,
  };
}

/** Control the workflow, the branches and the runs of one controlled host. */
export type CiForge = ReturnType<typeof ciForge>;

/** Receive the servers behind a controlled host. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/**
 * Read the installation that runs the workflow.
 * @param host Configured host of the fixture.
 * @returns The first installation. A host without one is a mistake of the test.
 */
export function firstInstance({ directory }: RepositoryHost): RepositoryInstance {
  const instance = directory.instances.get(firstSite.instance);

  if (!instance) {
    throw Error("The directory has no first installation");
  }

  return instance;
}

/**
 * Build a host whose first installation runs one workflow in the sample repository.
 * The second installation stays as the fixture of the repository host supplies it.
 * @param servers Controlled servers of one test.
 * @param form Wire format of the first installation.
 * @returns The configured host, its state, its provider and a decision that enables the start.
 */
export function ciHost(servers: Servers, form: CiForm) {
  const { first: server } = servers;

  const isGithub = form === "github";

  const host = servers.host({
    first: form,
    second: "gitlab",
  });

  const instance = firstInstance(host);

  /** Decide for the start of the workflow at `main`, with some fields replaced. */
  function decision(projectId: string, changes: Partial<CiDecision> = {}): CiDecision {
    return {
      projectId,
      adapter: instance.id,
      apiRoot: instance.apiRoot,
      repositoryId: ciSite.repositoryId,
      principalId: server.principalId,
      action: "ci.run",
      workflow: {
        ...ciWorkflow,
        digest: sha256(ciDefinition),
      },
      ref: "main",
      inputs: {
        operation: {
          kind: "identifier",
        },
        mode: {
          kind: "choice",
          values: ["pass", "fail-once"],
        },
      },
      ...changes,
    };
  }

  return {
    host,
    forge: ciForge(server, isGithub ? githubWire(server) : controlledWire()),
    provider: isGithub ? githubCi(instance) : controlledCi(instance),
    decision,
  };
}

/** Receive one configured host with its workflow. */
export type CiHost = ReturnType<typeof ciHost>;
