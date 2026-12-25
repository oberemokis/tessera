import { Effect, Option, Result, Schema as S } from "effect";
import { LinePosition, Visibility, type FeedbackKind } from "../core/host-feedback.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  ChangedFile,
  ShownChange,
  ShownComment,
  ShownIssue,
} from "../policies/host-feedback.ts";
import type { FeedbackProvider, FeedbackTarget } from "./host-feedback.ts";
import {
  HostId,
  readReport,
  repositoryFailure,
  type RepositoryApi,
  type RepositoryFailure,
  type WriteObject,
  type WriteRequest,
} from "./repository-host.ts";
import { pageAddress, readEntries, requireDecoded } from "./review-request.ts";

/** Number the lines as an approved position does. */
const { line: lineNumber } = LinePosition.fields;

/** Receive a repository or an account, of which only the identifier is used. */
const Identified = S.Struct({
  /** Receive the identifier, which survives a rename. */
  id: HostId,
});

/** Decode who can read a repository. */
const decodeRepository = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the readers. An unknown word is refused, since it could mean more readers. */
    visibility: Visibility,
  }),
);

/** Receive one changed file. */
const FileEntry = S.Struct({
  /** Receive the path at the head. */
  filename: S.String,

  /** Receive the path before a rename. */
  previous_filename: S.optionalKey(S.String),

  /**
   * Receive the hunks. GitHub leaves them out for a binary or a large file. It can also cut them
   * without a mark, and a cut exactly between two hunks stays unnoticed.
   */
  patch: S.optional(S.String),
});

/** Receive one decoded file. */
type FileEntry = typeof FileEntry.Type;

/** Decode every changed file of a pull request. */
const decodeFiles = S.decodeUnknownOption(S.Array(FileEntry));

/** Receive a state, which does not tell a merged pull request from a closed one. */
const State = S.Literals([
  /** The issue or the pull request is open. */
  "open",
  /** The issue is closed, or the pull request was merged or closed. */
  "closed",
]);

/** Describe an issue whose page belongs to one installation. */
function issueForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number, which issues and pull requests share. */
    number: HostId,

    /** Receive the address of the page. */
    html_url: pageAddress(instance),

    /** Receive the state. */
    state: State,

    /** Receive whether only collaborators may comment. */
    locked: S.Boolean,

    /** Receive a part that only a pull request has. Its content is not used. */
    pull_request: S.optionalKey(S.Unknown),
  });
}

/** Receive one decoded issue. */
type Issue = ReturnType<typeof issueForm>["Type"];

/** Describe a pull request whose page belongs to one installation. */
function pullForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number within the target repository. */
    number: HostId,

    /** Receive the address of the page. */
    html_url: pageAddress(instance),

    /** Receive the state. */
    state: State,

    /** Receive the time of the merge, or null without one. */
    merged_at: S.NullOr(S.String),

    /** Receive whether only collaborators may comment. */
    locked: S.Boolean,

    /** Receive the side with the proposed commits. */
    head: S.Struct({
      /** Receive the newest proposed commit. */
      sha: Revision,
    }),

    /** Receive the side that would accept the commits. */
    base: S.Struct({
      /** Receive the target commit. */
      sha: Revision,

      /** Receive the target repository. */
      repo: Identified,
    }),
  });
}

/** Receive one decoded pull request. */
type Pull = ReturnType<typeof pullForm>["Type"];

/** Describe the parts that every comment of one installation has. */
function generalForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier of the comment. */
    id: HostId,

    /** Receive the address of the comment. */
    html_url: pageAddress(instance),

    /** Receive the author, or null for a deleted account. */
    user: S.NullOr(Identified),

    /** Receive the complete body. */
    body: S.String,
  });
}

/** Receive the parts that every comment has. */
type GeneralComment = ReturnType<typeof generalForm>["Type"];

/** Describe a comment on one line of a pull request. */
function lineForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the parts that every comment has. */
    ...generalForm(instance).fields,

    /** Require a comment on a line. */
    subject_type: S.Literal("line"),

    /** Receive the path of the file at the head. */
    path: S.String,

    /** Receive the side whose numbers count. */
    side: S.Literals([
      /** The file before the change. */
      "LEFT",
      /** The file after the change. */
      "RIGHT",
    ]),

    /** Receive the present number of the line, or null if the change no longer shows it. */
    line: S.NullOr(lineNumber),

    /** Receive the number at the time of the comment. */
    original_line: lineNumber,

    /** Receive the head at the time of the comment. */
    original_commit_id: Revision,
  });
}

/** Receive one decoded comment on a line. */
type LineComment = ReturnType<typeof lineForm>["Type"];

/** Describe a comment on a whole file of a pull request. */
function fileForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the parts that every comment has. */
    ...generalForm(instance).fields,

    /** Require a comment on a file. */
    subject_type: S.Literal("file"),
  });
}

/** Describe every comment on the changed files of a pull request. */
function findingForm(instance: RepositoryInstance) {
  return S.Union([lineForm(instance), fileForm(instance)]);
}

/** Receive one decoded comment on the changed files. */
type Finding = ReturnType<typeof findingForm>["Type"];

/** Read each side of a comment. */
const shownSides: Readonly<Record<LineComment["side"], LinePosition["side"]>> = {
  LEFT: "old",
  RIGHT: "new",
};

/** Spell each side for GitHub. */
const sentSides: Readonly<Record<LinePosition["side"], LineComment["side"]>> = {
  old: "LEFT",
  new: "RIGHT",
};

/** Detect a pull request, which GitHub also shows under the number of an issue. */
function isPull(issue: Issue) {
  return issue.pull_request !== undefined;
}

/** Translate an issue. GitHub has no issue with fewer readers than its repository. */
function toIssue({ id, number, html_url: url, state, locked }: Issue): ShownIssue {
  return {
    id: String(id),
    number,
    url,
    state,
    locked,
    confidential: false,
  };
}

/** Translate the state. Only the time of the merge shows that a closed pull request was merged. */
function phaseOf({ state, merged_at: mergedAt }: Pull): ShownChange["state"] {
  return mergedAt === null ? state : "merged";
}

/** Translate a pull request. */
function toChange(pull: Pull): ShownChange {
  const { id, number, html_url: url, locked, head, base } = pull;

  return {
    id: String(id),
    number,
    url,
    state: phaseOf(pull),
    locked,
    revision: {
      head: head.sha,
      base: base.sha,

      // GitHub names no separate start of the comparison.
      start: base.sha,
    },
  };
}

/** Translate a changed file. */
function toFile({ filename, previous_filename: previous, patch }: FileEntry): ChangedFile {
  return {
    path: filename,
    previousPath: previous ?? filename,
    patch: patch ?? null,
  };
}

/** Find the file with the wanted path at the head, or return null without one. */
function findFile(files: readonly FileEntry[], filePath: string) {
  /** Compare the path at the head. */
  function isWanted({ filename }: FileEntry) {
    return filename === filePath;
  }

  return files.find(isWanted) ?? null;
}

/** Translate the parts that every comment has. GitHub limits no comment to some readers. */
function toComment({ id, html_url: url, user, body }: GeneralComment): ShownComment {
  return {
    id: String(id),
    url,
    authorId: user === null ? null : String(user.id),
    text: body,
    internal: false,
    position: null,
    outdated: false,
  };
}

/** Read the approved line. A push changes the present number and keeps the original one. */
function positionOf(comment: LineComment): ShownComment["position"] {
  return {
    path: comment.path,
    side: shownSides[comment.side],
    line: comment.original_line,
    head: comment.original_commit_id,
  };
}

/** Translate a comment on the changed files. */
function toFinding(finding: Finding): ShownComment {
  const comment = toComment(finding);

  // A comment on a whole file has no line that a push could remove.
  if (finding.subject_type === "file") {
    return comment;
  }

  return {
    ...comment,
    position: positionOf(finding),
    outdated: finding.line === null,
  };
}

/** Address a repository. */
function repositorySegments(path: readonly string[]) {
  return ["repos", ...path];
}

/** Address one issue. A pull request has its general comments under the same address. */
function issueSegments(path: readonly string[], number: number) {
  return [...repositorySegments(path), "issues", String(number)];
}

/** Address one pull request. */
function pullSegments(path: readonly string[], number: number) {
  return [...repositorySegments(path), "pulls", String(number)];
}

/** Address the comments of one kind. The same address lists them and accepts a new one. */
function threadSegments(path: readonly string[], kind: FeedbackKind, number: number) {
  const subject =
    kind === "change.finding" ? pullSegments(path, number) : issueSegments(path, number);

  return [...subject, "comments"];
}

/** Select a comment on one line. */
type FindingTarget = Extract<
  FeedbackTarget,
  {
    /** Select a finding. */
    readonly kind: "change.finding";
  }
>;

/** Read the number on the approved side. A proven line always has it. */
function approvedNumber({ line, side }: FindingTarget) {
  const number = line[side];

  // Without a number GitHub would receive a request for another place.
  if (number === null) {
    throw Error("Expected a line number on the approved side");
  }

  return number;
}

/** Name the line of a finding. A general comment has none. */
function lineFields(target: FeedbackTarget): WriteObject {
  if (target.kind !== "change.finding") {
    return {};
  }

  return {
    commit_id: target.revision.head,
    path: target.line.path,
    line: approvedNumber(target),
    side: sentSides[target.side],
  };
}

/** Build the write that creates one comment. */
function creation(path: readonly string[], target: FeedbackTarget, body: string): WriteRequest {
  return {
    method: "POST",
    segments: threadSegments(path, target.kind, target.number),
    body: {
      body,
      ...lineFields(target),
    },
  };
}

/**
 * Speak the wire format of comments of one GitHub installation.
 * @param instance Configured installation, whose web origin limits the addresses of its comments.
 * @returns The wire format of its comments.
 */
export function githubFeedback(instance: RepositoryInstance): FeedbackProvider {
  const decodeIssue = S.decodeUnknownEffect(issueForm(instance));

  const decodePull = S.decodeUnknownEffect(pullForm(instance));

  const decodeGeneral = S.decodeUnknownOption(generalForm(instance));

  const decodeFinding = S.decodeUnknownOption(findingForm(instance));

  /** Refuse a path that is not an owner and a name. */
  function requireRepository(path: readonly string[]): Result.Result<void, RepositoryFailure> {
    // A further segment would address another resource of the API.
    if (path.length !== 2) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    return Result.succeed(undefined);
  }

  /** Refuse an answer about another object than the requested one. */
  function requireSame<A>(shown: A, requested: A): Result.Result<void, RepositoryFailure> {
    if (shown !== requested) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    return Result.succeed(undefined);
  }

  /** Decode one comment of a kind, or return nothing for another form. */
  function decode(kind: FeedbackKind, body: unknown) {
    if (kind === "change.finding") {
      const finding = decodeFinding(body);

      return Option.isSome(finding) ? toFinding(finding.value) : undefined;
    }

    const comment = decodeGeneral(body);

    return Option.isSome(comment) ? toComment(comment.value) : undefined;
  }

  /** Decode every entry, or refuse the whole list, because a skipped comment would look absent. */
  function decodeThread(
    kind: FeedbackKind,
    entries: readonly unknown[],
  ): Result.Result<readonly ShownComment[], RepositoryFailure> {
    const comments: ShownComment[] = [];

    for (const entry of entries) {
      const comment = requireDecoded(instance, decode(kind, entry));

      if (Result.isFailure(comment)) {
        return Result.fail(comment.failure);
      }

      comments.push(comment.success);
    }

    return Result.succeed(comments);
  }

  /** Decode every file, or refuse the whole list, because a skipped file would look unchanged. */
  function requireFiles(entries: readonly unknown[]) {
    const files = decodeFiles(entries);

    return requireDecoded(instance, Option.isSome(files) ? files.value : undefined);
  }

  /** Read who can read the repository. */
  const readVisibility = Effect.fn(function* (api: RepositoryApi, path: readonly string[]) {
    yield* Effect.fromResult(requireRepository(path));

    const { visibility } = yield* readReport(
      api,
      instance,
      repositorySegments(path),
      decodeRepository,
    );

    return visibility;
  });

  /** Read one issue, or null if its number belongs to a pull request. */
  const readIssue = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const issue = yield* readReport(api, instance, issueSegments(path, number), decodeIssue);

    yield* Effect.fromResult(requireSame(issue.number, number));

    return isPull(issue) ? null : toIssue(issue);
  });

  /** Read one pull request of the verified repository. */
  const readChange = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    repositoryId: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const pull = yield* readReport(api, instance, pullSegments(path, number), decodePull);

    yield* Effect.fromResult(requireSame(pull.number, number));

    yield* Effect.fromResult(requireSame(String(pull.base.repo.id), repositoryId));

    return toChange(pull);
  });

  /** Read one file of a pull request, or null if the pull request does not contain it. */
  const readFile = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    filePath: string,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const entries = yield* readEntries(api, instance, {
      segments: [...pullSegments(path, number), "files"],
      filters: {},
    });

    const files = yield* Effect.fromResult(requireFiles(entries));

    const file = findFile(files, filePath);

    return file === null ? null : toFile(file);
  });

  /** Read every comment of the thread that a kind belongs to. */
  const readComments = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    kind: FeedbackKind,
    number: number,
  ) {
    yield* Effect.fromResult(requireRepository(path));

    const entries = yield* readEntries(api, instance, {
      segments: threadSegments(path, kind, number),
      filters: {},
    });

    return yield* Effect.fromResult(decodeThread(kind, entries));
  });

  return {
    provider: "github",
    visibility: readVisibility,
    issue: readIssue,
    change: readChange,
    file: readFile,
    comments: readComments,
    creation,
    decode,
  };
}
