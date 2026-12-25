import { Effect, Option, Result, Schema as S } from "effect";
import { LinePosition, Visibility, type FeedbackKind } from "../core/host-feedback.ts";
import type { RepositoryInstance } from "../core/repository.ts";
import { Revision } from "../evaluation/change-gate.ts";
import type {
  ChangedFile,
  ResolvedLine,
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

/** Mark a note on the changed files, as GitLab spells its type. */
const findingType = "DiffNote";

/** Number the lines as an approved position does. */
const { line: lineNumber } = LinePosition.fields;

/** Decode who can read a project. */
const decodeProject = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the readers. An unknown word is refused, since it could mean more readers. */
    visibility: Visibility,
  }),
);

/** Receive one changed file. */
const FileEntry = S.Struct({
  /** Receive the path before the change. */
  old_path: S.String,

  /** Receive the path at the head. */
  new_path: S.String,

  /** Receive the hunks, or an empty text without any. */
  diff: S.String,

  /** Receive whether GitLab left out the hunks because of their size. */
  too_large: S.Boolean,

  /** Receive whether GitLab left out the hunks and offers them only on request. */
  collapsed: S.Boolean,
});

/** Receive one decoded file. */
type FileEntry = typeof FileEntry.Type;

/** Decode every changed file of a merge request. */
const decodeFiles = S.decodeUnknownOption(S.Array(FileEntry));

/** Describe an issue whose page belongs to one installation. */
function issueForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number within the project. */
    iid: HostId,

    /** Receive the address of the page. */
    web_url: pageAddress(instance),

    /** Receive the state. */
    state: S.Literals([
      /** The issue is open. */
      "opened",
      /** The issue is closed. */
      "closed",
    ]),

    /** Receive whether only members may comment, or null if nobody ever chose it. */
    discussion_locked: S.NullOr(S.Boolean),

    /** Receive whether the issue has fewer readers than its project. */
    confidential: S.Boolean,
  });
}

/** Receive one decoded issue. */
type Issue = ReturnType<typeof issueForm>["Type"];

/** Describe a merge request whose page belongs to one installation. */
function mergeForm(instance: RepositoryInstance) {
  return S.Struct({
    /** Receive the identifier, which is unique within the installation. */
    id: HostId,

    /** Receive the number within the target project. */
    iid: HostId,

    /** Receive the address of the page. */
    web_url: pageAddress(instance),

    /** Receive the state. The short state during a merge is refused, as it proves no result. */
    state: S.Literals([
      /** The merge request can still be merged. */
      "opened",
      /** The merge request was closed without a merge. */
      "closed",
      /** The commits are in the target. */
      "merged",
    ]),

    /** Receive whether only members may comment, or null if nobody ever chose it. */
    discussion_locked: S.NullOr(S.Boolean),

    /** Receive the target project. */
    target_project_id: HostId,

    /** Receive the compared commits. GitLab reports null until it has prepared the comparison. */
    diff_refs: S.Struct({
      /** Receive the newest proposed commit. */
      head_sha: Revision,

      /** Receive the commit that the change is compared with. */
      base_sha: Revision,

      /** Receive the commit where the comparison starts. */
      start_sha: Revision,
    }),
  });
}

/** Receive one decoded merge request. */
type Merge = ReturnType<typeof mergeForm>["Type"];

/** Refuse the type of a finding, so that a malformed finding is no general note. */
function isGeneralType(type: string) {
  return type !== findingType;
}

/** Receive a note on a whole issue or merge request. */
const GeneralNote = S.Struct({
  /** Receive the identifier of the note. */
  id: HostId,

  /** Receive the type, or null for a note outside a discussion. */
  type: S.NullOr(S.String.check(S.makeFilter(isGeneralType))),

  /** Receive the author, or null for a deleted account. */
  author: S.NullOr(
    S.Struct({
      /** Receive the identifier, which survives a renamed user. */
      id: HostId,
    }),
  ),

  /** Receive the complete body. */
  body: S.String,

  /** Receive whether GitLab itself wrote the note, for example about a push. */
  system: S.Boolean,

  /** Receive whether only the members of the project can read the note. */
  internal: S.Boolean,
});

/** Receive a note on the changed files of a merge request. */
const FindingNote = S.Struct({
  /** Receive the parts that every note has. */
  ...GeneralNote.fields,

  /** Require a note on the changed files. */
  type: S.Literal(findingType),

  /** Receive the place of the note. A push leaves it as it is. */
  position: S.Struct({
    /** Receive the head at the time of the note. */
    head_sha: Revision,

    /** Receive the path of the file at the head. */
    new_path: S.String,

    /** Receive the number before the change. An added line, an image and a whole file have none. */
    old_line: S.optionalKey(S.NullOr(lineNumber)),

    /** Receive the number after the change. A removed line, an image and a whole file have none. */
    new_line: S.optionalKey(S.NullOr(lineNumber)),
  }),
});

/** Receive one decoded note on the changed files. */
type FindingNote = typeof FindingNote.Type;

/** Receive a note of any kind. */
const Note = S.Union([FindingNote, GeneralNote]);

/** Receive one decoded note. */
type Note = typeof Note.Type;

/** Decode one note. */
const decodeNote = S.decodeUnknownOption(Note);

/** Decode every note of a thread. */
const decodeNotes = S.decodeUnknownOption(S.Array(Note));

/** Decode a new discussion, which wraps its first note. */
const decodeDiscussion = S.decodeUnknownOption(
  S.Struct({
    /** List the notes of the discussion, the oldest first. */
    notes: S.Array(Note),
  }),
);

/** Name the thread that a comment belongs to. */
type Thread = {
  /** List the configured path segments of the project. */
  readonly path: readonly string[];

  /** Select the comments of the thread. */
  readonly kind: FeedbackKind;

  /** Supply the number of the issue or the merge request. */
  readonly number: number;
};

/** Translate the state of an issue or a merge request. */
const phases = {
  opened: "open",
  closed: "closed",
  merged: "merged",
} as const;

/** Name the resource that holds each kind, both in the API and in the address of a page. */
const resources: Readonly<Record<FeedbackKind, string>> = {
  "issue.update": "issues",
  "change.comment": "merge_requests",
  "change.finding": "merge_requests",
};

/** Translate an issue. */
function toIssue(issue: Issue): ShownIssue {
  return {
    id: String(issue.id),
    number: issue.iid,
    url: issue.web_url,
    state: phases[issue.state],
    locked: issue.discussion_locked === true,
    confidential: issue.confidential,
  };
}

/** Translate a merge request. */
function toChange(merge: Merge): ShownChange {
  const { head_sha: head, base_sha: base, start_sha: start } = merge.diff_refs;

  return {
    id: String(merge.id),
    number: merge.iid,
    url: merge.web_url,
    state: phases[merge.state],
    locked: merge.discussion_locked === true,
    revision: {
      head,
      base,
      start,
    },
  };
}

/** Detect a file whose hunks GitLab left out. */
function isCut({ too_large: tooLarge, collapsed }: FileEntry) {
  return tooLarge || collapsed;
}

/** Translate a changed file. */
function toFile(file: FileEntry): ChangedFile {
  return {
    path: file.new_path,
    previousPath: file.old_path,
    patch: isCut(file) ? null : file.diff,
  };
}

/** Find the file with the wanted path at the head, or return null without one. */
function findFile(files: readonly FileEntry[], filePath: string) {
  /** Compare the path at the head. */
  function isWanted({ new_path: path }: FileEntry) {
    return path === filePath;
  }

  return files.find(isWanted) ?? null;
}

/** Detect a note on the changed files. */
function isFinding(note: Note): note is FindingNote {
  return note.type === findingType;
}

/**
 * Accept a note of one kind that an account wrote. The list of a merge request mixes both kinds with
 * the notes of GitLab itself.
 */
function isOfKind(kind: FeedbackKind, note: Note) {
  const wantsFinding = kind === "change.finding";

  return !note.system && isFinding(note) === wantsFinding;
}

/** Read the line of a note, or return null for a note without one. */
function positionOf(note: Note): ShownComment["position"] {
  if (!isFinding(note)) {
    return null;
  }

  const { head_sha: head, new_path: path, old_line: oldLine, new_line: newLine } = note.position;

  // A context line has both numbers, and an approval names it on the new side only.
  if (typeof newLine === "number") {
    return {
      path,
      side: "new",
      line: newLine,
      head,
    };
  }

  if (typeof oldLine === "number") {
    return {
      path,
      side: "old",
      line: oldLine,
      head,
    };
  }

  return null;
}

/** Address a project. GitLab takes the whole path as one segment with encoded slashes. */
function projectSegments(path: readonly string[]) {
  return ["projects", path.join("/")];
}

/** Address the issue or the merge request of a thread. */
function subjectSegments({ path, kind, number }: Thread) {
  return [...projectSegments(path), resources[kind], String(number)];
}

/** Build the address of a note, because GitLab sends none. */
function noteAddress(
  { webOrigin }: RepositoryInstance,
  { path, kind, number }: Thread,
  { id }: Note,
) {
  return `${webOrigin}/${path.join("/")}/-/${resources[kind]}/${number}#note_${id}`;
}

/** Translate a note of a thread. */
function toComment(instance: RepositoryInstance, thread: Thread, note: Note): ShownComment {
  const position = positionOf(note);

  return {
    id: String(note.id),
    url: noteAddress(instance, thread, note),
    authorId: note.author === null ? null : String(note.author.id),
    text: note.body,
    internal: note.internal,
    position,

    // GitLab does not tell whether a line is still shown. Without a line nothing can vanish.
    outdated: position === null ? false : null,
  };
}

/** Translate the notes that belong to the kind of a thread. */
function commentsOf(
  instance: RepositoryInstance,
  thread: Thread,
  notes: readonly Note[],
): readonly ShownComment[] {
  /** Compare the kind of one note. */
  function isWanted(note: Note) {
    return isOfKind(thread.kind, note);
  }

  /** Translate one note. */
  function translate(note: Note) {
    return toComment(instance, thread, note);
  }

  return notes.filter(isWanted).map(translate);
}

/** Take the new note out of an answer, or return nothing for another form. */
function answeredNote(kind: FeedbackKind, body: unknown) {
  // Only a finding opens a discussion. Every other write answers with the note itself.
  if (kind === "change.finding") {
    const discussion = decodeDiscussion(body);

    return Option.isSome(discussion) ? discussion.value.notes[0] : undefined;
  }

  const note = decodeNote(body);

  return Option.isSome(note) ? note.value : undefined;
}

/** Select a comment on one line. */
type FindingTarget = Extract<
  FeedbackTarget,
  {
    /** Select a finding. */
    readonly kind: "change.finding";
  }
>;

/** Name the number of a line on one side. GitLab expects no field for a side without the line. */
function numberField(
  name:
    /** The number counts before the change. */
    | "old_line"
    /** The number counts after the change. */
    | "new_line",
  number: ResolvedLine["old"],
): WriteObject {
  if (number === null) {
    return {};
  }

  return {
    [name]: number,
  };
}

/** Name the line of a finding. A context line needs both of its numbers. */
function positionFields({ revision, line }: FindingTarget): WriteObject {
  return {
    position_type: "text",
    base_sha: revision.base,
    start_sha: revision.start,
    head_sha: revision.head,
    old_path: line.previousPath,
    new_path: line.path,
    ...numberField("old_line", line.old),
    ...numberField("new_line", line.new),
  };
}

/** Build the fields of a general note. */
function noteFields(kind: FeedbackKind, body: string): WriteRequest["body"] {
  if (kind === "issue.update") {
    return {
      body,

      // Every reader of the issue was approved, so the note must not depend on a default.
      internal: false,
    };
  }

  return {
    body,
  };
}

/** Build the write that creates one comment. A finding starts a discussion. */
function creation(path: readonly string[], target: FeedbackTarget, body: string): WriteRequest {
  const subject = subjectSegments({
    path,
    kind: target.kind,
    number: target.number,
  });

  if (target.kind === "change.finding") {
    return {
      method: "POST",
      segments: [...subject, "discussions"],
      body: {
        body,
        position: positionFields(target),
      },
    };
  }

  return {
    method: "POST",
    segments: [...subject, "notes"],
    body: noteFields(target.kind, body),
  };
}

/**
 * Speak the wire format of comments of one GitLab installation. Only controlled answers stand for
 * it, because no live installation was observed.
 * @param instance Configured installation, whose web origin starts the addresses of its comments.
 * @returns The wire format of its comments.
 */
export function gitlabFeedback(instance: RepositoryInstance): FeedbackProvider {
  const decodeIssue = S.decodeUnknownEffect(issueForm(instance));

  const decodeMerge = S.decodeUnknownEffect(mergeForm(instance));

  /** Refuse an answer about another object than the requested one. */
  function requireSame<A>(shown: A, requested: A): Result.Result<void, RepositoryFailure> {
    if (shown !== requested) {
      return Result.fail(repositoryFailure(instance, "InvalidReport"));
    }

    return Result.succeed(undefined);
  }

  /** Decode every file, or refuse the whole list, because a skipped file would look unchanged. */
  function requireFiles(entries: readonly unknown[]) {
    const files = decodeFiles(entries);

    return requireDecoded(instance, Option.isSome(files) ? files.value : undefined);
  }

  /** Decode every note, or refuse the whole list, because a skipped comment would look absent. */
  function requireNotes(entries: readonly unknown[]) {
    const notes = decodeNotes(entries);

    return requireDecoded(instance, Option.isSome(notes) ? notes.value : undefined);
  }

  /** Decode the answer of a write, or return nothing for another form or another kind. */
  function decode(kind: FeedbackKind, body: unknown, path: readonly string[], number: number) {
    const note = answeredNote(kind, body);

    if (note === undefined) {
      return undefined;
    }

    const thread: Thread = {
      path,
      kind,
      number,
    };

    return isOfKind(kind, note) ? toComment(instance, thread, note) : undefined;
  }

  /** Read who can read the project. */
  const readVisibility = Effect.fn(function* (api: RepositoryApi, path: readonly string[]) {
    const { visibility } = yield* readReport(api, instance, projectSegments(path), decodeProject);

    return visibility;
  });

  /** Read one issue. GitLab numbers merge requests apart, so none can answer here. */
  const readIssue = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
  ) {
    const segments = subjectSegments({
      path,
      kind: "issue.update",
      number,
    });

    const issue = yield* readReport(api, instance, segments, decodeIssue);

    yield* Effect.fromResult(requireSame(issue.iid, number));

    return toIssue(issue);
  });

  /** Read one merge request of the verified project. */
  const readChange = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    repositoryId: string,
  ) {
    const segments = subjectSegments({
      path,
      kind: "change.comment",
      number,
    });

    const merge = yield* readReport(api, instance, segments, decodeMerge);

    yield* Effect.fromResult(requireSame(merge.iid, number));

    yield* Effect.fromResult(requireSame(String(merge.target_project_id), repositoryId));

    return toChange(merge);
  });

  /** Read one file of a merge request, or null if the merge request does not contain it. */
  const readFile = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    number: number,
    filePath: string,
  ) {
    const subject = subjectSegments({
      path,
      kind: "change.finding",
      number,
    });

    const entries = yield* readEntries(api, instance, {
      segments: [...subject, "diffs"],
      filters: {},
    });

    const files = yield* Effect.fromResult(requireFiles(entries));

    const file = findFile(files, filePath);

    return file === null ? null : toFile(file);
  });

  /** Read every comment of one kind on an issue or a merge request. */
  const readComments = Effect.fn(function* (
    api: RepositoryApi,
    path: readonly string[],
    kind: FeedbackKind,
    number: number,
  ) {
    const thread: Thread = {
      path,
      kind,
      number,
    };

    const entries = yield* readEntries(api, instance, {
      segments: [...subjectSegments(thread), "notes"],
      filters: {},
    });

    const notes = yield* Effect.fromResult(requireNotes(entries));

    return commentsOf(instance, thread, notes);
  });

  return {
    provider: "gitlab",
    visibility: readVisibility,
    issue: readIssue,
    change: readChange,
    file: readFile,
    comments: readComments,
    creation,
    decode,
  };
}
