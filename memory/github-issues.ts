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

/** Receive a label of which only the name is used. */
const LabelEntry = S.Struct({
  /** Receive the present name. */
  name: S.String,
});

/** Receive an issue or a pull request, which GitHub serves under one route. */
const IssueEntry = S.Struct({
  /** Receive the identifier, which no other issue shares. */
  id: HostId,

  /** Receive the number within the repository. */
  number: HostId,

  /** Receive the API address of the repository that holds the issue. */
  repository_url: S.String,

  /** Receive the title. */
  title: S.String,

  /** Receive the description, or null when the issue has none. */
  body: S.NullOr(S.String),

  /** List the labels. */
  labels: S.Array(LabelEntry),

  /** Receive the state, which GitHub spells like the shared form. */
  state: S.Literals([
    /** The issue still asks for work. */
    "open",
    /** Someone closed the issue. */
    "closed",
  ]),

  /** Receive the number of comments. */
  comments: count,

  /** Receive the mark of a pull request. An issue lacks the key. */
  pull_request: S.optionalKey(S.Unknown),
});

/** Receive the used fields of an issue. */
type IssueEntry = typeof IssueEntry.Type;

/** Decode an issue. */
const decodeIssue = S.decodeUnknownEffect(IssueEntry);

/** Receive one comment. */
const CommentEntry = S.Struct({
  /** Receive the identifier, which survives an edit. */
  id: HostId,

  /** Receive the text, or null when it is empty. */
  body: S.NullOr(S.String),
});

/** Decode one page of comments. */
const decodeComments = S.decodeUnknownEffect(S.Array(CommentEntry));

/** Address the issue below the API root. */
function issueSegments({ path }: VerifiedRead, number: number) {
  return ["repos", ...path, "issues", String(number)];
}

/** Build the web address of the issue. */
function issuePage(source: VerifiedRead, number: number) {
  return repositoryPage(source, ["issues", String(number)]);
}

/**
 * Compare the end of an API address with the configured path. GitHub ignores the case of names.
 * The leading slash keeps an owner apart whose name only ends like the configured one.
 */
function namesRepository(address: string, path: readonly string[]) {
  const ending = `/${path.join("/")}`;

  return address.toLowerCase().endsWith(ending.toLowerCase());
}

/** Detect the requested issue. A transferred issue is answered from its new repository. */
function isRequested({ path }: VerifiedRead, number: number, entry: IssueEntry) {
  return entry.number === number && namesRepository(entry.repository_url, path);
}

/** Take the name of a label. */
function labelName({ name }: typeof LabelEntry.Type) {
  return name;
}

/** Translate an answer that names the requested number. */
function toAnswer(source: VerifiedRead, entry: IssueEntry): HeaderAnswer {
  if ("pull_request" in entry) {
    return {
      _tag: "NotAnIssue",
      confidential: false,
    };
  }

  return {
    _tag: "Issue",
    header: {
      id: String(entry.id),
      number: entry.number,
      url: issuePage(source, entry.number),
      title: entry.title,
      description: entry.body ?? "",
      labels: entry.labels.map(labelName),
      state: entry.state,
      confidential: false,
      commentCount: entry.comments,
    },
  };
}

/**
 * Read an issue in GitHub's form. An answer with the key `pull_request` is not an issue. Another
 * number or a `repository_url` outside the configured path is an `InvalidReport`.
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

/** Ask for one page of the largest size that GitHub permits. */
function pageQuery(page: number): RepositoryQuery {
  return {
    per_page: "100",
    page: String(page),
  };
}

/** Look for the next page in a `Link` header. Its address is ignored, as it can lead elsewhere. */
function announcesNext(
  link:
    /** GitHub announces related pages. */
    | string
    /** The list has a single page. */
    | null,
) {
  return /;\s*rel="next"/u.test(link ?? "");
}

/**
 * Read one page of comments in GitHub's form. The `link` header only tells whether another page
 * exists, because its address could name another resource.
 */
function readComments(
  source: VerifiedRead,
  number: number,
  page: number,
): Effect.Effect<IssuePage, ReadRefusal> {
  const address = issuePage(source, number);

  /** Translate one comment. GitHub shows it to every reader of the issue. */
  function toComment({ id, body }: typeof CommentEntry.Type): IssueComment {
    return {
      id: String(id),
      url: `${address}#issuecomment-${id}`,
      text: body ?? "",
      internal: false,
    };
  }

  return Effect.gen(
    /** Translate the entries in the order of GitHub. */
    function* readPage() {
      const { content, header } = yield* readIssueAnswer(source, {
        segments: [...issueSegments(source, number), "comments"],
        query: pageQuery(page),
        decode: decodeComments,
      });

      return {
        comments: content.map(toComment),
        more: announcesNext(header("link")),
      };
    },
  );
}

/** Translate the issues of GitHub, which has no confidential issues and no internal comments. */
export const githubIssues: IssueReader = {
  provider: "github",
  hidesComments: false,
  header: readHeader,
  comments: readComments,
};
