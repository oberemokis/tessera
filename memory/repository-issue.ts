import { isDeepStrictEqual } from "node:util";
import { Clock, Data, Effect, Result, Schema as S } from "effect";
import { ReferenceRejected, RepositoryBinding } from "../core/repository.ts";
import { jsonDigest } from "../digest.ts";
import {
  parseChangeNumber,
  readWithLookup,
  readWithSaved,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryCaller,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryQuery,
  type RepositoryRead,
  type RepositoryRefusal,
  type RepositoryReply,
  type VerifiedRead,
} from "../runtime/repository-host.ts";
import { pinReview, taskBrief, type BriefReview } from "./task-brief.ts";

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a host's numeric identifier as text, because it can exceed a safe integer. */
const decimalId = S.String.check(S.isPattern(/^[0-9]+$/u));

/** Supply a whole number that is not negative, such as a count or a time. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply an issue number or a line number, which both start at one. */
const position = S.Int.check(S.isGreaterThan(0));

/** Supply a lowercase SHA-256 hex digest. */
const digest = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u));

/** Limit the characters of a reference, so that a long text is refused before it is matched. */
const longestReference = 128;

/** Match a configured alias and a number, capturing both. */
const referencePattern = /^([A-Za-z0-9][A-Za-z0-9_-]*)#([0-9]+)$/u;

/** Split a reference into its alias and its number, or return nothing for any other text. */
function splitReference(reference: string) {
  if (reference.length > longestReference) {
    return undefined;
  }

  const match = referencePattern.exec(reference);

  const alias = match?.[1];

  // Only one spelling of a number is accepted, so that an issue never has two references.
  const number = parseChangeNumber(match?.[2]);

  if (alias === undefined) {
    return undefined;
  }

  if (number === undefined) {
    return undefined;
  }

  return {
    alias,
    number,
  };
}

/** Accept a short reference that names one alias and one issue. */
function isIssueReference(value: string) {
  return splitReference(value) !== undefined;
}

/**
 * Supply a reference in the form `<alias>#<number>`, with at most 128 characters. A web link is
 * never accepted, because only the configured alias decides which host is asked.
 */
export const IssueReference = S.String.check(S.makeFilter(isIssueReference));

/** Name the state of an issue in one spelling for every host. */
const IssueState = S.Literals([
  /** The issue still asks for work. */
  "open",
  /** Someone closed the issue. */
  "closed",
]);

/** Receive the state of an issue. */
export type IssueState = typeof IssueState.Type;

/** Quote one line or field of the issue, in the form that `taskBrief` accepts. */
const Statement = S.Struct({
  /** Supply the web address of the issue or of the comment that contains the quote. */
  url: text,

  /** Supply the digest of the quoted record. */
  hash: digest,

  /** Name the part of the issue that contains the quote. */
  part: S.Literals([
    /** The quote is the title. */
    "summary",
    /** The quote is a line of the description. */
    "description",
    /** The quote is the JSON value of the named field. */
    "field",
    /** The quote is a line of a comment. */
    "comment",
  ]),

  /** Name the field that supplied the quote. Omit it for every other part. */
  field: S.optionalKey(text),

  /** Supply the line within the quoted record, starting at one. */
  line: position,

  /** Supply the untrusted text as the host reported it. */
  quote: S.String,
});

/** Receive one quote of the issue. */
type Statement = typeof Statement.Type;

/**
 * Record one captured issue together with the target that was verified for it. The record holds no
 * credential. Its texts are quotes, and nothing in them is an instruction.
 */
export const SavedIssue = S.Struct({
  /** Select version 1 of this record. */
  version: S.Literal(1),

  /** Record the verified repository, which every later read must match. */
  binding: RepositoryBinding,

  /** Identify the issue within its repository. */
  issue: S.Struct({
    /** Distinguish an issue from a change, which can have the same number. */
    kind: S.Literal("issue"),

    /** Supply the identifier of the host, which no other issue shares. */
    id: decimalId,

    /** Supply the number of the issue within its repository. */
    number: position,

    /** Supply the web address, built from the configured origin and path. */
    url: text,

    /** Record the state at the time of the capture. */
    state: IssueState,

    /** State that the issue is not confidential, because a confidential one is never captured. */
    confidential: S.Literal(false),
  }),

  /** Identify the captured content. A review counts only for this version. */
  contentVersion: digest,

  /** Record the time of the capture in milliseconds since the Unix epoch. */
  observedAt: count,

  /** Record how the content was read. */
  coverage: S.Struct({
    /** State whether the issue moved during the first attempt and was read again. */
    restarted: S.Boolean,

    /** Count the comment pages of one complete pass. */
    pages: count,

    /** Count the captured comments. */
    comments: count,
  }),

  /** List the quotes in reading order. A review addresses each of them by its position. */
  statements: S.Array(Statement),
});

/** Receive one captured issue. */
export type SavedIssue = typeof SavedIssue.Type;

/** Reject undeclared fields, since a dropped one could carry content that nobody reviewed. */
const strict = {
  onExcessProperty: "error",
} as const;

/** Decode a captured issue, returning a schema failure for missing, malformed or extra fields. */
export const decodeSavedIssue = S.decodeUnknownResult(SavedIssue, strict);

/** Receive an issue without its comments, in one form for every host. */
export type IssueHeader = {
  /** Receive the identifier of the host in decimal digits. It never changes. */
  readonly id: string;

  /** Receive the number that the answer names, within its repository. */
  readonly number: number;

  /** Receive the web address, built from the configured origin and path. */
  readonly url: string;

  /** Receive the untrusted title. */
  readonly title: string;

  /** Receive the untrusted description. It is empty when the issue has none. */
  readonly description: string;

  /** List the names of the labels in the order of the host. */
  readonly labels: readonly string[];

  /** Receive the state of the issue. */
  readonly state: IssueState;

  /** Receive whether the host hides the issue from a part of the readers. False on GitHub. */
  readonly confidential: boolean;

  /** Receive the number of comments that the host reports. */
  readonly commentCount: number;
};

/** Receive one comment that a person or an integration wrote. */
export type IssueComment = {
  /** Receive the identifier of the host in decimal digits. */
  readonly id: string;

  /** Receive the address of the issue, followed by the anchor of the comment. */
  readonly url: string;

  /** Receive the untrusted text. */
  readonly text: string;

  /** Receive whether only members of the project see the comment. False on GitHub. */
  readonly internal: boolean;
};

/** Receive one page of comments. */
export type IssuePage = {
  /** List the comments in the order of the host, without the entries that the host itself wrote. */
  readonly comments: readonly IssueComment[];

  /** Receive whether the host announces another page. The announced address is never used. */
  readonly more: boolean;
};

/** Receive what the host holds under the number of an issue. */
export type HeaderAnswer =
  /** The number belongs to an issue. */
  | {
      /** Select the answer for an issue. */
      readonly _tag: "Issue";

      /** Receive the issue without its comments. */
      readonly header: IssueHeader;
    }
  /** The number belongs to something else, such as a pull request. */
  | {
      /** Select the answer for any other object. */
      readonly _tag: "NotAnIssue";

      /** Receive whether the host hides the object from a part of the readers. False on GitHub. */
      readonly confidential: boolean;
    };

/**
 * Translate one provider's issues into the shared form. A reader decides nothing about coverage or
 * stability. An answer about another issue or repository is an `InvalidReport`.
 */
export type IssueReader = {
  /** Name the provider whose wire format the reader understands, such as `github`. */
  readonly provider: string;

  /**
   * State whether the host can show a comment to members only. On such a host an unread comment can
   * be one that the caller may not see.
   */
  readonly hidesComments: boolean;

  /** Read the issue without its comments. */
  readonly header: (
    source: VerifiedRead,
    number: number,
  ) => Effect.Effect<HeaderAnswer, ReadRefusal>;

  /** Read one page of at most 100 comments. The first page has the number one. */
  readonly comments: (
    source: VerifiedRead,
    number: number,
    page: number,
  ) => Effect.Effect<IssuePage, ReadRefusal>;
};

/** Encode one segment of a web address, including its slashes. */
function encodeSegment(segment: string) {
  return encodeURIComponent(segment);
}

/**
 * Build a web address below the page of the verified repository. Readers use it instead of the
 * address in an answer, which could lead elsewhere.
 * @param source Verified repository, whose configured origin and path are used.
 * @param page Segments below the repository that need no encoding, such as `issues` and a number.
 * @returns The address without a fragment.
 */
export function repositoryPage({ binding, path }: VerifiedRead, page: readonly string[]) {
  return [binding.webOrigin, ...path.map(encodeSegment), ...page].join("/");
}

/** Build a failure that names only the installation and the category of the fault. */
function sourceFailure({ binding }: VerifiedRead, reason: RepositoryFailure["reason"]) {
  return new RepositoryFailure({
    instance: binding.binding.adapter,
    reason,
  });
}

/** Build the failure for an answer that a reader cannot use. It never quotes the answer. */
export function invalidIssueReport(source: VerifiedRead) {
  return sourceFailure(source, "InvalidReport");
}

/** Ask for one resource of a provider. */
type IssueQuestion<A> = {
  /** List the path segments below the API root. */
  readonly segments: readonly string[];

  /** Optionally supply the query. */
  readonly query?: RepositoryQuery;

  /** Decode the used fields of the body. The error can quote the body and is never passed on. */
  readonly decode: (body: unknown) => Effect.Effect<A, unknown>;
};

/** Receive one decoded answer. */
type IssueAnswer<A> = {
  /** Receive the used fields of the body. */
  readonly content: A;

  /** Read a response header by its case-insensitive name. */
  readonly header: RepositoryReply["header"];
};

/**
 * Read one resource for a reader and keep only its used fields. A body of another form is an
 * `InvalidReport`, and a failure of the API stays unchanged.
 */
export function readIssueAnswer<A>(
  source: VerifiedRead,
  { segments, query, decode }: IssueQuestion<A>,
): Effect.Effect<IssueAnswer<A>, ReadRefusal> {
  /** Drop the decoding error, which can quote the body. */
  function invalidReport() {
    return invalidIssueReport(source);
  }

  return Effect.gen(
    /** Decode the body and pass the headers on. */
    function* readAnswer() {
      const { body, header } = yield* source.api.get(segments, query);

      const content = yield* decode(body).pipe(Effect.mapError(invalidReport));

      return {
        content,
        header,
      };
    },
  );
}

/** Supply everything a capture trusts. No field comes from a request. */
export type IssueHost = {
  /** Supply the configured repositories, their adapters and the credentials. */
  readonly repositories: RepositoryHost;

  /** Look up the reader of each installation by the installation's name. */
  readonly readers: ReadonlyMap<string, IssueReader>;
};

/** Ask for one issue on behalf of a caller. */
export type IssueLookup = RepositoryCaller & {
  /** Name the stage that needs the issue. */
  readonly stage: string;

  /** Supply the untrusted reference, which must satisfy `IssueReference`. */
  readonly reference: string;
};

/** Explain why an issue was not captured, without quoting any part of it. */
export class IssueRefused extends Data.TaggedError("IssueRefused")<{
  /** Receive a stable category for the refusal. */
  readonly reason:
    /** The number belongs to a pull request or to another object that is not an issue. */
    | "NotAnIssue"
    /** The host hides the issue or one of its comments from a part of the readers. */
    | "Restricted"
    /** The content moved again after the one restart. */
    | "Unstable"
    /** The issue exceeds a limit or was not read completely. */
    | "Coverage";
}> {}

/** List every expected refusal of an operation on an issue. */
export type IssueRefusal =
  /** The issue cannot be captured as a whole. */
  | IssueRefused
  /** The reference, the access or the host does not permit the read. */
  | RepositoryRefusal;

/** Refuse an issue, naming only the category of the fault. */
function refuseIssue(reason: IssueRefused["reason"]) {
  return Effect.fail(
    new IssueRefused({
      reason,
    }),
  );
}

/** Limit the comments that the issue may report. */
const commentLimit = 200;

/** Limit the comment pages of one pass. Entries that the host wrote can fill a part of them. */
const pageLimit = 3;

/** Limit the quotes of one issue. A review covers at most this many. */
const statementLimit = 4096;

/** Name one issue of a verified repository together with the reader that understands it. */
type IssueRequest = {
  /** Supply the translation of the provider. */
  readonly reader: IssueReader;

  /** Supply the verified repository. */
  readonly source: VerifiedRead;

  /** Supply the number of the issue. */
  readonly number: number;
};

/** List every expected refusal while an issue is read. */
type LookRefusal =
  /** The issue cannot be captured as a whole. */
  | IssueRefused
  /** The host gave no usable answer, or the access ended. */
  | ReadRefusal;

/** Take the confidential mark of an answer, whatever type of object it describes. */
function isConfidential(answer: HeaderAnswer) {
  return answer._tag === "Issue" ? answer.header.confidential : answer.confidential;
}

/** Read the header, or refuse a confidential object, another object and too many comments. */
function readHeader({
  reader,
  source,
  number,
}: IssueRequest): Effect.Effect<IssueHeader, LookRefusal> {
  return Effect.gen(
    /** Judge the answer before any comment is read. */
    function* readIssueHeader() {
      const answer = yield* reader.header(source, number);

      // One shared account reads for all callers, so every reader of the repository would see it.
      // The mark counts before the type, which would tell that the hidden number exists.
      if (isConfidential(answer)) {
        return yield* refuseIssue("Restricted");
      }

      if (answer._tag === "NotAnIssue") {
        return yield* refuseIssue("NotAnIssue");
      }

      if (answer.header.commentCount > commentLimit) {
        return yield* refuseIssue("Coverage");
      }

      return answer.header;
    },
  );
}

/** Hold one complete pass over the comments. */
type CommentPass = {
  /** List all comments in the order of the host. */
  readonly comments: readonly IssueComment[];

  /** Count the pages that were read. */
  readonly pages: number;
};

/** Tell whether the host shows a comment only to members of the project. */
function isInternal({ internal }: IssueComment) {
  return internal;
}

/**
 * Read page after page until the host announces no other. A further page is `Coverage`, and an
 * internal comment is `Restricted`.
 */
function readPages({
  reader,
  source,
  number,
}: IssueRequest): Effect.Effect<CommentPass, LookRefusal> {
  return Effect.gen(
    /** Ask by page number, so that no address of the host is followed. */
    function* readAllPages() {
      const comments: IssueComment[] = [];

      for (let page = 1; page <= pageLimit; page += 1) {
        const answer = yield* reader.comments(source, number, page);

        // Refuse the whole issue. Without the comment the brief would be silently incomplete.
        if (answer.comments.some(isInternal)) {
          return yield* refuseIssue("Restricted");
        }

        comments.push(...answer.comments);

        if (!answer.more) {
          return {
            comments,
            pages: page,
          };
        }
      }

      return yield* refuseIssue("Coverage");
    },
  );
}

/** Take the identifier of a comment. */
function commentId({ id }: IssueComment) {
  return id;
}

/** Tell whether every comment is listed once. */
function areDistinct(comments: readonly IssueComment[]) {
  return new Set(comments.map(commentId)).size === comments.length;
}

/**
 * Compare a pass with the count of the header. A comment that moves to another page during the
 * pass is missing or listed twice.
 */
function addsUp(comments: readonly IssueComment[], expected: number) {
  return areDistinct(comments) && comments.length === expected;
}

/** Read all comments once, or report a pass that does not add up as `Unstable`. */
function readPass(target: IssueRequest, expected: number): Effect.Effect<CommentPass, LookRefusal> {
  return Effect.gen(
    /** Judge the pass as a whole. */
    function* readCountedPass() {
      const pass = yield* readPages(target);

      if (!addsUp(pass.comments, expected)) {
        return yield* refuseIssue("Unstable");
      }

      return pass;
    },
  );
}

/** Require two equal readings of the same part. */
function requireSame<A>(earlier: A, later: A): Effect.Effect<void, IssueRefused> {
  return isDeepStrictEqual(earlier, later) ? Effect.void : refuseIssue("Unstable");
}

/** Hold the content of an issue that did not change while it was read. */
type IssueContent = CommentPass & {
  /** Supply the issue without its comments. */
  readonly header: IssueHeader;

  /** State whether an earlier look was given up because the issue moved. */
  readonly restarted: boolean;
};

/** Look at the whole issue twice. The first difference ends the look as `Unstable`. */
function lookAtIssue(
  target: IssueRequest,
  restarted: boolean,
): Effect.Effect<IssueContent, LookRefusal> {
  return Effect.gen(
    /** Read the comments between headers, because an edit may leave the header unchanged. */
    function* compareReadings() {
      const header = yield* readHeader(target);

      const first = yield* readPass(target, header.commentCount);

      const between = yield* readHeader(target);

      yield* requireSame(header, between);

      const second = yield* readPass(target, header.commentCount);

      // The number of pages may differ, because an entry of the host itself is no content.
      yield* requireSame(first.comments, second.comments);

      const after = yield* readHeader(target);

      yield* requireSame(header, after);

      return {
        ...second,
        header,
        restarted,
      };
    },
  );
}

/** Read an issue that holds still, looking a second time only if it moved. */
function readContent(target: IssueRequest): Effect.Effect<IssueContent, LookRefusal> {
  /** Start again after a movement. Every other refusal is certain. */
  function restartIfUnstable(refusal: IssueRefused): Effect.Effect<IssueContent, LookRefusal> {
    return refusal.reason === "Unstable" ? lookAtIssue(target, true) : Effect.fail(refusal);
  }

  return lookAtIssue(target, false).pipe(Effect.catchTag("IssueRefused", restartIfUnstable));
}

/** Receive what was read, or the reason why the issue as a whole is refused. */
type Observed<A> = Result.Result<A, IssueRefused>;

/** Read the header or the whole content of one issue. */
type IssueLook<A> = (target: IssueRequest) => Effect.Effect<A, LookRefusal>;

/**
 * Return a refusal of the issue as a value. The repository host passes on only the failures of its
 * own reads, so the caller judges the refusal after the host has finished.
 */
function observe<A>(look: Effect.Effect<A, LookRefusal>): Effect.Effect<Observed<A>, ReadRefusal> {
  /** Keep what was read. */
  function accept(value: A): Observed<A> {
    return Result.succeed(value);
  }

  /** Keep the refusal. */
  function record(refusal: IssueRefused): Effect.Effect<Observed<A>> {
    return Effect.succeed(Result.fail(refusal));
  }

  return look.pipe(Effect.map(accept), Effect.catchTag("IssueRefused", record));
}

/** Use a verified repository together with the reader of its installation. */
type IssueTask<A> = (reader: IssueReader, source: VerifiedRead) => Effect.Effect<A, ReadRefusal>;

/** Build the task that looks at one issue. */
function observing<A>(number: number, look: IssueLook<A>): IssueTask<Observed<A>> {
  /** Look at the issue under this number. */
  return function observeNumber(reader: IssueReader, source: VerifiedRead) {
    return observe(
      look({
        reader,
        source,
        number,
      }),
    );
  };
}

/** Offer a task to the repository host, or work that it refuses if the reader is missing. */
function workWith<A>(
  reader:
    /** The installation has this reader. */
    | IssueReader
    /** Trusted configuration names no reader for the installation. */
    | undefined,
  task: IssueTask<A>,
): RepositoryRead<A> {
  /** Run the task on the verified repository. */
  function read(source: VerifiedRead): Effect.Effect<A, ReadRefusal> {
    return reader ? task(reader, source) : Effect.fail(sourceFailure(source, "Misconfigured"));
  }

  return {
    // No provider has an empty name. The host therefore refuses a missing reader as `Misconfigured`
    // after the check of the access, but before it reads a secret or sends a request.
    provider: reader?.provider ?? "",
    downloadHosts: [],
    read,
  };
}

/** Find the reader for an alias. The repository host itself refuses an unknown alias. */
function readerOfAlias({ repositories, readers }: IssueHost, alias: string) {
  const mapping = repositories.directory.mappings.get(alias);

  return mapping && readers.get(mapping.instance);
}

/** Refuse a reference or a record of another form without repeating what it contains. */
function rejectMalformed() {
  return Result.fail(
    new ReferenceRejected({
      reason: "Malformed",
    }),
  );
}

/** Receive the two parts of an accepted reference. */
type IssueName = NonNullable<ReturnType<typeof splitReference>>;

/** Split an untrusted reference, or refuse it before anything else happens. */
function readReference(reference: string): Result.Result<IssueName, ReferenceRejected> {
  const name = splitReference(reference);

  return name ? Result.succeed(name) : rejectMalformed();
}

/** Ask the repository host for the configured repository alone, since an issue is no change. */
function repositoryOf(lookup: IssueLookup, alias: string): RepositoryLookup {
  return {
    ...lookup,
    reference: {
      kind: "alias",
      alias,
    },
    required: [],
    optional: [],
  };
}

/** List the content of a comment in the fixed order that its digests use. */
function commentFacts(comment: IssueComment) {
  return [comment.id, comment.text, comment.internal];
}

/** Identify the texts of the issue itself. The order of its labels carries no meaning. */
function issueDigest({ title, description, labels }: IssueHeader) {
  return jsonDigest([title, description, labels.toSorted()]);
}

/**
 * Identify the content for a review. No time takes part, because an edit within one second would
 * not move it and an unrelated change would. Rename the first value when the form or the order of
 * the statements changes, since a review addresses them by position.
 */
function versionOf({ repositoryId }: RepositoryBinding, { header, comments }: IssueContent) {
  return jsonDigest([
    "repository-issue-v1",
    repositoryId,
    header.id,
    header.title,
    header.description,
    header.labels.toSorted(),
    header.state,
    header.confidential,
    comments.map(commentFacts),
  ]);
}

/** Identify the record that supplies a quote. */
type QuoteOrigin = Pick<
  Statement,
  /** Locate the issue or the comment. */
  | "url"
  /** Identify the content of the record. */
  | "hash"
>;

/** Match each line ending that a host may keep, so that line numbers stay the original ones. */
const lineEnding = /\r\n|\n|\r/u;

/** Quote every line that is not blank under its original number. */
function quoteLines(
  { url, hash }: QuoteOrigin,
  part:
    /** The lines belong to the description. */
    | "description"
    /** The lines belong to a comment. */
    | "comment",
  content: string,
): Statement[] {
  /** Quote one line, or leave out a blank one. */
  function quoteLine(line: string, index: number): Statement[] {
    if (!line.trim()) {
      return [];
    }

    return [
      {
        url,
        hash,
        part,
        line: index + 1,
        quote: line,
      },
    ];
  }

  return content.split(lineEnding).flatMap(quoteLine);
}

/** Quote the title, the description and the labels in this order. */
function quoteIssue(header: IssueHeader): Statement[] {
  const origin: QuoteOrigin = {
    url: header.url,
    hash: issueDigest(header),
  };

  return [
    {
      ...origin,
      part: "summary",
      line: 1,
      quote: header.title,
    },
    ...quoteLines(origin, "description", header.description),
    {
      ...origin,
      part: "field",
      field: "labels",
      line: 1,
      quote: JSON.stringify(header.labels),
    },
  ];
}

/** Quote the lines of one comment. */
function quoteComment(comment: IssueComment): Statement[] {
  const origin: QuoteOrigin = {
    url: comment.url,
    hash: jsonDigest(commentFacts(comment)),
  };

  return quoteLines(origin, "comment", comment.text);
}

/** Quote the whole issue in reading order. */
function quoteContent({ header, comments }: IssueContent): Statement[] {
  return [...quoteIssue(header), ...comments.flatMap(quoteComment)];
}

/** Join the verified target, the content and its quotes in the saved form. */
function recordIssue(
  binding: RepositoryBinding,
  content: IssueContent,
  {
    statements,
    observedAt,
  }: Pick<
    SavedIssue,
    /** Supply the quotes of the content. */
    | "statements"
    /** Supply the time of the capture. */
    | "observedAt"
  >,
): SavedIssue {
  const { header, comments, pages, restarted } = content;

  return {
    version: 1,
    binding,
    issue: {
      kind: "issue",
      id: header.id,
      number: header.number,
      url: header.url,
      state: header.state,
      // `readHeader` refuses every confidential issue.
      confidential: false,
    },
    contentVersion: versionOf(binding, content),
    observedAt,
    coverage: {
      restarted,
      pages,
      comments: comments.length,
    },
    statements,
  };
}

/**
 * Capture one issue with all its comments as untrusted quotes.
 * The header is read three times and the comments twice in between. A difference restarts the
 * capture once, and a second one is `Unstable`. A failed request is not repeated. An issue with
 * more than 200 comments or 4096 statements is refused as `Coverage`, never shortened.
 * A confidential issue and an issue with an internal comment are refused as `Restricted`.
 * A malformed reference is refused before any access check, secret or request. An installation
 * without a reader is `Misconfigured` before any secret or request.
 */
export function captureIssue(
  host: IssueHost,
  lookup: IssueLookup,
): Effect.Effect<SavedIssue, IssueRefusal> {
  return Effect.gen(
    /** Settle the reference, read the issue and quote it. */
    function* captureReference() {
      const { alias, number } = yield* Effect.fromResult(readReference(lookup.reference));

      const reading = yield* readWithLookup(
        host.repositories,
        repositoryOf(lookup, alias),
        workWith(readerOfAlias(host, alias), observing(number, readContent)),
      );

      const content = yield* Effect.fromResult(reading.value);

      const statements = quoteContent(content);

      if (statements.length > statementLimit) {
        return yield* refuseIssue("Coverage");
      }

      const observedAt = yield* Clock.currentTimeMillis;

      return recordIssue(reading.binding, content, {
        statements,
        observedAt,
      });
    },
  );
}

/** Decode a stored record, or refuse it without repeating what it contains. */
function readSavedIssue(saved: unknown): Result.Result<SavedIssue, ReferenceRejected> {
  const record = decodeSavedIssue(saved);

  return Result.isFailure(record) ? rejectMalformed() : Result.succeed(record.success);
}

/** Find the reader for the saved installation of a record. */
function readerOfRecord({ readers }: IssueHost, { binding }: SavedIssue) {
  return readers.get(binding.binding.adapter);
}

/** Run a task on the target of a decoded record. The saved installation selects the reader. */
function readSavedTarget<A>(
  host: IssueHost,
  caller: RepositoryCaller,
  record: SavedIssue,
  task: IssueTask<A>,
) {
  const reader = readerOfRecord(host, record);

  return readWithSaved(host.repositories, record.binding, caller, workWith(reader, task));
}

/** Receive the result of comparing a captured issue with its host. */
export type IssueCheck = {
  /** Receive whether the content is still the captured one. False if it does not hold still. */
  readonly current: boolean;
};

/** Tell whether the host hides the issue or one of its comments from a part of the readers. */
function isRestricted(observed: Observed<unknown>) {
  return Result.isFailure(observed) && observed.failure.reason === "Restricted";
}

/**
 * Fail once the header of a captured issue shows that the host hides it, because its text may not
 * be shown any more. Every other refusal is left to the comparison of the content.
 */
function requireVisible(observed: Observed<unknown>): Effect.Effect<void, IssueRefused> {
  return isRestricted(observed) ? refuseIssue("Restricted") : Effect.void;
}

/** Tell whether the comments were not all read. An `Unstable` issue was read completely. */
function leavesCommentsUnread({ reason }: IssueRefused) {
  return reason === "Coverage" || reason === "NotAnIssue";
}

/** Tell whether the host of a record can hide comments. Without a reader nothing is known. */
function hostHidesComments(host: IssueHost, record: SavedIssue) {
  return readerOfRecord(host, record)?.hidesComments ?? true;
}

/** Tell whether a refusal hides something from the caller, or can hide an internal comment. */
function concealsContent(refusal: IssueRefused, hidesComments: boolean) {
  return refusal.reason === "Restricted" || (hidesComments && leavesCommentsUnread(refusal));
}

/**
 * Fail with a refusal that may hide a part of a captured issue. Where a host hides comments, one
 * that was not read may be internal. Every other refusal is a change of the content.
 */
function requireDisclosed(
  observed: Observed<unknown>,
  hidesComments: boolean,
): Effect.Effect<void, IssueRefused> {
  if (Result.isSuccess(observed)) {
    return Effect.void;
  }

  const { failure } = observed;

  return concealsContent(failure, hidesComments) ? Effect.fail(failure) : Effect.void;
}

/**
 * Compare what the host holds now with the captured version. The version covers the identifier of
 * the issue, so another issue under the same number differs too.
 */
function isCurrent(
  { contentVersion }: SavedIssue,
  binding: RepositoryBinding,
  observed: Observed<IssueContent>,
) {
  // An issue that moves, grows too large or is no issue any more is not the captured one. The last
  // two get here only on a host that hides no comments, because `requireDisclosed` refuses them.
  if (Result.isFailure(observed)) {
    return false;
  }

  return versionOf(binding, observed.success) === contentVersion;
}

/**
 * Read a captured issue again and compare its content version. The saved record selects the target,
 * so no new reference can redirect the comparison. An issue that keeps moving is not current. An
 * issue that became confidential or got an internal comment is refused as `Restricted`. An issue
 * that exceeds a limit or became another object is not current on a host that hides no comments.
 * On any other host it is refused as `Coverage` or `NotAnIssue`, because an unread comment may be
 * internal. A refused access, a missing issue and a failed request are failures too, not changes.
 */
export function recheckIssue(
  host: IssueHost,
  caller: RepositoryCaller,
  saved: unknown,
): Effect.Effect<IssueCheck, IssueRefusal> {
  return Effect.gen(
    /** Decode the record first, then read its issue. */
    function* compareWithHost() {
      const record = yield* Effect.fromResult(readSavedIssue(saved));

      const { binding, value } = yield* readSavedTarget(
        host,
        caller,
        record,
        observing(record.issue.number, readContent),
      );

      yield* requireDisclosed(value, hostHidesComments(host, record));

      return {
        current: isCurrent(record, binding, value),
      };
    },
  );
}

/**
 * Verify that the caller may still read a captured issue in the same repository. The header is read
 * once, and the comments are not read. A confidential issue is refused as `Restricted`, and a
 * missing issue and a failed request are failures. Success says nothing about the content. An edit,
 * an internal comment, too many comments and another object under the number are left to
 * `recheckIssue`.
 */
export function confirmIssue(
  host: IssueHost,
  caller: RepositoryCaller,
  saved: unknown,
): Effect.Effect<void, IssueRefusal> {
  return Effect.gen(
    /** Decode the record first, then verify its target and read the header. */
    function* verifyTarget() {
      const record = yield* Effect.fromResult(readSavedIssue(saved));

      const { value } = yield* readSavedTarget(
        host,
        caller,
        record,
        observing(record.issue.number, readHeader),
      );

      yield* requireVisible(value);
    },
  );
}

/** Select the successful outcome of a task analysis. */
type AnalyzedTask = Extract<
  ReturnType<typeof taskBrief>,
  {
    /** Mark the outcome that carries the analysis. */
    readonly _tag: "Success";
  }
>;

/** Receive the analysis of a captured issue. */
export type IssueBrief = AnalyzedTask["success"] & {
  /** Count the comment statements that the review does not cover. Without a review, count all. */
  readonly unreviewedComments: number;
};

/** Name why a review does not apply to a captured issue. */
export type BriefRefusal =
  /** The review is malformed or cites a statement that does not exist. */
  | "InvalidReview"
  /** The review was written for another content version. */
  | "StaleReview";

/** Receive a decoded review, or nothing if the caller supplied none. */
type PinnedReview =
  /** The review has the expected form. */
  | BriefReview
  /** Nobody reviewed the issue yet. */
  | undefined;

/** Count the comment statements among the unreviewed ones. */
function countUnreviewedComments({ statements, unreviewed }: AnalyzedTask["success"]) {
  /** The statement at this position quotes a comment. */
  function quotesComment(index: number) {
    return statements[index]?.part === "comment";
  }

  return unreviewed.filter(quotesComment).length;
}

/**
 * Analyze a captured issue with an optional trusted review. Without a review every statement stays
 * unreviewed. The review must name the content version of the captured issue.
 */
export function issueBrief(
  saved: SavedIssue,
  review?: BriefReview,
): Result.Result<IssueBrief, BriefRefusal> {
  // The analysis trusts the form of a review, so a malformed one must end here.
  const pinned: Result.Result<PinnedReview, BriefRefusal> = pinReview(review);

  if (Result.isFailure(pinned)) {
    return Result.fail(pinned.failure);
  }

  const analyzed: Result.Result<AnalyzedTask["success"], BriefRefusal> = taskBrief(
    [...saved.statements],
    saved.contentVersion,
    pinned.success,
  );

  if (Result.isFailure(analyzed)) {
    return Result.fail(analyzed.failure);
  }

  return Result.succeed({
    ...analyzed.success,
    unreviewedComments: countUnreviewedComments(analyzed.success),
  });
}

/** Name one issue without its content. Every capture of the same issue has the same name. */
export type IssueTarget = {
  /** Supply the name of the configured installation. */
  readonly installation: string;

  /** Supply the identifier that the host gave the repository. */
  readonly repositoryId: string;

  /** Supply the number of the issue within its repository. */
  readonly number: number;
};

/** Name an issue by the verified repository and its number. */
export function issueTarget(binding: RepositoryBinding, number: number): IssueTarget {
  return {
    installation: binding.binding.adapter,
    repositoryId: binding.repositoryId,
    number,
  };
}

/** Ask for nothing more once the repository of a reference is verified. */
function readNothing() {
  return Effect.void;
}

/** Verify the repository of a reference and name the issue, without asking for the issue. */
function locateIssue(
  host: IssueHost,
  lookup: IssueLookup,
): Effect.Effect<IssueTarget, IssueRefusal> {
  return Effect.gen(
    /** Settle the reference first, then verify its repository. */
    function* locateReference() {
      const { alias, number } = yield* Effect.fromResult(readReference(lookup.reference));

      const { binding } = yield* readWithLookup(
        host.repositories,
        repositoryOf(lookup, alias),
        workWith(readerOfAlias(host, alias), readNothing),
      );

      return issueTarget(binding, number);
    },
  );
}

/** Offer the operations on issues to one caller, whose access every operation checks again. */
export type IssueSource = {
  /** Capture the issue of an untrusted reference with all its comments. */
  readonly capture: (reference: string) => Effect.Effect<SavedIssue, IssueRefusal>;

  /**
   * Verify the repository of an untrusted reference and name the issue. The issue itself is not
   * read, so success does not say that it exists.
   */
  readonly locate: (reference: string) => Effect.Effect<IssueTarget, IssueRefusal>;

  /**
   * Compare a captured issue with what its host holds now. A restricted issue is refused, and so is
   * one whose unread comments may be internal.
   */
  readonly recheck: (saved: unknown) => Effect.Effect<IssueCheck, IssueRefusal>;

  /**
   * Verify that the caller may still read a captured issue. Only its header is read, so success
   * does not say that the content is unchanged.
   */
  readonly confirm: (saved: unknown) => Effect.Effect<void, IssueRefusal>;

  /** Analyze a captured issue with the trusted review that the host holds for it, if any. */
  readonly brief: (saved: SavedIssue) => Result.Result<IssueBrief, BriefRefusal>;
};

/** Look up the trusted review of a captured issue, or return nothing if nobody reviewed it. */
type ReviewLookup = (saved: SavedIssue) => PinnedReview;

/**
 * Bind the operations on issues to one caller.
 * @param host Configured repositories with their readers and credentials.
 * @param caller Trusted caller. Its access facts are resolved again for every operation.
 * @param review Optional lookup of trusted reviews. Without it every statement stays unreviewed.
 */
export function issueSource(
  host: IssueHost,
  caller: Omit<IssueLookup, "reference">,
  review?: ReviewLookup,
): IssueSource {
  /** Ask for one reference on behalf of the caller. */
  function lookupOf(reference: string): IssueLookup {
    return {
      ...caller,
      reference,
    };
  }

  /** Capture the referenced issue. */
  function capture(reference: string) {
    return captureIssue(host, lookupOf(reference));
  }

  /** Name the referenced issue. */
  function locate(reference: string) {
    return locateIssue(host, lookupOf(reference));
  }

  /** Compare the captured content with the host. */
  function recheck(saved: unknown) {
    return recheckIssue(host, caller, saved);
  }

  /** Verify the captured target. */
  function confirm(saved: unknown) {
    return confirmIssue(host, caller, saved);
  }

  /** Analyze the captured quotes. */
  function brief(saved: SavedIssue) {
    return issueBrief(saved, review?.(saved));
  }

  return {
    capture,
    locate,
    recheck,
    confirm,
    brief,
  };
}
