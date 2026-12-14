import { Effect } from "effect";
import { pinReview, taskBrief, type BriefReview } from "./task-brief.ts";
import { commentRecord, issueRecord, statements } from "./youtrack-records.ts";
import { bind, digest, type YouTrackRequest, type YouTrackSource } from "./youtrack-source.ts";

type Reader<R> = Effect.Success<ReturnType<typeof bind<R>>>;
type Comment = NonNullable<ReturnType<typeof commentRecord>>;

const unstable = Effect.fail("Unstable" as const);
const gap = Effect.fail("Coverage" as const);

function header<R>(reader: Reader<R>) {
  return Effect.gen(function* () {
    const receipt = yield* reader.header;
    const issue = issueRecord(reader, receipt);
    if (!issue || issue.commentsCount > 200) return yield* gap;

    return issue;
  });
}

function pageItems(url: string, data: unknown[], observedAt: number, seen: Set<string>) {
  const items: Comment[] = [];

  for (const row of data) {
    const item = commentRecord(url, row, observedAt);
    if (!item) return gap;
    if (seen.has(item.id)) return unstable;

    seen.add(item.id);
    items.push(item);
  }

  return Effect.succeed(items);
}

function collect<R>({ page, url, pageSize: limit }: Reader<R>, expected: number) {
  return Effect.gen(function* () {
    const comments: Comment[] = [];
    const seen = new Set<string>();
    const pages = [];
    let bytes = 0;

    // A short page does not prove exhaustion, including when the reported count is zero.
    while (true) {
      const offset = comments.length;
      const receipt = yield* page(offset);
      const { data, hash, observedAt } = receipt;
      bytes += receipt.bytes;

      if (bytes > 4_194_304 || !Array.isArray(data) || data.length > limit) return yield* gap;
      pages.push({ offset, count: data.length, hash, observedAt });
      if (!data.length) break;
      if (offset + data.length > expected) return yield* unstable;

      const items = yield* pageItems(url, data, observedAt, seen);
      comments.push(...items);
    }

    if (comments.length !== expected) return yield* unstable;

    return { comments, pages, hashes: pages.map(({ hash }) => hash) };
  });
}

function snapshot<R>(reader: Reader<R>, restarted: boolean) {
  return Effect.gen(function* () {
    const before = yield* header(reader);
    const first = yield* collect(reader, before.commentsCount);

    const between = yield* header(reader);
    if (before.hash !== between.hash) return yield* unstable;

    // A comment can change without changing the issue timestamp, count or comment IDs.
    const second = yield* collect(reader, between.commentsCount);
    const issue = yield* header(reader);
    if (between.hash !== issue.hash || digest(first.hashes) !== digest(second.hashes))
      return yield* unstable;

    const { scope } = reader;
    const { comments, pages } = second;
    // Bump when citation indexing changes: a review addresses statements by position.
    const version = digest(["youtrack-v1", scope, issue.hash, comments.map(({ hash }) => hash)]);

    return { scope, issue, comments, coverage: { restarted, pages }, version };
  });
}

function assemble(data: Effect.Success<ReturnType<typeof snapshot>>, review?: BriefReview) {
  return Effect.gen(function* () {
    const quotes = [];
    for (const statement of statements(data.issue, data.comments)) {
      if (quotes.length >= 4096) return yield* gap;

      quotes.push(statement);
    }

    const analysis = yield* Effect.fromResult(taskBrief(quotes, data.version, review));

    return { ...data, ...analysis };
  });
}

function intake<R>(request: YouTrackRequest, source: YouTrackSource<R>, review?: BriefReview) {
  return Effect.gen(function* () {
    const pinned = yield* Effect.fromResult(pinReview(review));
    const reader = yield* bind(request, source);

    const data = yield* snapshot(reader, false).pipe(
      Effect.catchIf(
        (reason) => reason === "Unstable",
        () => snapshot(reader, true),
      ),
    );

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
  return intake(request, source, review).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => Effect.fail("Deadline" as const),
    }),
  );
}
