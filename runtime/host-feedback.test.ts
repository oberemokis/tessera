import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import type { DiffRevision, FeedbackKind, LinePosition } from "../core/host-feedback.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import type {
  ChangedFile,
  ShownChange,
  ShownComment,
  ShownIssue,
} from "../policies/host-feedback.ts";
import { githubFeedback } from "./github-feedback.ts";
import { gitlabFeedback } from "./gitlab-feedback.ts";
import {
  feedbackNotices,
  feedbackPayload,
  shownPayload,
  type FeedbackProvider,
  type FeedbackTarget,
  type FeedbackTerms,
} from "./host-feedback.ts";
import {
  RepositoryFailure,
  type RepositoryApi,
  type RepositoryQuery,
  type WriteRequest,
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

const gitlabInstance: RepositoryInstance = {
  id: "host-b",
  webOrigin: "https://lab.example.com",
  apiRoot: "https://lab.example.com/api/v4",
  apiVersion: "v4",
  releases: ["18.6.0"],
  sshHosts: ["ssh.lab.example.com"],
};

const headCommit = "a".repeat(40);

const baseCommit = "b".repeat(40);

const startCommit = "c".repeat(40);

const hostText = "synthetic-host-text";

const repositoryId = "101";

const path = ["acme", "widgets"];

const githubPage = "https://git.example.com/acme/widgets";

const gitlabPage = "https://lab.example.com/acme/widgets/-";

const patch = "@@ -3,3 +5,3 @@\n a\n-b\n+c\n d";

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

/** Describe one read and its parameters. */
function askedFor(segments: readonly string[], query: Asked["query"] = []): Asked {
  return {
    segments,
    query,
  };
}

/** Name the parameters of one page of a list. */
function pageQuery(page: string): Asked["query"] {
  return [
    ["per_page", "100"],
    ["page", page],
  ];
}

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

/** Build a GitHub issue as the host sends it, with the given fields replaced. */
function githubIssue(changes: object = {}) {
  return {
    id: 8001,
    number: 7,
    html_url: `${githubPage}/issues/7`,
    title: "A widget breaks",
    state: "open",
    locked: false,
    ...changes,
  };
}

/** Build a GitLab issue as the host sends it, with the given fields replaced. */
function gitlabIssue(changes: object = {}) {
  return {
    id: 8001,
    iid: 7,
    web_url: `${gitlabPage}/issues/7`,
    title: "A widget breaks",
    state: "opened",
    discussion_locked: false,
    confidential: false,
    ...changes,
  };
}

/** Build a pull request as GitHub sends it, with the given fields replaced. */
function githubPull(changes: object = {}) {
  return {
    id: 9007,
    number: 7,
    html_url: `${githubPage}/pull/7`,
    title: "Add a widget",
    state: "open",
    merged_at: null,
    locked: false,
    head: {
      ref: "feature/x",
      sha: headCommit,
    },
    base: {
      ref: "main",
      sha: baseCommit,
      repo: {
        id: 101,
      },
    },
    ...changes,
  };
}

/** Build a merge request as GitLab sends it, with the given fields replaced. */
function gitlabMerge(changes: object = {}) {
  return {
    id: 9007,
    iid: 7,
    web_url: `${gitlabPage}/merge_requests/7`,
    title: "Add a widget",
    state: "opened",
    discussion_locked: null,
    target_project_id: 101,
    diff_refs: {
      head_sha: headCommit,
      base_sha: baseCommit,
      start_sha: startCommit,
    },
    ...changes,
  };
}

/** Build one changed file of GitHub. */
function githubFile(changes: object = {}) {
  return {
    filename: "src/a.ts",
    status: "modified",
    patch,
    ...changes,
  };
}

/** Build one changed file of GitLab. */
function gitlabFile(changes: object = {}) {
  return {
    old_path: "src/a.ts",
    new_path: "src/a.ts",
    renamed_file: false,
    too_large: false,
    collapsed: false,
    diff: patch,
    ...changes,
  };
}

/** Build a general comment of GitHub. */
function githubGeneral(changes: object = {}) {
  return {
    id: 5001,
    html_url: `${githubPage}/issues/7#issuecomment-5001`,
    user: {
      id: 11,
      login: "owner",
    },
    body: "A note.",
    ...changes,
  };
}

/** Build a line comment of GitHub. */
function githubLine(changes: object = {}) {
  return {
    id: 5001,
    html_url: `${githubPage}/pull/7#discussion_r5001`,
    user: {
      id: 11,
    },
    body: "A note.",
    path: "src/a.ts",
    line: 6,
    original_line: 6,
    original_commit_id: headCommit,
    side: "RIGHT",
    subject_type: "line",
    ...changes,
  };
}

/** Build a general note of GitLab. */
function gitlabNote(changes: object = {}) {
  return {
    id: 5001,
    type: null,
    author: {
      id: 11,
      username: "owner",
    },
    body: "A note.",
    system: false,
    internal: false,
    ...changes,
  };
}

/** Name the lines and the head of a GitLab note on a diff. */
function gitlabPlace(oldLine: number | null, newLine: number | null) {
  return {
    position_type: "text",
    head_sha: headCommit,
    base_sha: baseCommit,
    start_sha: startCommit,
    old_path: "src/a.ts",
    new_path: "src/a.ts",
    old_line: oldLine,
    new_line: newLine,
  };
}

/** Build a note of GitLab on a line, with the given fields replaced. */
function gitlabDiffNote(changes: object = {}) {
  return gitlabNote({
    type: "DiffNote",
    position: gitlabPlace(null, 6),
    ...changes,
  });
}

/** Name one line at the approved head. */
function linePosition(side: LinePosition["side"], line: number) {
  return {
    path: "src/a.ts",
    side,
    line,
    head: headCommit,
  };
}

/** Describe the comment that a sound answer stands for. */
function commentAt(url: string, changes: Partial<ShownComment> = {}): ShownComment {
  return {
    id: "5001",
    url,
    authorId: "11",
    text: "A note.",
    internal: false,
    position: null,
    outdated: false,
    ...changes,
  };
}

/** Describe one provider with its answers and the reads that it sends. */
type Form = {
  /** Name the provider in test titles. */
  readonly name: string;

  /** Supply the wire format under test. */
  readonly feedback: FeedbackProvider;

  /** Build an issue answer with the given fields replaced. */
  readonly issue: (changes?: object) => object;

  /** Build a change answer with the given fields replaced. */
  readonly change: (changes?: object) => object;

  /** Build one changed file with the given fields replaced. */
  readonly file: (changes?: object) => object;

  /** Supply the sound answer about the repository. */
  readonly repository: object;

  /** Receive the issue of the sound answer. */
  readonly shownIssue: ShownIssue;

  /** Receive the change of the sound answer. */
  readonly shownChange: ShownChange;

  /** Receive the read of the repository. */
  readonly visibilityAsked: Asked;

  /** Receive the read of the issue. */
  readonly issueAsked: Asked;

  /** Receive the read of the change. */
  readonly changeAsked: Asked;

  /** Receive the read of the first page of files. */
  readonly filesAsked: Asked;

  /** Receive the read of the general thread of an issue. */
  readonly issueThreadAsked: Asked;

  /** Receive the read of the general thread of a change. */
  readonly commentsAsked: Asked;

  /** Receive the read of the findings. */
  readonly findingsAsked: Asked;
};

const githubRoot = ["repos", "acme", "widgets"];

const gitlabRoot = ["projects", "acme/widgets"];

const githubForm: Form = {
  name: "GitHub",
  feedback: githubFeedback(githubInstance),
  issue: githubIssue,
  change: githubPull,
  file: githubFile,
  repository: {
    id: 101,
    full_name: "acme/widgets",
    visibility: "private",
  },
  shownIssue: {
    id: "8001",
    number: 7,
    url: `${githubPage}/issues/7`,
    state: "open",
    locked: false,
    confidential: false,
  },
  shownChange: {
    id: "9007",
    number: 7,
    url: `${githubPage}/pull/7`,
    state: "open",
    locked: false,
    revision: {
      head: headCommit,
      base: baseCommit,
      start: baseCommit,
    },
  },
  visibilityAsked: askedFor(githubRoot),
  issueAsked: askedFor([...githubRoot, "issues", "7"]),
  changeAsked: askedFor([...githubRoot, "pulls", "7"]),
  filesAsked: askedFor([...githubRoot, "pulls", "7", "files"], pageQuery("1")),
  issueThreadAsked: askedFor([...githubRoot, "issues", "7", "comments"], pageQuery("1")),
  commentsAsked: askedFor([...githubRoot, "issues", "7", "comments"], pageQuery("1")),
  findingsAsked: askedFor([...githubRoot, "pulls", "7", "comments"], pageQuery("1")),
};

const gitlabForm: Form = {
  name: "GitLab",
  feedback: gitlabFeedback(gitlabInstance),
  issue: gitlabIssue,
  change: gitlabMerge,
  file: gitlabFile,
  repository: {
    id: 101,
    path_with_namespace: "acme/widgets",
    visibility: "private",
  },
  shownIssue: {
    id: "8001",
    number: 7,
    url: `${gitlabPage}/issues/7`,
    state: "open",
    locked: false,
    confidential: false,
  },
  shownChange: {
    id: "9007",
    number: 7,
    url: `${gitlabPage}/merge_requests/7`,
    state: "open",
    locked: false,
    revision: {
      head: headCommit,
      base: baseCommit,
      start: startCommit,
    },
  },
  visibilityAsked: askedFor(gitlabRoot),
  issueAsked: askedFor([...gitlabRoot, "issues", "7"]),
  changeAsked: askedFor([...gitlabRoot, "merge_requests", "7"]),
  filesAsked: askedFor([...gitlabRoot, "merge_requests", "7", "diffs"], pageQuery("1")),
  issueThreadAsked: askedFor([...gitlabRoot, "issues", "7", "notes"], pageQuery("1")),
  commentsAsked: askedFor([...gitlabRoot, "merge_requests", "7", "notes"], pageQuery("1")),
  findingsAsked: askedFor([...gitlabRoot, "merge_requests", "7", "notes"], pageQuery("1")),
};

const forms: Form[] = [githubForm, gitlabForm];

/** Read change 7 of the verified repository from one answer. */
function readChange({ feedback }: Form, body: unknown) {
  // The verified repository is the last argument, so that the provider can compare the target.
  return feedback.change(recordingApi(body).api, path, 7, repositoryId);
}

/** Read issue 7 from one answer. */
function readIssue({ feedback }: Form, body: unknown) {
  return feedback.issue(recordingApi(body).api, path, 7);
}

/** Read the thread of one kind from the given pages. */
function readThread({ feedback }: Form, api: RepositoryApi, kind: FeedbackKind) {
  return feedback.comments(api, path, kind, 7);
}

/** Find the file at the sound path from the given pages. */
function readFile({ feedback }: Form, api: RepositoryApi) {
  return feedback.file(api, path, 7, "src/a.ts");
}

it.effect.each(forms)("ask $name for the repository, the issue and the change", askForObjects);

/** Compare the requests and the results of three reads. */
function askForObjects(form: Form) {
  return Effect.gen(
    /** Read each resource once. */
    function* readEach() {
      const repository = recordingApi(form.repository);

      const visibility = yield* form.feedback.visibility(repository.api, path, repositoryId);

      expectEqual([visibility, repository.asked], ["private", [form.visibilityAsked]]);

      const issues = recordingApi(form.issue());

      const issue = yield* form.feedback.issue(issues.api, path, 7);

      expectEqual([issue, issues.asked], [form.shownIssue, [form.issueAsked]]);

      const changes = recordingApi(form.change());

      const change = yield* form.feedback.change(changes.api, path, 7, repositoryId);

      expectEqual([change, changes.asked], [form.shownChange, [form.changeAsked]]);
    },
  );
}

it.effect.each(forms)("ask $name for a file and for each thread", askForLists);

/** Compare the requests of the lists. */
function askForLists(form: Form) {
  return Effect.gen(
    /** Read each list once. */
    function* readEach() {
      const files = recordingApi([form.file()]);

      const file = yield* readFile(form, files.api);

      expectEqual(
        [file, files.asked],
        [
          {
            path: "src/a.ts",
            previousPath: "src/a.ts",
            patch,
          },
          [form.filesAsked],
        ],
      );

      const issueThread = recordingApi([]);

      yield* readThread(form, issueThread.api, "issue.update");

      const general = recordingApi([]);

      yield* readThread(form, general.api, "change.comment");

      const findings = recordingApi([]);

      yield* readThread(form, findings.api, "change.finding");

      expectEqual(
        [issueThread.asked, general.asked, findings.asked],
        [[form.issueThreadAsked], [form.commentsAsked], [form.findingsAsked]],
      );
    },
  );
}

it.effect.each(forms)("read who can read a repository of $name", readAudiences);

/** Compare the three words and an unknown one. */
function readAudiences({ feedback, repository }: Form) {
  return Effect.gen(
    /** Read each word. */
    function* readWords() {
      for (const visibility of ["public", "internal", "private"]) {
        const api = recordingApi({
          ...repository,
          visibility,
        }).api;

        expectEqual(yield* feedback.visibility(api, path, repositoryId), visibility);
      }

      const unknown = recordingApi({
        ...repository,
        visibility: hostText,
      }).api;

      expectInvalidReport(yield* Effect.result(feedback.visibility(unknown, path, repositoryId)));

      // The words of the loop above, under the approved identifier, are the control.
      const another = recordingApi({
        ...repository,
        id: 999,
      }).api;

      expectInvalidReport(yield* Effect.result(feedback.visibility(another, path, repositoryId)));
    },
  );
}

/** Describe one variant of an issue or a change answer. */
type Variant<A> = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the variant. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Replace fields of the sound answer. */
  readonly changes: object;

  /** Replace fields of the expected value. */
  readonly expected: Partial<A>;
};

/** Describe one variant of a GitHub answer. */
function githubVariant<A>(name: string, changes: object, expected: Partial<A>): Variant<A> {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    changes,
    expected,
  };
}

/** Describe one variant of a GitLab answer. */
function gitlabVariant<A>(name: string, changes: object, expected: Partial<A>): Variant<A> {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    changes,
    expected,
  };
}

const closedChange: Partial<ShownChange> = {
  state: "closed",
};

const mergedChange: Partial<ShownChange> = {
  state: "merged",
};

const lockedChange: Partial<ShownChange> = {
  locked: true,
};

const closedIssue: Partial<ShownIssue> = {
  state: "closed",
};

const lockedIssue: Partial<ShownIssue> = {
  locked: true,
};

it.effect.each<Variant<ShownIssue>>([
  githubVariant(
    "a closed issue",
    {
      state: "closed",
    },
    closedIssue,
  ),
  githubVariant(
    "a locked issue",
    {
      locked: true,
    },
    lockedIssue,
  ),
  gitlabVariant(
    "a closed issue",
    {
      state: "closed",
    },
    closedIssue,
  ),
  gitlabVariant(
    "a locked issue",
    {
      discussion_locked: true,
    },
    lockedIssue,
  ),
  gitlabVariant(
    "an issue without a lock setting",
    {
      discussion_locked: null,
    },
    {},
  ),
  gitlabVariant(
    "a confidential issue",
    {
      confidential: true,
    },
    {
      confidential: true,
    },
  ),
])("read $name from $provider", readIssueVariant);

/** Compare the issue of a changed answer. */
function readIssueVariant({ form, changes, expected }: Variant<ShownIssue>) {
  return Effect.gen(
    /** Read the changed answer. */
    function* readChanged() {
      expectEqual(yield* readIssue(form, form.issue(changes)), {
        ...form.shownIssue,
        ...expected,
      });
    },
  );
}

it.effect.each<Variant<ShownChange>>([
  githubVariant(
    "a closed change",
    {
      state: "closed",
    },
    closedChange,
  ),
  githubVariant(
    "a merged change",
    {
      state: "closed",
      merged_at: "2026-12-01T00:00:00Z",
    },
    mergedChange,
  ),
  githubVariant(
    "a locked change",
    {
      locked: true,
    },
    lockedChange,
  ),
  gitlabVariant(
    "a closed change",
    {
      state: "closed",
    },
    closedChange,
  ),
  gitlabVariant(
    "a merged change",
    {
      state: "merged",
    },
    mergedChange,
  ),
  gitlabVariant(
    "a locked change",
    {
      discussion_locked: true,
    },
    lockedChange,
  ),
])("read $name from $provider", readChangeVariant);

/** Compare the change of a changed answer. */
function readChangeVariant({ form, changes, expected }: Variant<ShownChange>) {
  return Effect.gen(
    /** Read the changed answer. */
    function* readChanged() {
      expectEqual(yield* readChange(form, form.change(changes)), {
        ...form.shownChange,
        ...expected,
      });
    },
  );
}

it.effect(
  "report a pull request behind an issue number of GitHub as null",
  /** An absent issue stays a failure of the read. */
  function readNoIssue() {
    return Effect.gen(
      /** Read both answers. */
      function* readBoth() {
        const pull = githubIssue({
          pull_request: {
            url: `${githubPage}/pull/7`,
          },
        });

        expectEqual(yield* readIssue(githubForm, pull), null);

        const absent = yield* Effect.result(
          githubForm.feedback.issue(failingApi("Refused"), path, 7),
        );

        expectFailure(absent, "Refused");
      },
    );
  },
);

/** Describe the one fault of a change answer. */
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

it.effect.each<Fault>([
  githubFault("another number", {
    number: 8,
  }),
  githubFault("another target repository", {
    base: {
      sha: baseCommit,
      repo: {
        id: 999,
      },
    },
  }),
  githubFault("a commit that is no ID", {
    head: {
      sha: hostText,
    },
  }),
  githubFault("an address of another origin", {
    html_url: `https://${hostText}.test/acme/widgets/pull/7`,
  }),
  gitlabFault("another number", {
    iid: 8,
  }),
  gitlabFault("another target repository", {
    target_project_id: 999,
  }),
  gitlabFault("a commit that is no ID", {
    diff_refs: {
      head_sha: hostText,
      base_sha: baseCommit,
      start_sha: startCommit,
    },
  }),
  gitlabFault("no commits of the diff", {
    diff_refs: null,
  }),
  gitlabFault("an address of another origin", {
    web_url: `https://${hostText}.test/acme/widgets/-/merge_requests/7`,
  }),
])("refuse a change with $name from $provider", refuseFault);

/** Accept the sound answer, then refuse the faulty one. */
function refuseFault({ form, changes }: Fault) {
  return Effect.gen(
    /** Read both answers. */
    function* readBoth() {
      expectEqual(yield* readChange(form, form.change()), form.shownChange);

      expectInvalidReport(yield* Effect.result(readChange(form, form.change(changes))));
    },
  );
}

/** Describe one changed file and what stands for it. */
type FileCase = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the case. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Replace fields of the sound file. */
  readonly changes: object;

  /** Supply the path that is asked for. */
  readonly filePath: string;

  /** Receive the file, or null if the change does not contain it. */
  readonly expected: ChangedFile | null;
};

/** Describe the file at the sound path with another patch. */
function soundFile(shown: ChangedFile["patch"]): ChangedFile {
  return {
    path: "src/a.ts",
    previousPath: "src/a.ts",
    patch: shown,
  };
}

/** Describe one case of a GitHub file at the sound path. */
function githubFileCase(name: string, changes: object, expected: ChangedFile | null): FileCase {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    changes,
    filePath: "src/a.ts",
    expected,
  };
}

/** Describe one case of a GitLab file at the sound path. */
function gitlabFileCase(name: string, changes: object, expected: ChangedFile | null): FileCase {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    changes,
    filePath: "src/a.ts",
    expected,
  };
}

const renamedFile: ChangedFile = {
  path: "src/a.ts",
  previousPath: "src/old.ts",
  patch,
};

it.effect.each<FileCase>([
  githubFileCase("a changed file", {}, soundFile(patch)),
  githubFileCase(
    "a renamed file",
    {
      status: "renamed",
      previous_filename: "src/old.ts",
    },
    renamedFile,
  ),
  githubFileCase(
    "a file without a patch",
    {
      patch: undefined,
    },
    soundFile(null),
  ),
  githubFileCase(
    "no file at the path",
    {
      filename: "src/b.ts",
    },
    null,
  ),
  gitlabFileCase("a changed file", {}, soundFile(patch)),
  gitlabFileCase(
    "a renamed file",
    {
      old_path: "src/old.ts",
      renamed_file: true,
    },
    renamedFile,
  ),
  gitlabFileCase(
    "a file that is too large",
    {
      too_large: true,
      diff: "",
    },
    soundFile(null),
  ),
  gitlabFileCase(
    "a collapsed file",
    {
      collapsed: true,
      diff: "",
    },
    soundFile(null),
  ),
  gitlabFileCase(
    "no file at the path",
    {
      old_path: "src/b.ts",
      new_path: "src/b.ts",
    },
    null,
  ),
])("read $name from $provider", readChangedFile);

/** Compare the file of one answer. */
function readChangedFile({ form, changes, filePath, expected }: FileCase) {
  return Effect.gen(
    /** Read the list once. */
    function* readList() {
      const api = recordingApi([form.file(changes)]).api;

      expectEqual(yield* form.feedback.file(api, path, 7, filePath), expected);
    },
  );
}

/** Build a full page of one repeated entry. */
function fullPage(entry: object) {
  return Array.from(
    {
      length: 100,
    },
    /** Repeat the entry. */
    function repeatEntry() {
      return entry;
    },
  );
}

/** Build a number of equal pages. */
function pages(count: number, page: readonly object[]) {
  return Array.from(
    {
      length: count,
    },
    /** Repeat the page. */
    function repeatPage() {
      return page;
    },
  );
}

/** Name a changed file of another path in both forms. */
const otherFile = {
  filename: "src/b.ts",
  old_path: "src/b.ts",
  new_path: "src/b.ts",
};

it.effect.each(forms)("find a file of $name on the second page", readSecondPage);

/** Compare the pages that were asked for. */
function readSecondPage(form: Form) {
  return Effect.gen(
    /** Serve a full page and a short one. */
    function* readTwo() {
      const list = recordingApi(fullPage(form.file(otherFile)), [form.file()]);

      expectEqual(yield* readFile(form, list.api), soundFile(patch));

      expectEqual(list.asked, [
        form.filesAsked,
        {
          ...form.filesAsked,
          query: pageQuery("2"),
        },
      ]);
    },
  );
}

it.effect.each(forms)("refuse a list of files of $name without an end", limitFiles);

/** Compare a list that ends on the tenth page with one that does not end. */
function limitFiles(form: Form) {
  return Effect.gen(
    /** Read both lists. */
    function* readBoth() {
      const full = fullPage(form.file(otherFile));

      const first = [form.file(), ...full.slice(1)];

      const ended = recordingApi(first, ...pages(8, full), []);

      expectEqual(yield* readFile(form, ended.api), soundFile(patch));

      const endless = recordingApi(first, full);

      expectInvalidReport(yield* Effect.result(readFile(form, endless.api)));
    },
  );
}

/** Describe one thread and the comments that stand for it. */
type ThreadCase = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the case. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Select the thread. */
  readonly kind: FeedbackKind;

  /** List the entries of the host. */
  readonly entries: readonly object[];

  /** List the expected comments. */
  readonly expected: readonly ShownComment[];
};

/** Describe one finding of GitHub. */
function githubFinding(name: string, changes: object, shown: Partial<ShownComment>): ThreadCase {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    kind: "change.finding",
    entries: [githubLine(changes)],
    expected: [commentAt(`${githubPage}/pull/7#discussion_r5001`, shown)],
  };
}

const gitlabIssueNote = `${gitlabPage}/issues/7#note_5001`;

const gitlabMergeNote = `${gitlabPage}/merge_requests/7#note_5001`;

/** Describe one finding of GitLab. */
function gitlabFinding(name: string, changes: object, shown: Partial<ShownComment>): ThreadCase {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    kind: "change.finding",
    entries: [
      gitlabNote({
        id: 5002,
      }),
      gitlabDiffNote(changes),
    ],
    expected: [
      commentAt(gitlabMergeNote, {
        outdated: null,
        ...shown,
      }),
    ],
  };
}

it.effect.each<ThreadCase>([
  {
    provider: "GitHub",
    name: "the general thread of an issue",
    form: githubForm,
    kind: "issue.update",
    entries: [githubGeneral()],
    expected: [commentAt(`${githubPage}/issues/7#issuecomment-5001`)],
  },
  {
    provider: "GitHub",
    name: "a deleted author",
    form: githubForm,
    kind: "change.comment",
    entries: [
      githubGeneral({
        user: null,
      }),
    ],
    expected: [
      commentAt(`${githubPage}/issues/7#issuecomment-5001`, {
        authorId: null,
      }),
    ],
  },
  githubFinding(
    "an added line",
    {},
    {
      position: linePosition("new", 6),
    },
  ),
  githubFinding(
    "a removed line",
    {
      side: "LEFT",
      line: 4,
      original_line: 4,
    },
    {
      position: linePosition("old", 4),
    },
  ),
  githubFinding(
    "an outdated line",
    {
      line: null,
    },
    {
      position: linePosition("new", 6),
      outdated: true,
    },
  ),
  githubFinding(
    "a moved line",
    {
      line: 20,
      commit_id: startCommit,
    },
    {
      position: linePosition("new", 6),
    },
  ),
  {
    provider: "GitLab",
    name: "the general thread of an issue without system entries",
    form: gitlabForm,
    kind: "issue.update",
    entries: [
      gitlabNote({
        id: 5002,
        system: true,
      }),
      gitlabNote({
        internal: true,
      }),
    ],
    expected: [
      commentAt(gitlabIssueNote, {
        internal: true,
      }),
    ],
  },
  {
    provider: "GitLab",
    name: "the general thread of a change without findings",
    form: gitlabForm,
    kind: "change.comment",
    entries: [
      gitlabDiffNote({
        id: 5002,
      }),
      gitlabNote({
        author: null,
      }),
    ],
    expected: [
      commentAt(gitlabMergeNote, {
        authorId: null,
      }),
    ],
  },
  gitlabFinding(
    "an added line",
    {},
    {
      position: linePosition("new", 6),
    },
  ),
  gitlabFinding(
    "a context line",
    {
      position: gitlabPlace(3, 5),
    },
    {
      position: linePosition("new", 5),
    },
  ),
  gitlabFinding(
    "a removed line",
    {
      position: gitlabPlace(4, null),
    },
    {
      position: linePosition("old", 4),
    },
  ),
])("read $name from $provider", readComments);

/** Compare the comments of one thread. */
function readComments({ form, kind, entries, expected }: ThreadCase) {
  return Effect.gen(
    /** Read the list once. */
    function* readList() {
      expectEqual(yield* readThread(form, recordingApi(entries).api, kind), expected);
    },
  );
}

/** Read where one comment stands. */
function positionOfShown({ position }: ShownComment) {
  return position;
}

it.effect(
  "give a GitHub comment on a file no line",
  /** A comment on a line keeps its position in the same list. */
  function readFileComment() {
    return Effect.gen(
      /** Read both comments. */
      function* readBoth() {
        const entries = [
          githubLine(),
          githubLine({
            id: 5002,
            subject_type: "file",
            line: null,
            original_line: 1,
          }),
        ];

        const api = recordingApi(entries).api;

        const found = yield* readThread(githubForm, api, "change.finding");

        expectEqual(found.map(positionOfShown), [linePosition("new", 6), null]);
      },
    );
  },
);

/** Build a general comment in the form of one provider. */
function generalEntry({ name }: Form, changes: object = {}) {
  return name === "GitHub" ? githubGeneral(changes) : gitlabNote(changes);
}

it.effect.each(forms)("refuse a whole thread of $name for one malformed entry", refuseEntry);

/** Compare a sound list with one that has an entry without its body. */
function refuseEntry(form: Form) {
  return Effect.gen(
    /** Read both lists. */
    function* readBoth() {
      const sound = [
        generalEntry(form),
        generalEntry(form, {
          id: 5002,
        }),
      ];

      const found = yield* readThread(form, recordingApi(sound).api, "issue.update");

      expectEqual(found.length, 2);

      const malformed = [
        generalEntry(form),
        generalEntry(form, {
          body: undefined,
        }),
      ];

      expectInvalidReport(
        yield* Effect.result(readThread(form, recordingApi(malformed).api, "issue.update")),
      );
    },
  );
}

it.effect.each(forms)("refuse a thread of ten full pages from $name", limitThread);

/** Compare nine full pages and an empty one with ten full pages. */
function limitThread(form: Form) {
  return Effect.gen(
    /** Read both lists. */
    function* readBoth() {
      const full = fullPage(generalEntry(form));

      const ended = recordingApi(...pages(9, full), []);

      const found = yield* readThread(form, ended.api, "issue.update");

      expectEqual(found.length, 900);

      expectInvalidReport(
        yield* Effect.result(readThread(form, recordingApi(full).api, "issue.update")),
      );
    },
  );
}

const revision: DiffRevision = {
  head: headCommit,
  base: baseCommit,
  start: startCommit,
};

/** Name a finding on one line of the file. */
function findingTarget(
  side: LinePosition["side"],
  oldLine: number | null,
  newLine: number | null,
  previousPath = "src/a.ts",
): FeedbackTarget {
  return {
    kind: "change.finding",
    number: 7,
    revision,
    side,
    line: {
      path: "src/a.ts",
      previousPath,
      old: oldLine,
      new: newLine,
    },
  };
}

/** Describe one new comment and the write that it needs. */
type Creation = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the case. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Supply the place of the comment. */
  readonly target: FeedbackTarget;

  /** Receive the exact write. */
  readonly expected: WriteRequest;
};

/** Describe one write of GitHub. */
function githubCreation(
  name: string,
  target: FeedbackTarget,
  resource: readonly string[],
  fields: object = {},
): Creation {
  return {
    provider: "GitHub",
    name,
    form: githubForm,
    target,
    expected: {
      method: "POST",
      segments: [...githubRoot, ...resource],
      body: {
        body: "Body.",
        ...fields,
      },
    },
  };
}

/** Describe one write of GitLab. */
function gitlabCreation(
  name: string,
  target: FeedbackTarget,
  resource: readonly string[],
  body: WriteRequest["body"],
): Creation {
  return {
    provider: "GitLab",
    name,
    form: gitlabForm,
    target,
    expected: {
      method: "POST",
      segments: [...gitlabRoot, ...resource],
      body,
    },
  };
}

/** Name the fields of a GitHub finding. */
function githubLineFields(line: number, side: "LEFT" | "RIGHT") {
  return {
    commit_id: headCommit,
    path: "src/a.ts",
    line,
    side,
  };
}

/** Build the body of a GitLab finding with the numbers that are not null. */
function gitlabFindingBody(numbers: object, oldPath = "src/a.ts") {
  return {
    body: "Body.",
    position: {
      position_type: "text",
      base_sha: baseCommit,
      start_sha: startCommit,
      head_sha: headCommit,
      old_path: oldPath,
      new_path: "src/a.ts",
      ...numbers,
    },
  };
}

const issueTarget: FeedbackTarget = {
  kind: "issue.update",
  number: 7,
};

const commentTarget: FeedbackTarget = {
  kind: "change.comment",
  number: 7,
};

it.each<Creation>([
  githubCreation("an issue update", issueTarget, ["issues", "7", "comments"]),
  githubCreation("a change comment", commentTarget, ["issues", "7", "comments"]),
  githubCreation(
    "a finding on an added line",
    findingTarget("new", null, 6),
    ["pulls", "7", "comments"],
    githubLineFields(6, "RIGHT"),
  ),
  githubCreation(
    "a finding on a removed line",
    findingTarget("old", 4, null),
    ["pulls", "7", "comments"],
    githubLineFields(4, "LEFT"),
  ),
  githubCreation(
    "a finding on a context line",
    findingTarget("new", 3, 5),
    ["pulls", "7", "comments"],
    githubLineFields(5, "RIGHT"),
  ),
  githubCreation(
    "a finding on a renamed file",
    findingTarget("new", null, 6, "src/old.ts"),
    ["pulls", "7", "comments"],
    githubLineFields(6, "RIGHT"),
  ),
  gitlabCreation("an issue update", issueTarget, ["issues", "7", "notes"], {
    body: "Body.",
    internal: false,
  }),
  gitlabCreation("a change comment", commentTarget, ["merge_requests", "7", "notes"], {
    body: "Body.",
  }),
  gitlabCreation(
    "a finding on an added line",
    findingTarget("new", null, 6),
    ["merge_requests", "7", "discussions"],
    gitlabFindingBody({
      new_line: 6,
    }),
  ),
  gitlabCreation(
    "a finding on a removed line",
    findingTarget("old", 4, null),
    ["merge_requests", "7", "discussions"],
    gitlabFindingBody({
      old_line: 4,
    }),
  ),
  gitlabCreation(
    "a finding on a context line",
    findingTarget("new", 3, 5),
    ["merge_requests", "7", "discussions"],
    gitlabFindingBody({
      old_line: 3,
      new_line: 5,
    }),
  ),
  gitlabCreation(
    "a finding on a renamed file",
    findingTarget("new", null, 6, "src/old.ts"),
    ["merge_requests", "7", "discussions"],
    gitlabFindingBody(
      {
        new_line: 6,
      },
      "src/old.ts",
    ),
  ),
])("build the exact $provider write for $name", buildCreation);

/** Compare the write, also which keys it leaves out. */
function buildCreation({ form, target, expected }: Creation) {
  expectExactWrite(form.feedback.creation(path, target, "Body."), expected);
}

/** Require the exact write without a key that holds nothing. */
function expectExactWrite(observed: WriteRequest, expected: WriteRequest) {
  expect(observed).toStrictEqual(expected);
}

/** Describe the answer of one write. */
type Answer = {
  /** Name the provider. */
  readonly provider: string;

  /** Name the case. */
  readonly name: string;

  /** Select the provider's form. */
  readonly form: Form;

  /** Select the kind that was written. */
  readonly kind: FeedbackKind;

  /** Supply the sound answer. */
  readonly body: object;

  /** Receive the comment of the answer. */
  readonly expected: ShownComment;

  /** List answers that show no comment of this kind. */
  readonly others: readonly unknown[];
};

const noAnswers: readonly unknown[] = [
  {
    message: hostText,
  },
  null,
  hostText,
];

it.each<Answer>([
  {
    provider: "GitHub",
    name: "an issue update",
    form: githubForm,
    kind: "issue.update",
    body: githubGeneral(),
    expected: commentAt(`${githubPage}/issues/7#issuecomment-5001`),
    others: noAnswers,
  },
  {
    provider: "GitHub",
    name: "a change comment",
    form: githubForm,
    kind: "change.comment",
    body: githubGeneral(),
    expected: commentAt(`${githubPage}/issues/7#issuecomment-5001`),
    others: noAnswers,
  },
  {
    provider: "GitHub",
    name: "a finding",
    form: githubForm,
    kind: "change.finding",
    body: githubLine(),
    expected: commentAt(`${githubPage}/pull/7#discussion_r5001`, {
      position: linePosition("new", 6),
    }),
    others: [...noAnswers, githubGeneral()],
  },
  {
    provider: "GitLab",
    name: "an issue update",
    form: gitlabForm,
    kind: "issue.update",
    body: gitlabNote({
      noteable_iid: 7,
      noteable_type: "Issue",
    }),
    expected: commentAt(gitlabIssueNote),
    others: [...noAnswers, gitlabDiffNote()],
  },
  {
    provider: "GitLab",
    name: "an internal issue note",
    form: gitlabForm,
    kind: "issue.update",
    body: gitlabNote({
      internal: true,
      noteable_iid: 7,
      noteable_type: "Issue",
    }),
    expected: commentAt(gitlabIssueNote, {
      internal: true,
    }),
    others: noAnswers,
  },
  {
    provider: "GitLab",
    name: "a change comment",
    form: gitlabForm,
    kind: "change.comment",
    body: gitlabNote({
      noteable_iid: 7,
      noteable_type: "MergeRequest",
    }),
    expected: commentAt(gitlabMergeNote),
    others: [...noAnswers, gitlabDiffNote()],
  },
  {
    provider: "GitLab",
    name: "a finding",
    form: gitlabForm,
    kind: "change.finding",
    body: {
      id: "discussion-1",
      notes: [
        gitlabDiffNote({
          noteable_iid: 7,
          noteable_type: "MergeRequest",
        }),
      ],
    },
    expected: commentAt(gitlabMergeNote, {
      position: linePosition("new", 6),
      outdated: null,
    }),
    others: [
      ...noAnswers,
      {
        id: "discussion-1",
        notes: [],
      },
      {
        id: "discussion-1",
        notes: [gitlabNote()],
      },
      gitlabNote(),
    ],
  },
])("decode the answer of a $provider write of $name", decodeAnswer);

/** Compare a sound answer with other forms. */
function decodeAnswer({ form, kind, body, expected, others }: Answer) {
  expectEqual(form.feedback.decode(kind, body, path, 7), expected);

  for (const other of others) {
    expectEqual(form.feedback.decode(kind, other, path, 7), undefined);
  }
}

it.effect.each([
  {
    name: "one segment",
    segments: ["acme"],
  },
  {
    name: "three segments",
    segments: ["acme", "widgets", "extra"],
  },
])("refuse a GitHub path of $name before a request", refusePath);

/** Accept a sound path, then refuse the reads of another one. */
function refusePath({
  segments,
}: {
  /** List the unusable segments. */
  readonly segments: string[];
}) {
  return Effect.gen(
    /** Read with the unusable path. */
    function* readUnusable() {
      const { feedback, repository } = githubForm;

      yield* feedback.visibility(recordingApi(repository).api, path, repositoryId);

      const api = recordingApi([]);

      expectInvalidReport(
        yield* Effect.result(feedback.visibility(api.api, segments, repositoryId)),
      );

      expectInvalidReport(yield* Effect.result(feedback.issue(api.api, segments, 7)));

      expectInvalidReport(
        yield* Effect.result(feedback.change(api.api, segments, 7, repositoryId)),
      );

      expectInvalidReport(yield* Effect.result(feedback.file(api.api, segments, 7, "src/a.ts")));

      expectInvalidReport(
        yield* Effect.result(feedback.comments(api.api, segments, "issue.update", 7)),
      );

      expectEqual(api.asked, []);
    },
  );
}

const findingTerms: FeedbackTerms = {
  kind: "change.finding",
  repositoryId,
  visibility: "private",
  target: {
    id: "9007",
    number: 7,
  },
  text: "Body.",
  revision,
  position: {
    path: "src/a.ts",
    side: "new",
    line: 6,
  },
};

const updateTerms: FeedbackTerms = {
  kind: "issue.update",
  repositoryId,
  visibility: "public",
  target: {
    id: "8001",
    number: 7,
  },
  text: "Body.",
  revision: headCommit,
};

const findingText =
  '{"version":1,"action":"change.finding","repository":"101","visibility":"private",' +
  '"internal":false,"target":{"id":"9007","number":7},' +
  `"revision":{"head":"${headCommit}","base":"${baseCommit}","start":"${startCommit}"},` +
  `"position":{"path":"src/a.ts","side":"new","line":6,"head":"${headCommit}"},` +
  '"text":"Body.","notices":["unconditional","version-of-issue","repository-by-name"]}';

const updateText =
  '{"version":1,"action":"issue.update","repository":"101","visibility":"public",' +
  '"internal":false,"target":{"id":"8001","number":7},' +
  `"revision":"${headCommit}","position":null,` +
  '"text":"Body.","notices":["unconditional","version-of-issue","repository-by-name"]}';

/** Read approved bytes as text. */
function textOf(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes);
}

it("write the approved bytes in a fixed order with every notice", writeApprovedBytes);

/** Compare both payloads with their written-out text. */
function writeApprovedBytes() {
  expectEqual(textOf(feedbackPayload(findingTerms)), findingText);

  expectEqual(textOf(feedbackPayload(updateTerms)), updateText);

  expectEqual(feedbackNotices, ["unconditional", "version-of-issue", "repository-by-name"]);
}

/** Require another text than the approved one. */
function expectOtherText(observed: string, approved: string) {
  expect(observed).not.toBe(approved);
}

it("show the approved bytes only for a comment as approved", compareShown);

/** Require equal bytes for the approved comment and other bytes for each single difference. */
function compareShown() {
  const comment = commentAt(`${githubPage}/pull/7#discussion_r5001`, {
    text: `Body.\n\n<!-- tessera-operation:${"d".repeat(64)} -->`,
    position: linePosition("new", 6),
  });

  expectEqual(textOf(shownPayload(findingTerms, comment)), findingText);

  // A push and another address leave the approved publication as it is.
  const moved: ShownComment = {
    ...comment,
    url: `${githubPage}/pull/7#discussion_r5002`,
    outdated: true,
  };

  expectEqual(textOf(shownPayload(findingTerms, moved)), findingText);

  const differences: readonly Partial<ShownComment>[] = [
    {
      text: "Another body.",
    },
    {
      internal: true,
    },
    {
      position: {
        ...linePosition("new", 6),
        path: "src/b.ts",
      },
    },
    {
      position: linePosition("old", 6),
    },
    {
      position: linePosition("new", 7),
    },
    {
      position: {
        ...linePosition("new", 6),
        head: startCommit,
      },
    },
    {
      position: null,
    },
  ];

  for (const difference of differences) {
    const other = {
      ...comment,
      ...difference,
    };

    expectOtherText(textOf(shownPayload(findingTerms, other)), findingText);
  }
}
