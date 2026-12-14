import { Result, Schema as S } from "effect";
import { digest, issueKey, type YouTrackRequest } from "./youtrack-source.ts";

const text = S.String.check(S.isPattern(/\S/u));
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const attachment = S.Struct({
  id: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)),
  name: text,
});
const link = S.Struct({ type: text, id: text });

// Project only supported fields. Download URLs may contain private access parameters.
const issue = S.Struct({
  id: text,
  project: text,
  url: text,
  isDraft: S.Literal(false),
  updatedAt: text,
  summary: text,
  description: S.NullOr(S.String),
  customFields: S.Record(S.String, S.Json),
  parentIssue: S.NullOr(text),
  linkedIssueCounts: S.Record(S.String, count),
  links: S.optionalKey(S.Array(link)),
  attachments: S.Array(attachment),
  commentsCount: count,
});
const comment = S.Struct({
  id: S.optionalKey(text),
  url: text,
  text: S.String,
  createdAt: count,
  updatedAt: S.NullOr(count),
  attachments: S.Array(attachment),
});

const decodeIssue = S.decodeUnknownResult(issue);
const decodeComment = S.decodeUnknownResult(comment);
type Issue = typeof issue.Type;
type RecordSource = { data: unknown; hash: string; observedAt: number };
type Target = Pick<YouTrackRequest, "scope"> & { issueId: string; url: string };

function distinct(items: Issue["attachments"]) {
  return items.length === new Set(items.map(({ id }) => id)).size;
}

function completeLinks(task: Issue) {
  const within = (id: string) => id !== task.id && issueKey(task.project, id);
  if (task.parentIssue !== null && !within(task.parentIssue)) return false;

  const remaining = new Map(Object.entries(task.linkedIssueCounts));
  const seen = new Set<string>();

  for (const { type, id } of task.links ?? []) {
    const key = JSON.stringify([type, id]);
    const count = remaining.get(type);

    if (!count || !within(id) || seen.has(key)) return false;

    seen.add(key);
    remaining.set(type, count - 1);
  }

  return [...remaining.values()].every((count) => count === 0);
}

/** Refuse redirects, draft identities and link counts without corresponding references. */
export function issueRecord(target: Target, { data, hash, observedAt }: RecordSource) {
  const decoded = decodeIssue(data);
  if (Result.isFailure(decoded)) return undefined;

  const task = decoded.success;
  if (
    task.id !== target.issueId ||
    task.project !== target.scope.project ||
    task.url !== target.url
  )
    return undefined;
  if (!distinct(task.attachments) || !completeLinks(task)) return undefined;

  return { ...task, links: task.links ?? [], hash, observedAt };
}

function commentLink(issueUrl: string, value: string) {
  const page = URL.parse(value);
  if (!page || page.href !== issueUrl + page.hash) return undefined;

  // Native links can spell out :443, but no other change of path or origin is valid.
  const explicitPort = issueUrl.replace(/^(https:\/\/[^/]+)\//u, "$1:443/");
  if (value !== page.href && value !== explicitPort + page.hash) return undefined;

  const id = /^#focus=Comments-((?:0|[1-9][0-9]*)-(?:0|[1-9][0-9]*))\.[0-9]+-[0-9]+$/u.exec(
    page.hash,
  )?.[1];

  return id ? { id, url: page.href } : undefined;
}

/** Bind the native comment permalink to the requested issue before using its text. */
export function commentRecord(issueUrl: string, data: unknown, observedAt: number) {
  const decoded = decodeComment(data);
  if (Result.isFailure(decoded)) return undefined;

  const item = decoded.success;
  const link = commentLink(issueUrl, item.url);
  if (!link || (item.id !== undefined && item.id !== link.id)) return undefined;
  if (!distinct(item.attachments)) return undefined;

  return { ...item, ...link, hash: digest(data), observedAt };
}

type SavedIssue = NonNullable<ReturnType<typeof issueRecord>>;
type SavedComment = NonNullable<ReturnType<typeof commentRecord>>;
type Origin = Pick<SavedComment, "url" | "hash">;

function* lines({ url, hash }: Origin, part: "summary" | "description" | "comment", value: string) {
  let line = 0;

  for (const match of value.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    line++;
    const quote = match[0].replace(/[\r\n]+$/u, "");

    if (quote.trim()) yield { url, hash, part, line, quote };
  }
}

function* relationships({ url, hash, parentIssue, links }: SavedIssue) {
  if (parentIssue) yield { url, hash, part: "parent" as const, line: 1, quote: parentIssue };

  for (const [index, item] of links.entries()) {
    yield { url, hash, part: "link" as const, line: index + 1, quote: JSON.stringify(item) };
  }
}

/** Keep source order and original line numbers, including gaps for blank lines. */
export function* statements(task: SavedIssue, comments: SavedComment[]) {
  yield* lines(task, "summary", task.summary);
  yield* lines(task, "description", task.description ?? "");

  const { url, hash } = task;
  for (const [field, value] of Object.entries(task.customFields)) {
    yield { url, hash, part: "field" as const, field, line: 1, quote: JSON.stringify(value) };
  }

  for (const item of comments) yield* lines(item, "comment", item.text);

  yield* relationships(task);
}
