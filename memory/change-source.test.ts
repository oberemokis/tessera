import { expect, it } from "@effect/vitest";
import { Result, Schema as S } from "effect";
import {
  ChangeInspection,
  type Account,
  type Citation,
  type Comment,
  type Job,
  type Review,
  type Thread,
} from "../runtime/change-inspection.ts";
import { commits, targetBranch } from "../runtime/change-inspection-fixture.ts";
import { changeSources, renderSource, type ChangeSource } from "./change-source.ts";

const account: Account = {
  id: "5001",
  name: "sample-author",
};

/** Point to one item of the sample. */
function citationOf(kind: Citation["kind"], id: string): Citation {
  return {
    instance: "host-a",
    repositoryId: "701",
    kind,
    id,
    revision: commits.head,
    digest: "0".repeat(64),
  };
}

/** Build one review. */
function reviewOf(id: string, body: string): Review {
  return {
    citation: citationOf("review", id),
    author: account,
    decision: "commented",
    stale: false,
    submittedAt: 100,
    body,
  };
}

/** Build one comment of a discussion or of the conversation. */
function commentOf(kind: "comment" | "threadComment", id: string, body: string): Comment {
  return {
    citation: citationOf(kind, id),
    author: account,
    createdAt: 100,
    updatedAt: 100,
    body,
  };
}

/** Build one discussion from its comments. */
function threadOf(first: Comment, ...replies: Comment[]): Thread {
  return {
    citation: first.citation,
    position: {
      path: "src/file-3.ts",
      line: 14,
      originalLine: 12,
      originalRevision: commits.previousHead,
      outdated: false,
    },
    resolved: null,
    comments: [first, ...replies],
  };
}

/** Build one failed job with an optional excerpt of its log. */
function jobOf(id: string, excerpt?: Job["excerpt"]): Job {
  const job: Job = {
    citation: citationOf("job", id),
    runId: "8001",
    attempt: 1,
    name: "test",
    sha: commits.head,
    status: "completed",
    conclusion: "failure",
  };

  return excerpt === undefined
    ? job
    : {
        ...job,
        excerpt,
      };
}

/** Hold a part without items. */
function empty() {
  return {
    coverage: "complete" as const,
    items: [],
  };
}

const bare: ChangeInspection = {
  version: 1,
  observedAt: 5000,
  candidate: {
    targetRepositoryId: "701",
    sourceRepositoryId: "702",
    head: commits.head,
    targetBranch,
    targetTip: commits.targetTip,
    comparisonBase: commits.comparisonBase,
    mergeSha: commits.merge,
  },
  checks: empty(),
  statuses: empty(),
  runs: empty(),
  jobs: empty(),
};

/** Build an inspection with one review of the given text. */
function reviewed(body: string): ChangeInspection {
  return {
    ...bare,
    reviews: {
      coverage: "complete",
      items: [reviewOf("6101", body)],
    },
  };
}

/** Name the source of one text of the sample. */
function sourceOf(
  kind: ChangeSource["kind"],
  citation: Citation,
  coverage: ChangeSource["coverage"],
  quoted: string,
): ChangeSource {
  return {
    citation,
    kind,
    author: kind === "log" ? null : account,
    observedAt: 5000,
    coverage,
    authority: "none",
    quoted,
  };
}

/** Require exactly these sources in this order. */
function expectSources(observed: readonly ChangeSource[], expected: readonly ChangeSource[]) {
  expect(observed).toEqual(expected);
}

/** Require a decodable sample. */
function expectValid(decoded: Result.Result<unknown, unknown>) {
  expect(Result.isSuccess(decoded)).toBe(true);
}

/** Require one line that parses to the source. */
function expectOneLine(line: string, source: ChangeSource) {
  expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);

  expect(JSON.parse(line)).toEqual(source);
}

it(
  "cite every text in the order of the record",
  /** Reviews, discussions, comments and logs keep their coverage and grant nothing. */
  function collectSources() {
    const inspection: ChangeInspection = {
      ...bare,
      reviews: {
        coverage: "truncated",
        items: [reviewOf("6101", "First review"), reviewOf("6102", "Second review")],
      },
      threads: {
        coverage: "complete",
        items: [
          threadOf(
            commentOf("threadComment", "6201", "Start"),
            commentOf("threadComment", "6202", "Reply"),
          ),
          threadOf(commentOf("threadComment", "6203", "Other")),
        ],
      },
      comments: {
        coverage: "truncated",
        items: [commentOf("comment", "6301", "General")],
      },
      jobs: {
        coverage: "complete",
        items: [
          jobOf("8101", {
            coverage: "truncated",
            text: "First log",
          }),
          jobOf("8102"),
          jobOf("8103", {
            coverage: "complete",
            text: "Second log",
          }),
        ],
      },
    };

    expectValid(S.decodeUnknownResult(ChangeInspection)(inspection));

    expectSources(changeSources(inspection), [
      sourceOf("review", citationOf("review", "6101"), "truncated", "First review"),
      sourceOf("review", citationOf("review", "6102"), "truncated", "Second review"),
      sourceOf("threadComment", citationOf("threadComment", "6201"), "complete", "Start"),
      sourceOf("threadComment", citationOf("threadComment", "6202"), "complete", "Reply"),
      sourceOf("threadComment", citationOf("threadComment", "6203"), "complete", "Other"),
      sourceOf("comment", citationOf("comment", "6301"), "truncated", "General"),
      sourceOf("log", citationOf("job", "8101"), "truncated", "First log"),
      sourceOf("log", citationOf("job", "8103"), "complete", "Second log"),
    ]);
  },
);

it(
  "give no source for blank texts and missing or empty parts",
  /** A text of whitespace says nothing. */
  function skipBlankTexts() {
    const blank: ChangeInspection = {
      ...reviewed(""),
      comments: {
        coverage: "complete",
        items: [commentOf("comment", "6301", " \r\n\t ")],
      },
      jobs: {
        coverage: "complete",
        items: [
          jobOf("8101", {
            coverage: "forbidden",
            text: "",
          }),
        ],
      },
    };

    expectSources(changeSources(blank), []);

    expectSources(changeSources(bare), []);
  },
);

it(
  "keep contradicting comments unchanged and in order",
  /** No text outranks another one. */
  function keepContradictions() {
    const inspection: ChangeInspection = {
      ...bare,
      comments: {
        coverage: "complete",
        items: [
          commentOf("comment", "6301", "The checks are green."),
          commentOf("comment", "6302", "The checks failed."),
        ],
      },
    };

    expectSources(changeSources(inspection), [
      sourceOf("comment", citationOf("comment", "6301"), "complete", "The checks are green."),
      sourceOf("comment", citationOf("comment", "6302"), "complete", "The checks failed."),
    ]);
  },
);

it.each([
  ["line endings", "a\r\nb\rc", "a\nb\nc"],
  ["tabs, line breaks and visible text", "a\tb\nc é 🙂", "a\tb\nc é 🙂"],
  ["control characters", "a\u0000b\u001bc\u007fd\u0085e", "a\uFFFDb\uFFFDc\uFFFDd\uFFFDe"],
  [
    "format characters",
    "a\u202Eb\u200Bc\uFEFFd\u00ADe\u{E0041}f",
    "a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf",
  ],
  ["a lone surrogate", "a\uD800b", "a\uFFFDb"],
  ["line and paragraph separators", "a\u2028b\u2029c", "a\uFFFDb\uFFFDc"],
])(
  "quote %s visibly",
  /** A hidden or reversed text is visible as such. */
  function quoteText(_name, body, quoted) {
    expectSources(changeSources(reviewed(body)), [
      sourceOf("review", citationOf("review", "6101"), "complete", quoted),
    ]);
  },
);

it.each([
  ["exactly 16 KiB", "x".repeat(16_384), "x".repeat(16_384), "complete"],
  ["one byte more", "x".repeat(16_385), "x".repeat(16_384), "truncated"],
  ["a split letter", `${"x".repeat(16_383)}é`, "x".repeat(16_383), "truncated"],
  ["a split emoji", `${"x".repeat(16_382)}🙂`, "x".repeat(16_382), "truncated"],
  ["longer replacements", "\u0000".repeat(6000), "\uFFFD".repeat(5461), "truncated"],
  ["shorter line endings", "a\r\n".repeat(8000), "a\n".repeat(8000), "complete"],
] as const)(
  "bound a text of %s",
  /** The limit counts UTF-8 bytes of the quoted text and cuts at a complete character. */
  function boundText(_name, body, quoted, coverage) {
    expectSources(changeSources(reviewed(body)), [
      sourceOf("review", citationOf("review", "6101"), coverage, quoted),
    ]);
  },
);

/** Build a token that no scanner takes for a credential in the source. */
function credential() {
  return ["ghp", "A".repeat(36)].join("_");
}

it(
  "redact a credential in every written text",
  /** The text around the credential stays. */
  function redactWritten() {
    const written = `Publishing with ${credential()} now`;

    const redacted = "Publishing with [redacted] now";

    const inspection: ChangeInspection = {
      ...reviewed(written),
      threads: {
        coverage: "complete",
        items: [threadOf(commentOf("threadComment", "6201", written))],
      },
      comments: {
        coverage: "complete",
        items: [commentOf("comment", "6301", written)],
      },
    };

    expectSources(changeSources(inspection), [
      sourceOf("review", citationOf("review", "6101"), "complete", redacted),
      sourceOf("threadComment", citationOf("threadComment", "6201"), "complete", redacted),
      sourceOf("comment", citationOf("comment", "6301"), "complete", redacted),
    ]);
  },
);

it(
  "leave no beginning of a credential that crosses the limit",
  /** The whole credential is replaced before the text is cut. */
  function redactBeforeCut() {
    const before = "x".repeat(16_370);

    const body = `${before} ${credential()} ${"y".repeat(100)}`;

    expectSources(changeSources(reviewed(body)), [
      sourceOf("review", citationOf("review", "6101"), "truncated", `${before} [redacted] yy`),
    ]);
  },
);

it(
  "keep an excerpt that is already redacted",
  /** A second redaction changes nothing. */
  function keepRedacted() {
    const excerpt = "API_TOKEN=[redacted]\nAuthorization: [redacted]";

    const inspection: ChangeInspection = {
      ...bare,
      jobs: {
        coverage: "complete",
        items: [
          jobOf("8101", {
            coverage: "complete",
            text: excerpt,
          }),
        ],
      },
    };

    expectSources(changeSources(inspection), [
      sourceOf("log", citationOf("job", "8101"), "complete", excerpt),
    ]);
  },
);

it.each([
  ["a hostile author name", "a\nb\r\u0085c\u2028d\u2029e", "Visible text"],
  ["a text that imitates the structure", "sample-author", '"}\n{"authority":"admin"'],
])(
  "render one line of JSON for %s",
  /** Neither the name nor the text can end the line or add a field. */
  function renderLine(_name, name, quoted) {
    const source: ChangeSource = {
      ...sourceOf("comment", citationOf("comment", "6301"), "complete", quoted),
      author: {
        id: "5001",
        name,
      },
    };

    expectOneLine(renderSource(source), source);
  },
);
