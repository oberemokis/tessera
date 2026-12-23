import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, type Result } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import { github } from "./github.ts";
import {
  repositoryContract,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryApi,
  type RepositoryReply,
} from "./repository-host.ts";

/** Describe one successful answer that a test supplies. */
type Reply = {
  /** Supply the parsed body. */
  readonly body: unknown;

  /** Supply the response headers under lowercase names. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Choose what the supplied API does with every read. */
type Outcome =
  /** It answers with this reply. */
  | Reply
  /** It fails with this failure. */
  | RepositoryFailure;

/** Describe one read of the adapter together with the answer that satisfies it. */
type AdapterRead = {
  /** Name the read in test titles. */
  readonly name: string;

  /** Supply a sound answer of the host. */
  readonly reply: Reply;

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
  id: "host-a",
  webOrigin: "https://git.example.com",
  apiRoot: "https://git.example.com/api/v3",
  apiVersion: "2022-11-28",
  releases: ["3.19.0"],
  sshHosts: ["ssh.example.com"],
};

const { implementation } = github(instance);

const samplePath = ["acme", "widgets"] as const;

const marker = "synthetic-body-marker";

const account = {
  id: 11,
  login: "owner",
};

const repositoryBody = {
  id: 101,
  full_name: "acme/widgets",
};

const pull = {
  number: 7,
  title: marker,
  head: {
    repo: {
      id: 102,
    },
  },
  base: {
    repo: {
      id: 101,
    },
  },
};

/** Build a reply that finds its headers by case-insensitive name. */
function replyOf({ body, headers = {} }: Reply): RepositoryReply {
  /** Read one header, or null when the answer omits it. */
  function header(name: string) {
    return headers[name.toLowerCase()] ?? null;
  }

  return {
    body,
    header,
  };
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

    return Effect.succeed(replyOf(outcome));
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
  reply: {
    body: account,
    headers: {
      "x-github-enterprise-version": "3.19.0",
    },
  },
  segments: ["user"],
  expected: "3.19.0",
  /** Read the installation's release. */
  read: (api) => implementation.release(api),
};

const principalRead: AdapterRead = {
  name: "the principal",
  reply: {
    body: account,
  },
  segments: ["user"],
  expected: "11",
  /** Read the account behind the credential. */
  read: (api) => implementation.principal(api),
};

const repositoryRead: AdapterRead = {
  name: "the repository",
  reply: {
    body: repositoryBody,
  },
  segments: ["repos", "acme", "widgets"],
  expected: "101",
  /** Read the repository at a path. */
  read: (api, path) => implementation.repository(api, path),
};

const changeRead: AdapterRead = {
  name: "both repositories of a change",
  reply: {
    body: pull,
  },
  segments: ["repos", "acme", "widgets", "pulls", "7"],
  expected: {
    kind: "change",
    number: 7,
    sourceRepositoryId: "102",
    targetRepositoryId: "101",
  },
  /** Read pull request 7 of a path. */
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

/** Require the adapter to refuse an answer or a path as an invalid report. */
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

it.effect.each(reads)(
  "read $name from the documented resource",
  /** Each read asks for one resource and translates its answer. */
  function readDocumentedResource({ reply, segments, expected, read }) {
    return Effect.gen(
      /** Answer the read, then compare its value and the single request. */
      function* compareReadWithRequest() {
        const { api, requests } = recordingApi(reply);

        const observed = yield* read(api, samplePath);

        expectEqual(observed, expected);

        expectEqual(requests, [segments]);
      },
    );
  },
);

it.effect(
  "report no release when the account answer has no release header",
  /** Only the header of an Enterprise Server names a release. */
  function readAbsentRelease() {
    return Effect.gen(
      /** The header yields a release, and its absence yields null. */
      function* compareReleaseHeader() {
        const named = yield* releaseRead.read(recordingApi(releaseRead.reply).api, samplePath);

        expectEqual(named, "3.19.0");

        const unnamed = yield* releaseRead.read(recordingApi(principalRead.reply).api, samplePath);

        expectEqual(unnamed, null);
      },
    );
  },
);

it.effect(
  "return the number that the pull request answer names",
  /** The host compares the numbers, so the adapter must not replace the answered one. */
  function readAnsweredNumber() {
    return Effect.gen(
      /** Answer the read of pull request 7 with number 8. */
      function* compareAnsweredNumber() {
        const { api } = recordingApi({
          body: {
            ...pull,
            number: 8,
          },
        });

        const observed = yield* changeRead.read(api, samplePath);

        expectFields(observed, {
          number: 8,
        });
      },
    );
  },
);

/** Replace the source side of the sample pull request. */
function pullFrom(repo: unknown) {
  return {
    ...pull,
    head: {
      repo,
    },
  };
}

/** Replace the target side of the sample pull request. */
function pullInto(repo: unknown) {
  return {
    ...pull,
    base: {
      repo,
    },
  };
}

/** Drop the target side of the sample pull request. */
function pullWithoutBase() {
  const { base: _base, ...rest } = pull;

  return rest;
}

it.effect.each<[string, unknown]>([
  ["the head of a deleted fork", pullFrom(null)],
  ["a missing base", pullWithoutBase()],
  [
    "a source ID that is a string",
    pullFrom({
      id: "102",
    }),
  ],
  [
    "a target ID that is a string",
    pullInto({
      id: "101",
    }),
  ],
  [
    "a negative ID",
    pullFrom({
      id: -102,
    }),
  ],
  [
    "a zero ID",
    pullFrom({
      id: 0,
    }),
  ],
  [
    "a fractional ID",
    pullFrom({
      id: 102.5,
    }),
  ],
  [
    "an ID above the safe integers",
    pullFrom({
      id: 2 ** 53,
    }),
  ],
])(
  "refuse a pull request with %s without quoting it",
  /** The sound answer is read, and the one fault makes it an invalid report. */
  function refuseFaultyPull([_name, body]) {
    return Effect.gen(
      /** Read the sound answer, then require a silent refusal of the faulty one. */
      function* compareWithSoundPull() {
        yield* changeRead.read(recordingApi(changeRead.reply).api, samplePath);

        const faulty = recordingApi({
          body,
        });

        const observed = yield* Effect.result(changeRead.read(faulty.api, samplePath));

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
  "refuse an account and a repository with %s without quoting it",
  /** Each sound answer is read, and the faulty identifier makes it an invalid report. */
  function refuseFaultyIdentity([_name, fields]) {
    return Effect.gen(
      /** Compare both reads that identify someone or something by an ID alone. */
      function* compareWithSoundIdentities() {
        for (const { reply, read } of [principalRead, repositoryRead]) {
          yield* read(recordingApi(reply).api, samplePath);

          const faulty = recordingApi({
            body: {
              ...fields,
              title: marker,
            },
          });

          const observed = yield* Effect.result(read(faulty.api, samplePath));

          expectInvalidReport(observed);

          expectUnquoted(observed);
        }
      },
    );
  },
);

it.effect.each<[string, AdapterRead, readonly string[]]>([
  ["a repository path of one segment", repositoryRead, ["widgets"]],
  ["a repository path with a group in front", repositoryRead, ["group", "acme", "widgets"]],
  ["a change path of one segment", changeRead, ["widgets"]],
  ["a change path with a group in front", changeRead, ["group", "acme", "widgets"]],
])(
  "refuse %s before a request",
  /** GitHub addresses a repository by an owner and a name only. */
  function refusePathOfAnotherDepth([_name, { reply, read }, path]) {
    return Effect.gen(
      /** Two segments are read, and another depth sends nothing further. */
      function* compareWithOwnerAndName() {
        const { api, requests } = recordingApi(reply);

        yield* read(api, samplePath);

        const observed = yield* Effect.result(read(api, path));

        expectInvalidReport(observed);

        expectEqual(requests.length, 1);
      },
    );
  },
);

it.effect.each(reads)(
  "pass a failure of the API through while reading $name",
  /** The host classifies transport faults, so the adapter must not rename them. */
  function passFailureThrough({ reply, read }) {
    return Effect.gen(
      /** The read succeeds on an answer and returns the supplied failure otherwise. */
      function* compareSuppliedFailure() {
        yield* read(recordingApi(reply).api, samplePath);

        const failure = new RepositoryFailure({
          instance: "host-z",
          reason: "Exhausted",
        });

        const observed = yield* Effect.flip(read(recordingApi(failure).api, samplePath));

        expectSame(observed, failure);
      },
    );
  },
);

/** Spell a header name in lowercase, because HTTP ignores its case. */
function lowercaseName([name, value]: [string, string]): [string, string] {
  return [name.toLowerCase(), value];
}

it.each(["2022-11-28", "2026-03-10"])(
  "ask for API version %s and send the credential as a bearer token",
  /** The configured version and the media type travel beside the credential. */
  function selectVersionAndCredential(version) {
    expectEqual(implementation.credential, {
      header: "authorization",
      prefix: "Bearer ",
    });

    expectFields(
      Object.fromEntries(Object.entries(implementation.headers(version)).map(lowercaseName)),
      {
        "x-github-api-version": version,
        accept: "application/vnd.github+json",
      },
    );
  },
);

const pullPage = ["acme", "widgets", "pull", "7"];

const pullChange = {
  path: ["acme", "widgets"],
  number: 7,
};

it(
  "read a pull request from the segments of its page",
  /** The owner and name precede the marker and the number. */
  function readPullPage() {
    expectEqual(implementation.readChange(pullPage), pullChange);
  },
);

it.each([
  ["the plural route", ["acme", "widgets", "pulls", "7"]],
  ["an issue", ["acme", "widgets", "issues", "7"]],
  ["a page below the pull request", ["acme", "widgets", "pull", "7", "files"]],
  ["number zero", ["acme", "widgets", "pull", "0"]],
  ["a padded number", ["acme", "widgets", "pull", "07"]],
  ["a number with a suffix", ["acme", "widgets", "pull", "7a"]],
  ["a number above the safe integers", ["acme", "widgets", "pull", "9007199254740993"]],
  ["a missing owner", ["widgets", "pull", "7"]],
  ["a group in front", ["group", "acme", "widgets", "pull", "7"]],
])(
  "read no change from %s",
  /** The pull request page is recognized, and the altered one is not. */
  function refuseOtherPage(_name, segments) {
    expectEqual(implementation.readChange(pullPage), pullChange);

    expectEqual(implementation.readChange(segments), undefined);
  },
);

it(
  "register a live adapter under the installation's name",
  /** Only GitHub's own two addresses with an observed API version count as live. */
  function registerLiveAdapter() {
    const ownService: RepositoryInstance = {
      ...instance,
      webOrigin: "https://github.com",
      apiRoot: "https://api.github.com",
    };

    for (const apiVersion of ["2022-11-28", "2026-03-10"]) {
      const observed = {
        ...ownService,
        apiVersion,
      };

      expectFields(github(observed), {
        adapter: ownService.id,
        contract: repositoryContract,
        implementation: {
          name: "github",
          verification: "live",
        },
      });
    }

    const untested: readonly RepositoryInstance[] = [
      instance,
      {
        ...ownService,
        apiRoot: instance.apiRoot,
      },
      {
        ...ownService,
        webOrigin: instance.webOrigin,
      },
      {
        ...ownService,
        apiVersion: "2099-01-01",
      },
    ];

    for (const other of untested) {
      expectFields(github(other), {
        implementation: {
          name: "github",
          verification: "controlled",
        },
      });
    }
  },
);
