import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { TargetRules } from "../policies/change-merge.ts";
import {
  mergeBranches,
  mergeChange,
  mergeCheck,
  mergeHost,
  mergeRevisions,
  mergeSite,
  type MergeForm,
  type MergeHost,
} from "./change-merge-fixture.ts";
import { mergePayload, type MergePayloadTerms, type MergeTerms } from "./change-merge.ts";
import {
  firstSite,
  repositoryServers,
  routes,
  success,
  type Answer,
} from "./repository-host-fixture.ts";
import {
  lookupRepository,
  RepositoryFailure,
  writeWithSaved,
  type ReadRefusal,
  type VerifiedWrite,
} from "./repository-host.ts";

/** Receive the loopback servers of one test. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

const forms = ["github", "controlled"] as const;

const actorId = "ACTOR-owner";

const projectId = "PROJECT-a";

const stage = "STAGE-review";

/** Match a digest of the rules, whose canonical text each provider chooses. */
const anyDigest: unknown = expect.stringMatching(/^[0-9a-f]{64}$/u);

/** Hold the rules of the seeded host in the words of the decision. */
const seedRules = {
  upToDate: true,
  checks: [mergeCheck],
  approvals: 1,
  resolvedDiscussions: true,
  methods: ["merge"],
  queue: false,
  bypass: "never",
  digest: anyDigest,
};

/** Hold the state of the seeded change. */
const seedState = {
  state: "open",
  draft: false,
  mergeable: true,
  head: mergeRevisions.head,
  sourceRepositoryId: mergeSite.repositoryId,
  targetBranch: mergeBranches.target,
  targetTip: mergeRevisions.target,
  merged: null,
};

/** Grant the actor the read of the repository that contains the change. */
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

/** Run one step in a new session against the verified repository of the change. */
function onRepository<A>(
  merge: MergeHost,
  step: (verified: VerifiedWrite) => Effect.Effect<A, ReadRefusal>,
) {
  return Effect.gen(
    /** Save the target as a journal would, then verify it and run the step. */
    function* verifyThenRun() {
      const found = yield* lookupRepository(merge.host, {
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

      return yield* writeWithSaved(merge.host, saved, caller(), {
        provider: merge.provider.provider,
        run: step,
      });
    },
  );
}

/** Read the rules of the target branch. */
function readRules(merge: MergeHost) {
  /** Ask the provider for the rules. */
  function read({ api, path }: VerifiedWrite) {
    return merge.provider.rules(api, path, mergeBranches.target);
  }

  return onRepository(merge, read);
}

/** Read the present state of the change. */
function readState(merge: MergeHost) {
  /** Ask the provider for the change. */
  function read({ api, path }: VerifiedWrite) {
    return merge.provider.state(api, path, mergeChange);
  }

  return onRepository(merge, read);
}

/** Read whether the head contains the tip. */
function readContains(merge: MergeHost, head: string, tip: string) {
  /** Ask the provider for the relation of both commits. */
  function read({ api, path }: VerifiedWrite) {
    return merge.provider.contains(api, path, head, tip);
  }

  return onRepository(merge, read);
}

/** Read one commit. */
function readCommit(merge: MergeHost, revision: string) {
  /** Ask the provider for the commit. */
  function read({ api, path }: VerifiedWrite) {
    return merge.provider.commit(api, path, revision);
  }

  return onRepository(merge, read);
}

/** Turn a scenario into a test body with a fresh controlled host. */
function onHost<E>(
  form: MergeForm,
  scenario: (merge: MergeHost, servers: Servers) => Effect.Effect<void, E>,
) {
  /** Build the host behind the fresh servers. */
  function runScenario(servers: Servers) {
    return scenario(mergeHost(servers, form), servers);
  }

  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(repositoryServers(), runScenario));
  };
}

describe.each(forms)("the rules of the target in the %s form", declareRules);

/** Declare how every provider reads the rules of a branch. */
function declareRules(form: MergeForm) {
  it.live("give every rule of the seeded branch", onHost(form, readSeedRules));

  it.live.each([
    {
      name: "a head that may lack the tip",
      change: {
        upToDate: false,
      },
      shown: {
        upToDate: false,
      },
    },
    {
      name: "a bypass at any time",
      change: {
        bypass: "always",
      },
      shown: {
        bypass: "possible",
      },
    },
    {
      name: "a bypass for changes only",
      change: {
        bypass: "changes",
      },
      shown: {
        bypass: "possible",
      },
    },
    {
      name: "a bypass that the host does not tell",
      change: {
        bypass: "untold",
      },
      shown: {
        bypass: "unknown",
      },
    },
    {
      name: "no required approval",
      change: {
        approvals: 0,
      },
      shown: {
        approvals: 0,
      },
    },
    {
      name: "two required approvals",
      change: {
        approvals: 2,
      },
      shown: {
        approvals: 2,
      },
    },
    {
      // GitHub enforces the present tip only together with a required check.
      name: "no required check",
      change: {
        checks: [],
      },
      shown: {
        checks: [],
        upToDate: false,
      },
    },
    {
      name: "a check without a producer",
      change: {
        checks: [
          {
            name: mergeCheck.name,
            producerId: null,
          },
        ],
      },
      shown: {
        checks: [
          {
            name: mergeCheck.name,
            producerId: null,
          },
        ],
      },
    },
    {
      name: "unresolved discussions",
      change: {
        resolvedDiscussions: false,
      },
      shown: {
        resolvedDiscussions: false,
      },
    },
    {
      name: "another set of methods",
      change: {
        methods: ["squash"],
      },
      shown: {
        methods: ["squash"],
      },
    },
    {
      name: "a queue",
      change: {
        queue: true,
      },
      shown: {
        queue: true,
      },
    },
    // No field shows the withdrawal of approvals, so only the digest can tell it.
    {
      name: "approvals that survive a new head",
      change: {
        dismissStale: false,
      },
      shown: {},
    },
  ] as const)(
    "change only the affected fields and the digest for $name",
    /** Run one changed rule against a fresh host. */
    function runChangedRule({ change, shown }) {
      /** Read the rules before and after the change. */
      const scenario = Effect.fn(function* (merge: MergeHost) {
        const before = yield* readRules(merge);

        merge.forge.rule(change);

        const after = yield* readRules(merge);

        expect([after, after.digest === before.digest]).toEqual([
          {
            ...seedRules,
            ...shown,
          },
          false,
        ]);
      });

      return onHost(form, scenario)();
    },
  );

  it.live("give the same rules for another order of the checks", onHost(form, readReordered));
}

/** Read the rules before a test changes one. */
const readSeedRules = Effect.fn(function* (merge: MergeHost) {
  const rules = yield* readRules(merge);

  expect(rules).toEqual(seedRules);
});

/** Show two checks in both orders. The seeded rules serve as the control of the digest. */
const readReordered = Effect.fn(function* (merge: MergeHost) {
  const other = {
    name: "build",
    producerId: mergeCheck.producerId,
  };

  const seeded = yield* readRules(merge);

  merge.forge.rule({
    checks: [mergeCheck, other],
  });

  const first = yield* readRules(merge);

  merge.forge.rule({
    checks: [other, mergeCheck],
  });

  const second = yield* readRules(merge);

  expect([second.digest === first.digest, first.digest === seeded.digest]).toEqual([true, false]);
});

describe.each(forms)("the state of the change in the %s form", declareState);

/** Declare how every provider reads the change, its target and their histories. */
function declareState(form: MergeForm) {
  it.live("give the whole state of the seeded change", onHost(form, readSeedState));

  it.live.each([
    {
      name: "a draft",
      update: {
        draft: true,
      },
      shown: {
        draft: true,
      },
    },
    {
      name: "a closed change",
      update: {
        closed: true,
      },
      // GitHub shows no answer about a conflict for a change that has ended.
      shown: {
        state: "closed",
        mergeable: form === "github" ? null : true,
      },
    },
    {
      name: "a conflict",
      update: {
        mergeable: false,
      },
      shown: {
        mergeable: false,
      },
    },
    {
      name: "a conflict that is not computed",
      update: {
        mergeable: null,
      },
      shown: {
        mergeable: null,
      },
    },
    {
      name: "a change from a fork",
      update: {
        sourceRepositoryId: "102",
      },
      shown: {
        sourceRepositoryId: "102",
      },
    },
    {
      name: "a change from a deleted fork",
      update: {
        sourceRepositoryId: null,
      },
      shown: {
        sourceRepositoryId: null,
      },
    },
  ])(
    "show $name",
    /** Run one update against a fresh host. */
    function runUpdate({ update, shown }) {
      /** Update the change, then read it. */
      const scenario = Effect.fn(function* (merge: MergeHost) {
        merge.forge.update(mergeChange, update);

        const state = yield* readState(merge);

        expect(state).toEqual({
          ...seedState,
          ...shown,
        });
      });

      return onHost(form, scenario)();
    },
  );

  it.live.each([
    {
      name: "an account",
      account: "41",
    },
    {
      name: "a deleted account",
      account: null,
    },
  ])(
    "show a change that was merged by $name",
    /** Run one merge outside Tessera against a fresh host. */
    function runMerged({ account }) {
      /** Merge by hand, then read the change. */
      const scenario = Effect.fn(function* (merge: MergeHost) {
        const revision = merge.forge.mergeByHand(mergeChange, account);

        const state = yield* readState(merge);

        expect(state).toEqual({
          ...seedState,
          state: "merged",
          mergeable: form === "github" ? null : true,
          targetTip: revision,
          merged: {
            revision,
            by: account,
          },
        });
      });

      return onHost(form, scenario)();
    },
  );

  it.live("show the head after a push", onHost(form, readPushedHead));

  it.live("show the present tip of a target that moved", onHost(form, readMovedTip));

  it.live("find the tip and the head itself in the head", onHost(form, readContainedTip));

  it.live("not find a newer tip in the head", onHost(form, readMissingTip));
}

/** Read the change before a test touches it. */
const readSeedState = Effect.fn(function* (merge: MergeHost) {
  const state = yield* readState(merge);

  expect(state).toEqual(seedState);
});

/** Push to the change, then read it. */
const readPushedHead = Effect.fn(function* (merge: MergeHost) {
  const head = merge.forge.push(mergeChange);

  const state = yield* readState(merge);

  expect(state).toEqual({
    ...seedState,
    head,
  });
});

/** Advance the target, whose older tip the change of GitHub still names as its base. */
const readMovedTip = Effect.fn(function* (merge: MergeHost) {
  const targetTip = merge.forge.advance(mergeBranches.target);

  const state = yield* readState(merge);

  expect(state).toEqual({
    ...seedState,
    targetTip,
  });
});

/** Compare the seeded head with its target and with itself. */
const readContainedTip = Effect.fn(function* (merge: MergeHost) {
  const { head, target } = mergeRevisions;

  const contained = [
    yield* readContains(merge, head, target),
    yield* readContains(merge, head, head),
  ];

  expect(contained).toEqual([true, true]);
});

/** Compare the head with the old and the new tip. */
const readMissingTip = Effect.fn(function* (merge: MergeHost) {
  const { head, target } = mergeRevisions;

  const newer = merge.forge.advance(mergeBranches.target);

  const contained = [
    yield* readContains(merge, head, target),
    yield* readContains(merge, head, newer),
  ];

  expect(contained).toEqual([true, false]);
});

/** Hold the terms of a merge of the seeded head. */
const seedTerms: MergeTerms = {
  change: mergeChange,
  head: mergeRevisions.head,
  title: "Merge the sample change",
  message: "Reviewed for the sample project.\n\nTessera-Operation: OPERATION-1",
};

/** Hold the whole message of the commit that these terms create. */
const seedMessage = `${seedTerms.title}\n\n${seedTerms.message}`;

/** Name the address and the body of the merge in each form. */
const writeByForm = {
  github: {
    address: `${routes.github.change(mergeSite.path, Number(mergeChange))}/merge`,
    body: {
      sha: seedTerms.head,
      merge_method: "merge",
      commit_title: seedTerms.title,
      commit_message: seedTerms.message,
    },
  },
  controlled: {
    address: `${routes.controlled.change(mergeSite.path, Number(mergeChange))}/land`,
    body: {
      at: seedTerms.head,
      note: seedMessage,
    },
  },
};

/** Send one merge as the provider builds it. A rejection of the host is part of the answer. */
function sendMerge(merge: MergeHost, terms: MergeTerms) {
  /** Write once. */
  function write({ api, path }: VerifiedWrite) {
    return api.write(merge.provider.merge(path, terms), Effect.void);
  }

  return onRepository(merge, write);
}

/** Read the commit that an accepted write names, or nothing. */
function mergedRevision(merge: MergeHost, sent: Effect.Success<ReturnType<typeof sendMerge>>) {
  return sent.outcome === "accepted" ? merge.provider.merged(sent.body) : undefined;
}

describe.each(forms)("the write of a merge in the %s form", declareWrite);

/** Declare what every provider sends and what the host does with it. */
function declareWrite(form: MergeForm) {
  it.live("send one request for the approved head", onHost(form, readSentRequest));

  it.live("create the commit with the approved message", onHost(form, readCreatedCommit));

  it.live("be refused for another head", onHost(form, sendOtherHead));

  it.live("be refused after the target moved", onHost(form, sendAfterMove));
}

/** Send the seeded terms and read what arrived at the host. */
const readSentRequest = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  const expected = writeByForm[merge.provider.provider === "github" ? "github" : "controlled"];

  yield* sendMerge(merge, seedTerms);

  const sent = merge.forge.merges().map(
    /** Keep the method, the address and the body. */
    function toSent({ method, path, body }) {
      const parsed: unknown = JSON.parse(body);

      return {
        method,
        path,
        body: parsed,
      };
    },
  );

  expect(sent).toEqual([
    {
      method: "PUT",
      path: `${new URL(servers.first.apiRoot).pathname}${expected.address}`,
      body: expected.body,
    },
  ]);
});

/** Merge, then read the commit that the answer names. */
const readCreatedCommit = Effect.fn(function* (merge: MergeHost) {
  const sent = yield* sendMerge(merge, seedTerms);

  const revision = merge.forge.tip(mergeBranches.target);

  const head = yield* readCommit(merge, mergeRevisions.head);

  const commit = yield* readCommit(merge, revision);

  expect([mergedRevision(merge, sent), commit]).toEqual([
    revision,
    {
      revision,
      parents: [mergeRevisions.target, mergeRevisions.head],
      tree: head?.tree,
      message: seedMessage,
    },
  ]);
});

/** Name a head that the change does not have. The test of one request is the control. */
const sendOtherHead = Effect.fn(function* (merge: MergeHost) {
  const sent = yield* sendMerge(merge, {
    ...seedTerms,
    head: mergeRevisions.target,
  });

  expect([sent.outcome, merge.forge.tip(mergeBranches.target)]).toEqual([
    "rejected",
    mergeRevisions.target,
  ]);
});

/** Move the target between the last read and the arrival of the write. */
const sendAfterMove = Effect.fn(function* (merge: MergeHost) {
  let moved = "";

  merge.forge.onMerge(
    /** Advance the target as another client could. */
    function moveTarget() {
      moved = merge.forge.advance(mergeBranches.target);
    },
  );

  const sent = yield* sendMerge(merge, seedTerms);

  expect([sent.outcome, merge.forge.tip(mergeBranches.target)]).toEqual(["rejected", moved]);
});

/** Hold the accepted answer of each form, whose commit is the seeded head. */
const acceptedAnswers = {
  github: {
    sha: mergeRevisions.head,
    merged: true,
    message: "Pull Request successfully merged",
  },
  controlled: {
    landed: mergeRevisions.head,
  },
};

describe.each(forms)("the answer to a merge in the %s form", declareResult);

/** Declare which answers prove a merge. */
function declareResult(form: MergeForm) {
  it.live("name the commit of an accepted answer", onHost(form, readAcceptedAnswer));

  it.live.each([
    {
      name: "an entry into a queue",
      body: {
        message: "Pull Request added to the merge queue",
      },
    },
    {
      name: "a commit without the word that it merged",
      body: {
        sha: mergeRevisions.head,
      },
    },
    {
      name: "a commit that did not merge",
      body: {
        sha: mergeRevisions.head,
        merged: false,
        message: "Pull Request was not merged",
      },
    },
    {
      name: "a text in place of the commit",
      body: {
        sha: "main",
        merged: true,
        landed: "main",
      },
    },
    {
      name: "no body",
      body: undefined,
    },
  ])(
    "name nothing for $name",
    /** Read one answer that proves no merge. */
    function runAnswer({ body }) {
      /** Ask the provider about the answer. */
      const scenario = Effect.fn(function* (merge: MergeHost) {
        yield* Effect.void;

        expect(merge.provider.merged(body)).toBe(undefined);
      });

      return onHost(form, scenario)();
    },
  );

  it.live("give null for a commit that is absent", onHost(form, readAbsentCommit));
}

/** Ask the provider about the accepted answer of its form. */
const readAcceptedAnswer = Effect.fn(function* (merge: MergeHost) {
  yield* Effect.void;

  const answer = acceptedAnswers[merge.provider.provider === "github" ? "github" : "controlled"];

  expect(merge.provider.merged(answer)).toBe(mergeRevisions.head);
});

/** Ask for a commit that the host does not contain. The test of the write reads present ones. */
const readAbsentCommit = Effect.fn(function* (merge: MergeHost) {
  const commit = yield* readCommit(merge, "f".repeat(40));

  expect(commit).toBe(null);
});

/** Hold the terms of one payload. */
const payloadTerms: MergePayloadTerms = {
  repository: {
    apiRoot: "https://api.github.example",
    repositoryId: mergeSite.repositoryId,
  },
  candidate: {
    change: mergeChange,
    head: mergeRevisions.head,
    targetBranch: mergeBranches.target,
    targetTip: mergeRevisions.target,
    method: "merge",
    rulesDigest: "a".repeat(64),
    reviews: [],
  },
  checks: [
    {
      kind: "check",
      appId: mergeCheck.producerId,
      name: mergeCheck.name,
    },
    {
      kind: "status",
      context: "license",
      creatorId: "41",
    },
  ],
  message: {
    title: seedTerms.title,
    message: "Reviewed for the sample project.",
  },
};

/** Read the bytes of a payload as text. */
function payloadText(terms: MergePayloadTerms) {
  return new TextDecoder().decode(mergePayload(terms));
}

/** Replace fields of the candidate of the payload. */
function withCandidate(changes: Partial<MergePayloadTerms["candidate"]>): MergePayloadTerms {
  return {
    ...payloadTerms,
    candidate: {
      ...payloadTerms.candidate,
      ...changes,
    },
  };
}

/** Replace the required checks of the payload. */
function withChecks(checks: MergePayloadTerms["checks"]): MergePayloadTerms {
  return {
    ...payloadTerms,
    checks,
  };
}

describe("the bytes that an approval of a merge covers", declarePayload);

/** Declare the fixed form of the payload. */
function declarePayload() {
  it("write every field in a fixed order with the notices", readPayload);

  it("write every field of a required job, and null for each one that is absent", readJobPayload);

  it.each([
    {
      name: "the API root",
      other: {
        ...payloadTerms,
        repository: {
          ...payloadTerms.repository,
          apiRoot: "https://api.other.example",
        },
      },
    },
    {
      name: "the repository",
      other: {
        ...payloadTerms,
        repository: {
          ...payloadTerms.repository,
          repositoryId: "102",
        },
      },
    },
    {
      name: "the change",
      other: withCandidate({
        change: "8",
      }),
    },
    {
      name: "the head",
      other: withCandidate({
        head: mergeRevisions.target,
      }),
    },
    {
      name: "the target branch",
      other: withCandidate({
        targetBranch: "release",
      }),
    },
    {
      name: "the target tip",
      other: withCandidate({
        targetTip: mergeRevisions.head,
      }),
    },
    {
      name: "the method",
      other: withCandidate({
        method: "squash",
      }),
    },
    {
      name: "the digest of the rules",
      other: withCandidate({
        rulesDigest: "b".repeat(64),
      }),
    },
    {
      name: "a review",
      other: withCandidate({
        reviews: ["501"],
      }),
    },
    {
      name: "a required check",
      other: withChecks([]),
    },
    {
      name: "the workflow of a check",
      other: withChecks([
        {
          kind: "check",
          appId: mergeCheck.producerId,
          name: mergeCheck.name,
          workflow: {
            path: ".github/workflows/scan.yml",
            event: "pull_request",
          },
        },
        {
          kind: "status",
          context: "license",
          creatorId: "41",
        },
      ]),
    },
    {
      name: "the title",
      other: {
        ...payloadTerms,
        message: {
          ...payloadTerms.message,
          title: "Another title",
        },
      },
    },
    {
      name: "the text",
      other: {
        ...payloadTerms,
        message: {
          ...payloadTerms.message,
          message: "Another text",
        },
      },
    },
  ])(
    "give other bytes for another value of $name",
    /** Compare the payload with one that differs in one field. */
    function compareBytes({ other }) {
      expect(payloadText(other)).not.toBe(payloadText(payloadTerms));
    },
  );
}

/** Compare the whole text, because the order of its keys is part of the contract. */
function readPayload() {
  const expected = JSON.stringify({
    version: 1,
    action: "change.merge",
    repository: payloadTerms.repository,
    change: mergeChange,
    method: "merge",
    head: mergeRevisions.head,
    target: {
      branch: mergeBranches.target,
      tip: mergeRevisions.target,
    },
    rulesDigest: "a".repeat(64),
    reviews: [],
    checks: [
      {
        kind: "check",
        appId: mergeCheck.producerId,
        name: mergeCheck.name,
        workflow: null,
      },
      {
        kind: "status",
        context: "license",
        creatorId: "41",
      },
    ],
    message: payloadTerms.message,
    notices: ["target-history-changes", "workflows-can-start", "issues-can-close"],
  });

  expect(payloadText(payloadTerms)).toBe(expected);
}

/**
 * Require every field of a required job in the approved bytes, or another job could satisfy an
 * approval that was given earlier.
 */
function readJobPayload() {
  const terms = withChecks([
    {
      kind: "job",
      name: "required",
      source: "merge_request_event",
      projectId: "91",
      through: [
        {
          job: "child",
        },
        {
          job: "deploy",
          projectId: "92",
        },
      ],
      configPath: "ci/main.yml",
    },
    {
      kind: "job",
      name: "test",
      source: "push",
    },
  ]);

  const expected = JSON.stringify([
    {
      kind: "job",
      name: "required",
      source: "merge_request_event",
      projectId: "91",
      through: [
        {
          job: "child",
          projectId: null,
        },
        {
          job: "deploy",
          projectId: "92",
        },
      ],
      configPath: "ci/main.yml",
    },
    {
      kind: "job",
      name: "test",
      source: "push",
      projectId: null,
      through: null,
      configPath: null,
    },
  ]);

  expect(payloadText(terms)).toContain(`"checks":${expected}`);
}

const githubStore = routes.github.repository(mergeSite.path);

const branchRulesRoute = `${githubStore}/rules/branches/${mergeBranches.target}?per_page=100&page=1`;

/** Name the route of one ruleset of GitHub. */
function rulesetRoute(id: number) {
  return `${githubStore}/rulesets/${id}`;
}

/** Show the source of a rule as GitHub does. */
function source(id: number) {
  return {
    ruleset_id: id,
    ruleset_source_type: "Repository",
    ruleset_source: mergeSite.path.join("/"),
  };
}

/** Show a rule about reviews and methods of one ruleset. */
function reviewRule(id: number, approvals: number, methods: readonly string[]) {
  return {
    type: "pull_request",
    ...source(id),
    parameters: {
      required_approving_review_count: approvals,
      dismiss_stale_reviews_on_push: true,
      required_review_thread_resolution: true,
      allowed_merge_methods: methods,
    },
  };
}

/** Show a rule about checks of one ruleset. */
function checkRule(id: number, strict: boolean, names: readonly string[]) {
  /** Require one check of the scanner. */
  function required(context: string) {
    return {
      context,
      integration_id: Number(mergeCheck.producerId),
    };
  }

  return {
    type: "required_status_checks",
    ...source(id),
    parameters: {
      strict_required_status_checks_policy: strict,
      required_status_checks: names.map(required),
    },
  };
}

/** Show a ruleset that the account cannot bypass. */
function ruleset(id: number) {
  return {
    id,
    name: "target",
    target: "branch",
    source_type: "Repository",
    source: mergeSite.path.join("/"),
    enforcement: "active",
    current_user_can_bypass: "never",
  };
}

const firstRuleset = 8_800_001;

const secondRuleset = 8_800_002;

/** Hold the rules of the seeded branch, spread as the seed of the host spreads them. */
const seedBranchRules = [
  reviewRule(firstRuleset, 1, ["merge"]),
  checkRule(firstRuleset, true, [mergeCheck.name]),
];

/** Serve these rules of the branch and both rulesets. */
function serveRules(servers: Servers, rules: readonly unknown[]) {
  servers.first.answer(branchRulesRoute, success(rules));

  servers.first.answer(rulesetRoute(secondRuleset), success(ruleset(secondRuleset)));
}

/** Order two checks by their names. */
function byName(left: TargetRules["checks"][number], right: TargetRules["checks"][number]) {
  return left.name.localeCompare(right.name);
}

describe("the rulesets of GitHub", declareRulesets);

/** Declare how the adapter joins the rules that several rulesets give a branch. */
function declareRulesets() {
  it.live("join several rules of one type", onHost("github", readJoinedRules));

  it.live("ignore a strict rule without a check", onHost("github", readEmptyStrictRule));

  it.live("change only the digest for an unknown rule", onHost("github", readUnknownRule));

  it.live.each([403, 404])(
    "report an unknown bypass for a ruleset that answers %d",
    /** Run one unreadable ruleset against a fresh host. */
    function runUnreadable(status) {
      /** Read the rules before and after the ruleset is closed to the account. */
      const scenario = Effect.fn(function* (merge: MergeHost, servers: Servers) {
        const before = yield* readRules(merge);

        servers.first.answer(rulesetRoute(firstRuleset), refusedWith(status));

        const after = yield* readRules(merge);

        expect([before.bypass, after]).toEqual([
          "never",
          {
            ...seedRules,
            bypass: "unknown",
          },
        ]);
      });

      return onHost("github", scenario)();
    },
  );

  it.live("ask for every named ruleset once", onHost("github", readRulesetRequests));

  it.live("read every page of the rules", onHost("github", readSecondPage));

  it.live("require no present tip for a branch without a rule", onHost("github", readNoRule));
}

/** Spread one kind of rule over two rulesets. */
const readJoinedRules = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  serveRules(servers, [
    reviewRule(firstRuleset, 1, ["merge", "squash"]),
    reviewRule(secondRuleset, 2, ["merge", "rebase"]),
    checkRule(firstRuleset, false, [mergeCheck.name]),
    checkRule(secondRuleset, true, [mergeCheck.name, "build"]),
  ]);

  const rules = yield* readRules(merge);

  expect({
    ...rules,
    checks: rules.checks.toSorted(byName),
  }).toEqual({
    ...seedRules,
    approvals: 2,
    checks: [
      {
        name: "build",
        producerId: mergeCheck.producerId,
      },
      mergeCheck,
    ],
  });
});

/** Put the strict policy beside the required check instead of on it. GitHub enforces neither tip. */
const readEmptyStrictRule = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  serveRules(servers, [
    reviewRule(firstRuleset, 1, ["merge"]),
    checkRule(firstRuleset, false, [mergeCheck.name]),
    checkRule(secondRuleset, true, []),
  ]);

  const rules = yield* readRules(merge);

  expect(rules).toEqual({
    ...seedRules,
    upToDate: false,
  });
});

/** Add a rule that the adapter cannot know. An approval of the earlier rules must not cover it. */
const readUnknownRule = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  const before = yield* readRules(merge);

  serveRules(servers, [
    ...seedBranchRules,
    {
      type: "rule_of_a_later_release",
      ...source(firstRuleset),
      parameters: {
        anything: true,
      },
    },
  ]);

  const after = yield* readRules(merge);

  expect([before, after, after.digest === before.digest]).toEqual([seedRules, seedRules, false]);
});

/** Name two rulesets in three rules and count the requests for them. */
const readRulesetRequests = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  serveRules(servers, [...seedBranchRules, reviewRule(secondRuleset, 1, ["merge"])]);

  yield* readRules(merge);

  const asked = servers.first
    .requests()
    .map(
      /** Keep the address. */
      function toPath({ path }) {
        return path;
      },
    )
    .filter(
      /** Match the address of a ruleset. */
      function isRuleset(path) {
        return path.includes("/rulesets/");
      },
    )
    .toSorted();

  const root = new URL(servers.first.apiRoot).pathname;

  expect(asked).toEqual([
    `${root}${rulesetRoute(firstRuleset)}`,
    `${root}${rulesetRoute(secondRuleset)}`,
  ]);
});

/** Put the only rule about checks behind a full first page. */
const readSecondPage = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  const firstPage = Array.from(
    {
      length: 100,
    },
    /** Repeat the rule about reviews, which adds nothing. */
    function repeatReviewRule() {
      return reviewRule(firstRuleset, 1, ["merge"]);
    },
  );

  const next = `<${servers.first.apiRoot}${githubStore}/rules/branches/main?per_page=100&page=2>; rel="next"`;

  servers.first.answer(
    branchRulesRoute,
    success(firstPage, {
      link: next,
    }),
  );

  servers.first.answer(
    branchRulesRoute.replace(/page=1$/u, "page=2"),
    success([checkRule(firstRuleset, true, [mergeCheck.name])]),
  );

  const rules = yield* readRules(merge);

  expect(rules).toEqual(seedRules);
});

/** Show a branch that no rule protects. */
const readNoRule = Effect.fn(function* (merge: MergeHost, servers: Servers) {
  serveRules(servers, []);

  const rules = yield* readRules(merge);

  expect(rules.upToDate).toBe(false);
});

/** Refuse a request with a status, whose text Tessera does not read. */
function refusedWith(status: number): Answer {
  return {
    status,
    headers: {},
    body: {
      message: "Refused",
    },
  };
}

/** Name the route whose answer each read depends on. */
const readRoutes = {
  github: {
    rules: branchRulesRoute,
    state: routes.github.change(mergeSite.path, Number(mergeChange)),
    contains: `${githubStore}/compare/${mergeRevisions.target}...${mergeRevisions.head}`,
    commit: `${githubStore}/git/commits/${mergeRevisions.head}`,
  },
  controlled: {
    rules: `${routes.controlled.repository(mergeSite.path)}/guards/${mergeBranches.target}`,
    state: routes.controlled.change(mergeSite.path, Number(mergeChange)),
    contains: `${routes.controlled.repository(mergeSite.path)}/ancestry/${mergeRevisions.target}/${mergeRevisions.head}`,
    commit: `${routes.controlled.repository(mergeSite.path)}/commits/${mergeRevisions.head}`,
  },
};

/** Name the outcome of a read: a value, or the reason of its refusal. */
function outcomeOf<
  A,
  E extends {
    /** Name the kind of the failure. */
    readonly _tag: string;
  },
>(reading: Effect.Effect<A, E>) {
  return Effect.match(reading, {
    /** A value of any form counts. */
    onSuccess: function asValue() {
      return "value";
    },
    /** Name the reason of the session, or else the kind of the failure. */
    onFailure: function asReason(failure) {
      return failure instanceof RepositoryFailure ? failure.reason : failure._tag;
    },
  });
}

/** Read the rules of the seeded branch. */
function rulesOutcome(merge: MergeHost) {
  return outcomeOf(readRules(merge));
}

/** Read the seeded change. */
function stateOutcome(merge: MergeHost) {
  return outcomeOf(readState(merge));
}

/** Compare the seeded head with its target. */
function containsOutcome(merge: MergeHost) {
  return outcomeOf(readContains(merge, mergeRevisions.head, mergeRevisions.target));
}

/** Read the seeded head. */
function commitOutcome(merge: MergeHost) {
  return outcomeOf(readCommit(merge, mergeRevisions.head));
}

/** Run each read of the contract against the seeded host. */
const reads = {
  rules: rulesOutcome,
  state: stateOutcome,
  contains: containsOutcome,
  commit: commitOutcome,
};

/** List every answer that refuses a read. */
const refusedAnswers = [
  {
    answer: "401",
    reply: refusedWith(401),
    reason: "Refused",
  },
  {
    answer: "403",
    reply: refusedWith(403),
    reason: "Refused",
  },
  {
    answer: "404",
    reply: refusedWith(404),
    reason: "Refused",
  },
  {
    answer: "another form",
    reply: success({}),
    reason: "InvalidReport",
  },
];

/**
 * Pair every read with every refusing answer. A commit is absent for any refusal of the session,
 * so only its other form is a failure.
 */
const refusedReads = (["rules", "state", "contains", "commit"] as const).flatMap(
  /** Pair one read with its answers. */
  function pairRead(read) {
    return refusedAnswers
      .filter(
        /** Leave out the statuses that mean an absent commit. */
        function isFailure({ reason }) {
          return read !== "commit" || reason === "InvalidReport";
        },
      )
      .map(
        /** Name the pair. */
        function toPair(refused) {
          return {
            read,
            ...refused,
          };
        },
      );
  },
);

describe.each(forms)("a refused read in the %s form", declareRefusedReads);

/** Declare that no refused answer gives a value. */
function declareRefusedReads(form: MergeForm) {
  it.live.each([401, 403, 404])(
    "give null for a commit whose read answers %d",
    /** Run one refused commit against a fresh host. */
    function runRefusedCommit(status) {
      /** Read the seeded head once as served, then with the refusing answer. */
      const scenario = Effect.fn(function* (merge: MergeHost, servers: Servers) {
        const served = yield* readCommit(merge, mergeRevisions.head);

        servers.first.answer(readRoutes[form].commit, refusedWith(status));

        const refused = yield* readCommit(merge, mergeRevisions.head);

        expect([served?.revision, refused]).toEqual([mergeRevisions.head, null]);
      });

      return onHost(form, scenario)();
    },
  );

  it.live.each(refusedReads)(
    "give no value for $read after $answer",
    /** Run one refused read against a fresh host. */
    function runRefused({ read, reply, reason }) {
      /** Read once as served, then with the refusing answer. */
      const scenario = Effect.fn(function* (merge: MergeHost, servers: Servers) {
        const served = yield* reads[read](merge);

        servers.first.answer(readRoutes[form][read], reply);

        const refused = yield* reads[read](merge);

        expect([served, refused]).toEqual(["value", reason]);
      });

      return onHost(form, scenario)();
    },
  );
}

describe.each(forms)("the writes of the %s form", declareOnlyWrite);

/** Declare that no step of the contract changes anything but by the one merge. */
function declareOnlyWrite(form: MergeForm) {
  it.live("send nothing but the merge", onHost(form, readEveryWrite));
}

/** Use every function of the provider around one merge and list what was not a read. */
const readEveryWrite = Effect.fn(function* (merge: MergeHost) {
  yield* readRules(merge);

  yield* readState(merge);

  yield* readContains(merge, mergeRevisions.head, mergeRevisions.target);

  yield* sendMerge(merge, seedTerms);

  yield* readCommit(merge, merge.forge.tip(mergeBranches.target));

  yield* readState(merge);

  const written = merge.forge.merges().map(
    /** Keep the method and the last part of the address. */
    function toWrite({ method, path }) {
      return [method, path.split("/").at(-1)];
    },
  );

  expect(written).toEqual([["PUT", merge.provider.provider === "github" ? "merge" : "land"]]);
});
