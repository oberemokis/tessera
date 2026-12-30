import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import type { CiConclusion, CiPhase } from "../policies/ci-control.ts";
import {
  ciDefinition,
  ciHost,
  ciRevisions,
  ciSite,
  ciWorkflow,
  type CiForm,
  type CiHost,
} from "./ci-control-fixture.ts";
import { ciPayload, type CiTerms } from "./ci-control.ts";
import { githubCi } from "./github-ci-control.ts";
import { firstSite, repositoryServers } from "./repository-host-fixture.ts";
import {
  lookupRepository,
  RepositoryFailure,
  writeWithSaved,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryQuery,
  type VerifiedWrite,
  type WriteAnswer,
} from "./repository-host.ts";

/** Receive what one read asked for. */
type Asked = {
  /** List the segments of the resource. */
  readonly segments: readonly string[];

  /** List the query parameters in the order in which they were given. */
  readonly query: readonly (readonly [string, string])[];
};

const githubInstance: RepositoryInstance = {
  id: "host-a",
  webOrigin: "https://git.example.com",
  apiRoot: "https://git.example.com/api/v3",
  apiVersion: "2022-11-28",
  releases: ["3.19.0"],
  sshHosts: ["ssh.example.com"],
};

const repositoryPath: readonly string[] = ["acme", "widgets"];

const workflowSegmentId = "466375730";

const workflowPath = ".github/workflows/inert.yml";

const commit = "a".repeat(40);

const runSegmentId = "51600000001";

/** Report that an answer has no header. */
function noHeader() {
  return null;
}

/** Answer every read with the same body and record every read. */
function recordingApi(body: unknown) {
  const asked: Asked[] = [];

  /** Record the read, then answer it. */
  function get(segments: readonly string[], query: RepositoryQuery = {}) {
    asked.push({
      segments,
      query: Object.entries(query),
    });

    return Effect.succeed({
      body,
      header: noHeader,
    });
  }

  const api: RepositoryApi = {
    get,
  };

  return {
    api,
    asked,
  };
}

/** Fail every read for one reason. */
function failingApi(reason: RepositoryFailure["reason"]): RepositoryApi {
  /** Refuse the read. */
  function get() {
    return Effect.fail(
      new RepositoryFailure({
        instance: "host-a",
        reason,
      }),
    );
  }

  return {
    get,
  };
}

/** Build the GitHub provider of the sample installation. */
function githubProvider() {
  return githubCi(githubInstance);
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the refusal of an answer in another form. */
function expectInvalidReport(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RepositoryFailure",
      reason: "InvalidReport",
    },
  });
}

/** Build a workflow as GitHub sends it, with the given fields replaced. */
function githubWorkflow(changes: object = {}) {
  return {
    id: 466375730,
    node_id: "W_synthetic",
    name: "inert",
    path: workflowPath,
    state: "active",
    ...changes,
  };
}

/** Read the sample workflow from one answer. */
function readWorkflowFrom(body: unknown) {
  return githubProvider().workflow(recordingApi(body).api, repositoryPath, workflowSegmentId);
}

it.effect.each([
  {
    state: "active",
    active: true,
  },
  {
    state: "disabled_manually",
    active: false,
  },
  {
    state: "disabled_inactivity",
    active: false,
  },
])("read a GitHub workflow in the state $state at its exact address", readWorkflow);

/** Read one workflow and compare the address and the decoded value. */
function readWorkflow({
  state,
  active,
}: {
  /** Supply the state that GitHub shows. */
  readonly state: string;

  /** Say whether the host would start the workflow. */
  readonly active: boolean;
}) {
  return Effect.gen(
    /** Ask for the workflow once. */
    function* readOnce() {
      const recorded = recordingApi(
        githubWorkflow({
          state,
        }),
      );

      const shown = yield* githubProvider().workflow(
        recorded.api,
        repositoryPath,
        workflowSegmentId,
      );

      expectEqual(shown, {
        id: "466375730",
        path: workflowPath,
        active,
      });

      expectEqual(recorded.asked, [
        {
          segments: ["repos", "acme", "widgets", "actions", "workflows", "466375730"],
          query: [],
        },
      ]);
    },
  );
}

it.effect.each([
  {
    name: "with another ID",
    body: githubWorkflow({
      id: 466375731,
    }),
  },
  {
    name: "without a path",
    body: githubWorkflow({
      path: undefined,
    }),
  },
  {
    name: "with a text as ID",
    body: githubWorkflow({
      id: "466375730",
    }),
  },
  {
    name: "in the form of a list",
    body: [githubWorkflow()],
  },
])("refuse a GitHub workflow $name", refuseWorkflow);

/** Accept the sound workflow, then refuse the spoiled one. */
function refuseWorkflow({
  body,
}: {
  /** Supply the spoiled answer. */
  readonly body: unknown;
}) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      const sound = yield* readWorkflowFrom(githubWorkflow());

      expectEqual(sound.id, "466375730");

      expectInvalidReport(yield* Effect.result(readWorkflowFrom(body)));
    },
  );
}

/** Build a branch as GitHub sends it, with fields of the branch and of its object replaced. */
function githubRef(ref: string, changes: object = {}, object: object = {}) {
  return {
    ref: `refs/heads/${ref}`,
    object: {
      type: "commit",
      sha: commit,
      ...object,
    },
    ...changes,
  };
}

/** Read the branch `main` from one answer. */
function readTipFrom(body: unknown) {
  return githubProvider().tip(recordingApi(body).api, repositoryPath, "main");
}

it.effect.each([
  {
    ref: "main",
    segments: ["repos", "acme", "widgets", "git", "ref", "heads", "main"],
  },
  {
    ref: "feature/one",
    segments: ["repos", "acme", "widgets", "git", "ref", "heads", "feature", "one"],
  },
])("read the GitHub branch $ref and never a tag", readTip);

/** Read one branch and compare the segments. */
function readTip({
  ref,
  segments,
}: {
  /** Name the branch. */
  readonly ref: string;

  /** List the expected segments. */
  readonly segments: readonly string[];
}) {
  return Effect.gen(
    /** Ask for the branch once. */
    function* readOnce() {
      const recorded = recordingApi(githubRef(ref));

      const found = yield* githubProvider().tip(recorded.api, repositoryPath, ref);

      expectEqual(found, commit);

      expectEqual(recorded.asked, [
        {
          segments,
          query: [],
        },
      ]);
    },
  );
}

it.effect("report an absent GitHub branch as null", readAbsentTip);

/** Read a present branch and an absent one. */
function readAbsentTip() {
  return Effect.gen(
    /** Read both branches. */
    function* readBoth() {
      expectEqual(yield* readTipFrom(githubRef("main")), commit);

      const absent = yield* githubProvider().tip(failingApi("Refused"), repositoryPath, "main");

      expectEqual(absent, null);
    },
  );
}

it.effect("keep a failed read of a GitHub branch a failure", readUnavailableTip);

/** Read a present branch, then fail the read. */
function readUnavailableTip() {
  return Effect.gen(
    /** Read both branches. */
    function* readBoth() {
      expectEqual(yield* readTipFrom(githubRef("main")), commit);

      const failed = githubProvider().tip(failingApi("Unavailable"), repositoryPath, "main");

      expectUnavailable(yield* Effect.result(failed));
    },
  );
}

/** Require a read that failed because the host was not available. */
function expectUnavailable(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RepositoryFailure",
      reason: "Unavailable",
    },
  });
}

it.effect.each([
  {
    name: "that is a tag",
    body: githubRef(
      "main",
      {},
      {
        type: "tag",
      },
    ),
  },
  {
    name: "with another name",
    body: githubRef("main-old"),
  },
  {
    name: "with a short commit",
    body: githubRef(
      "main",
      {},
      {
        sha: "a".repeat(7),
      },
    ),
  },
])("refuse a GitHub branch $name", refuseTip);

/** Accept the sound branch, then refuse the spoiled one. */
function refuseTip({
  body,
}: {
  /** Supply the spoiled answer. */
  readonly body: unknown;
}) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      expectEqual(yield* readTipFrom(githubRef("main")), commit);

      expectInvalidReport(yield* Effect.result(readTipFrom(body)));
    },
  );
}

const umlautText = "name: Prüfung\n# ä ö ü ß\n".repeat(8);

/** Break an encoded text after every 60 characters and at its end, as GitHub does. */
function wrapped(encoded: string) {
  return encoded.replaceAll(/.{1,60}/gu, "$&\n");
}

/** Build a file as GitHub sends it, with the given fields replaced. */
function githubContent(text: string, changes: object = {}) {
  const bytes = Buffer.from(text, "utf8");

  return {
    type: "file",
    encoding: "base64",
    size: bytes.byteLength,
    name: "inert.yml",
    path: workflowPath,
    content: wrapped(bytes.toString("base64")),
    ...changes,
  };
}

/** Read the definition of the sample workflow from one API. */
function readDefinitionFrom(api: RepositoryApi) {
  return githubProvider().definition(api, repositoryPath, workflowPath, commit);
}

/** Compare bytes by their values, whatever class holds them. */
function byteValues(bytes: Uint8Array | null) {
  return bytes === null ? null : Array.from(bytes);
}

it.effect("read the exact bytes of a GitHub definition at one commit", readDefinition);

/** Read a wrapped text with umlauts and compare the address and every byte. */
function readDefinition() {
  return Effect.gen(
    /** Ask for the file once. */
    function* readOnce() {
      const recorded = recordingApi(githubContent(umlautText));

      const bytes = yield* readDefinitionFrom(recorded.api);

      expectEqual(byteValues(bytes), Array.from(new TextEncoder().encode(umlautText)));

      expectEqual(recorded.asked, [
        {
          segments: ["repos", "acme", "widgets", "contents", ".github", "workflows", "inert.yml"],
          query: [["ref", commit]],
        },
      ]);
    },
  );
}

it.effect("report a GitHub definition without the file as null", readAbsentDefinition);

/** Read a present file and an absent one. */
function readAbsentDefinition() {
  return Effect.gen(
    /** Read both files. */
    function* readBoth() {
      const present = yield* readDefinitionFrom(recordingApi(githubContent(umlautText)).api);

      expectEqual(present?.byteLength, Buffer.byteLength(umlautText, "utf8"));

      expectEqual(yield* readDefinitionFrom(failingApi("Refused")), null);
    },
  );
}

it.effect("keep a failed read of a GitHub definition a failure", readUnavailableDefinition);

/** Read a present file, then fail the read. */
function readUnavailableDefinition() {
  return Effect.gen(
    /** Read both files. */
    function* readBoth() {
      const present = yield* readDefinitionFrom(recordingApi(githubContent(umlautText)).api);

      expectEqual(present?.byteLength, Buffer.byteLength(umlautText, "utf8"));

      const failed = readDefinitionFrom(failingApi("Unavailable"));

      expectUnavailable(yield* Effect.result(failed));
    },
  );
}

it.effect.each([
  {
    name: "that is a symbolic link",
    body: githubContent(umlautText, {
      type: "symlink",
    }),
  },
  {
    name: "that is a directory",
    body: [
      githubContent(umlautText, {
        type: "dir",
      }),
    ],
  },
  {
    name: "without an encoding",
    body: githubContent(umlautText, {
      encoding: "none",
      content: "",
    }),
  },
  {
    name: "whose size counts characters",
    body: githubContent(umlautText, {
      size: umlautText.length,
    }),
  },
  {
    name: "whose content is no base64",
    body: githubContent(umlautText, {
      content: "!!!!",
      size: 3,
    }),
  },
  {
    name: "at another path",
    body: githubContent(umlautText, {
      path: ".github/workflows/other.yml",
    }),
  },
])("refuse a GitHub definition $name", refuseDefinition);

/** Accept the sound file, then refuse the spoiled one. */
function refuseDefinition({
  body,
}: {
  /** Supply the spoiled answer. */
  readonly body: unknown;
}) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      const sound = yield* readDefinitionFrom(recordingApi(githubContent(umlautText)).api);

      expectEqual(sound?.byteLength, Buffer.byteLength(umlautText, "utf8"));

      expectInvalidReport(yield* Effect.result(readDefinitionFrom(recordingApi(body).api)));
    },
  );
}

it.each([
  {
    name: "with inputs",
    inputs: {
      operation: "op-1",
      mode: "pass",
    },
  },
  {
    name: "without inputs",
    inputs: {},
  },
])("start a GitHub workflow by the full name of its branch $name", buildLaunch);

/** Build one launch and compare the whole write. */
function buildLaunch({
  inputs,
}: {
  /** Supply the value of each input. */
  readonly inputs: Readonly<Record<string, string>>;
}) {
  const request = githubProvider().launch(repositoryPath, {
    workflowId: workflowSegmentId,
    ref: "feature/one",
    inputs,
  });

  expectEqual(request, {
    method: "POST",
    segments: ["repos", "acme", "widgets", "actions", "workflows", "466375730", "dispatches"],
    body: {
      ref: "refs/heads/feature/one",
      inputs,
      return_run_details: true,
    },
  });
}

it.each([
  {
    name: "a null body",
    body: null,
  },
  {
    name: "an empty object",
    body: {},
  },
  {
    name: "a text as ID",
    body: {
      workflow_run_id: "51600000001",
    },
  },
  {
    name: "a negative ID",
    body: {
      workflow_run_id: -1,
    },
  },
  {
    name: "an unsafe number",
    body: {
      workflow_run_id: 2 ** 53,
    },
  },
])("name no GitHub run for $name", readNoLaunchedRun);

/** Accept the sound answer, then name no run for the other one. */
function readNoLaunchedRun({
  body,
}: {
  /** Supply the answer without a usable ID. */
  readonly body: unknown;
}) {
  const sound = githubProvider().launched({
    workflow_run_id: 51600000001,
    run_url: "https://git.example.com/api/v3/repos/acme/widgets/actions/runs/51600000001",
    html_url: "https://git.example.com/acme/widgets/actions/runs/51600000001",
  });

  expectEqual(sound, "51600000001");

  expectEqual(githubProvider().launched(body), undefined);
}

/** Build one attempt as GitHub sends it, with the given fields replaced. */
function githubRun(changes: object = {}) {
  return {
    id: 51600000001,
    run_attempt: 2,
    display_title: "inert",
    head_sha: commit,
    head_branch: "feature/one",
    event: "workflow_dispatch",
    workflow_id: 466375730,
    status: "queued",
    conclusion: null,
    repository: {
      id: 101,
    },
    head_repository: {
      id: 102,
    },
    ...changes,
  };
}

/** Read the second attempt of the sample run from one API. */
function readRunFrom(api: RepositoryApi) {
  return githubProvider().run(api, repositoryPath, runSegmentId, 2);
}

it.effect.each([
  {
    status: "queued",
    conclusion: null,
    phase: "queued",
    result: null,
  },
  {
    status: "waiting",
    conclusion: null,
    phase: "queued",
    result: null,
  },
  {
    status: "pending",
    conclusion: null,
    phase: "queued",
    result: null,
  },
  {
    status: "requested",
    conclusion: null,
    phase: "queued",
    result: null,
  },
  {
    status: "in_progress",
    conclusion: null,
    phase: "running",
    result: null,
  },
  {
    status: "completed",
    conclusion: "cancelled",
    phase: "canceled",
    result: null,
  },
  {
    status: "completed",
    conclusion: "success",
    phase: "completed",
    result: "success",
  },
  {
    status: "completed",
    conclusion: "failure",
    phase: "completed",
    result: "failure",
  },
  {
    status: "completed",
    conclusion: "neutral",
    phase: "completed",
    result: "other",
  },
  {
    status: "completed",
    conclusion: "hibernated",
    phase: "completed",
    result: "other",
  },
  {
    status: "completed",
    conclusion: null,
    phase: "completed",
    result: null,
  },
  {
    status: "hibernating",
    conclusion: null,
    phase: "unknown",
    result: null,
  },
])("read a GitHub run with $status and $conclusion at its attempt", readRunState);

/** Read one attempt and compare the address and every field. */
function readRunState({
  status,
  conclusion,
  phase,
  result,
}: {
  /** Supply the status that GitHub shows. */
  readonly status: string;

  /** Supply the conclusion that GitHub shows. */
  readonly conclusion: string | null;

  /** Name the expected phase. */
  readonly phase: string;

  /** Name the expected conclusion. */
  readonly result: string | null;
}) {
  return Effect.gen(
    /** Ask for the attempt once. */
    function* readOnce() {
      const recorded = recordingApi(
        githubRun({
          status,
          conclusion,
        }),
      );

      const run = yield* readRunFrom(recorded.api);

      expectEqual(run, {
        id: "51600000001",
        attempt: 2,
        revision: commit,
        ref: "feature/one",
        workflowId: "466375730",
        repositoryId: "101",
        sourceRepositoryId: "102",
        phase,
        conclusion: result,
      });

      expectEqual(recorded.asked, [
        {
          segments: ["repos", "acme", "widgets", "actions", "runs", "51600000001", "attempts", "2"],
          query: [],
        },
      ]);
    },
  );
}

/** Require a refusal or a run whose commit is not said to lie in the repository of the run. */
function expectForeignSource(
  observed: Result.Result<
    {
      /** Identify the repository that contains the commit. */
      readonly sourceRepositoryId: string;
    },
    unknown
  >,
) {
  const source = Result.isSuccess(observed) ? observed.success.sourceRepositoryId : null;

  expect(source).not.toBe("101");
}

it.effect("never take a deleted fork of GitHub for the repository itself", readDeletedFork);

/** Read a run of the repository itself, then one whose source repository is gone. */
function readDeletedFork() {
  return Effect.gen(
    /** Read both runs. */
    function* readBoth() {
      const own = yield* readRunFrom(
        recordingApi(
          githubRun({
            head_repository: {
              id: 101,
            },
          }),
        ).api,
      );

      expectEqual(own.sourceRepositoryId, "101");

      const orphan = recordingApi(
        githubRun({
          head_repository: null,
        }),
      );

      expectForeignSource(yield* Effect.result(readRunFrom(orphan.api)));
    },
  );
}

it.effect.each([
  {
    name: "with another ID",
    body: githubRun({
      id: 51600000002,
    }),
  },
  {
    name: "of another attempt",
    body: githubRun({
      run_attempt: 1,
    }),
  },
  {
    name: "with a short commit",
    body: githubRun({
      head_sha: "a".repeat(7),
    }),
  },
  {
    name: "in the form of a list",
    body: [githubRun()],
  },
])("refuse a GitHub run $name", refuseRun);

/** Accept the sound run, then refuse the spoiled one. */
function refuseRun({
  body,
}: {
  /** Supply the spoiled answer. */
  readonly body: unknown;
}) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      const sound = yield* readRunFrom(recordingApi(githubRun()).api);

      expectEqual(sound.attempt, 2);

      expectInvalidReport(yield* Effect.result(readRunFrom(recordingApi(body).api)));
    },
  );
}

it.effect.each([
  {
    name: "one segment",
    path: ["acme"],
  },
  {
    name: "three segments",
    path: ["acme", "widgets", "extra"],
  },
])("refuse a GitHub path of $name before a request", refusePath);

/** Accept a sound path, then refuse every read of another one. */
function refusePath({
  path,
}: {
  /** List the unusable segments. */
  readonly path: readonly string[];
}) {
  return Effect.gen(
    /** Read with both paths. */
    function* readBoth() {
      expectEqual(yield* readTipFrom(githubRef("main")), commit);

      const ci = githubProvider();

      const recorded = recordingApi(githubWorkflow());

      expectInvalidReport(yield* Effect.result(ci.workflow(recorded.api, path, workflowSegmentId)));

      expectInvalidReport(yield* Effect.result(ci.tip(recorded.api, path, "main")));

      expectInvalidReport(
        yield* Effect.result(ci.definition(recorded.api, path, workflowPath, commit)),
      );

      expectInvalidReport(yield* Effect.result(ci.run(recorded.api, path, runSegmentId, 1)));

      expectEqual(recorded.asked, []);
    },
  );
}

it("leave a retry and a cancellation of GitHub unbound to an attempt", readLimits);

/** Compare the limits, which a start is not part of. */
function readLimits() {
  expectEqual(
    [...githubProvider().limits],
    [
      ["ci.retry", "attemptUnbound"],
      ["ci.cancel", "attemptUnbound"],
    ],
  );
}

/** Receive the loopback servers of one test. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

const actorId = "ACTOR-owner";

const projectId = "PROJECT-a";

const stage = "STAGE-review";

const launchInputs = {
  operation: "op-1",
  mode: "pass",
};

const firstRun = "51600000001";

const movedCommit = "d".repeat(40);

/** Grant the actor the read of the repository that contains the workflow. */
function grantedFacts() {
  const context = {
    actorId,
    projectId,
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId,
      target: firstSite.alias,
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: firstSite.alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Identify the caller of every step. */
function caller() {
  return {
    actorId,
    projectId,
    facts: Effect.succeed(grantedFacts()),
  };
}

/** Run one step against the verified repository of the workflow. */
function onRepository<A>(
  ci: CiHost,
  step: (verified: VerifiedWrite) => Effect.Effect<A, ReadRefusal>,
) {
  return Effect.gen(
    /** Save the target as a journal would, then verify it and run the step. */
    function* verifyThenRun() {
      const found = yield* lookupRepository(ci.host, {
        ...caller(),
        stage,
        reference: {
          kind: "alias",
          alias: firstSite.alias,
        },
        required: [],
        optional: [],
      });

      const saved: unknown = JSON.parse(JSON.stringify(found));

      return yield* writeWithSaved(ci.host, saved, caller(), {
        provider: ci.provider.provider,
        run: step,
      });
    },
  );
}

/** Send one start of the workflow at `main`. */
function sendLaunch(ci: CiHost) {
  /** Write the start that the provider builds. */
  function write({ api, path }: VerifiedWrite) {
    const request = ci.provider.launch(path, {
      workflowId: ciWorkflow.id,
      ref: "main",
      inputs: launchInputs,
    });

    return api.write(request, Effect.void);
  }

  return onRepository(ci, write);
}

/** Name the run of an accepted answer, or nothing. */
function launchedBy(ci: CiHost, answer: WriteAnswer) {
  return answer.outcome === "accepted" ? ci.provider.launched(answer.body) : undefined;
}

/** Read one attempt of one run. */
function readAttempt(ci: CiHost, id: string, attempt: number) {
  /** Ask the provider for the attempt. */
  function read({ api, path }: VerifiedWrite) {
    return ci.provider.run(api, path, id, attempt);
  }

  return onRepository(ci, read);
}

/** Read the present commit of one branch. */
function readBranch(ci: CiHost, ref: string) {
  /** Ask the provider for the commit. */
  function read({ api, path }: VerifiedWrite) {
    return ci.provider.tip(api, path, ref);
  }

  return onRepository(ci, read);
}

/** Read the bytes of the workflow at one commit. */
function readBytes(ci: CiHost, revision: string) {
  /** Ask the provider for the file. */
  function read({ api, path }: VerifiedWrite) {
    return ci.provider.definition(api, path, ciWorkflow.path, revision);
  }

  return Effect.map(onRepository(ci, read), byteValues);
}

/** Encode a text as the bytes that a definition must give. */
function textBytes(text: string) {
  return Array.from(new TextEncoder().encode(text));
}

/** Turn a scenario into a test body with a fresh controlled host. */
function onHost<E>(form: CiForm, scenario: (ci: CiHost) => Effect.Effect<void, E>) {
  /** Build the host behind the fresh servers. */
  function runScenario(servers: Servers) {
    return scenario(ciHost(servers, form));
  }

  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(repositoryServers(), runScenario));
  };
}

describe.each(["github", "controlled"] as const)(
  "the shared CI contract in the %s form",
  declareContract,
);

/** Declare the cases that every provider must pass, apart from its wire format. */
function declareContract(form: CiForm) {
  it.live("start one run at the present commit of the branch", onHost(form, startOneRun));

  it.live(
    "show the commit of a run whose branch moved before the start",
    onHost(form, startMovedRun),
  );

  it.live("read the definition of each commit", onHost(form, readDefinitions));

  it.live.each([
    {
      phase: "queued",
      conclusion: null,
    },
    {
      phase: "running",
      conclusion: null,
    },
    {
      phase: "completed",
      conclusion: "success",
    },
    {
      phase: "completed",
      conclusion: "failure",
    },
    {
      phase: "completed",
      conclusion: "other",
    },
    {
      phase: "canceled",
      conclusion: null,
    },
    {
      phase: "unknown",
      conclusion: null,
    },
    // GitHub documents no phase between an accepted cancellation and the end.
    ...(form === "controlled"
      ? [
          {
            phase: "stopping",
            conclusion: null,
          } as const,
        ]
      : []),
  ] as const)(
    "read the phase $phase with the conclusion $conclusion",
    /** Run one row against a fresh host. */
    function runPhase(state) {
      return onHost(form, readPhase(state))();
    },
  );

  it.live("never show a newer attempt as an earlier one", onHost(form, readEarlierAttempt));

  it.live.each([
    {
      mode: "lose",
      outcome: "unknown",
      runs: 2,
    },
    {
      mode: "garble",
      outcome: "accepted",
      runs: 2,
    },
    {
      mode: "drop",
      outcome: "unknown",
      runs: 1,
    },
  ] as const)(
    "name no run that the host did not state when the answer is $mode",
    /** Run one row against a fresh host. */
    function runUnstated(row) {
      return onHost(form, launchUnstated(row))();
    },
  );

  it.live("report a refused start as rejected without a run", onHost(form, launchRejected));

  it.live("offer no way to send a retry or a cancellation", onHost(form, listMembers));
}

/** Start the workflow and read the run that the answer names. */
function startOneRun(ci: CiHost) {
  return Effect.gen(
    /** Read the workflow and the branch, start once and read the run. */
    function* startAndRead() {
      /** Ask the provider for the workflow. */
      function readShown({ api, path }: VerifiedWrite) {
        return ci.provider.workflow(api, path, ciWorkflow.id);
      }

      expectEqual(yield* onRepository(ci, readShown), {
        id: ciWorkflow.id,
        path: ciWorkflow.path,
        active: true,
      });

      expectEqual(yield* readBranch(ci, "main"), ciRevisions.main);

      expectEqual(yield* readBranch(ci, "feature/one"), ciRevisions.feature);

      expectEqual(yield* readBranch(ci, "missing"), null);

      const answer = yield* sendLaunch(ci);

      expectEqual(launchedBy(ci, answer), firstRun);

      expectEqual(ci.forge.launches().length, 1);

      expectEqual(ci.forge.runs().length, 1);

      expectEqual(yield* readAttempt(ci, firstRun, 1), {
        id: firstRun,
        attempt: 1,
        revision: ciRevisions.main,
        ref: "main",
        workflowId: ciWorkflow.id,
        repositoryId: ciSite.repositoryId,
        sourceRepositoryId: ciSite.repositoryId,
        phase: "queued",
        conclusion: null,
      });
    },
  );
}

/** Move the branch while the start is on its way. */
function startMovedRun(ci: CiHost) {
  return Effect.gen(
    /** Read the branch, move it at the start and read the run. */
    function* raceTheBranch() {
      /** Put `main` at another commit, as another client could. */
      function moveMain() {
        ci.forge.moveBranch("main", movedCommit);
      }

      ci.forge.onLaunch(moveMain);

      expectEqual(yield* readBranch(ci, "main"), ciRevisions.main);

      const answer = yield* sendLaunch(ci);

      expectEqual(launchedBy(ci, answer), firstRun);

      const run = yield* readAttempt(ci, firstRun, 1);

      expectEqual(run.revision, movedCommit);
    },
  );
}

/** Change and remove the file at one commit and keep it at the other. */
function readDefinitions(ci: CiHost) {
  return Effect.gen(
    /** Read both commits before and after each change. */
    function* readBoth() {
      ci.forge.define(ciRevisions.feature, "name: Prüfung\n");

      expectEqual(yield* readBytes(ci, ciRevisions.main), textBytes(ciDefinition));

      expectEqual(yield* readBytes(ci, ciRevisions.feature), textBytes("name: Prüfung\n"));

      ci.forge.define(ciRevisions.feature, null);

      expectEqual(yield* readBytes(ci, ciRevisions.feature), null);
    },
  );
}

/** Give the scenario that shows one phase of a started run. */
function readPhase({
  phase,
  conclusion,
}: {
  /** Name the phase of the run. */
  readonly phase: CiPhase;

  /** Name how the run ended. */
  readonly conclusion: CiConclusion | null;
}) {
  /** Start a run, set its state and read it. */
  return function scenario(ci: CiHost) {
    return Effect.gen(
      /** Compare the two translated fields. */
      function* readState() {
        yield* sendLaunch(ci);

        ci.forge.setRun(firstRun, {
          phase,
          conclusion,
        });

        const run = yield* readAttempt(ci, firstRun, 1);

        expectEqual([run.phase, run.conclusion], [phase, conclusion]);
      },
    );
  };
}

/** Require a failed read, whichever way the form refuses it. */
function expectFailure(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
  });
}

/** Repeat the run on the host, then ask for the first attempt. */
function readEarlierAttempt(ci: CiHost) {
  return Effect.gen(
    /** Read the newest attempt, then the one before it. */
    function* readBoth() {
      yield* sendLaunch(ci);

      ci.forge.setRun(firstRun, {
        attempt: 2,
      });

      const newest = yield* readAttempt(ci, firstRun, 2);

      expectEqual(newest.attempt, 2);

      expectFailure(yield* Effect.result(readAttempt(ci, firstRun, 1)));
    },
  );
}

/** Give the scenario of a start whose answer states no run. */
function launchUnstated({
  mode,
  outcome,
  runs,
}: {
  /** Say what the host does with the second start. */
  readonly mode: "lose" | "garble" | "drop";

  /** Name the expected outcome of that write. */
  readonly outcome: WriteAnswer["outcome"];

  /** Count the runs after both starts. */
  readonly runs: number;
}) {
  /** Start once with a sound answer, then once without a stated run. */
  return function scenario(ci: CiHost) {
    return Effect.gen(
      /** Compare both answers and count what reached the host. */
      function* startTwice() {
        const sound = yield* sendLaunch(ci);

        expectEqual(launchedBy(ci, sound), firstRun);

        ci.forge.control(mode);

        const answer = yield* sendLaunch(ci);

        expectEqual(answer.outcome, outcome);

        expectEqual(launchedBy(ci, answer), undefined);

        expectEqual(ci.forge.launches().length, 2);

        expectEqual(ci.forge.runs().length, runs);
      },
    );
  };
}

/** Start once, then let the host refuse the next start. */
function launchRejected(ci: CiHost) {
  return Effect.gen(
    /** Compare both answers. */
    function* startTwice() {
      const sound = yield* sendLaunch(ci);

      expectEqual(sound.outcome, "accepted");

      ci.forge.control("reject");

      const answer = yield* sendLaunch(ci);

      expectEqual(answer, {
        outcome: "rejected",
        status: 422,
      });

      expectEqual(ci.forge.runs().length, 1);
    },
  );
}

/** List the members of the provider, which are exactly the ones of the contract. */
function listMembers(ci: CiHost) {
  return Effect.sync(
    /** Compare the sorted keys. */
    function compareKeys() {
      expectEqual(Object.keys(ci.provider).toSorted(), [
        "definition",
        "launch",
        "launched",
        "limits",
        "provider",
        "run",
        "tip",
        "workflow",
      ]);
    },
  );
}

const payloadRepository = {
  apiRoot: "https://git.example.com/api/v3",
  repositoryId: "101",
};

const payloadDigest = "f".repeat(64);

const startTerms = {
  action: "ci.run",
  repository: payloadRepository,
  workflow: {
    id: workflowSegmentId,
    path: workflowPath,
    digest: payloadDigest,
  },
  target: {
    kind: "branch",
    ref: "main",
    revision: commit,
  },
  inputs: launchInputs,
} as const;

const cancelTerms = {
  action: "ci.cancel",
  repository: payloadRepository,
  hostRun: {
    id: runSegmentId,
    attempt: 1,
  },
} as const;

const retryTerms = {
  ...cancelTerms,
  action: "ci.retry",
  scope: {
    kind: "all",
  },
} as const;

/** Show the approved bytes as text. */
function payloadText(terms: CiTerms) {
  return new TextDecoder().decode(ciPayload(terms));
}

it("write the bytes of a start in a fixed order of keys", writeStartBytes);

/** Compare the bytes with a literal text, also for inputs in another order. */
function writeStartBytes() {
  const expected = `{"version":1,"action":"ci.run","repository":{"apiRoot":"https://git.example.com/api/v3","repositoryId":"101"},"workflow":{"id":"466375730","path":".github/workflows/inert.yml","digest":"${payloadDigest}"},"target":{"kind":"branch","ref":"main","revision":"${commit}"},"inputs":[["mode","pass"],["operation","op-1"]],"notices":["branch-can-move"]}`;

  expectEqual(payloadText(startTerms), expected);

  expectEqual(
    payloadText({
      ...startTerms,
      inputs: {
        mode: "pass",
        operation: "op-1",
      },
    }),
    expected,
  );
}

it("write the bytes of a cancellation in a fixed order of keys", writeCancelBytes);

/** Compare the bytes with a literal text. */
function writeCancelBytes() {
  expectEqual(
    payloadText(cancelTerms),
    '{"version":1,"action":"ci.cancel","repository":{"apiRoot":"https://git.example.com/api/v3","repositoryId":"101"},"workflow":null,"target":null,"inputs":null,"hostRun":{"id":"51600000001","attempt":1},"scope":null,"notices":[]}',
  );
}

/** Require equal bytes for equal terms and other bytes for one difference. */
function expectOtherBytes(base: CiTerms, changed: CiTerms) {
  expect(payloadText(structuredClone(base))).toBe(payloadText(base));

  expect(payloadText(changed)).not.toBe(payloadText(base));
}

it.each([
  {
    difference: "host",
    base: startTerms,
    changed: {
      ...startTerms,
      repository: {
        ...payloadRepository,
        apiRoot: "https://lab.example.com/api/v4",
      },
    },
  },
  {
    difference: "repository",
    base: startTerms,
    changed: {
      ...startTerms,
      repository: {
        ...payloadRepository,
        repositoryId: "102",
      },
    },
  },
  {
    difference: "workflow ID",
    base: startTerms,
    changed: {
      ...startTerms,
      workflow: {
        ...startTerms.workflow,
        id: "466375731",
      },
    },
  },
  {
    difference: "path",
    base: startTerms,
    changed: {
      ...startTerms,
      workflow: {
        ...startTerms.workflow,
        path: ".github/workflows/other.yml",
      },
    },
  },
  {
    difference: "digest",
    base: startTerms,
    changed: {
      ...startTerms,
      workflow: {
        ...startTerms.workflow,
        digest: "e".repeat(64),
      },
    },
  },
  {
    difference: "branch",
    base: startTerms,
    changed: {
      ...startTerms,
      target: {
        ...startTerms.target,
        ref: "release",
      },
    },
  },
  {
    difference: "commit",
    base: startTerms,
    changed: {
      ...startTerms,
      target: {
        ...startTerms.target,
        revision: movedCommit,
      },
    },
  },
  {
    difference: "input name",
    base: startTerms,
    changed: {
      ...startTerms,
      inputs: {
        operation: "op-1",
        speed: "pass",
      },
    },
  },
  {
    difference: "input value",
    base: startTerms,
    changed: {
      ...startTerms,
      inputs: {
        ...launchInputs,
        operation: "op-2",
      },
    },
  },
  {
    difference: "action",
    base: cancelTerms,
    changed: retryTerms,
  },
  {
    difference: "wanted run",
    base: cancelTerms,
    changed: {
      ...cancelTerms,
      hostRun: {
        id: "51600000002",
        attempt: 1,
      },
    },
  },
  {
    difference: "attempt",
    base: cancelTerms,
    changed: {
      ...cancelTerms,
      hostRun: {
        id: runSegmentId,
        attempt: 2,
      },
    },
  },
  {
    difference: "scope",
    base: retryTerms,
    changed: {
      ...retryTerms,
      scope: {
        kind: "failed",
      },
    },
  },
] as const)(
  "write other bytes for another $difference",
  /** Compare the two sets of terms. */
  function compareTerms({ base, changed }) {
    expectOtherBytes(base, changed);
  },
);
