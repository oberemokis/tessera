import { isDeepStrictEqual } from "node:util";
import { Schema as S, type Effect } from "effect";
import type {
  DiffRevision,
  FeedbackKind,
  LinePosition,
  Visibility,
} from "../core/host-feedback.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import {
  diffLines,
  type ChangedFile,
  type DiffLine,
  type FeedbackRoute,
  type ResolvedLine,
} from "../policies/host-feedback.ts";
import { githubFeedback } from "./github-feedback.ts";
import { gitlabFeedback } from "./gitlab-feedback.ts";
import type { FeedbackProvider } from "./host-feedback.ts";
import type { RepositoryHost } from "./repository-host.ts";
import {
  firstSite,
  routes,
  success,
  type Answer,
  type LoopbackServer,
  type ReceivedRequest,
  type repositoryServers,
} from "./repository-host-fixture.ts";
import {
  exchangedId,
  reviewHost,
  reviewTarget,
  type HostForm,
  type WriteMode,
} from "./review-request-fixture.ts";

/** Name the issue that every controlled host holds. */
export const feedbackIssue = {
  id: "5007",
  number: 8,
} as const;

/** Name the change that every controlled host holds. */
export const feedbackChange = {
  id: "9031",
  number: 31,
} as const;

/** Name the file that the change edits in place. */
export const changedPath = "src/journal.ts";

/** Name the file that the change renames, as the head shows it. */
export const renamedPath = "src/entries.ts";

/** Name the renamed file as the base shows it. */
export const previousPath = "src/entry.ts";

/** Name the file without a patch. */
export const unshownPath = "assets/logo.png";

/**
 * Show a removed line (old 4), a context line (old 5, new 4) and an added line (new 5). Each number
 * names another line on the other side, so that a mix-up of the sides is visible.
 */
export const feedbackPatch = [
  "@@ -4,2 +4,2 @@ export function journal() {",
  "-  const entries = [];",
  "   const limit = 10;",
  "+  const entries = readEntries(limit);",
].join("\n");

/** Hold the issue as the host stores it. */
export type ForgeIssue = {
  /** Supply the state. */
  readonly state:
    /** The issue is open. */
    | "open"
    /** The issue is closed. */
    | "closed";

  /** Say whether the host limits who may comment. */
  readonly locked: boolean;

  /** Say whether only chosen accounts can read the issue. GitHub has no such issue. */
  readonly confidential: boolean;

  /** Supply the immutable identifier. */
  readonly id: string;

  /** Supply the address of the page of the issue. */
  readonly url:
    /** The host shows this address. */
    | string
    /** The host shows the usual address below its origin. */
    | null;
};

/** Hold the change as the host stores it. */
export type ForgeChange = {
  /** Supply the address of the page of the change. */
  readonly url:
    /** The host shows this address. */
    | string
    /** The host shows the usual address below its origin. */
    | null;

  /** Supply the state. */
  readonly state:
    /** The change is open. */
    | "open"
    /** The change was closed without a merge. */
    | "closed"
    /** The change was merged. */
    | "merged";

  /** Say whether the host limits who may comment. */
  readonly locked: boolean;

  /** Supply the present commits. GitHub does not show the start. */
  readonly revision: DiffRevision;

  /** Supply the immutable identifier. */
  readonly id: string;

  /** Identify the target repository. */
  readonly repositoryId: string;
};

/** Hold one file of the change as the host stores it. */
export type ForgeFile = ChangedFile & {
  /** Say whether the patch is too large. GitLab reports it, and GitHub leaves the patch out. */
  readonly cut: boolean;
};

/** Name a line and the head that a comment was written for. */
type ForgePosition = LinePosition & {
  /** Supply the head at the time of the comment. */
  readonly head: string;
};

/** Hold one comment as the host stores it. The text can end with a marker. */
export type ForgeComment = {
  /** Supply the identifier, which consists of digits. */
  readonly id: string;

  /** Select the thread that holds the comment. */
  readonly kind: FeedbackKind;

  /** Identify the account that wrote the comment. */
  readonly authorId:
    /** The account has this identifier. */
    | string
    /** The account was deleted. */
    | null;

  /** Supply the complete body. */
  readonly text: string;

  /** Say whether only the members of the project can read the comment. GitHub does not show it. */
  readonly internal: boolean;

  /** Supply the line of the comment. */
  readonly position:
    /** The comment belongs to this line. */
    | ForgePosition
    /** The comment belongs to the whole issue or change. */
    | null;

  /** Say whether the change no longer shows the line. GitLab does not show it in a note. */
  readonly outdated: boolean;
};

/** Say what a push does to the lines that the change showed before. */
type PushedLines =
  /** The change still shows them. */
  | "same"
  /** The change no longer shows them. */
  | "gone";

/** Remember what the change showed for one revision, because a write can name an earlier one. */
type DiffVersion = {
  /** Supply the commits of the version. */
  readonly revision: DiffRevision;

  /** List the files that the version showed. */
  readonly files: readonly ForgeFile[];

  /** Say whether a later push removed the lines of the version. */
  readonly gone: boolean;
};

/** Keep the numbers and the commits of a line, because a later push can hide them. */
type StoredPlace = ResolvedLine & {
  /** Supply the commits that the comment was written for. */
  readonly revision: DiffRevision;
};

/** Pair a comment with everything that its line had when it was written. */
type StoredComment = {
  /** Supply the comment. */
  readonly comment: ForgeComment;

  /** Supply the place of the comment. */
  readonly place:
    /** The comment belongs to this line. */
    | StoredPlace
    /** The comment belongs to the whole issue or change. */
    | null;
};

/** Hold everything that a controlled host answers from. A test changes it between requests. */
type ForgeState = {
  /** Identify the repository that the host has at the path. */
  repositoryId: string;

  /** Say who can read the repository. */
  visibility: Visibility;

  /** Supply the present issue. */
  issue: ForgeIssue;

  /** Supply the present change. */
  change: ForgeChange;

  /** List the files that the change shows now. */
  files: readonly ForgeFile[];

  /** List what the change showed before, the oldest version first. */
  earlier: readonly DiffVersion[];

  /** Hold the comments of all kinds by their identifiers, in the order of their creation. */
  readonly comments: Map<string, StoredComment>;
};

/** Name the line of a write. Each part holds only what the wire format names. */
type RequestedLine = {
  /** Supply the named commits. GitHub names the head alone. */
  readonly revision: Partial<DiffRevision>;

  /** Supply the named paths. GitHub names the path at the head alone. */
  readonly file: Partial<ForgeFile>;

  /** Supply the named numbers. GitHub names one side alone. */
  readonly line: Partial<DiffLine>;

  /** Supply the position that the host stores. */
  readonly position: ForgePosition;
};

/** Describe what a write asks for, apart from the wire format. */
type Requested = {
  /** Supply the body. */
  readonly text: string;

  /** Supply the line. */
  readonly target:
    /** The comment belongs to this line. */
    | RequestedLine
    /** The comment belongs to the whole issue or change. */
    | null;
};

/** Hold one decoded write with its answers in the wire format of the host. */
type PlannedWrite = {
  /** Select the thread that receives the comment. */
  readonly kind: FeedbackKind;

  /** Supply the decoded content. */
  readonly requested: Requested;

  /** Supply the status that refuses a line which the change does not show. */
  readonly misplaced: number;

  /** Show the stored comment. */
  readonly show: (stored: StoredComment) => unknown;
};

/** Give the routes of one wire format access to the server, the state and the writes. */
type Forge = {
  /** Answer the requests. */
  readonly server: LoopbackServer;

  /** Supply the present state. */
  readonly state: ForgeState;

  /** Carry out a decoded write as the test chose. */
  readonly carryOut: (write: PlannedWrite) => Answer;
};

/** Refuse undeclared fields, so that a write in another form throws. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Receive a comment that consists of its body alone. */
const TextBody = S.Struct({
  /** Receive the body. */
  body: S.String,
});

/** Receive a note on an issue of GitLab. */
const IssueNoteBody = S.Struct({
  /** Receive the body. */
  body: S.String,

  /** Require the statement that every reader of the issue can read the note. */
  internal: S.Literal(false),
});

/** Receive a comment on one line of a pull request. */
const PullCommentBody = S.Struct({
  /** Receive the body. */
  body: S.String,

  /** Receive the head that the line belongs to. */
  commit_id: S.String,

  /** Receive the path at the head. */
  path: S.String,

  /** Receive the number of the line on its side. */
  line: S.Int,

  /** Receive the side whose numbers count. */
  side: S.Literals([
    /** The file before the change. */
    "LEFT",
    /** The file after the change. */
    "RIGHT",
  ]),
});

/** Receive the place of a discussion on one line of a merge request. */
const NotePosition = S.Struct({
  /** Require a line of a text. */
  position_type: S.Literal("text"),

  /** Receive the commit that the change is compared with. */
  base_sha: S.String,

  /** Receive the commit where the comparison starts. */
  start_sha: S.String,

  /** Receive the head. */
  head_sha: S.String,

  /** Receive the path before the change. */
  old_path: S.String,

  /** Receive the path at the head. */
  new_path: S.String,

  /** Receive the number before the change. An added line has none. */
  old_line: S.optionalKey(S.Int),

  /** Receive the number after the change. A removed line has none. */
  new_line: S.optionalKey(S.Int),
});

/** Receive a discussion on one line of a merge request. */
const DiscussionBody = S.Struct({
  /** Receive the body. */
  body: S.String,

  /** Receive the place of the discussion. */
  position: NotePosition,
});

/** Read a comment on a whole issue or change. */
function requestedText(body: unknown): Requested {
  const { body: text } = S.decodeUnknownSync(TextBody, strict)(body);

  return {
    text,
    target: null,
  };
}

/** Read a note on an issue in GitLab's form. */
function requestedIssueNote(body: unknown): Requested {
  const { body: text } = S.decodeUnknownSync(IssueNoteBody, strict)(body);

  return {
    text,
    target: null,
  };
}

/** Read a comment on one line in GitHub's form. */
function requestedPullComment(body: unknown): Requested {
  const comment = S.decodeUnknownSync(PullCommentBody, strict)(body);

  const position: ForgePosition = {
    path: comment.path,
    side: comment.side === "LEFT" ? "old" : "new",
    line: comment.line,
    head: comment.commit_id,
  };

  return {
    text: comment.body,
    target: {
      revision: {
        head: position.head,
      },
      file: {
        path: position.path,
      },
      line: numberOn(position),
      position,
    },
  };
}

/** Select the position that a discussion is stored with. The new side wins for a context line. */
function discussionPosition(position: typeof NotePosition.Type): ForgePosition {
  const { new_path: path, head_sha: head, old_line: oldLine, new_line: newLine } = position;

  const line = newLine ?? oldLine;

  if (line === undefined) {
    throw Error("The position of the discussion names no line");
  }

  return {
    path,
    side: newLine === undefined ? "old" : "new",
    line,
    head,
  };
}

/** Read a comment on one line in GitLab's form. */
function requestedDiscussion(body: unknown): Requested {
  const { body: text, position } = S.decodeUnknownSync(DiscussionBody, strict)(body);

  return {
    text,
    target: {
      revision: {
        head: position.head_sha,
        base: position.base_sha,
        start: position.start_sha,
      },
      file: {
        path: position.new_path,
        previousPath: position.old_path,
      },

      // A missing number says that the line does not stand on that side.
      line: {
        old: position.old_line ?? null,
        new: position.new_line ?? null,
      },
      position: discussionPosition(position),
    },
  };
}

/** Say whether an object has every named part. A part that nobody names does not count. */
function agrees<Whole extends object>(whole: Whole, named: Partial<Whole>) {
  return isDeepStrictEqual(
    {
      ...whole,
      ...named,
    },
    whole,
  );
}

/** List what the change showed before and what it shows now, the present version last. */
function versionsOf({ earlier, change, files }: ForgeState): readonly DiffVersion[] {
  return [
    ...earlier,
    {
      revision: change.revision,
      files,
      gone: false,
    },
  ];
}

/** Find the newest version with the named commits. */
function versionWith(state: ForgeState, commits: Partial<DiffRevision>) {
  /** Compare the commits of one version. */
  function hasCommits({ revision }: DiffVersion) {
    return agrees(revision, commits);
  }

  return versionsOf(state).findLast(hasCommits);
}

/** Find the file with the named paths in one version. */
function fileWith(version: DiffVersion | undefined, paths: Partial<ForgeFile>) {
  /** Compare the paths of one file. */
  function hasPaths(file: ForgeFile) {
    return agrees(file, paths);
  }

  return version?.files.find(hasPaths);
}

/** Read the patch that the host shows. A cut file shows none. */
function shownPatch({ cut, patch }: ForgeFile) {
  return cut ? null : patch;
}

/** List the lines that the hunks of a file show. */
function linesOf(file: ForgeFile | undefined): readonly DiffLine[] {
  const patch = file === undefined ? null : shownPatch(file);

  return patch === null ? [] : (diffLines(patch) ?? []);
}

/** Find the line with the named numbers in one file. */
function lineWith(file: ForgeFile | undefined, numbers: Partial<DiffLine>) {
  /** Compare the numbers of one line. */
  function hasNumbers(line: DiffLine) {
    return agrees(line, numbers);
  }

  return linesOf(file).find(hasNumbers);
}

/** Name the number of a position on its own side alone. */
function numberOn({ side, line }: LinePosition): Partial<DiffLine> {
  return side === "old"
    ? {
        old: line,
      }
    : {
        new: line,
      };
}

/** Detect a write to a line that no hunk of the named version shows. */
function isMisplaced(state: ForgeState, { target }: Requested) {
  if (target === null) {
    return false;
  }

  const file = fileWith(versionWith(state, target.revision), target.file);

  return lineWith(file, target.line) === undefined;
}

/** Detect a line that a later push removed from the change. */
function isGone(state: ForgeState, position: ForgeComment["position"]) {
  if (position === null) {
    return false;
  }

  const version = versionWith(state, {
    head: position.head,
  });

  return version?.gone === true;
}

/** Collect everything that a line has now. A line that no hunk shows keeps its one number. */
function placeOf(state: ForgeState, position: ForgePosition): StoredPlace {
  const { path, head } = position;

  const version = versionWith(state, {
    head,
  });

  const file = fileWith(version, {
    path,
  });

  const numbers = numberOn(position);

  const line = lineWith(file, numbers) ?? {
    old: null,
    new: null,
    ...numbers,
  };

  return {
    path,
    previousPath: file?.previousPath ?? path,
    old: line.old,
    new: line.new,
    revision: version?.revision ?? {
      ...state.change.revision,
      head,
    },
  };
}

/** List the stored comments of some kinds in the order of their creation. */
function storedOf({ comments }: ForgeState, kinds: readonly FeedbackKind[]) {
  /** Compare the kind of one comment. */
  function hasKind({ comment }: StoredComment) {
    return kinds.includes(comment.kind);
  }

  return [...comments.values()].filter(hasKind);
}

/** Supply the address of a page of the repository below the origin of the server. */
function pageUrl(origin: string, page: string) {
  return `${origin}/${reviewTarget.path.join("/")}/${page}`;
}

/** Name the page of each thread at GitHub. */
const threadPages: Readonly<Record<FeedbackKind, string>> = {
  "issue.update": `issues/${feedbackIssue.number}`,
  "change.comment": `pull/${feedbackChange.number}`,
  "change.finding": `pull/${feedbackChange.number}`,
};

/** Supply the address of a comment as GitHub does. */
function commentUrl(origin: string, { id, kind }: ForgeComment) {
  const anchor = kind === "change.finding" ? `discussion_r${id}` : `issuecomment-${id}`;

  return pageUrl(origin, `${threadPages[kind]}#${anchor}`);
}

/** Show the author of a comment, or null for a deleted account. */
function shownAuthor({ authorId }: ForgeComment) {
  return authorId === null
    ? null
    : {
        id: Number(authorId),
      };
}

/** Show the issue as GitHub does. */
function shownIssue(origin: string, { id, state, locked, url }: ForgeIssue) {
  return {
    id: Number(id),
    number: feedbackIssue.number,
    html_url: url ?? pageUrl(origin, threadPages["issue.update"]),
    state,
    locked,
  };
}

/** Show the state of a change as GitHub does, which has no state of its own for a merge. */
function pullState({ state }: ForgeChange) {
  return state === "open" ? "open" : "closed";
}

/** Supply the address of the page of a change as GitHub does. */
function pullUrl(origin: string, { url }: ForgeChange) {
  return url ?? pageUrl(origin, threadPages["change.comment"]);
}

/** Show the change as GitHub does under the number of an issue. */
function shownPullIssue({ origin, apiRoot }: LoopbackServer, change: ForgeChange) {
  return {
    id: Number(change.id),
    number: feedbackChange.number,
    html_url: pullUrl(origin, change),
    state: pullState(change),
    locked: change.locked,
    pull_request: {
      url: `${apiRoot}${routes.github.change(reviewTarget.path, feedbackChange.number)}`,
    },
  };
}

/** Show the change as GitHub does. */
function shownPull(origin: string, change: ForgeChange) {
  const { revision } = change;

  return {
    id: Number(change.id),
    number: feedbackChange.number,
    html_url: pullUrl(origin, change),
    state: pullState(change),
    merged_at: change.state === "merged" ? "2026-01-01T00:00:00Z" : null,
    locked: change.locked,
    head: {
      sha: revision.head,
    },
    base: {
      sha: revision.base,
      repo: {
        id: Number(change.repositoryId),
      },
    },
  };
}

/** Say how a file changed. GitHub names the earlier path of a renamed file alone. */
function shownStatus({ path, previousPath: earlierPath }: ForgeFile) {
  return path === earlierPath
    ? {
        status: "modified",
      }
    : {
        status: "renamed",
        previous_filename: earlierPath,
      };
}

/** Show a file as GitHub does, which leaves out a patch that it does not show. */
function shownPullFile(file: ForgeFile) {
  const patch = shownPatch(file);

  const hunks =
    patch === null
      ? {}
      : {
          patch,
        };

  return {
    filename: file.path,
    ...shownStatus(file),
    ...hunks,
  };
}

/** Show the line of a comment as GitHub does. */
function shownPullLine(
  { outdated }: ForgeComment,
  { path, side, line, head }: ForgePosition,
  presentHead: string,
) {
  return {
    path,
    side: side === "old" ? "LEFT" : "RIGHT",
    line: outdated ? null : line,
    original_line: line,

    // GitHub moves a comment along with the head until its line is gone.
    commit_id: outdated ? head : presentHead,
    original_commit_id: head,
    subject_type: "line",
  };
}

/** Show a comment as GitHub does. */
function shownPullComment(origin: string, { revision }: ForgeChange, { comment }: StoredComment) {
  const { position } = comment;

  const line = position === null ? {} : shownPullLine(comment, position, revision.head);

  return {
    id: Number(comment.id),
    html_url: commentUrl(origin, comment),
    user: shownAuthor(comment),
    body: comment.text,
    ...line,
  };
}

/** Name each state as GitLab does. */
const gitlabStates = {
  open: "opened",
  closed: "closed",
  merged: "merged",
} as const;

/** Show a lock as GitLab does, which reports null without one. */
function shownLock(locked: boolean) {
  return locked ? true : null;
}

/** Show the issue as GitLab does. */
function shownProjectIssue(origin: string, issue: ForgeIssue) {
  return {
    id: Number(issue.id),
    iid: feedbackIssue.number,
    web_url: issue.url ?? pageUrl(origin, `-/issues/${feedbackIssue.number}`),
    state: gitlabStates[issue.state],
    confidential: issue.confidential,
    discussion_locked: shownLock(issue.locked),
  };
}

/** Show the change as GitLab does. */
function shownMerge(origin: string, change: ForgeChange) {
  const { revision } = change;

  return {
    id: Number(change.id),
    iid: feedbackChange.number,
    web_url: change.url ?? pageUrl(origin, `-/merge_requests/${feedbackChange.number}`),
    state: gitlabStates[change.state],
    discussion_locked: shownLock(change.locked),
    target_project_id: Number(change.repositoryId),
    diff_refs: {
      base_sha: revision.base,
      start_sha: revision.start,
      head_sha: revision.head,
    },
  };
}

/** Show a file as GitLab does, which sends an empty text without a patch. */
function shownMergeFile(file: ForgeFile) {
  return {
    old_path: file.previousPath,
    new_path: file.path,
    diff: shownPatch(file) ?? "",
    too_large: file.cut,
    collapsed: false,
  };
}

/** Show the line of a note as GitLab does. A context line has both numbers. */
function shownNoteLine({ revision, ...line }: StoredPlace) {
  return {
    type: "DiffNote",
    position: {
      position_type: "text",
      base_sha: revision.base,
      start_sha: revision.start,
      head_sha: revision.head,
      old_path: line.previousPath,
      new_path: line.path,
      old_line: line.old,
      new_line: line.new,
    },
  };
}

/** Show a comment as GitLab does. */
function shownNote({ comment, place }: StoredComment) {
  const line =
    place === null
      ? {
          type: null,
        }
      : shownNoteLine(place);

  return {
    id: Number(comment.id),
    body: comment.text,
    author: shownAuthor(comment),
    system: false,
    internal: comment.internal,
    ...line,
  };
}

/** Show a new comment on a line as GitLab does, which wraps it in a discussion. */
function shownDiscussion(stored: StoredComment) {
  return {
    id: `discussion-${stored.comment.id}`,
    individual_note: false,
    notes: [shownNote(stored)],
  };
}

/** Number the first comment. The comments of all kinds share one sequence. */
const firstCommentId = 7001;

/** Identify the person who writes every comment that Tessera did not write. */
const personId = "77";

/** Show the note that GitLab itself writes on every change, among the notes of its readers. */
const systemNote = {
  id: firstCommentId - 1,
  body: "added 1 commit",
  author: {
    id: Number(personId),
  },
  system: true,
  internal: false,
  type: null,
};

/** Hold the longest page that both hosts offer. */
const pageLength = 100;

/** Serve one page more than a client may read, so that a longer read is visible. */
const pageCount = 11;

/** Serve one page of a list. */
function servePage(
  server: LoopbackServer,
  route: string,
  list: () => readonly unknown[],
  page: number,
) {
  const query = new URLSearchParams({
    per_page: String(pageLength),
    page: String(page),
  });

  /** Cut the page out of the list when the request arrives. */
  function readPage() {
    return success(list().slice((page - 1) * pageLength, page * pageLength));
  }

  server.answerWith(`${route}?${query}`, readPage);
}

/** Serve every page of a list. */
function serveList(server: LoopbackServer, route: string, list: () => readonly unknown[]) {
  for (let page = 1; page <= pageCount; page += 1) {
    servePage(server, route, list, page);
  }
}

/** Serve the creation of comments below one route. */
function serveWrite(
  { server, carryOut }: Forge,
  route: string,
  plan: (body: unknown) => PlannedWrite,
) {
  /** Decode the write first, so that another form throws even if the host would refuse it. */
  function createComment({ body }: ReceivedRequest) {
    return carryOut(plan(JSON.parse(body)));
  }

  server.answerWrite("POST", route, createComment);
}

/** Answer every read and write in GitHub's form. */
function serveGithub(forge: Forge) {
  const { server, state } = forge;

  const repositoryRoute = routes.github.repository(reviewTarget.path);

  const issueRoute = `${repositoryRoute}/issues/${feedbackIssue.number}`;

  const pullIssueRoute = `${repositoryRoute}/issues/${feedbackChange.number}`;

  const pullRoute = routes.github.change(reviewTarget.path, feedbackChange.number);

  /** Read the repository with its present visibility. */
  function readRepository() {
    return success({
      id: Number(state.repositoryId),
      full_name: reviewTarget.path.join("/"),
      visibility: state.visibility,
    });
  }

  /** Read the present issue. */
  function readIssue() {
    return success(shownIssue(server.origin, state.issue));
  }

  /** Read the present change under the number of an issue. */
  function readPullIssue() {
    return success(shownPullIssue(server, state.change));
  }

  /** Read the present change. */
  function readPull() {
    return success(shownPull(server.origin, state.change));
  }

  /** List the present files. */
  function listFiles() {
    return state.files.map(shownPullFile);
  }

  /** Show one comment beside the present head. */
  function show(stored: StoredComment) {
    return shownPullComment(server.origin, state.change, stored);
  }

  /** Serve the list of one thread and the write that adds to it. */
  function serveThread(route: string, kind: FeedbackKind, read: (body: unknown) => Requested) {
    /** List the present comments of the thread. */
    function listComments() {
      return storedOf(state, [kind]).map(show);
    }

    /** Decode a new comment of the thread. */
    function plan(body: unknown): PlannedWrite {
      return {
        kind,
        requested: read(body),
        misplaced: 422,
        show,
      };
    }

    serveList(server, route, listComments);

    serveWrite(forge, route, plan);
  }

  server.answerWith(repositoryRoute, readRepository);

  server.answerWith(issueRoute, readIssue);

  server.answerWith(pullIssueRoute, readPullIssue);

  server.answerWith(pullRoute, readPull);

  serveList(server, `${pullRoute}/files`, listFiles);

  serveThread(`${issueRoute}/comments`, "issue.update", requestedText);

  serveThread(`${pullIssueRoute}/comments`, "change.comment", requestedText);

  serveThread(`${pullRoute}/comments`, "change.finding", requestedPullComment);
}

/** Answer every read and write in GitLab's form. */
function serveGitlab(forge: Forge) {
  const { server, state } = forge;

  const projectRoute = routes.gitlab.repository(reviewTarget.path);

  const issueRoute = `${projectRoute}/issues/${feedbackIssue.number}`;

  const mergeRoute = routes.gitlab.change(reviewTarget.path, feedbackChange.number);

  /** Read the project with its present visibility. */
  function readProject() {
    return success({
      id: Number(state.repositoryId),
      path_with_namespace: reviewTarget.path.join("/"),
      visibility: state.visibility,
    });
  }

  /** Read the present issue. */
  function readIssue() {
    return success(shownProjectIssue(server.origin, state.issue));
  }

  /** Read the present change. */
  function readMerge() {
    return success(shownMerge(server.origin, state.change));
  }

  /** List the present files. */
  function listFiles() {
    return state.files.map(shownMergeFile);
  }

  /** List the present notes of the issue. */
  function listIssueNotes() {
    return storedOf(state, ["issue.update"]).map(shownNote);
  }

  /** List the present notes of the change. One list holds the general and the line notes. */
  function listMergeNotes() {
    return [systemNote, ...storedOf(state, ["change.comment", "change.finding"]).map(shownNote)];
  }

  /** Decode a new note on the issue. */
  function planIssueNote(body: unknown): PlannedWrite {
    return {
      kind: "issue.update",
      requested: requestedIssueNote(body),
      misplaced: 400,
      show: shownNote,
    };
  }

  /** Decode a new general note on the change. */
  function planMergeNote(body: unknown): PlannedWrite {
    return {
      kind: "change.comment",
      requested: requestedText(body),
      misplaced: 400,
      show: shownNote,
    };
  }

  /** Decode a new discussion on one line of the change. */
  function planDiscussion(body: unknown): PlannedWrite {
    return {
      kind: "change.finding",
      requested: requestedDiscussion(body),
      misplaced: 400,
      show: shownDiscussion,
    };
  }

  server.answerWith(projectRoute, readProject);

  server.answerWith(issueRoute, readIssue);

  server.answerWith(mergeRoute, readMerge);

  serveList(server, `${mergeRoute}/diffs`, listFiles);

  serveList(server, `${issueRoute}/notes`, listIssueNotes);

  serveList(server, `${mergeRoute}/notes`, listMergeNotes);

  serveWrite(forge, `${issueRoute}/notes`, planIssueNote);

  serveWrite(forge, `${mergeRoute}/notes`, planMergeNote);

  serveWrite(forge, `${mergeRoute}/discussions`, planDiscussion);
}

/** List the files that the change shows at first. */
const seedFiles: readonly ForgeFile[] = [
  {
    path: changedPath,
    previousPath: changedPath,
    patch: feedbackPatch,
    cut: false,
  },
  {
    path: renamedPath,
    previousPath,
    patch: feedbackPatch,
    cut: false,
  },
  {
    path: unshownPath,
    previousPath: unshownPath,
    patch: null,
    cut: false,
  },
];

/**
 * Supply the commits that the change shows at first.
 * @param form Wire format of the host. GitHub shows no start, so it equals the base there.
 * @returns Three different commits for GitLab and two for GitHub.
 */
export function feedbackRevision(form: HostForm): DiffRevision {
  const base = "b".repeat(40);

  return {
    head: "a".repeat(40),
    base,
    start: form === "github" ? base : "c".repeat(40),
  };
}

/** Build the state of a host that nobody has commented on. */
function seedState(form: HostForm): ForgeState {
  return {
    repositoryId: reviewTarget.repositoryId,
    visibility: "private",
    issue: {
      state: "open",
      locked: false,
      confidential: false,
      id: feedbackIssue.id,
      url: null,
    },
    change: {
      url: null,
      state: "open",
      locked: false,
      revision: feedbackRevision(form),
      id: feedbackChange.id,
      repositoryId: reviewTarget.repositoryId,
    },
    files: seedFiles,
    earlier: [],
    comments: new Map(),
  };
}

/** Answer with an outage, which proves nothing about the request before it. */
function outage(): Answer {
  return {
    status: 502,
    headers: {},
    body: {
      message: "Bad Gateway",
    },
  };
}

/** Refuse a write without an effect. */
function refusal(status: number): Answer {
  return {
    status,
    headers: {},
    body: {
      message: "Validation Failed",
    },
  };
}

/** Do nothing before a write. */
function keepState() {}

/**
 * Keep an issue, a change and their comments behind one controlled server and answer from their
 * present state.
 * @param server Server that answers the requests.
 * @param form Wire format of the answers.
 * @returns Functions that change and read the state.
 */
function feedbackForge(server: LoopbackServer, form: HostForm) {
  const state = seedState(form);

  let mode: WriteMode = "answer";

  let distortion: Partial<ForgeComment> = {};

  let beforeWrite: () => void = keepState;

  let nextNumber = firstCommentId;

  /** Assign the next identifier. A removed comment does not free its own. */
  function assignId() {
    const id = String(nextNumber);

    nextNumber += 1;

    return id;
  }

  /** Store a comment together with everything that its line has now. */
  function store(comment: ForgeComment): StoredComment {
    const { position } = comment;

    const stored: StoredComment = {
      comment,
      place: position === null ? null : placeOf(state, position),
    };

    state.comments.set(comment.id, stored);

    return stored;
  }

  /** Create the comment that a write asks for, with the distortion that the test chose. */
  function create(kind: FeedbackKind, { text, target }: Requested) {
    const position = target === null ? null : target.position;

    return store({
      id: assignId(),
      kind,
      authorId: server.principalId,
      text,
      internal: false,
      position,
      outdated: isGone(state, position),
      ...distortion,
    });
  }

  /** Answer a write that was carried out, as the mode says. */
  function answerCarriedOut(shown: unknown): Answer {
    if (mode === "lose") {
      return outage();
    }

    return {
      status: 201,
      headers: {},
      body: mode === "garble" ? {} : shown,
    };
  }

  /** Carry out a write, unless the mode or its line forbids it. */
  function carryOut({ kind, requested, misplaced, show }: PlannedWrite): Answer {
    beforeWrite();

    if (mode === "reject") {
      return refusal(422);
    }

    if (mode === "drop") {
      return outage();
    }

    if (isMisplaced(state, requested)) {
      return refusal(misplaced);
    }

    return answerCarriedOut(show(create(kind, requested)));
  }

  const forge: Forge = {
    server,
    state,
    carryOut,
  };

  if (form === "github") {
    serveGithub(forge);
  } else {
    serveGitlab(forge);
  }

  /** Choose who can read the repository. */
  function setVisibility(visibility: Visibility) {
    state.visibility = visibility;
  }

  /** Put another repository at the path. Its issue, its change and its files look the same. */
  function exchangeRepository() {
    state.repositoryId = exchangedId;
  }

  /** Replace fields of the issue. */
  function changeIssue(changes: Partial<ForgeIssue>) {
    state.issue = {
      ...state.issue,
      ...changes,
    };
  }

  /** Show other commits and keep the versions before them. */
  function moveTo(revision: DiffRevision, lines: PushedLines) {
    /** Keep one version and remember whether its lines are gone. */
    function keepVersion(version: DiffVersion): DiffVersion {
      return {
        ...version,
        gone: version.gone || lines === "gone",
      };
    }

    state.earlier = versionsOf(state).map(keepVersion);

    state.change = {
      ...state.change,
      revision,
    };
  }

  /** Replace fields of the change. Another revision leaves the comments as they are. */
  function changeChange(changes: Partial<ForgeChange>) {
    if (changes.revision !== undefined) {
      moveTo(changes.revision, "same");
    }

    state.change = {
      ...state.change,
      ...changes,
    };
  }

  /** Replace the files that the present version of the change shows. */
  function setFiles(files: readonly ForgeFile[]) {
    state.files = files;
  }

  /** Replace fields of a stored comment. A test that names an unknown one is wrong. */
  function update(id: string, changes: Partial<ForgeComment>) {
    const stored = state.comments.get(id);

    if (!stored) {
      throw Error("The host has no such comment");
    }

    state.comments.set(id, {
      ...stored,
      comment: {
        ...stored.comment,
        ...changes,
      },
    });
  }

  /** Make every comment on a line outdated. */
  function outdateLines() {
    for (const { comment } of [...state.comments.values()]) {
      if (comment.position !== null) {
        update(comment.id, {
          outdated: true,
        });
      }
    }
  }

  /** Move the head and say whether the change still shows the lines from before. */
  function push(head: string, lines: PushedLines) {
    moveTo(
      {
        ...state.change.revision,
        head,
      },
      lines,
    );

    if (lines === "gone") {
      outdateLines();
    }
  }

  /** Add a comment past Tessera. Unnamed fields describe a person's comment on the issue. */
  function add(changes: Partial<ForgeComment> = {}) {
    const { comment } = store({
      id: assignId(),
      kind: "issue.update",
      authorId: personId,
      text: "Synthetic comment",
      internal: false,
      position: null,
      outdated: false,
      ...changes,
    });

    return comment.id;
  }

  /** Replace the text of a comment. */
  function edit(id: string, text: string) {
    update(id, {
      text,
    });
  }

  /** Remove a comment. A test that names an unknown one is wrong. */
  function remove(id: string) {
    if (!state.comments.delete(id)) {
      throw Error("The host has no such comment");
    }
  }

  /** Limit a comment to the members of the project. */
  function makeInternal(id: string) {
    update(id, {
      internal: true,
    });
  }

  /** Choose what happens to every later write. */
  function control(next: WriteMode) {
    mode = next;
  }

  /** Replace fields of every comment that a later write creates. */
  function distort(changes: Partial<ForgeComment>) {
    distortion = changes;
  }

  /** Run a step when a write arrives and before it is carried out. */
  function onWrite(step: () => void) {
    beforeWrite = step;
  }

  /** Recognize a request that changes something. */
  function isWrite({ method }: ReceivedRequest) {
    return method !== "GET";
  }

  /** List the writes that arrived, whether or not they were carried out. */
  function writes() {
    return server.requests().filter(isWrite);
  }

  /** Read the comment without its place. */
  function commentOf({ comment }: StoredComment) {
    return comment;
  }

  /** List every comment in the order of its creation. */
  function comments(): readonly ForgeComment[] {
    return [...state.comments.values()].map(commentOf);
  }

  return {
    setVisibility,
    exchangeRepository,
    changeIssue,
    changeChange,
    setFiles,
    push,
    add,
    edit,
    remove,
    makeInternal,
    control,
    distort,
    onWrite,
    writes,
    comments,
  };
}

/** Control the issue, the change and the comments of one controlled host. */
export type FeedbackForge = ReturnType<typeof feedbackForge>;

/** Receive the servers behind a controlled host. */
type Servers = Effect.Success<ReturnType<typeof repositoryServers>>;

/** List every kind of comment. */
const allKinds: readonly FeedbackKind[] = ["issue.update", "change.comment", "change.finding"];

/** Read the first configured installation. */
function firstInstance({ directory }: RepositoryHost): RepositoryInstance {
  const instance = directory.instances.get(firstSite.instance);

  if (!instance) {
    throw Error("The directory has no such installation");
  }

  return instance;
}

/**
 * Build a host whose first installation holds an issue and a change with comments. It extends the
 * host of the reviews and leaves their routes as they are.
 * @param servers Controlled servers of one test.
 * @param form Wire format of the first installation.
 * @returns The configured host, its state, the provider and the decisions that enable a write.
 */
export function feedbackHost(servers: Servers, form: HostForm) {
  const { host } = reviewHost(servers, form);

  const instance = firstInstance(host);

  const provider: FeedbackProvider =
    form === "github" ? githubFeedback(instance) : gitlabFeedback(instance);

  /** Record a decision for the target repository. It enables every kind by default. */
  function route(
    projectId: string,
    kinds: readonly FeedbackKind[] = allKinds,
  ): FeedbackRoute<FeedbackProvider> {
    return {
      projectId,
      adapter: instance.id,
      apiRoot: instance.apiRoot,
      repositoryId: reviewTarget.repositoryId,
      principalId: servers.first.principalId,
      kinds,
      provider,
    };
  }

  return {
    host,
    forge: feedbackForge(servers.first, form),
    provider,
    route,
  };
}

/** Receive one configured host with its comments. */
export type FeedbackHost = ReturnType<typeof feedbackHost>;
