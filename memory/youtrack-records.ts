import { Result, Schema as S } from "effect";
import { digest, issueKey, type YouTrackRequest } from "./youtrack-source.ts";

/** Supply text containing at least one non-whitespace character. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply a nonnegative integer for a count or timestamp. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Describe an attachment with an identifier and a nonblank name. */
const attachment = S.Struct({
  /** Use 1-128 ASCII letters, digits, underscores, or hyphens for the attachment identifier. */
  id: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)),

  /** Supply an attachment name containing at least one non-whitespace character. */
  name: text,
});

/** Pair a nonblank relationship type with a nonblank linked issue identifier. */
const link = S.Struct({
  /** Supply a nonblank name for the relationship between issues. */
  type: text,
  /** Supply a nonblank identifier for the linked issue. */
  id: text,
});

// Project only supported fields. Download URLs may contain private access parameters.

/** Receive supported fields for a non-draft issue without attachment download URLs. */
const issue = S.Struct({
  /** Supply a nonblank identifier for the issue. */
  id: text,

  /** Identify the issue's project with a nonblank string. */
  project: text,

  /** Supply the issue URL as nonblank text. */
  url: text,

  /** Explicitly indicate that the issue is not a draft. */
  isDraft: S.Literal(false),

  /** Provide the issue's update time as nonblank text. */
  updatedAt: text,

  /** Provide a nonblank summary of the issue. */
  summary: text,

  /** Supply text, including an empty string, or null for the issue description. */
  description: S.NullOr(S.String),

  /** Map custom field names to their JSON values. */
  customFields: S.Record(S.String, S.Json),

  /** Supply a nonblank parent issue identifier or null. */
  parentIssue: S.NullOr(text),

  /** Map relationship types to nonnegative integer counts of linked issues. */
  linkedIssueCounts: S.Record(S.String, count),

  /** Optionally list issue links with their relationship types and target identifiers. */
  links: S.optionalKey(S.Array(link)),

  /** List the identifiers and names of the issue's attachments. */
  attachments: S.Array(attachment),

  /** Supply the issue's comment count as a nonnegative integer. */
  commentsCount: count,
});

/** Supply comment text, a permalink, timestamps, attachments, and an optional identifier. */
const comment = S.Struct({
  /** Optionally supply a nonblank identifier for the comment. */
  id: S.optionalKey(text),

  /** Provide the comment's permalink as nonblank text. */
  url: text,

  /** Supply the comment body as text, which may be empty. */
  text: S.String,

  /** Supply the comment's creation time in milliseconds since the Unix epoch. */
  createdAt: count,

  /** Supply the last edit time in Unix milliseconds, or null for an unedited comment. */
  updatedAt: S.NullOr(count),

  /** List the identifiers and names of the comment's attachments. */
  attachments: S.Array(attachment),
});

/** Validate the issue fields used by the source adapter. */
const decodeIssue = S.decodeUnknownResult(issue);

/** Check each comment independently of the containing issue. */
const decodeComment = S.decodeUnknownResult(comment);

/** Receive a non-draft issue with attachment details and an optional link list. */
type Issue = typeof issue.Type;

/** Supply raw issue data, its hash, and the observation time. */
type RecordSource = {
  /** Provide raw issue data of any type for validation. */
  data: unknown;
  /** Supply the source record's hash as text. */
  hash: string;
  /** Preserve the source receipt's observation time in milliseconds since the Unix epoch. */
  observedAt: number;
};

/** Specify the request scope, expected issue identifier, and exact issue URL. */
type Target = Pick<YouTrackRequest, "scope"> & {
  /** Provide the issue identifier the returned record must match. */
  issueId: string;
  /** Provide the exact URL the issue record must match. */
  url: string;
};

/**
 * Detect repeated attachments by identity rather than filename.
 * @param items Attachment metadata for a single issue.
 * @returns True when every attachment ID appears once.
 */
function distinct(items: Issue["attachments"]) {
  /** Return the attachment's identifier for duplicate detection. */
  function attachmentId({ id }: NonNullable<typeof items>[number]) {
    return id;
  }

  return items.length === new Set(items.map(attachmentId)).size;
}

/** Verify references target other same-project issues and distinct links match per-type counts. */
function completeLinks(task: Issue) {
  /** Accept only keys for other issues in the same project. */
  function within(id: string) {
    return id !== task.id && issueKey(task.project, id);
  }

  /** A supplied parent key matches this issue or violates project key rules. */
  function hasInvalidParentReference() {
    return task.parentIssue !== null && !within(task.parentIssue);
  }

  if (hasInvalidParentReference()) {
    return false;
  }

  const remaining = new Map(Object.entries(task.linkedIssueCounts));

  const seen = new Set<string>();

  for (const { type, id } of task.links ?? []) {
    const key = JSON.stringify([type, id]);

    const count = remaining.get(type);

    if (!count) {
      return false;
    }

    /** Only consume a count for a bounded, previously unseen link. */
    function acceptsLink() {
      return within(id) && !seen.has(key);
    }

    if (!acceptsLink()) {
      return false;
    }

    seen.add(key);

    remaining.set(type, count - 1);
  }

  /** Return true when this link type's remaining count reaches zero. */
  function isLinkCountSatisfied(count: number) {
    return count === 0;
  }

  return [...remaining.values()].every(isLinkCountSatisfied);
}

/** Refuse redirects, draft identities and link counts without corresponding references. */
export function issueRecord(target: Target, { data, hash, observedAt }: RecordSource) {
  const decoded = decodeIssue(data);
  if (Result.isFailure(decoded)) {
    return undefined;
  }

  const task = decoded.success;

  /** The issue identifier, project, or URL differs from the requested target. */
  function mismatchesRequestedIssue() {
    return (
      task.id !== target.issueId || task.project !== target.scope.project || task.url !== target.url
    );
  }

  if (mismatchesRequestedIssue()) {
    return undefined;
  }

  /** Attachment identifiers repeat or the issue fails relationship validation. */
  function failsAttachmentOrRelationshipValidation() {
    return !distinct(task.attachments) || !completeLinks(task);
  }

  if (failsAttachmentOrRelationshipValidation()) {
    return undefined;
  }

  return {
    ...task,
    links: task.links ?? [],
    hash,
    observedAt,
  };
}

/** Retain the native comment identifier together with its canonical issue URL. */
function commentPermalink(id: string, url: string) {
  return {
    id,
    url,
  };
}

/**
 * Spell out the default HTTPS port used in some native YouTrack permalinks.
 * @param issueUrl - The canonical issue URL without a fragment.
 * @returns The same URL with the explicit default port after the host.
 */
function withDefaultPort(issueUrl: string) {
  return issueUrl.replace(/^(https:\/\/[^/]+)\//u, "$1:443/");
}

/** Return the comment ID and canonical URL for matching issue permalinks, otherwise undefined. */
function commentLink(issueUrl: string, value: string) {
  const page = URL.parse(value);

  if (!page) {
    return undefined;
  }

  if (page.href !== issueUrl + page.hash) {
    return undefined;
  }

  // Native links can spell out :443, but no other change of path or origin is valid.
  const explicitPort = withDefaultPort(issueUrl);

  /** The supplied URL matches neither the canonical form nor its explicit port 443 form. */
  function usesUnsupportedPermalinkForm(page: URL) {
    return value !== page.href && value !== explicitPort + page.hash;
  }

  if (usesUnsupportedPermalinkForm(page)) {
    return undefined;
  }

  const id = /^#focus=Comments-((?:0|[1-9][0-9]*)-(?:0|[1-9][0-9]*))\.[0-9]+-[0-9]+$/u.exec(
    page.hash,
  )?.[1];

  return id ? commentPermalink(id, page.href) : undefined;
}

/** Bind the native comment permalink to the requested issue before using its text. */
export function commentRecord(issueUrl: string, data: unknown, observedAt: number) {
  const decoded = decodeComment(data);
  if (Result.isFailure(decoded)) {
    return undefined;
  }

  const item = decoded.success;

  const link = commentLink(issueUrl, item.url);

  if (!link) {
    return undefined;
  }

  /** Match an explicit comment identifier against the linked comment. */
  function matchesComment(target: NonNullable<typeof link>) {
    return item.id === undefined || item.id === target.id;
  }

  if (!matchesComment(link)) {
    return undefined;
  }

  if (!distinct(item.attachments)) {
    return undefined;
  }

  return {
    ...item,
    ...link,
    hash: digest(data),
    observedAt,
  };
}

/** Receive a validated issue with a link list, hash, and observation time. */
type SavedIssue = NonNullable<ReturnType<typeof issueRecord>>;

/** Receive a validated comment with canonical permalink, identifier, hash, and observation time. */
type SavedComment = NonNullable<ReturnType<typeof commentRecord>>;

/** Provide the source URL and hash for line citations. */
type Origin = Pick<
  SavedComment,
  /** Locate the source issue or comment by its URL. */
  | "url"
  /** Identify the source record's contents by their hash. */
  | "hash"
>;

/**
 * Remove only the record separator, preserving indentation and trailing spaces.
 * @param line - A single line, including its optional line ending.
 * @returns The exact text available to cite.
 */
function sourceQuote(line: string) {
  return line.replace(/[\r\n]+$/u, "");
}

/** Yield nonblank lines verbatim with source details and original one-based line numbers. */
function* lines(
  { url, hash }: Origin,
  part:
    /** Attribute each quoted line to the issue summary. */
    | "summary"
    /** Attribute each quoted line to the issue description. */
    | "description"
    /** Attribute each quoted line to an issue comment. */
    | "comment",
  value: string,
) {
  let line = 0;

  for (const match of value.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
    line++;

    const quote = sourceQuote(match[0]);

    if (quote.trim()) {
      yield {
        url,
        hash,
        part,
        line,
        quote,
      };
    }
  }
}

/** Cite the parent identifier verbatim as a single statement. */
function parentStatement(url: string, hash: string, parent: string) {
  return {
    url,
    hash,
    part: "parent" as const,
    line: 1,
    quote: parent,
  };
}

/** Number serialized links from one in their original issue order. */
function linkStatement(
  url: string,
  hash: string,
  index: number,
  link: SavedIssue["links"][number],
) {
  return {
    url,
    hash,
    part: "link" as const,
    line: index + 1,
    quote: JSON.stringify(link),
  };
}

/** Preserve the name and JSON value of a custom field. */
function fieldStatement(url: string, hash: string, field: string, value: S.Json) {
  return {
    url,
    hash,
    part: "field" as const,
    field,
    line: 1,
    quote: JSON.stringify(value),
  };
}

/** Yield any parent identifier first, then JSON links numbered from one. */
function* relationships({ url, hash, parentIssue, links }: SavedIssue) {
  if (parentIssue) {
    yield parentStatement(url, hash, parentIssue);
  }

  for (const [index, item] of links.entries()) {
    yield linkStatement(url, hash, index, item);
  }
}

/** Keep source order and original line numbers, including gaps for blank lines. */
export function* statements(task: SavedIssue, comments: SavedComment[]) {
  // Reviews cite positions, so moving a category could attach a claim to the wrong text.
  yield* lines(task, "summary", task.summary);

  yield* lines(task, "description", task.description ?? "");

  const { url, hash } = task;

  for (const [field, value] of Object.entries(task.customFields)) {
    yield fieldStatement(url, hash, field, value);
  }

  for (const item of comments) {
    yield* lines(item, "comment", item.text);
  }

  yield* relationships(task);
}
