import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, type Result } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { gitlab } from "./gitlab.ts";
import {
  repositoryContract,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReply,
} from "./repository-host.ts";

/** Choose what the supplied API does with every read. */
type Outcome =
  /** It answers with this body and no response headers. */
  | {
      /** Supply the parsed body. */
      readonly body: unknown;
    }
  /** It fails with this failure. */
  | RepositoryFailure;

/** Describe one read of the adapter together with the answer that satisfies it. */
type AdapterRead = {
  /** Name the read in test titles. */
  readonly name: string;

  /** Supply a sound body of the host's answer. */
  readonly body: unknown;

  /** List the project path that the read is asked about. */
  readonly path: readonly string[];

  /** List the segments that the read must ask for. */
  readonly segments: readonly string[];

  /** Receive the value that the sound answer stands for. */
  readonly expected: unknown;

  /** Run the read. The account and release reads ignore the path. */
  readonly read: (
    api: RepositoryApi,
    path: readonly string[],
  ) => Effect.Effect<unknown, ReadRefusal>;
};

const instance: RepositoryInstance = {
  id: "host-b",
  webOrigin: "https://lab.example.com",
  apiRoot: "https://lab.example.com/api/v4",
  apiVersion: "v4",
  releases: ["18.6.0"],
  sshHosts: ["ssh.lab.example.com"],
};

const { implementation } = gitlab(instance);

const nestedPath = ["group", "sub", "name"];

const marker = "synthetic-body-marker";

// The global id differs from the number within the project.
const merge = {
  id: 9007,
  iid: 7,
  title: marker,
  source_project_id: 102,
  target_project_id: 101,
};

/** Omit every response header, since GitLab states what is read in the body. */
function noHeader() {
  return null;
}

/** Answer every read alike and record the requested segments. */
function recordingApi(outcome: Outcome) {
  const requests: (readonly string[])[] = [];

  /** Record the segments, then fail or answer as the test chose. */
  function get(segments: readonly string[]) {
    requests.push(segments);

    if (outcome instanceof RepositoryFailure) {
      return Effect.fail(outcome);
    }

    const reply: RepositoryReply = {
      body: outcome.body,
      header: noHeader,
    };

    return Effect.succeed(reply);
  }

  return {
    api: {
      get,
    },
    requests,
  };
}

const releaseRead: AdapterRead = {
  name: "the release",
  body: {
    version: "18.6.0",
    revision: "0000000",
  },
  path: nestedPath,
  segments: ["version"],
  expected: "18.6.0",
  /** Read the installation's release. */
  read: (api) => implementation.release(api),
};

const principalRead: AdapterRead = {
  name: "the principal",
  body: {
    id: 11,
    username: "owner",
  },
  path: nestedPath,
  segments: ["user"],
  expected: "11",
  /** Read the account behind the credential. */
  read: (api) => implementation.principal(api),
};

const repositoryRead: AdapterRead = {
  name: "a project in nested groups",
  body: {
    id: 101,
    path_with_namespace: "group/sub/name",
  },
  path: nestedPath,
  // The whole path is one segment, which the host encodes.
  segments: ["projects", "group/sub/name"],
  expected: "101",
  /** Read the project at a path. */
  read: (api, path) => implementation.repository(api, path),
};

const changeRead: AdapterRead = {
  name: "both projects of a change",
  body: merge,
  path: nestedPath,
  segments: ["projects", "group/sub/name", "merge_requests", "7"],
  expected: {
    kind: "change",
    number: 7,
    sourceRepositoryId: "102",
    targetRepositoryId: "101",
  },
  /** Read merge request 7 of a path. */
  read: (api, path) => implementation.change(api, path, 7),
};

const reads = [releaseRead, principalRead, repositoryRead, changeRead];

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require the listed fields of a value. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Require the very same value, not a rebuilt copy. */
function expectSame(observed: unknown, expected: unknown) {
  expect(observed).toBe(expected);
}

/** Require the adapter to refuse an answer as an invalid report. */
function expectInvalidReport(observed: Result.Result<unknown, ReadRefusal>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RepositoryFailure",
      instance: instance.id,
      reason: "InvalidReport",
    },
  });
}

/** Require that neither rendering of a value quotes the marker. */
function expectUnquoted(observed: unknown) {
  const rendered =
    JSON.stringify(observed) +
    inspect(observed, {
      depth: Infinity,
    });

  expect(rendered).not.toContain(marker);
}

it.effect.each([
  ...reads,
  {
    ...repositoryRead,
    name: "a project directly in its group",
    path: ["acme", "widgets"],
    segments: ["projects", "acme/widgets"],
  },
])(
  "read $name from the documented resource",
  /** Each read asks for one resource and translates its answer. */
  function readDocumentedResource({ body, path, segments, expected, read }) {
    return Effect.gen(
      /** Answer the read, then compare its value and the single request. */
      function* compareReadWithRequest() {
        const { api, requests } = recordingApi({
          body,
        });

        const observed = yield* read(api, path);

        expectEqual(observed, expected);

        expectEqual(requests, [segments]);
      },
    );
  },
);

it.effect(
  "return the number that the merge request answer names",
  /** The host compares the numbers, so the adapter returns the project's own answered number. */
  function readAnsweredNumber() {
    return Effect.gen(
      /** Answer the read of merge request 7 with number 8 and a global ID of 7. */
      function* compareAnsweredNumber() {
        const { api } = recordingApi({
          body: {
            ...merge,
            id: 7,
            iid: 8,
          },
        });

        const observed = yield* changeRead.read(api, nestedPath);

        expectFields(observed, {
          number: 8,
        });
      },
    );
  },
);

/** Drop the target project of the sample merge request. */
function mergeWithoutTarget() {
  const { target_project_id: _target, ...rest } = merge;

  return rest;
}

/** Keep a global id equal to the requested number and drop the number within the project. */
function mergeWithGlobalIdOnly() {
  const { iid: _iid, ...rest } = merge;

  return {
    ...rest,
    id: 7,
  };
}

/** Replace the source project of the sample merge request. */
function mergeFrom(source: unknown) {
  return {
    ...merge,
    source_project_id: source,
  };
}

it.effect.each<[string, unknown]>([
  ["the source of a deleted fork", mergeFrom(null)],
  ["a missing target", mergeWithoutTarget()],
  ["only a global ID equal to the requested number", mergeWithGlobalIdOnly()],
  ["a source ID that is a string", mergeFrom("102")],
  [
    "a target ID that is a string",
    {
      ...merge,
      target_project_id: "101",
    },
  ],
  ["a negative ID", mergeFrom(-102)],
  ["a zero ID", mergeFrom(0)],
  ["a fractional ID", mergeFrom(102.5)],
  ["an ID above the safe integers", mergeFrom(2 ** 53)],
])(
  "refuse a merge request with %s without quoting it",
  /** The sound answer is read, and the one fault makes it an invalid report. */
  function refuseFaultyMerge([_name, body]) {
    return Effect.gen(
      /** Read the sound answer, then require a silent refusal of the faulty one. */
      function* compareWithSoundMerge() {
        const sound = recordingApi({
          body: merge,
        });

        yield* changeRead.read(sound.api, nestedPath);

        const faulty = recordingApi({
          body,
        });

        const observed = yield* Effect.result(changeRead.read(faulty.api, nestedPath));

        expectInvalidReport(observed);

        expectUnquoted(observed);
      },
    );
  },
);

it.effect.each<[string, object]>([
  ["no version", {}],
  [
    "an empty version",
    {
      version: "",
    },
  ],
  [
    "a version that is a number",
    {
      version: 18.6,
    },
  ],
])(
  "refuse a release answer with %s without quoting it",
  /** The sound answer names a release, and the one fault makes it an invalid report. */
  function refuseFaultyRelease([_name, fields]) {
    return Effect.gen(
      /** Read the sound answer, then require a silent refusal of the faulty one. */
      function* compareWithSoundRelease() {
        const sound = recordingApi({
          body: releaseRead.body,
        });

        yield* releaseRead.read(sound.api, nestedPath);

        const faulty = recordingApi({
          body: {
            ...fields,
            revision: marker,
          },
        });

        const observed = yield* Effect.result(releaseRead.read(faulty.api, nestedPath));

        expectInvalidReport(observed);

        expectUnquoted(observed);
      },
    );
  },
);

it.effect.each<[string, object]>([
  ["a missing ID", {}],
  [
    "an ID that is a string",
    {
      id: "101",
    },
  ],
  [
    "a fractional ID",
    {
      id: 101.5,
    },
  ],
  [
    "a zero ID",
    {
      id: 0,
    },
  ],
  [
    "a negative ID",
    {
      id: -101,
    },
  ],
  [
    "an ID above the safe integers",
    {
      id: 2 ** 53,
    },
  ],
])(
  "refuse an account and a project with %s without quoting it",
  /** Each sound answer is read, and the faulty identifier makes it an invalid report. */
  function refuseFaultyIdentity([_name, fields]) {
    return Effect.gen(
      /** Compare both reads that identify someone or something by an ID alone. */
      function* compareWithSoundIdentities() {
        for (const { body, read } of [principalRead, repositoryRead]) {
          const sound = recordingApi({
            body,
          });

          yield* read(sound.api, nestedPath);

          const faulty = recordingApi({
            body: {
              ...fields,
              title: marker,
            },
          });

          const observed = yield* Effect.result(read(faulty.api, nestedPath));

          expectInvalidReport(observed);

          expectUnquoted(observed);
        }
      },
    );
  },
);

it.effect.each<[string, AdapterRead]>([
  ["a project", repositoryRead],
  ["a change", changeRead],
])(
  "refuse to read %s at a path of one segment before a request",
  /** GitLab would read a single numeric segment as the ID of an unrelated project. */
  function refusePathWithoutGroup([_name, { body, read }]) {
    return Effect.gen(
      /** Two segments are read, and one segment sends nothing further. */
      function* compareWithGroupAndName() {
        const { api, requests } = recordingApi({
          body,
        });

        yield* read(api, ["acme", "widgets"]);

        const observed = yield* Effect.result(read(api, ["101"]));

        expectInvalidReport(observed);

        expectEqual(requests.length, 1);
      },
    );
  },
);

it.effect.each(reads)(
  "pass a failure of the API through while reading $name",
  /** The host classifies transport faults, so the adapter must not rename them. */
  function passFailureThrough({ body, path, read }) {
    return Effect.gen(
      /** The read succeeds on an answer and returns the supplied failure otherwise. */
      function* compareSuppliedFailure() {
        const sound = recordingApi({
          body,
        });

        yield* read(sound.api, path);

        const failure = new RepositoryFailure({
          instance: "host-z",
          reason: "Exhausted",
        });

        const observed = yield* Effect.flip(read(recordingApi(failure).api, path));

        expectSame(observed, failure);
      },
    );
  },
);

it(
  "send the token as a private token and name no version in a header",
  /** The API root already selects the version. */
  function selectCredentialHeader() {
    expectEqual(implementation.credential, {
      header: "private-token",
      prefix: "",
    });

    expectEqual(implementation.headers("v4"), {});
  },
);

const mergePage = ["group", "sub", "name", "-", "merge_requests", "7"];

const mergeChange = {
  path: ["group", "sub", "name"],
  number: 7,
};

it.each([
  [mergePage, mergeChange],
  [
    ["acme", "widgets", "-", "merge_requests", "7"],
    {
      path: ["acme", "widgets"],
      number: 7,
    },
  ],
])(
  "read a merge request from %o",
  /** Everything before the dash names the project, however deep its groups are. */
  function readMergePage(segments, expected) {
    expectEqual(implementation.readChange(segments), expected);
  },
);

it.each([
  ["a page without the dash", ["group", "sub", "name", "merge_requests", "7"]],
  ["an issue", ["group", "sub", "name", "-", "issues", "7"]],
  ["the singular route", ["group", "sub", "name", "-", "merge_request", "7"]],
  ["a page below the merge request", [...mergePage, "diffs"]],
  ["number zero", ["group", "name", "-", "merge_requests", "0"]],
  ["a padded number", ["group", "name", "-", "merge_requests", "07"]],
  ["a number with a suffix", ["group", "name", "-", "merge_requests", "7a"]],
  [
    "a number above the safe integers",
    ["group", "name", "-", "merge_requests", "9007199254740993"],
  ],
  ["a missing namespace", ["name", "-", "merge_requests", "7"]],
])(
  "read no change from %s",
  /** The merge request page is recognized, and the altered one is not. */
  function refuseOtherPage(_name, segments) {
    expectEqual(implementation.readChange(mergePage), mergeChange);

    expectEqual(implementation.readChange(segments), undefined);
  },
);

it(
  "register a controlled adapter under the installation's name",
  /** Nobody has observed this adapter against a real installation. */
  function registerControlledAdapter() {
    expectFields(gitlab(instance), {
      adapter: instance.id,
      contract: repositoryContract,
      implementation: {
        name: "gitlab",
        verification: "controlled",
      },
    });
  },
);
