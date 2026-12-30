import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import type { RepositoryInstance } from "../core/repository.ts";
import type { TextChange } from "../core/review-request.ts";
import type { ReviewOpening, ReviewState } from "../policies/review-request.ts";
import { githubReviews } from "./github-review-request.ts";
import { gitlabReviews } from "./gitlab-review-request.ts";
import {
  RepositoryFailure,
  type RepositoryApi,
  type RepositoryQuery,
  type WriteRequest,
} from "./repository-host.ts";
import {
  reviewPayload,
  shownPayload,
  type ReviewPlace,
  type ReviewProvider,
  type ReviewTerms,
} from "./review-request.ts";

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

const gitlabInstance: RepositoryInstance = {
  id: "host-b",
  webOrigin: "https://lab.example.com",
  apiRoot: "https://lab.example.com/api/v4",
  apiVersion: "v4",
  releases: ["18.6.0"],
  sshHosts: ["ssh.lab.example.com"],
};

const sourceCommit = "a".repeat(40);

const targetCommit = "b".repeat(40);

const version = "c".repeat(64);

const markedComment = `<!-- tessera-operation:${"d".repeat(64)} -->`;

const hostText = "synthetic-host-text";

const targetPlace: ReviewPlace = {
  path: ["acme", "widgets"],
  repositoryId: "101",
};

const forkPlace: ReviewPlace = {
  path: ["forker", "widgets"],
  repositoryId: "102",
};

/** Answer the n-th read with the n-th body, repeat the last one and record every read. */
function recordingApi(...bodies: readonly unknown[]) {
  const asked: Asked[] = [];

  /** Record the read, then answer it. */
  function get(segments: readonly string[], query: RepositoryQuery = {}) {
    asked.push({
      segments,
      query: Object.entries(query),
    });

    const body = bodies[Math.min(asked.length, bodies.length) - 1];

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

/** Report that an answer has no header. */
function noHeader() {
  return null;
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

/** Build a pull request as GitHub sends it, with the given fields replaced. */
function githubPull(changes: object = {}) {
  return {
    id: 9007,
    node_id: "PR_synthetic",
    number: 7,
    html_url: "https://git.example.com/acme/widgets/pull/7",
    title: "Add a widget",
    body: "Adds a widget.",
    user: {
      id: 11,
      login: "owner",
    },
    state: "open",
    merged_at: null,
    draft: false,
    locked: false,
    head: githubHead(),
    base: {
      ref: "main",
      sha: targetCommit,
      repo: {
        id: 101,
        full_name: "acme/widgets",
      },
    },
    ...changes,
  };
}

/** Build the source side of a pull request, with the given fields replaced. */
function githubHead(changes: object = {}) {
  return {
    ref: "feature/x",
    sha: sourceCommit,
    repo: {
      id: 102,
      full_name: "forker/widgets",
    },
    ...changes,
  };
}

/** Build a merge request as GitLab sends it, with the given fields replaced. */
function gitlabMerge(changes: object = {}) {
  return {
    id: 9007,
    iid: 7,
    project_id: 101,
    web_url: "https://lab.example.com/acme/widgets/-/merge_requests/7",
    title: "Add a widget",
    description: "Adds a widget.",
    author: {
      id: 11,
      username: "owner",
    },
    state: "opened",
    draft: false,
    merge_status: "checking",
    source_branch: "feature/x",
    target_branch: "main",
    source_project_id: 102,
    target_project_id: 101,
    sha: sourceCommit,
    ...changes,
  };
}

/** Describe the review that both sound answers stand for, apart from its address. */
function reviewAt(url: string, changes: Partial<ReviewState> = {}): ReviewState {
  return {
    id: "9007",
    number: 7,
    url,
    title: "Add a widget",
    body: "Adds a widget.",
    authorId: "11",
    state: "open",
    draft: false,
    source: {
      repositoryId: "102",
      ref: "feature/x",
    },
    head: sourceCommit,
    target: {
      repositoryId: "101",
      ref: "main",
    },
    ...changes,
  };
}

const githubReview = reviewAt("https://git.example.com/acme/widgets/pull/7");

const gitlabReview = reviewAt("https://lab.example.com/acme/widgets/-/merge_requests/7");

/** Describe what one provider asks for and answers. */
type Form = {
  /** Name the provider in test titles. */
  readonly name: string;

  /** Supply the wire format under test. */
  readonly reviews: ReviewProvider;

  /** Build one answer with the given fields replaced. */
  readonly answer: (changes?: object) => object;

  /** Receive the review that the sound answer stands for. */
  readonly expected: ReviewState;

  /** Supply the sound answer for a branch. */
  readonly branch: object;

  /** Supply the sound answer about the repository. */
  readonly repository: object;

  /** Receive the read of the repository. */
  readonly visibilityAsked: Asked;

  /** Receive the read of the branch. */
  readonly tipAsked: Asked;

  /** Receive the read of one review. */
  readonly readAsked: Asked;

  /** Receive the read of the first page of reviews. */
  readonly findAsked: Asked;
};

const githubForm: Form = {
  name: "GitHub",
  reviews: githubReviews(githubInstance),
  answer: githubPull,
  expected: githubReview,
  branch: {
    name: "feature/x",
    commit: {
      sha: sourceCommit,
    },
    protected: false,
  },
  repository: {
    id: 101,
    full_name: "acme/widgets",
    visibility: "private",
  },
  visibilityAsked: {
    segments: ["repos", "acme", "widgets"],
    query: [],
  },
  tipAsked: {
    segments: ["repos", "acme", "widgets", "branches", "feature/x"],
    query: [],
  },
  readAsked: {
    segments: ["repos", "acme", "widgets", "pulls", "7"],
    query: [],
  },
  findAsked: {
    segments: ["repos", "acme", "widgets", "pulls"],
    query: [
      ["head", "forker:feature/x"],
      ["state", "all"],
      ["per_page", "100"],
      ["page", "1"],
    ],
  },
};

const gitlabForm: Form = {
  name: "GitLab",
  reviews: gitlabReviews(gitlabInstance),
  answer: gitlabMerge,
  expected: gitlabReview,
  branch: {
    name: "feature/x",
    commit: {
      id: sourceCommit,
    },
    protected: false,
  },
  repository: {
    id: 101,
    path_with_namespace: "acme/widgets",
    visibility: "private",
  },
  visibilityAsked: {
    segments: ["projects", "acme/widgets"],
    query: [],
  },
  tipAsked: {
    segments: ["projects", "acme/widgets", "repository", "branches", "feature/x"],
    query: [],
  },
  readAsked: {
    segments: ["projects", "acme/widgets", "merge_requests", "7"],
    query: [],
  },
  findAsked: {
    segments: ["projects", "acme/widgets", "merge_requests"],
    query: [
      ["source_branch", "feature/x"],
      ["source_project_id", "102"],
      ["state", "all"],
      ["per_page", "100"],
      ["page", "1"],
    ],
  },
};

const forms: Form[] = [githubForm, gitlabForm];

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require a refused answer that quotes nothing of the host. */
function expectInvalidReport(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RepositoryFailure",
      reason: "InvalidReport",
    },
  });

  expect(
    inspect(observed, {
      depth: Infinity,
    }),
  ).not.toContain(hostText);
}

/** Read review 7 of the target repository from one answer. */
function readOne({ reviews }: Form, body: unknown) {
  return reviews.read(recordingApi(body).api, targetPlace.path, 7);
}

/** Find the reviews of the fork's branch from the given pages. */
function findIn({ reviews }: Form, api: RepositoryApi) {
  return reviews.find(api, targetPlace, forkPlace, "feature/x");
}

it.effect.each(forms)("ask $name for a tip, a review and a list", askForReads);

/** Compare the requests and the results of the three reads. */
function askForReads(form: Form) {
  return Effect.gen(
    /** Read each resource once. */
    function* readEach() {
      const branch = recordingApi(form.branch);

      const tip = yield* form.reviews.tip(branch.api, targetPlace.path, "feature/x");

      expectEqual([tip, branch.asked], [sourceCommit, [form.tipAsked]]);

      const single = recordingApi(form.answer());

      const review = yield* form.reviews.read(single.api, targetPlace.path, 7);

      expectEqual([review, single.asked], [form.expected, [form.readAsked]]);

      const list = recordingApi([form.answer()]);

      const found = yield* findIn(form, list.api);

      expectEqual([found, list.asked], [[form.expected], [form.findAsked]]);
    },
  );
}

it.effect.each(forms)("read who can read a repository of $name", readAudiences);

/** Compare the request, the three words and an unknown one. */
function readAudiences({ reviews, repository, visibilityAsked }: Form) {
  return Effect.gen(
    /** Read each word. */
    function* readWords() {
      for (const visibility of ["public", "internal", "private"]) {
        const sound = recordingApi({
          ...repository,
          visibility,
        });

        const observed = yield* reviews.visibility(
          sound.api,
          targetPlace.path,
          targetPlace.repositoryId,
        );

        expectEqual([observed, sound.asked], [visibility, [visibilityAsked]]);
      }

      const unknown = recordingApi({
        ...repository,
        visibility: hostText,
      }).api;

      expectInvalidReport(
        yield* Effect.result(
          reviews.visibility(unknown, targetPlace.path, targetPlace.repositoryId),
        ),
      );

      // The words of the first loop, under the approved identifier, are the control.
      const another = recordingApi({
        ...repository,
        id: 999,
      }).api;

      expectInvalidReport(
        yield* Effect.result(
          reviews.visibility(another, targetPlace.path, targetPlace.repositoryId),
        ),
      );
    },
  );
}

/** Describe one variant of an answer and the review that it stands for. */
type Variant = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the variant. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Replace fields of the sound answer. */
  readonly changes: object;

  /** Replace fields of the expected review. */
  readonly expected: Partial<ReviewState>;
};

/** Describe one variant of a GitHub answer. */
function githubVariant(name: string, changes: object, expected: Partial<ReviewState>): Variant {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    changes,
    expected,
  };
}

/** Describe one variant of a GitLab answer. */
function gitlabVariant(name: string, changes: object, expected: Partial<ReviewState>): Variant {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    changes,
    expected,
  };
}

const deletedSource = {
  source: {
    repositoryId: null,
    ref: "feature/x",
  },
};

const variants: Variant[] = [
  githubVariant(
    "a closed review",
    {
      state: "closed",
    },
    {
      state: "closed",
    },
  ),
  githubVariant(
    "a merged review",
    {
      state: "closed",
      merged_at: "2026-12-01T00:00:00Z",
    },
    {
      state: "merged",
    },
  ),
  githubVariant(
    "a draft",
    {
      draft: true,
    },
    {
      draft: true,
    },
  ),
  githubVariant(
    "an empty body",
    {
      body: null,
    },
    {
      body: "",
    },
  ),
  githubVariant(
    "a deleted author",
    {
      user: null,
    },
    {
      authorId: null,
    },
  ),
  githubVariant(
    "a deleted source",
    {
      head: githubHead({
        repo: null,
      }),
    },
    deletedSource,
  ),
  gitlabVariant(
    "a closed review",
    {
      state: "closed",
    },
    {
      state: "closed",
    },
  ),
  gitlabVariant(
    "a merged review",
    {
      state: "merged",
    },
    {
      state: "merged",
    },
  ),
  gitlabVariant(
    "a draft with its prefix",
    {
      draft: true,
      title: "Draft: Add a widget",
    },
    {
      draft: true,
    },
  ),
  gitlabVariant(
    "a ready review with the words of the prefix",
    {
      title: "Draft: Add a widget",
    },
    {
      title: "Draft: Add a widget",
    },
  ),
  gitlabVariant(
    "an empty body",
    {
      description: null,
    },
    {
      body: "",
    },
  ),
  gitlabVariant(
    "a deleted author",
    {
      author: null,
    },
    {
      authorId: null,
    },
  ),
  gitlabVariant(
    "a deleted source",
    {
      source_project_id: null,
    },
    deletedSource,
  ),
];

it.effect.each(variants)("read $name from $provider", readVariant);

/** Compare the review of a changed answer. */
function readVariant({ form, changes, expected }: Variant) {
  return Effect.gen(
    /** Read the changed answer. */
    function* readChanged() {
      const review = yield* readOne(form, form.answer(changes));

      expectEqual(review, {
        ...form.expected,
        ...expected,
      });
    },
  );
}

it.effect.each(forms)("report an absent branch of $name as null", readAbsentTip);

/** Compare a refused read with an unreachable host. */
function readAbsentTip({ reviews }: Form) {
  return Effect.gen(
    /** Read the tip twice. */
    function* readTips() {
      const absent = yield* reviews.tip(failingApi("Refused"), targetPlace.path, "feature/x");

      expectEqual(absent, null);

      const unreachable = yield* Effect.result(
        reviews.tip(failingApi("Unavailable"), targetPlace.path, "feature/x"),
      );

      expectFailure(unreachable, "Unavailable");
    },
  );
}

/** Require a failed read for one reason. */
function expectFailure(
  observed: Result.Result<unknown, unknown>,
  reason: RepositoryFailure["reason"],
) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      reason,
    },
  });
}

/** Describe the list entries of one provider that belong to the source branch and that do not. */
type Listing = {
  /** Name the provider. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** List entries in every state and to another target. */
  readonly kept: readonly object[];

  /** List entries of another source repository or branch. */
  readonly left: readonly object[];
};

const listings: Listing[] = [
  {
    name: "GitHub",
    form: githubForm,
    kept: [
      githubPull(),
      githubPull({
        number: 8,
        state: "closed",
        base: {
          ref: "release",
          repo: {
            id: 101,
          },
        },
      }),
      githubPull({
        number: 9,
        state: "closed",
        merged_at: "2026-12-01T00:00:00Z",
      }),
    ],
    left: [
      githubPull({
        head: githubHead({
          repo: {
            id: 999,
          },
        }),
      }),
      githubPull({
        head: githubHead({
          repo: null,
        }),
      }),
      githubPull({
        head: githubHead({
          ref: "feature/y",
        }),
      }),
    ],
  },
  {
    name: "GitLab",
    form: gitlabForm,
    kept: [
      gitlabMerge(),
      gitlabMerge({
        iid: 8,
        state: "closed",
        target_branch: "release",
      }),
      gitlabMerge({
        iid: 9,
        state: "merged",
      }),
    ],
    left: [
      gitlabMerge({
        source_project_id: 999,
      }),
      gitlabMerge({
        source_project_id: null,
      }),
      gitlabMerge({
        source_branch: "feature/y",
      }),
    ],
  },
];

it.effect.each(listings)("keep only the reviews of the source branch from $name", filterList);

/** Compare the numbers of the reviews that remain. */
function filterList({ form, kept, left }: Listing) {
  return Effect.gen(
    /** Mix the foreign entries in front of the own ones. */
    function* findOwn() {
      const found = yield* findIn(form, recordingApi([...left, ...kept]).api);

      expectEqual(found.map(numberOf), [7, 8, 9]);
    },
  );
}

/** Select the number of a review. */
function numberOf({ number }: ReviewState) {
  return number;
}

/** Build one entry of a provider's list with a number. */
function entry(form: Form, number: number) {
  return form.answer({
    number,
    iid: number,
  });
}

/** Build a page of consecutive numbers. */
function page(form: Form, first: number, length: number) {
  return Array.from(
    {
      length,
    },
    /** Number the entry by its position. */
    function entryAt(_value, index) {
      return entry(form, first + index);
    },
  );
}

it.effect.each(forms)("read the next page of $name after a full one", readPages);

/** Compare the pages that were asked for and the order of their reviews. */
function readPages(form: Form) {
  return Effect.gen(
    /** Serve a full page and a short one. */
    function* readTwo() {
      const list = recordingApi(page(form, 1, 100), page(form, 101, 1));

      const found = yield* findIn(form, list.api);

      expectEqual(
        found.map(numberOf),
        Array.from(
          {
            length: 101,
          },
          /** Count from one. */
          function numberAt(_value, index) {
            return index + 1;
          },
        ),
      );

      expectEqual(list.asked.map(pageOf), ["1", "2"]);
    },
  );
}

/** Select the page number of a read, which is the last parameter. */
function pageOf({ query }: Asked) {
  return query.at(-1)?.[1];
}

it.effect.each(forms)("refuse a list of ten full pages from $name", limitPages);

/** Compare nine full pages and a short one with ten full pages. */
function limitPages(form: Form) {
  return Effect.gen(
    /** Read both lists. */
    function* readBoth() {
      const full = page(form, 1, 100);

      const nine = Array.from(
        {
          length: 9,
        },
        /** Repeat the full page. */
        function fullPage() {
          return full;
        },
      );

      const complete = yield* findIn(form, recordingApi(...nine, []).api);

      expectEqual(complete.length, 900);

      expectInvalidReport(yield* Effect.result(findIn(form, recordingApi(full).api)));
    },
  );
}

it.effect.each(forms)(
  "refuse a whole list of $name for one incomplete entry",
  refuseIncompleteEntry,
);

/** Compare a sound list with one that has an entry without its title. */
function refuseIncompleteEntry(form: Form) {
  return Effect.gen(
    /** Read both lists. */
    function* readBoth() {
      const sound = yield* findIn(form, recordingApi([entry(form, 7), entry(form, 8)]).api);

      expectEqual(sound.length, 2);

      const incomplete = [
        entry(form, 7),
        form.answer({
          title: undefined,
        }),
      ];

      expectInvalidReport(yield* Effect.result(findIn(form, recordingApi(incomplete).api)));
    },
  );
}

/** Describe the one fault of an answer. */
type Fault = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the fault. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Replace fields of the sound answer. */
  readonly changes: object;
};

/** Describe a fault of a GitHub answer. */
function githubFault(name: string, changes: object): Fault {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    changes,
  };
}

/** Describe a fault of a GitLab answer. */
function gitlabFault(name: string, changes: object): Fault {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    changes,
  };
}

/** Describe the faults that both providers share, apart from the name of the address field. */
function sharedFaults(
  fault: (name: string, changes: object) => Fault,
  address: string,
  origin: string,
) {
  const { host } = new URL(origin);

  return [
    fault("a missing title", {
      title: undefined,
    }),
    fault("an unsafe ID", {
      id: 2 ** 53,
    }),
    fault("an unknown state", {
      state: hostText,
    }),
    fault("an address of another origin", {
      [address]: `https://${hostText}.test/acme/widgets/7`,
    }),
    fault("an origin that only begins alike", {
      [address]: `${origin}.${hostText}.test/acme/widgets/7`,
    }),
    fault("an address with a user name", {
      [address]: `https://${hostText}@${host}/acme/widgets/7`,
    }),
    fault("an address with a password only", {
      [address]: `https://:${hostText}@${host}/acme/widgets/7`,
    }),
    fault("a script address", {
      [address]: `javascript:${hostText}`,
    }),
  ];
}

const faults: Fault[] = [
  ...sharedFaults(githubFault, "html_url", githubInstance.webOrigin),
  githubFault("another number", {
    number: 8,
    title: hostText,
  }),
  githubFault("a commit that is no ID", {
    head: githubHead({
      sha: hostText,
    }),
  }),
  ...sharedFaults(gitlabFault, "web_url", gitlabInstance.webOrigin),
  gitlabFault("another number", {
    iid: 8,
    title: hostText,
  }),
  gitlabFault("a commit that is no ID", {
    sha: hostText,
  }),
  gitlabFault("the short state locked", {
    state: "locked",
    title: hostText,
  }),
];

it.effect.each(faults)("refuse $name from $provider", refuseFault);

/** Accept the sound answer, then refuse the faulty one. */
function refuseFault({ form, changes }: Fault) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      expectEqual(yield* readOne(form, form.answer()), form.expected);

      expectInvalidReport(yield* Effect.result(readOne(form, form.answer(changes))));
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

/** Accept a sound path, then refuse the three reads of another one. */
function refusePath({ path }: { /** List the unusable segments. */ readonly path: string[] }) {
  return Effect.gen(
    /** Read with the unusable path. */
    function* readUnusable() {
      const { reviews } = githubForm;

      const place = {
        ...targetPlace,
        path,
      };

      yield* reviews.read(recordingApi(githubPull()).api, targetPlace.path, 7);

      const list = recordingApi([]);

      expectInvalidReport(
        yield* Effect.result(reviews.visibility(list.api, path, targetPlace.repositoryId)),
      );

      expectInvalidReport(yield* Effect.result(reviews.tip(list.api, path, "feature/x")));

      expectInvalidReport(yield* Effect.result(reviews.read(list.api, path, 7)));

      expectInvalidReport(
        yield* Effect.result(reviews.find(list.api, place, forkPlace, "feature/x")),
      );

      expectEqual(list.asked, []);
    },
  );
}

/** Describe one opening and the write that it needs. */
type Creation = {
  /** Name the case. */
  readonly name: string;

  /** Supply the wire format. */
  readonly reviews: ReviewProvider;

  /** Name the source repository. */
  readonly source: ReviewPlace;

  /** Say whether the review starts as a draft. */
  readonly draft: boolean;

  /** Receive the exact write. */
  readonly expected: WriteRequest;
};

/** Describe the opening of a GitHub review with the fields that name its source. */
function githubCreation(
  name: string,
  source: ReviewPlace,
  named: WriteRequest["body"],
  draft: boolean,
): Creation {
  return {
    name,
    reviews: githubForm.reviews,
    source,
    draft,
    expected: {
      method: "POST",
      segments: ["repos", "acme", "widgets", "pulls"],
      body: {
        title: "Add a widget",
        ...named,
        base: "main",
        body: "Adds a widget.",
        draft,
        maintainer_can_modify: false,
      },
    },
  };
}

/** Describe the opening of a GitLab review, which is sent to the source project. */
function gitlabCreation(
  name: string,
  source: ReviewPlace,
  project: string,
  draft: boolean,
): Creation {
  return {
    name,
    reviews: gitlabForm.reviews,
    source,
    draft,
    expected: {
      method: "POST",
      segments: ["projects", project, "merge_requests"],
      body: {
        source_branch: "feature/x",
        target_branch: "main",
        target_project_id: 101,
        title: draft ? "Draft: Add a widget" : "Add a widget",
        description: "Adds a widget.",
      },
    },
  };
}

const sameRepository: ReviewPlace = targetPlace;

const renamedFork: ReviewPlace = {
  repositoryId: "103",
  path: ["forker", "renamed"],
};

const fromFork: WriteRequest["body"] = {
  head: "forker:feature/x",
  head_repo: "widgets",
};

const fromRenamedFork: WriteRequest["body"] = {
  head: "forker:feature/x",
  head_repo: "renamed",
};

const fromItself: WriteRequest["body"] = {
  head: "acme:feature/x",
};

const creations: Creation[] = [
  githubCreation("a ready GitHub review from a fork", forkPlace, fromFork, false),
  githubCreation("a GitHub draft from a fork", forkPlace, fromFork, true),
  githubCreation("a GitHub review from a renamed fork", renamedFork, fromRenamedFork, false),
  githubCreation("a GitHub review from itself", sameRepository, fromItself, false),
  gitlabCreation("a ready GitLab review from a fork", forkPlace, "forker/widgets", false),
  gitlabCreation("a GitLab draft from a fork", forkPlace, "forker/widgets", true),
  gitlabCreation("a GitLab review from itself", sameRepository, "acme/widgets", false),
];

/** Describe a reviewed opening of the fork's branch. */
function openingOf(draft: boolean): ReviewOpening {
  return {
    title: "Add a widget",
    body: "Adds a widget.",
    draft,
    head: "ref",
    source: {
      ref: "feature/x",
      revision: sourceCommit,
    },
    target: {
      ref: "main",
      revision: targetCommit,
    },
  };
}

it.each(creations)("build the exact write for $name", buildCreation);

/** Compare the write of an opening. */
function buildCreation({ reviews, source, draft, expected }: Creation) {
  expectEqual(reviews.creation(targetPlace, source, openingOf(draft)), expected);
}

/** Describe one change and the write that it needs. */
type Edit = {
  /** Name the case. */
  readonly name: string;

  /** Supply the wire format. */
  readonly reviews: ReviewProvider;

  /** Supply the present review. */
  readonly review: ReviewState;

  /** Supply the change. */
  readonly change: TextChange;

  /** Receive the exact write. */
  readonly expected: WriteRequest;
};

/** Describe a change of a GitHub review. */
function githubEdit(name: string, draft: boolean, change: TextChange): Edit {
  return {
    name,
    reviews: githubForm.reviews,
    review: {
      ...githubReview,
      draft,
    },
    change,
    expected: {
      method: "PATCH",
      segments: ["repos", "acme", "widgets", "pulls", "7"],
      body: {
        [change.field]: change.value,
      },
    },
  };
}

/** Describe a change of a GitLab review with the body that it sends. */
function gitlabEdit(
  name: string,
  draft: boolean,
  change: TextChange,
  body: WriteRequest["body"],
): Edit {
  return {
    name,
    reviews: gitlabForm.reviews,
    review: {
      ...gitlabReview,
      draft,
    },
    change,
    expected: {
      method: "PUT",
      segments: ["projects", "acme/widgets", "merge_requests", "7"],
      body,
    },
  };
}

const newTitle: TextChange = {
  field: "title",
  value: "New title",
};

const newBody: TextChange = {
  field: "body",
  value: "New body",
};

const edits: Edit[] = [
  githubEdit("the title of a GitHub review", false, newTitle),
  githubEdit("the title of a GitHub draft", true, newTitle),
  githubEdit("the body of a GitHub review", false, newBody),
  gitlabEdit("the title of a ready GitLab review", false, newTitle, {
    title: "New title",
  }),
  gitlabEdit("the title of a GitLab draft", true, newTitle, {
    title: "Draft: New title",
  }),
  gitlabEdit("the body of a ready GitLab review", false, newBody, {
    description: "New body",
  }),
  gitlabEdit("the body of a GitLab draft", true, newBody, {
    description: "New body",
  }),
];

it.each(edits)("change only one field for $name", buildEdit);

/** Compare the write of a change. */
function buildEdit({ reviews, review, change, expected }: Edit) {
  expectEqual(reviews.edit(targetPlace.path, review, change), expected);
}

it.each(forms)("decode the answer of a $name write like a read", decodeAnswer);

/** Compare a sound answer with other forms. */
function decodeAnswer({ reviews, answer, expected }: Form) {
  expectEqual(reviews.decode(answer()), expected);

  expectEqual(
    [
      reviews.decode({
        message: hostText,
      }),
      reviews.decode(null),
      reviews.decode(hostText),
    ],
    [undefined, undefined, undefined],
  );
}

const openingTerms: ReviewTerms = {
  kind: "open",
  sourceRepositoryId: "102",
  targetRepositoryId: "101",
  visibility: "private",
  opening: openingOf(false),
};

const ownOpeningTerms: ReviewTerms = {
  ...openingTerms,
  sourceRepositoryId: "101",
};

/** Write out the approved text of an opening. */
function openingTextOf(sourceRepository: string, notices: string, visibility = "private") {
  return (
    `{"version":2,"action":"review.open","sourceRepository":"${sourceRepository}",` +
    `"sourceRef":"feature/x","sourceRevision":"${sourceCommit}","targetRepository":"101",` +
    `"visibility":"${visibility}",` +
    `"targetRef":"main","targetRevision":"${targetCommit}","title":"Add a widget",` +
    `"body":"Adds a widget.","draft":false,"head":"ref","notices":[${notices}]}`
  );
}

const ownNotices = '"moving-head","duplicate-race","repository-by-name","readers-can-change"';

const crossNotices = `${ownNotices},"source-by-owner"`;

const openingText = openingTextOf("102", crossNotices);

const ownOpeningText = openingTextOf("101", ownNotices);

/** Describe the terms of a change of review 7. */
function updateTerms(change: TextChange): ReviewTerms {
  return {
    kind: "update",
    targetRepositoryId: "101",
    visibility: "private",
    number: 7,
    version,
    change,
  };
}

/** Write out the approved text of a change of review 7. */
function updateText(field: string, value: string, visibility = "private") {
  return (
    '{"version":2,"action":"review.update","targetRepository":"101",' +
    `"visibility":"${visibility}","number":7,` +
    `"field":"${field}","value":"${value}","expected":"${version}",` +
    '"notices":["unconditional-edit","repository-by-name","readers-can-change"]}'
  );
}

/** Read approved bytes as text. */
function textOf(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes);
}

it("write the approved bytes of an opening and of a change in a fixed order", writeApprovedBytes);

/** Compare both payloads with their written-out text. */
function writeApprovedBytes() {
  expectEqual(textOf(reviewPayload(openingTerms)), openingText);

  expectEqual(textOf(reviewPayload(ownOpeningTerms)), ownOpeningText);

  expectEqual(textOf(reviewPayload(updateTerms(newTitle))), updateText("title", "New title"));
}

it.each(["public", "internal"] as const)(
  "name %s readers in the approved bytes of both writes",
  writeNamedReaders,
);

/** Compare the payloads of other readers with their written-out text, which has another digest. */
function writeNamedReaders(visibility: "public" | "internal") {
  const opening: ReviewTerms = {
    ...openingTerms,
    visibility,
  };

  const update: ReviewTerms = {
    ...updateTerms(newTitle),
    visibility,
  };

  expectEqual(
    [textOf(reviewPayload(opening)), textOf(reviewPayload(update))],
    [openingTextOf("102", crossNotices, visibility), updateText("title", "New title", visibility)],
  );
}

/** Describe a review that shows an approved write, and single differences from it. */
type Shown = {
  /** Name the approved write. */
  readonly name: string;

  /** Supply the approved terms. */
  readonly terms: ReviewTerms;

  /** Supply the review that shows the write. */
  readonly review: ReviewState;

  /** Receive the approved text. */
  readonly text: string;

  /** List reviews that each differ in one approved field. */
  readonly others: readonly Partial<ReviewState>[];
};

const otherRepositories: readonly Partial<ReviewState>[] = [
  {
    target: {
      repositoryId: "999",
      ref: "main",
    },
  },
  {
    target: {
      repositoryId: null,
      ref: "main",
    },
  },
];

const shownWrites: Shown[] = [
  {
    name: "an opening",
    terms: openingTerms,
    review: {
      ...githubReview,
      body: `Adds a widget.\n\n${markedComment}`,
    },
    text: openingText,
    others: [
      ...otherRepositories,
      {
        source: {
          repositoryId: "999",
          ref: "feature/x",
        },
      },
      deletedSource,
      {
        source: {
          repositoryId: "102",
          ref: "feature/y",
        },
      },
      {
        target: {
          repositoryId: "101",
          ref: "release",
        },
      },
      {
        title: "Another title",
      },
      {
        body: `Another body\n\n${markedComment}`,
      },
      {
        draft: true,
      },
    ],
  },
  {
    name: "an opening within one repository",
    terms: ownOpeningTerms,
    review: {
      ...githubReview,
      body: `Adds a widget.\n\n${markedComment}`,
      source: {
        repositoryId: "101",
        ref: "feature/x",
      },
    },
    text: ownOpeningText,
    others: [
      {
        source: {
          repositoryId: "102",
          ref: "feature/x",
        },
      },
      deletedSource,
    ],
  },
  {
    name: "a changed title",
    terms: updateTerms(newTitle),
    review: {
      ...githubReview,
      title: "New title",
      body: "A body that nobody approved.",
    },
    text: updateText("title", "New title"),
    others: [
      ...otherRepositories,
      {
        number: 8,
      },
      {
        title: "Another title",
      },
    ],
  },
  {
    name: "a changed body",
    terms: updateTerms(newBody),
    review: {
      ...githubReview,
      title: "A title that nobody approved",
      body: `New body\n\n${markedComment}`,
    },
    text: updateText("body", "New body"),
    others: [
      ...otherRepositories,
      {
        number: 8,
      },
      {
        body: `Another body\n\n${markedComment}`,
      },
    ],
  },
];

it.each(shownWrites)("show the approved bytes only for $name as approved", compareShown);

/** Require equal bytes for the approved review and other bytes for each difference. */
function compareShown({ terms, review, text, others }: Shown) {
  expectEqual(textOf(shownPayload(terms, review)), text);

  for (const other of others) {
    expectOtherText(
      textOf(
        shownPayload(terms, {
          ...review,
          ...other,
        }),
      ),
      text,
    );
  }
}

/** Require another text than the approved one. */
function expectOtherText(observed: string, approved: string) {
  expect(observed).not.toBe(approved);
}
