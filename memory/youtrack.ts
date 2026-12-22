import { Effect } from "effect";
import { pinReview, taskBrief, type BriefReview } from "./task-brief.ts";
import { commentRecord, issueRecord, statements } from "./youtrack-records.ts";
import { bind, digest, type YouTrackRequest, type YouTrackSource } from "./youtrack-source.ts";

/** Callers receive a YouTrack reader bound to the request and source. */
type Reader<R> = Effect.Success<ReturnType<typeof bind<R>>>;

/** Callers receive a successfully parsed YouTrack comment record. */
type Comment = NonNullable<ReturnType<typeof commentRecord>>;

const unstable = Effect.fail("Unstable" as const);

const gap = Effect.fail("Coverage" as const);

/** Read the issue header, accepting only valid issues with at most 200 comments. */
function header<R>(reader: Reader<R>) {
  /** Report a coverage failure if parsing fails or the issue exceeds 200 comments. */
  return Effect.gen(function* () {
    const receipt = yield* reader.header;

    const issue = issueRecord(reader, receipt);

    if (!issue) {
      return yield* gap;
    }

    if (issue.commentsCount > 200) {
      return yield* gap;
    }

    return issue;
  });
}

/** Parse comments, reporting coverage failures for invalid records and instability for duplicate IDs. */
function pageItems(url: string, data: unknown[], observedAt: number, seen: Set<string>) {
  const items: Comment[] = [];

  for (const row of data) {
    const item = commentRecord(url, row, observedAt);
    if (!item) {
      return gap;
    }

    if (seen.has(item.id)) {
      return unstable;
    }

    seen.add(item.id);

    items.push(item);
  }

  return Effect.succeed(items);
}

/** Retain the evidence needed to compare two scans, including the final empty page. */
type CommentPage = {
  /** Zero-based index of the first comment returned. */
  offset: number;
  /** Count before the next page, including zero on the exhaustion probe. */
  count: number;
  /** Content digest used to detect a changed page between scans. */
  hash: string;
  /** Record the first scan's observation time in Unix milliseconds. */
  observedAt: number;
};

/** Check only the container; validate each unknown item against its own source. */
function isPageData(data: unknown): data is unknown[] {
  return Array.isArray(data);
}

/** Identify a scan by its ordered page hashes, including the final exhaustion probe. */
function pageHashes(pages: readonly CommentPage[]) {
  /** Return the digest recorded at the source boundary. */
  function pageHash(page: CommentPage) {
    return page.hash;
  }

  return pages.map(pageHash);
}

/** Preserve the receipt for each page, including the zero-length exhaustion probe. */
function pageRecord(
  offset: number,
  count: number,
  {
    hash,
    observedAt,
  }: Pick<
    CommentPage,
    /** Identify the page contents. */
    | "hash"
    /** Retain the time when the source observed the page. */
    | "observedAt"
  >,
): CommentPage {
  return {
    offset,
    count,
    hash,
    observedAt,
  };
}

/** Expose the exact ordered hashes used to compare two complete comment scans. */
function completeScan(comments: Comment[], pages: CommentPage[]) {
  return {
    comments,
    pages,
    hashes: pageHashes(pages),
  };
}

/** Check the scan budget before accepting a bounded array, including the final empty page. */
function boundedPage(data: unknown, bytes: number, limit: number) {
  if (bytes > 4_194_304) {
    return undefined;
  }

  if (!isPageData(data)) {
    return undefined;
  }

  if (data.length > limit) {
    return undefined;
  }

  return data;
}

/** Collect comments through the first empty page, rejecting mismatched counts as unstable. */
function collect<R>({ page, url, pageSize: limit }: Reader<R>, expected: number) {
  /** Return comments, page metadata, and hashes, rejecting invalid pages or duplicate comment IDs. */
  return Effect.gen(function* () {
    const comments: Comment[] = [];

    const seen = new Set<string>();

    const pages: CommentPage[] = [];

    let bytes = 0;

    // A short page does not prove exhaustion, including when the reported count is zero.
    while (true) {
      const offset = comments.length;

      const receipt = yield* page(offset);

      const { data: raw, observedAt } = receipt;

      bytes += receipt.bytes;

      const data = boundedPage(raw, bytes, limit);
      if (!data) {
        return yield* gap;
      }

      pages.push(pageRecord(offset, data.length, receipt));
      if (!data.length) {
        break;
      }

      if (offset + data.length > expected) {
        return yield* unstable;
      }

      const items = yield* pageItems(url, data, observedAt, seen);

      comments.push(...items);
    }

    if (comments.length !== expected) {
      return yield* unstable;
    }

    return completeScan(comments, pages);
  });
}

/** Build a versioned snapshot, rejecting changes across repeated issue and comment reads. */
function snapshot<R>(reader: Reader<R>, restarted: boolean) {
  /** Compare three issue headers and two comment passes, reporting any mismatch as instability. */
  return Effect.gen(function* () {
    const before = yield* header(reader);

    const first = yield* collect(reader, before.commentsCount);

    const between = yield* header(reader);
    if (before.hash !== between.hash) {
      return yield* unstable;
    }

    // A comment can change without changing the issue timestamp, count or comment IDs.
    const second = yield* collect(reader, between.commentsCount);

    const issue = yield* header(reader);

    /** The last two issue hashes differ or the page hash sequences have different digests. */
    function hasFinalHashMismatch() {
      return between.hash !== issue.hash || digest(first.hashes) !== digest(second.hashes);
    }

    if (hasFinalHashMismatch()) {
      return yield* unstable;
    }

    const { scope } = reader;
    const { comments, pages } = second;

    // Bump when citation indexing changes: a review addresses statements by position.

    /** Return one comment's hash for the snapshot version. */
    function commentHash({ hash }: NonNullable<typeof comments>[number]) {
      return hash;
    }

    /** Hash comments in the order returned by the source. */
    function commentDigests() {
      return comments.map(commentHash);
    }

    const version = digest(["youtrack-v1", scope, issue.hash, commentDigests()]);

    return {
      scope,
      issue,
      comments,
      coverage: {
        restarted,
        pages,
      },
      version,
    };
  });
}

/** Combine the snapshot with task analysis, rejecting more than 4,096 statements. */
function assemble(data: Effect.Success<ReturnType<typeof snapshot>>, review?: BriefReview) {
  /** Analyze statements using the snapshot version and optional review, propagating analysis failures. */
  return Effect.gen(function* () {
    const quotes = [];

    for (const statement of statements(data.issue, data.comments)) {
      if (quotes.length >= 4096) {
        return yield* gap;
      }

      quotes.push(statement);
    }

    const analysis = yield* Effect.fromResult(taskBrief(quotes, data.version, review));

    return {
      ...data,
      ...analysis,
    };
  });
}

/** Build an authorized YouTrack brief, retrying an unstable snapshot only once. */
function intake<R>(request: YouTrackRequest, source: YouTrackSource<R>, review?: BriefReview) {
  /** Pin the optional review and verify access after reading, before assembling the brief. */
  return Effect.gen(function* () {
    const pinned = yield* Effect.fromResult(pinReview(review));

    const reader = yield* bind(request, source);

    /** Match only failures that report an unstable snapshot. */
    function isUnstableSnapshot(reason: unknown) {
      return reason === "Unstable";
    }

    /** Repeat the snapshot read and mark its coverage as restarted. */
    function restartSnapshot() {
      return snapshot(reader, true);
    }

    // Only a known snapshot mismatch is safe to retry; an uncertain read may have completed.
    const data = yield* snapshot(reader, false).pipe(
      Effect.catchIf(isUnstableSnapshot, restartSnapshot),
    );

    // Collection spans several requests; the last read can outlive the grant.
    yield* reader.authorize;

    return yield* assemble(data, pinned);
  });
}

/** Read a private draft or recheck a trusted review. No retry after an uncertain read or timeout. */
export function youTrackBrief<R>(
  request: YouTrackRequest,
  source: YouTrackSource<R>,
  review?: BriefReview,
) {
  /** Report a deadline failure when intake times out after 60 seconds. */
  function intakeExpired() {
    return Effect.fail("Deadline" as const);
  }

  return intake(request, source, review).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",

      orElse: intakeExpired,
    }),
  );
}
