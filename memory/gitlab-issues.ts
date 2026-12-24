import { Effect, Schema as S } from "effect";
import {
  HostId,
  type ReadRefusal,
  type RepositoryQuery,
  type VerifiedRead,
} from "../runtime/repository-host.ts";
import {
  invalidIssueReport,
  readIssueAnswer,
  repositoryPage,
  type HeaderAnswer,
  type IssueComment,
  type IssuePage,
  type IssueReader,
} from "./repository-issue.ts";

/** Supply a whole number that is not negative. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Receive an issue or another work item, which GitLab serves under one route. */
const IssueEntry = S.Struct({
  /** Receive the identifier, which no other issue of the installation shares. */
  id: HostId,

  /** Receive the number within the project. */
  iid: HostId,

  /** Receive the identifier of the project that holds the issue. */
  project_id: HostId,

  /** Receive the title. */
  title: S.String,

  /** Receive the description, or null when the issue has none. */
  description: S.NullOr(S.String),

  /** List the names of the labels. */
  labels: S.Array(S.String),

  /** Receive the state in GitLab's spelling. */
  state: S.Literals([
    /** The issue still asks for work. */
    "opened",
    /** Someone closed the issue. */
    "closed",
  ]),

  /** Receive the type, such as `issue`, `incident` or `task`. */
  issue_type: S.String,

  /** Receive whether only a part of the readers sees the issue. */
  confidential: S.Boolean,

  /** Receive the number of notes that GitLab did not write itself. */
  user_notes_count: count,
});

/** Receive the used fields of an issue. */
type IssueEntry = typeof IssueEntry.Type;

/** Decode an issue. */
const decodeIssue = S.decodeUnknownEffect(IssueEntry);

/** Receive one note. */
const NoteEntry = S.Struct({
  /** Receive the identifier, which survives an edit. */
  id: HostId,

  /** Receive the text, or null when it is empty. */
  body: S.NullOr(S.String),

  /** Receive whether GitLab itself wrote the note, for example about a changed label. */
  system: S.Boolean,

  /** Receive whether only members of the project see the note. */
  internal: S.Boolean,
});

/** Receive the used fields of a note. */
type NoteEntry = typeof NoteEntry.Type;

/** Decode one page of notes. */
const decodeNotes = S.decodeUnknownEffect(S.Array(NoteEntry));

/** Address the issue below the API root. GitLab takes the whole project path as one segment. */
function issueSegments({ path }: VerifiedRead, number: number) {
  return ["projects", path.join("/"), "issues", String(number)];
}

/** Build the web address of the issue. */
function issuePage(source: VerifiedRead, number: number) {
  return repositoryPage(source, ["-", "issues", String(number)]);
}

/** Detect the requested issue. A moved issue belongs to another project. */
function isRequested({ binding }: VerifiedRead, number: number, entry: IssueEntry) {
  return entry.iid === number && String(entry.project_id) === binding.repositoryId;
}

/** List the types that describe work for a run. Tasks and other work items have their own rules. */
const issueTypes = new Set(["issue", "incident"]);

/** Translate an answer that names the requested number. */
function toAnswer(source: VerifiedRead, entry: IssueEntry): HeaderAnswer {
  if (!issueTypes.has(entry.issue_type)) {
    return {
      _tag: "NotAnIssue",
      confidential: entry.confidential,
    };
  }

  return {
    _tag: "Issue",
    header: {
      id: String(entry.id),
      number: entry.iid,
      url: issuePage(source, entry.iid),
      title: entry.title,
      description: entry.description ?? "",
      labels: entry.labels,
      state: entry.state === "opened" ? "open" : "closed",
      confidential: entry.confidential,
      commentCount: entry.user_notes_count,
    },
  };
}

/**
 * Read an issue in GitLab's form. Only the types `issue` and `incident` are issues. Another number
 * or a `project_id` other than the verified one is an `InvalidReport`.
 */
function readHeader(
  source: VerifiedRead,
  number: number,
): Effect.Effect<HeaderAnswer, ReadRefusal> {
  return Effect.gen(
    /** Check what the answer names before anything else is used. */
    function* readIssue() {
      const { content } = yield* readIssueAnswer(source, {
        segments: issueSegments(source, number),
        decode: decodeIssue,
      });

      if (!isRequested(source, number, content)) {
        return yield* invalidIssueReport(source);
      }

      return toAnswer(source, content);
    },
  );
}

/** Ask for one page of the largest size, from the oldest note to the newest. */
function pageQuery(page: number): RepositoryQuery {
  return {
    per_page: "100",
    page: String(page),
    sort: "asc",
    order_by: "created_at",
  };
}

/** Match a note that a person or an integration wrote. */
function isWritten({ system }: NoteEntry) {
  return !system;
}

/** Look for the number of the next page. GitLab leaves the header empty on the last one. */
function announcesNext(
  nextPage:
    /** GitLab names the next page, or nothing on the last one. */
    | string
    /** The answer omits the header. */
    | null,
) {
  return Boolean(nextPage);
}

/**
 * Read one page of notes in GitLab's form. Notes that GitLab itself wrote are left out, so a page
 * can be empty although another one follows. Internal notes are kept and marked.
 */
function readComments(
  source: VerifiedRead,
  number: number,
  page: number,
): Effect.Effect<IssuePage, ReadRefusal> {
  const address = issuePage(source, number);

  /** Translate one written note. */
  function toComment({ id, body, internal }: NoteEntry): IssueComment {
    return {
      id: String(id),
      url: `${address}#note_${id}`,
      text: body ?? "",
      internal,
    };
  }

  return Effect.gen(
    /** Translate the written notes in the order of GitLab. */
    function* readPage() {
      const { content, header } = yield* readIssueAnswer(source, {
        segments: [...issueSegments(source, number), "notes"],
        query: pageQuery(page),
        decode: decodeNotes,
      });

      return {
        comments: content.filter(isWritten).map(toComment),
        more: announcesNext(header("x-next-page")),
      };
    },
  );
}

/** Translate the issues of GitLab. The format follows its documentation and was not observed. */
export const gitlabIssues: IssueReader = {
  provider: "gitlab",
  hidesComments: true,
  header: readHeader,
  comments: readComments,
};
