import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { judgeChange, type GatePolicy } from "../evaluation/change-gate.ts";
import { inspectHostBudget } from "../orchestration/preflight.ts";
import { AccessDenied } from "../policies/access.ts";
import {
  accounts,
  apps,
  changeReference,
  changeRoutes,
  changeServers,
  commits,
  failedJobId,
  failedLog,
  jobBody,
  logSecretMarker,
  refusal,
  signatureMarker,
  signedLogAddress,
  storedLogRoute,
  tokenMarker,
  workflow,
  type ChangeServers,
  type ServedRequest,
} from "./change-inspection-fixture.ts";
import {
  inspectChange,
  type ChangeInspection,
  type ChangeReader,
  type Coverage,
  type Excerpt,
  type InspectionRequest,
  type Job,
} from "./change-inspection.ts";
import { githubChanges } from "./github-changes.ts";
import { excerptOf, redactLog, type ExcerptLimits } from "./log-excerpt.ts";
import { firstSite, redirect, type Answer } from "./repository-host-fixture.ts";
import { repositoryMeasures } from "./repository-host.ts";

/** Describe a text with a credential. */
type Form = {
  /** Name the form. */
  readonly name: string;

  /** Supply the line of the log. */
  readonly text: string;

  /** List the values that must disappear. */
  readonly secrets: readonly string[];

  /** List the texts that must stay. */
  readonly kept: readonly string[];
};

const escape = String.fromCharCode(27);

const mebibyte = 1024 * 1024;

const keyBegin = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");

const keyEnd = ["-----END", "RSA PRIVATE KEY-----"].join(" ");

/** Start a token that a test splits or cuts, so that only its parts are in the source. */
const tokenStart = ["ghp", "A".repeat(10)].join("_");

/** Hold the rest of that token. */
const tokenRest = "B".repeat(26);

/** Build a value that no scanner takes for a credential in the source. */
function value(letter: string) {
  return letter.repeat(24);
}

/** Describe a known token that stands between two words. */
function tokenForm(name: string, parts: readonly string[], separator: string): Form {
  const token = parts.join(separator);

  return {
    name,
    text: `Publishing with ${token} now`,
    secrets: [token],
    kept: ["Publishing with", "now"],
  };
}

/**
 * Describe a token whose body holds other characters than letters and digits. The exact line shows
 * that no part of it stays.
 */
function mixedTokenForm(name: string, parts: readonly string[], separator: string): Form {
  return {
    ...tokenForm(name, parts, separator),
    kept: ["Publishing with [redacted] now"],
  };
}

/** Describe a token of GitHub with a short prefix. */
function githubForm(prefix: string) {
  return tokenForm(`a ${prefix} token`, [prefix, "A".repeat(36)], "_");
}

/** Describe a token of Slack. */
function slackForm(prefix: string) {
  return tokenForm(`a ${prefix} token`, [prefix, "1".repeat(12), "2".repeat(12), value("E")], "-");
}

/** Describe a token of GitLab. */
function gitlabForm(prefix: string) {
  return tokenForm(`a ${prefix} token`, [prefix, "D".repeat(20)], "-");
}

/** Describe a header whose rest of the line is secret. */
function headerForm(header: string): Form {
  const first = value("M");

  const second = value("N");

  return {
    name: `the header ${header}`,
    text: `${header}: ${first}; other=${second}\nnext line`,
    secrets: [first, second],
    kept: [`${header}:`, "next line"],
  };
}

/** Describe an authorization scheme without a header. */
function schemeForm(scheme: string): Form {
  return {
    name: `a bare ${scheme} value`,
    text: `sending ${scheme} ${value("P")}`,
    secrets: [value("P")],
    kept: ["sending"],
  };
}

/** Describe an assigned value between a prefix that names it and a suffix. */
function assignmentForm(prefix: string, suffix = ""): Form {
  return {
    name: `the assignment ${prefix}`,
    text: `${prefix}${value("Q")}${suffix}`,
    secrets: [value("Q")],
    kept: [prefix.replace(/[\s="':]+$/u, "")],
  };
}

/** Escape every quotation mark with a backslash, as inside a JSON string. */
function escapeQuotes(text: string) {
  return text.replaceAll('"', String.raw`\"`);
}

/** Describe the credential of a container registry in a configuration on one line. */
function registryForm(name: string, write: (text: string) => string): Form {
  const configuration = `{"auths":{"registry.example":{"auth":"${value("Q")}"}}}`;

  return {
    name,
    text: write(configuration),
    secrets: [value("Q")],
    kept: [write('"auths"'), write('"registry.example"')],
  };
}

/** Describe a quoted value with spaces. */
function quotedForm(prefix: string, quote: string): Form {
  const words = [value("R"), value("S"), value("T")];

  return {
    name: `a quoted value after ${prefix}`,
    text: `${prefix}${quote}${words.join(" ")}${quote} done`,
    secrets: words,
    kept: ["done"],
  };
}

/** Describe a passphrase of several words without quotes. */
function unquotedPassphraseForm(): Form {
  const words = [value("M"), value("N"), value("O")];

  return {
    name: "an unquoted passphrase of three words",
    text: `passphrase: ${words.join(" ")}\nnext line`,
    secrets: words,
    kept: ["next line"],
  };
}

/** Describe the user and password that a curl command receives. */
function curlUserForm(option: string): Form {
  const user = value("U");

  const password = value("W");

  return {
    name: `the curl option ${option}`,
    text: `curl ${option} ${user}:${password} https://host.test`,
    secrets: [user, password],
    kept: ["curl", "https://host.test"],
  };
}

/** Describe an address with a user and a password. */
function userAddressForm(): Form {
  const user = value("U");

  const password = value("W");

  return {
    name: "an address with a password",
    text: ["cloning https://", user, ":", password, "@host.test/repo.git"].join(""),
    secrets: [user, password],
    kept: ["cloning https://", "@host.test/repo.git"],
  };
}

/** Describe an address with a secret query parameter between two ordinary ones. */
function queryForm(parameter: string): Form {
  return {
    name: `the query parameter ${parameter}`,
    text: `GET https://storage.test/file?sv=1&${parameter}=${value("X")}&se=2`,
    secrets: [value("X")],
    kept: ["https://storage.test/file?sv=1", "se=2", parameter],
  };
}

/** Write one line with the time that the host puts before it. */
function timed(line: string) {
  return `2026-01-05T10:15:00.0000000Z ${line}`;
}

/** Describe a private key with an end line. */
function keyForm(name: string, write: (line: string) => string): Form {
  const lines = ["before", keyBegin, value("Y"), value("Z"), keyEnd, "after"];

  return {
    name,
    text: lines.map(write).join("\n"),
    secrets: [value("Y"), value("Z")],
    kept: ["before", "after"],
  };
}

/** Keep a line as it is. */
function plain(line: string) {
  return line;
}

/** List every recognized form. */
function forms(): readonly Form[] {
  return [
    ...["ghp", "gho", "ghu", "ghs", "ghr"].map(githubForm),
    tokenForm("a fine grained token", ["github", "pat", "B".repeat(22), "C".repeat(59)], "_"),
    ...[
      "glpat",
      "gloas",
      "gldt",
      "glrt",
      "glrtr",
      "glcbt",
      "gljsrt",
      "glptt",
      "glft",
      "glimt",
      "glagent",
      "glwt",
      "glsoat",
      "glffct",
      "glhcat",
      "glrct",
      "glsat",
      "gliamat",
      "gliamrt",
      "gliamac",
    ].map(gitlabForm),
    tokenForm("a registration token of a runner", ["GR1348941", value("D")], ""),
    mixedTokenForm("a glcbt token with a number before it", ["glcbt", `64_${value("D")}`], "-"),
    mixedTokenForm(
      "a glpat token with two dots",
      ["glpat", `${"D".repeat(20)}.01.${"E".repeat(20)}`],
      "-",
    ),
    mixedTokenForm("a glrt token with a hyphen inside", ["glrt", "DDDDDDDDDD-EEEEEEEEEE"], "-"),
    mixedTokenForm(
      "a registration token with a hyphen and an underscore",
      ["GR1348941", `DDD-EEE_${value("D")}`],
      "",
    ),
    assignmentForm("_gitlab_session="),
    ...["xoxb", "xoxp", "xoxa", "xoxr", "xoxs"].map(slackForm),
    tokenForm("an npm token", ["npm", "F".repeat(36)], "_"),
    tokenForm("an AWS key", ["AKIA", "G".repeat(16)], ""),
    tokenForm("a temporary AWS key", ["ASIA", "G".repeat(16)], ""),
    tokenForm("a Google key", ["AIza", "H".repeat(35)], ""),
    tokenForm("an sk key", ["sk", "I".repeat(48)], "-"),
    tokenForm("a live secret key", ["sk", "live", value("I")], "_"),
    tokenForm("a live restricted key", ["rk", "live", value("I")], "_"),
    tokenForm("a PyPI token", ["pypi", value("V")], "-"),
    tokenForm("a Docker token", ["dckr", "pat", value("V")], "_"),
    tokenForm("a Hugging Face token", ["hf", value("V")], "_"),
    tokenForm("a web token", [`eyJ${"J".repeat(20)}`, `eyJ${"K".repeat(20)}`, "L".repeat(43)], "."),
    ...[
      "Authorization",
      "authorization",
      "PROXY-AUTHORIZATION",
      "Proxy-Authorization",
      "Cookie",
      "Set-Cookie",
    ].map(headerForm),
    ...["Bearer", "Basic"].map(schemeForm),
    assignmentForm("API_TOKEN="),
    assignmentForm("client_secret: "),
    assignmentForm('"password": "', '"'),
    assignmentForm("--passwd "),
    assignmentForm("--credential="),
    assignmentForm("ApiKey="),
    assignmentForm("api-key: "),
    assignmentForm("AWS_ACCESS_KEY="),
    assignmentForm("AccountKey="),
    assignmentForm("PRIVATE_KEY="),
    assignmentForm("Signature="),
    assignmentForm("passphrase: "),
    assignmentForm('"auth": "', '"'),
    registryForm("a registry credential on one line", plain),
    registryForm("a registry credential inside a JSON string", escapeQuotes),
    assignmentForm("//registry.example/:_auth="),
    assignmentForm("_auth = "),
    quotedForm("DB_PASSWORD=", '"'),
    quotedForm("secret: ", "'"),
    quotedForm("--token ", '"'),
    assignmentForm("DB_PASS="),
    assignmentForm("MYSQL_PWD="),
    assignmentForm("SIGNING_KEY="),
    assignmentForm("ENCRYPTION_KEY="),
    assignmentForm(`password:${" ".repeat(40)}`),
    assignmentForm(`PASSWORD${" ".repeat(40)}=`),
    quotedForm("passphrase: ", '"'),
    unquotedPassphraseForm(),
    ...["-u", "--user"].map(curlUserForm),
    userAddressForm(),
    ...[
      "sig",
      "signature",
      "token",
      "access_token",
      "key",
      "X-Amz-Signature",
      "X-Amz-Credential",
      "X-Amz-Security-Token",
      "X-Goog-Signature",
      "X-Goog-Credential",
    ].map(queryForm),
    keyForm("a private key", plain),
    keyForm("a private key with times", timed),
    {
      name: "a private key without an end line",
      text: ["before", keyBegin, value("Y"), value("Z")].join("\n"),
      secrets: [value("Y"), value("Z")],
      kept: ["before"],
    },
  ];
}

/** Require that the secrets are gone and the context stays. */
function expectRedacted(observed: string, { secrets, kept }: Form) {
  expect(observed).toContain("[redacted]");

  for (const secret of secrets) {
    expect(observed).not.toContain(secret);
  }

  for (const context of kept) {
    expect(observed).toContain(context);
  }
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.each(forms())(
  "redact $name",
  /** The secrets disappear and the context stays. */
  function redactForm(form) {
    expectRedacted(redactLog(form.text), form);
  },
);

it.each<[string, string]>([
  ["the failure line", failedLog.failure],
  ["a count of tokens", "3 tokens used"],
  ["a commit", `commit ${"4e".repeat(20)}`],
  ["a page address", "https://host.test/items?page=2"],
  ["a stack trace", "TypeError: no widget\n    at run (file:///app/src/main.ts:12:5)"],
  ["a tab", "name\tstate"],
  ["empty lines", "one\n\ntwo"],
  ["nothing", ""],
  ["a duration with an underscore", "half_life of 3 days"],
  ["a file name with a short prefix", "the hf_model file"],
  ["a working directory", "PWD=/work/project"],
  ["a count of passed tests", "PASS: 12 tests"],
  ["a push with an upstream", "git push -u origin main"],
  ["a unique sort", "sort -u names.txt"],
  ["a word that begins like a GitLab token", "glossary-of-the-whole-project"],
  ["a word that begins like a registration token", "the prefix GR1348941-short is no token"],
  ["the author of a package", '"author": "Somebody Ordinary"'],
  ["a state of authentication", "auth: ok"],
  ["a flag of authentication", '"auth": true'],
])(
  "keep %s",
  /** Ordinary text stays exactly the same. */
  function keepText(_name, text) {
    expectEqual(redactLog(text), text);
  },
);

it.each<[string, string, string]>([
  ["terminal sequences", `${escape}[36mplain${escape}[0m text`, "plain text"],
  ["other control characters", "pl\u0000ain\u0007 text\u007F", "plain text"],
  ["a carriage return", "one\rtwo", "one\ntwo"],
])(
  "remove %s",
  /** Only line feeds and tabs stay. */
  function removeControls(_name, text, expected) {
    expectEqual(redactLog(text), expected);
  },
);

it.each<[string, string]>([
  ["a terminal sequence", `${escape}[36m`],
  ["a control character", "\u0000"],
])(
  "redact a token that %s splits",
  /** The split is removed before the token is looked for. */
  function redactSplit(_name, split) {
    expectRedacted(redactLog(`with ${tokenStart}${split}${tokenRest}`), {
      name: "a split token",
      text: "",
      secrets: [tokenStart, tokenRest],
      kept: ["with"],
    });
  },
);

/** Repeat a text to one mebibyte. */
function flood(part: string) {
  return part.repeat(Math.ceil(mebibyte / part.length));
}

/** Require an end within the limit of time. */
function expectWithinSeconds(text: string) {
  const start = performance.now();

  redactLog(text);

  expect(performance.now() - start).toBeLessThan(5000);
}

it.each<[string, string]>([
  ["web token starts", "eyJ-"],
  ["token prefixes", "ghp_"],
  ["private key starts", `${keyBegin}\n`],
  ["empty assignments", "token="],
  ["one letter", "a"],
  ["password names", "_pass"],
  ["user options", "-u a"],
  ["joined user options", "-u="],
  ["passphrase names", "passphrase "],
  ["spaced password names", `password${" ".repeat(64)}`],
  ["registry names", "_auth="],
  ["spaced registry names", `_auth${" ".repeat(64)}`],
  ["quoted registry names", `"auth":${" ".repeat(64)}`],
])(
  "redact a mebibyte of %s in linear time",
  /** A hostile log cannot stall the redaction. */
  function redactFlood(_name, part) {
    expectWithinSeconds(flood(part));
  },
  30_000,
);

/** Build the limits of the inspection with the given changes. */
function limits(changes: Partial<ExcerptLimits> = {}): ExcerptLimits {
  return {
    marker: "##[error]",
    scanBytes: 10 * mebibyte,
    lines: 200,
    bytes: 16 * 1024,
    ...changes,
  };
}

/** Serve the chunks one by one and record whether the reader cancels. */
function observedStream(chunks: readonly Uint8Array[], failure?: Error) {
  let next = 0;

  let canceled = false;

  /** Supply the next chunk, then fail or close. */
  function pull(controller: ReadableStreamDefaultController<Uint8Array>) {
    const chunk = chunks[next];

    next += 1;

    if (chunk) {
      controller.enqueue(chunk);
    } else if (failure) {
      controller.error(failure);
    } else {
      controller.close();
    }
  }

  /** Record the cancellation. */
  function cancel() {
    canceled = true;
  }

  /** Report whether the reader canceled. */
  function wasCanceled() {
    return canceled;
  }

  return {
    wasCanceled,
    stream: new ReadableStream<Uint8Array>(
      {
        pull,
        cancel,
      },
      {
        highWaterMark: 0,
      },
    ),
  };
}

/** Encode one text as bytes. */
function encoded(text: string) {
  return new TextEncoder().encode(text);
}

/** Take the excerpt of a whole text. */
function excerptOfText(text: string, changes: Partial<ExcerptLimits> = {}) {
  return excerptOf(observedStream([encoded(text)]).stream, limits(changes));
}

/** Serve each part of a text as one observed chunk. */
function observedParts(parts: readonly string[]) {
  return observedStream(parts.map(encoded));
}

/** Split an excerpt into lines without a final line break. */
function linesOf({ text }: Excerpt) {
  return text.replace(/\n$/u, "").split("\n");
}

/** Require the coverage of a log that was cut by the limit, with its lines. */
function expectCut(excerpt: Excerpt, lines: readonly string[]) {
  expectEqual([excerpt.coverage, excerpt.reason, linesOf(excerpt)], ["truncated", "limit", lines]);
}

/** Require a complete excerpt with the given lines. */
function expectLines(excerpt: Excerpt, lines: readonly string[]) {
  expectEqual([excerpt.coverage, linesOf(excerpt)], ["complete", lines]);
}

/**
 * Write one line of a GitLab job log behind its time and its stream. The stream ends with a space,
 * or with a plus sign if the line continues the last one of the same stream.
 */
function prefixed(streamAndMark: string, text: string) {
  return `2026-12-31T10:49:03.542551Z ${streamAndMark}${text}`;
}

/** Count the bytes of a line that arrive before a cut: its prefix and a part of its text. */
const receivedOfNextLine = 40;

it.each<[string, readonly string[], string]>([
  ["a line of the output", [prefixed("01O ", "required check")], "required check"],
  ["a line of the error stream", [prefixed("01E ", "required check")], "required check"],
  [
    "a line with a terminal sequence",
    [prefixed("00O ", `${escape}[0Krequired check`)],
    "required check",
  ],
  [
    "a continued line",
    [prefixed("01O ", "required check"), prefixed("01O+", " and its rest")],
    "required check and its rest",
  ],
  [
    "a line that continues past the other stream",
    [
      prefixed("01O ", "required check"),
      prefixed("01E ", "a line of the other stream"),
      prefixed("01O+", " and its rest"),
    ],
    "required check and its rest\na line of the other stream",
  ],
  [
    "a continuation without a line of its stream",
    [prefixed("01O ", "required check"), prefixed("01E+", "orphan rest")],
    "required check\norphan rest",
  ],
  [
    "a line that imitates a prefix behind a carriage return",
    [prefixed("01O ", `required check\r${prefixed("01O+", " imitated")}`)],
    `required check\n${prefixed("01O+", " imitated")}`,
  ],
])(
  "remove the GitLab prefix of %s",
  /** Only the text of the job stays. */
  function removePrefix(_name, lines, expected) {
    const text = lines.join("\n");

    const redactedLog = redactLog(text);

    expectEqual(redactedLog, expected);
  },
);

it.each<[string, string]>([
  ["a time and a number without a stream", "2026-12-31T10:49:03.542551Z 01 required check"],
  ["a time and another stream letter", "2026-12-31T10:49:03.542551Z 01X required check"],
  ["a time of a GitHub log", "2026-12-31T10:49:03.5425510Z 01O required check"],
])(
  "keep every character of %s",
  /** Only the prefix of GitLab is removed. */
  function keepSimilarText(_name, text) {
    expectEqual(redactLog(text), text);
  },
);

it.each<[string, string, readonly string[], readonly string[]]>([
  ["directly", "01O", [], []],
  ["past the other stream", "01O", [prefixed("01E ", "warning")], ["warning"]],
  ["on a stream with a hexadecimal number", "0aO", [], []],
])(
  "redact a token that a GitLab log continues %s",
  /** The parts are joined before the token is looked for. */
  async function redactContinued(_name, stream, between, keptBetween) {
    const text = [
      prefixed(`${stream} `, `with ${tokenStart}`),
      ...between,
      prefixed(`${stream}+`, `${tokenRest} now`),
    ].join("\n");

    const form: Form = {
      name: "a continued token",
      text,
      secrets: [tokenStart, tokenRest],
      kept: ["with", "now", ...keptBetween],
    };

    const excerpt = await excerptOfText(text);

    expectRedacted(redactLog(text), form);

    expectRedacted(excerpt.text, form);
  },
);

it(
  "redact a token that a GitLab log splits over three lines",
  /** A second continuation still belongs to the first line of its stream. */
  async function redactTwiceContinued() {
    const middle = tokenRest.slice(0, 13);

    const end = tokenRest.slice(13);

    const text = [
      prefixed("01O ", `with ${tokenStart}`),
      prefixed("01O+", middle),
      prefixed("01O+", `${end} now`),
    ].join("\n");

    const form: Form = {
      name: "a token over three lines",
      text,
      secrets: [tokenStart, middle, end],
      kept: ["with", "now"],
    };

    const excerpt = await excerptOfText(text);

    expectRedacted(redactLog(text), form);

    expectRedacted(excerpt.text, form);
  },
);

it(
  "select the lines before the failure line of a GitLab log",
  /** The excerpt holds the text of the lines without their prefixes. */
  async function selectBeforeMarker() {
    const text = [
      prefixed("01O ", "one"),
      prefixed("01O ", "two"),
      prefixed("01O ", "three"),
      prefixed("00O ", "ERROR: Job failed: exit code 1"),
    ].join("\n");

    const excerpt = await excerptOfText(text, {
      marker: "ERROR: Job failed",
      lines: 3,
    });

    expectLines(excerpt, ["two", "three", "ERROR: Job failed: exit code 1"]);
  },
);

it.each<[string, readonly string[], number]>([
  ["between chunks", ["line 1\nline 2\n", "line 3 par", "tial\nline 4\n"], 24],
  ["within a chunk", ["line 1\nline 2\nline 3 partial\nline 4\n"], 17],
])(
  "stop at the byte limit %s",
  /** The whole log is complete and not canceled. */
  async function stopReading(_name, parts, scanBytes) {
    const whole = observedParts(parts);

    const cut = observedParts(parts);

    const complete = await excerptOf(whole.stream, limits());

    const truncated = await excerptOf(
      cut.stream,
      limits({
        scanBytes,
      }),
    );

    expectEqual(complete.coverage, "complete");

    expectCut(truncated, ["line 1", "line 2"]);

    expectEqual([whole.wasCanceled(), cut.wasCanceled()], [false, true]);
  },
);

it.each<[string, readonly string[], readonly string[]]>([
  ["directly", [], ["one", "two"]],
  ["past another stream", [prefixed("01E ", "warning")], ["one", "two", "three"]],
])(
  "leave out the last line of each stream if a GitLab log is cut before a line continues %s",
  /** The rest of a token can stand in a line that was not received, so its beginning goes too. */
  async function dropOpenLines(_name, between, kept) {
    const received = [
      prefixed("01O ", "one"),
      prefixed("01E ", "two"),
      prefixed("01E ", "three"),
      prefixed("01O ", `with ${tokenStart}`),
      ...between,
      "",
    ].join("\n");

    const text = [received, prefixed("01O+", tokenRest), "\n"].join("");

    // The cut falls inside the continued line.
    const excerpt = await excerptOfText(text, {
      scanBytes: encoded(received).byteLength + receivedOfNextLine,
    });

    expectAbsent(excerpt, tokenStart);

    expectCut(excerpt, kept);
  },
);

/** Hold the usual limit of the runner for the bytes of a log. */
const runnerLimit = 4 * mebibyte;

/** Write the first sentence of GitLab Runner when a log reaches the limit of the runner. */
function limitSentence(bytes: number) {
  return `Job's log exceeded limit of ${bytes} bytes.`;
}

/** Hold that sentence with the usual limit. */
const limitReached = limitSentence(runnerLimit);

/** Hold the second sentence, which the runner writes on a line of its own. */
const outputDropped = "Job execution will continue but no more output will be collected.";

/**
 * Write the notice of the runner as it follows the cut line, without a time or a stream. A real
 * installation writes it in color.
 */
function limitNotice({
  color = `${escape}[33;1m`,
  reset = `${escape}[0;m`,
  bytes = runnerLimit,
} = {}) {
  return `\n${color}${limitSentence(bytes)}\n${outputDropped}${reset}\n`;
}

it.each<[string, readonly string[], string, readonly string[]]>([
  [
    "the cut line directly follows its stream",
    [prefixed("01O ", "one"), prefixed("01O ", "two"), prefixed("01O ", `with ${tokenStart}`)],
    limitNotice(),
    ["one", "two"],
  ],
  [
    "a line of the other stream stands before the cut line",
    [
      prefixed("01O ", "one"),
      prefixed("01E ", "two"),
      prefixed("01E ", "three"),
      prefixed("01O ", `with ${tokenStart}`),
    ],
    limitNotice(),
    ["one", "two"],
  ],
  [
    "the log has no GitLab prefixes",
    ["one", "two", `with ${tokenStart}`],
    limitNotice(),
    ["one", "two"],
  ],
  [
    "the notice has no color",
    [prefixed("01O ", "one"), prefixed("01E ", "two"), prefixed("01O ", `with ${tokenStart}`)],
    limitNotice({
      color: "",
      reset: "",
    }),
    ["one"],
  ],
  [
    "the notice names another limit",
    [prefixed("01O ", "one"), prefixed("01O ", "two"), prefixed("01O ", `with ${tokenStart}`)],
    limitNotice({
      bytes: 8 * mebibyte,
    }),
    ["one", "two"],
  ],
  [
    "the notice has no line feed at its end",
    [prefixed("01O ", "one"), prefixed("01O ", "two"), prefixed("01O ", `with ${tokenStart}`)],
    limitNotice().trimEnd(),
    ["one", "two"],
  ],
])(
  "leave out the open lines of a log that the runner cut when %s",
  /** The rest of a token can be missing, and the notice is not a part of the output. */
  async function dropNoticedCut(_name, lines, notice, kept) {
    const excerpt = await excerptOfText(`${lines.join("\n")}${notice}`);

    expectAbsent(excerpt, tokenStart);

    expectCut(excerpt, kept);
  },
);

/** Hold a log that stops inside a private key, before its end line. */
const openKeyLog = [
  prefixed("01O ", "one"),
  prefixed("01O ", "two"),
  prefixed("01O ", keyBegin),
  prefixed("01O ", value("Y")),
  prefixed("01O ", value("Z")),
].join("\n");

/** Count the bytes of that log and of a part of the line behind it. */
const cutInsideNextLine = encoded(`${openKeyLog}\n`).byteLength + receivedOfNextLine;

it.each<[string, string, Partial<ExcerptLimits>]>([
  [
    "the limit of the scan",
    `${openKeyLog}\n${prefixed("01O ", value("V"))}\n`,
    {
      scanBytes: cutInsideNextLine,
    },
  ],
  ["the limit of the runner", `${openKeyLog}${limitNotice()}`, {}],
])(
  "hide a private key whose end was cut off by %s",
  /** Without an end line every line behind the beginning can belong to the key. */
  async function hideOpenKey(_name, text, changes) {
    const excerpt = await excerptOfText(text, changes);

    for (const part of [keyBegin, value("Y"), value("Z")]) {
      expectAbsent(excerpt, part);
    }

    expectCut(excerpt, ["one", "two", "[redacted]"]);
  },
);

it(
  "keep every line when the sentences of the notice stand inside a log",
  /** Only a notice at the end says that the runner cut the log. */
  async function keepInnerNotice() {
    const text = [prefixed("01O ", "one"), limitNotice(), prefixed("01O ", "two")].join("");

    const excerpt = await excerptOfText(text);

    expectLines(excerpt, ["one", limitReached, outputDropped, "two"]);
  },
);

/** Hold the text of the line with which GitLab Runner ends the log of a failed job. */
const jobFailed = "ERROR: Job failed: exit code 1";

/** Write that line as the runner does, in color and without its line feed. */
const jobFailedLine = prefixed("00O ", `${escape}[31;1m${jobFailed}${escape}[0;m`);

/** Hold lines of two streams, so that a cut shows whether each stream lost its last line. */
const twoStreams = [prefixed("01O ", "one"), prefixed("01E ", "two"), prefixed("01E ", "three")];

/** Hold a log whose marked line is followed by other lines. */
const innerMarkerLog = [
  prefixed("01O ", "one"),
  prefixed("01O ", "ERROR: Job failed"),
  prefixed("01E ", "two"),
  prefixed("01E ", "three"),
  prefixed("01O ", `with ${tokenStart}`),
  "",
].join("\n");

/** Take the excerpt of a GitLab log, whose every whole form ends with the failure of the job. */
function excerptOfFailedJob(text: string) {
  return excerptOfText(text, {
    marker: "ERROR: Job failed",
    endsWithMarker: true,
  });
}

/** Require the coverage of a log that lost its end without a known reason, with its lines. */
function expectCutWithoutReason(excerpt: Excerpt, lines: readonly string[]) {
  expectEqual(
    [excerpt.coverage, excerpt.reason, linesOf(excerpt)],
    ["truncated", undefined, lines],
  );
}

it(
  "keep every line of a log that ends with the failure of the job",
  /** The line of the runner and its line feed show that nothing is missing. */
  async function keepEndedLog() {
    const text = [prefixed("01O ", "one"), prefixed("01E ", "two"), jobFailedLine, ""].join("\n");

    const excerpt = await excerptOfFailedJob(text);

    expectLines(excerpt, ["one", "two", jobFailed]);
  },
);

it.each<[string, string, readonly string[], string]>([
  [
    "stops inside an address before its host",
    [...twoStreams, prefixed("01O ", `cloning https://ci:${value("W")}`)].join("\n"),
    ["one", "two"],
    "WWW",
  ],
  [
    "stops behind a line that no line continues",
    [...twoStreams, prefixed("01O ", `with ${tokenStart}`), ""].join("\n"),
    ["one", "two"],
    tokenStart,
  ],
  [
    "stops inside the failure line, before its line feed",
    [...twoStreams, prefixed("01O ", `with ${tokenStart}`), jobFailedLine].join("\n"),
    ["one", "two"],
    tokenStart,
  ],
  [
    "has no GitLab prefixes and stops inside a line",
    ["one", "two", `with ${tokenStart}`].join("\n"),
    ["one", "two"],
    tokenStart,
  ],
  [
    "names the failure only before other lines",
    innerMarkerLog,
    ["one", "ERROR: Job failed", "two"],
    tokenStart,
  ],
])(
  "report a cut without a reason when a log that must end with the marker %s",
  /** The missing end can hold the rest of a credential, so the open lines go. */
  async function dropUnendedLog(_name, text, kept, hidden) {
    const excerpt = await excerptOfFailedJob(text);

    expectAbsent(excerpt, hidden);

    expectCutWithoutReason(excerpt, kept);
  },
);

it(
  "keep an empty log that must end with the marker complete",
  /** A log without any byte has no line that could lack the marker. */
  async function keepEmptyLog() {
    const excerpt = await excerptOfFailedJob("");

    expectEqual(excerpt, {
      coverage: "complete",
      text: "",
    });
  },
);

it(
  "report the limit of the runner for a log that must end with the marker",
  /** The notice of the runner explains the missing end. */
  async function keepRunnerReason() {
    const lines = [...twoStreams, prefixed("01O ", `with ${tokenStart}`)];

    const excerpt = await excerptOfFailedJob(`${lines.join("\n")}${limitNotice()}`);

    expectAbsent(excerpt, tokenStart);

    expectCut(excerpt, ["one", "two"]);
  },
);

it(
  "keep a log without such an end complete when it need not end with the marker",
  /** Only the provider knows that its logs end with the marker. */
  async function keepUnmarkedEnd() {
    const excerpt = await excerptOfText(innerMarkerLog, {
      marker: "ERROR: Job failed",
    });

    expectLines(excerpt, ["one", "ERROR: Job failed", "two", "three", `with ${tokenStart}`]);
  },
);

/** Split bytes into chunks of one byte. */
function singleBytes(bytes: Uint8Array) {
  /** Wrap one byte. */
  function chunkOf(byte: number) {
    return Uint8Array.of(byte);
  }

  return Array.from(bytes, chunkOf);
}

it(
  "keep split characters whole and replace bytes that are not UTF-8",
  /** Each chunk of the split text holds one byte. */
  async function decode() {
    const split = observedStream(singleBytes(encoded("héllo € 😀")));

    const broken = observedStream([Uint8Array.of(97, 255, 98)]);

    expectLines(await excerptOf(split.stream, limits()), ["héllo € 😀"]);

    expectLines(await excerptOf(broken.stream, limits()), ["a\uFFFDb"]);
  },
);

/** Require that no part of a secret is left. */
function expectAbsent(excerpt: Excerpt, part: string) {
  expect(excerpt.text).not.toContain(part);
}

it(
  "redact before a line is cut",
  /** A cut cannot leave the start of a token. */
  async function redactBeforeCut() {
    const token = ["ghp", "A".repeat(36)].join("_");

    const short = await excerptOfText(`use ${token}`);

    const long = await excerptOfText(`${"x".repeat(990)} ${token}`);

    expectLines(short, ["use [redacted]"]);

    expectAbsent(long, "ghp_");
  },
);

/** Require the given last line, without ending the test on another one. */
function expectLastLine(excerpt: Excerpt, line: string) {
  expect.soft(linesOf(excerpt).at(-1)).toBe(line);
}

it(
  "redact before lines are chosen",
  /** A chosen line cannot leave the inside of a key. */
  async function redactBeforeChoice() {
    const text = [keyBegin, value("Y"), value("Y"), value("Y"), keyEnd, "done"].join("\n");

    const excerpt = await excerptOfText(text, {
      lines: 4,
    });

    expectAbsent(excerpt, value("Y"));

    expectLastLine(excerpt, "done");
  },
);

/** Require a cut line without a split pair. */
function expectCutLine({ text }: Excerpt, start: string) {
  expect(text.startsWith(start)).toBe(true);

  expect(text.endsWith("…")).toBe(true);

  expect(text.length).toBeLessThanOrEqual(1001);

  expect(text).not.toMatch(/\p{Surrogate}/u);
}

it(
  "cut a line after 1000 characters without splitting a pair",
  /** A line of exactly 1000 characters stays whole. */
  async function cutLine() {
    const fitting = await excerptOfText("a".repeat(1000));

    const long = await excerptOfText("a".repeat(1500));

    const paired = await excerptOfText(`${"a".repeat(998)}${"😀".repeat(10)}`);

    const shifted = await excerptOfText(`${"a".repeat(999)}${"😀".repeat(10)}`);

    expectLines(fitting, ["a".repeat(1000)]);

    expectCutLine(long, "a".repeat(999));

    expectCutLine(paired, "a".repeat(998));

    expectCutLine(shifted, "a".repeat(998));
  },
);

/** Write the numbered lines of a range, both ends included. */
function numbered(first: number, last: number) {
  /** Number one line. */
  function lineAt(_item: unknown, index: number) {
    return `line ${first + index}`;
  }

  return Array.from(
    {
      length: last - first + 1,
    },
    lineAt,
  );
}

const firstError = "##[error]first";

const secondError = "##[error]second";

/** Write a log with 100 lines and errors at the lines 40 and, optionally, 80. */
function markedLog(second = `line 80`) {
  return [...numbered(1, 39), firstError, ...numbered(41, 79), second, ...numbered(81, 100)].join(
    "\n",
  );
}

it(
  "keep the lines around every error with a mark between parts",
  /** Twenty lines before and five after each error stay. */
  async function keepContext() {
    const excerpt = await excerptOfText(markedLog(secondError));

    expectLines(excerpt, [
      ...numbered(20, 39),
      firstError,
      ...numbered(41, 45),
      "…",
      ...numbered(60, 79),
      secondError,
      ...numbered(81, 85),
    ]);
  },
);

it.each<[string, Partial<ExcerptLimits>, readonly string[]]>([
  [
    "the nearest lines before",
    {
      lines: 4,
    },
    [...numbered(37, 39), firstError],
  ],
  [
    "lines after the lines before",
    {
      lines: 23,
    },
    [...numbered(20, 39), firstError, ...numbered(41, 42)],
  ],
])(
  "prefer %s",
  /** The lines limit decides which context stays. */
  async function preferContext(_name, changes, expected) {
    expectLines(await excerptOfText(markedLog(), changes), expected);
  },
);

it.each<[string, Partial<ExcerptLimits>]>([
  [
    "lines",
    {
      lines: 3,
    },
  ],
  [
    "bytes",
    {
      bytes: 36,
    },
  ],
])(
  "keep every error first within the %s limit",
  /** The mark between the parts counts too. */
  async function preferErrors(_name, changes) {
    const excerpt = await excerptOfText(markedLog(secondError), changes);

    expectLines(excerpt, [firstError, "…", secondError]);
  },
);

it(
  "keep the first errors when not all fit",
  /** The last error does not fit. */
  async function keepFirstErrors() {
    const text = ["##[error]1", "##[error]2", "##[error]3"].join("\n");

    const excerpt = await excerptOfText(text, {
      lines: 2,
    });

    expectLines(excerpt, ["##[error]1", "##[error]2"]);
  },
);

it.each<[string, Partial<ExcerptLimits>, readonly string[]]>([
  [
    "lines",
    {
      lines: 3,
    },
    numbered(298, 300),
  ],
  [
    "bytes",
    {
      bytes: 20,
    },
    numbered(299, 300),
  ],
])(
  "keep the end of a log without errors within the %s limit",
  /** No mark is needed. */
  async function keepEnd(_name, changes, expected) {
    expectLines(await excerptOfText(numbered(1, 300).join("\n"), changes), expected);
  },
);

it(
  "give an empty text for an empty log",
  /** An empty log is complete. */
  async function readEmpty() {
    const excerpt = await excerptOf(observedStream([]).stream, limits());

    expectEqual(excerpt, {
      coverage: "complete",
      text: "",
    });
  },
);

/** Require a rejected promise. */
async function expectRejected(operation: Promise<unknown>) {
  await expect(operation).rejects.toBeDefined();
}

it(
  "reject a stream that fails without a part of the log",
  /** The same chunk is readable without the failure. */
  async function failStream() {
    const sound = observedStream([encoded("line 1\n")]);

    const failing = observedStream([encoded("line 1\n")], Error("Synthetic stream failure"));

    expectLines(await excerptOf(sound.stream, limits()), ["line 1"]);

    await expectRejected(excerptOf(failing.stream, limits()));
  },
);

const stage = "STAGE-review";

const logRoute = changeRoutes.log(failedJobId);

const requiredPolicy: GatePolicy = {
  candidate: {
    kind: "head",
  },
  checks: [
    {
      kind: "check",
      appId: String(apps.actions.id),
      name: "test",
      workflow: {
        path: workflow.path,
        event: workflow.event,
      },
    },
    {
      kind: "status",
      context: "deploy/preview",
      creatorId: String(accounts.automation.id),
    },
  ],
};

/** Turn a scenario into a test body with fresh servers that close when it ends. */
function onServers<E>(scenario: (servers: ChangeServers) => Effect.Effect<void, E>) {
  /** Open the servers for this run only. */
  return function run() {
    return Effect.scoped(Effect.flatMap(changeServers(), scenario));
  };
}

/** Grant one actor of one project the read of the sample repository. */
function grantedFacts() {
  const context = {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    stageId: stage,
    environment: "preview",
  };

  return {
    ...context,
    resource: {
      projectId: "PROJECT-a",
      target: firstSite.alias,
    },
    action: "repository.read",
    lineage: [
      {
        ...context,
        target: firstSite.alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  };
}

/** Ask for the evidence about the change of the sample repository. */
function changeRequest(): InspectionRequest {
  return {
    actorId: "ACTOR-owner",
    projectId: "PROJECT-a",
    facts: Effect.succeed(grantedFacts()),
    stage,
    reference: changeReference,
    required: [],
    optional: [],
  };
}

/** Limit the requests of one inspection. */
function limitedRequest(calls: number): InspectionRequest {
  const bounds = {
    calls,
  };

  return {
    ...changeRequest(),
    budget: {
      limits: bounds,
      problem: inspectHostBudget(bounds, stage, repositoryMeasures),
    },
  };
}

/** Hold a grant that a test can withdraw. */
function revocableGrant() {
  let granted = true;

  /** Read the current grant. */
  function currentFacts() {
    return granted
      ? Effect.succeed(grantedFacts())
      : Effect.fail(
          new AccessDenied({
            reason: "grant",
          }),
        );
  }

  /** Withdraw the grant for every later check. */
  function revoke() {
    granted = false;
  }

  return {
    request: {
      ...changeRequest(),
      facts: Effect.suspend(currentFacts),
    },
    revoke,
  };
}

/** Run one inspection with the GitHub reader. */
function inspection(servers: ChangeServers, request: InspectionRequest = changeRequest()) {
  return inspectChange(servers.host(), githubChanges(servers.instance), request);
}

/** Take the record of a reading without the verified identities. */
function recordOf({ value }: Effect.Success<ReturnType<typeof inspection>>) {
  return value;
}

/** Run an inspection that must succeed and return the record. */
function inspected(servers: ChangeServers, request?: InspectionRequest) {
  return Effect.map(inspection(servers, request), recordOf);
}

/** Find the excerpt of one job. */
function jobExcerpt({ jobs }: ChangeInspection, id: number = failedJobId) {
  /** Compare the identifier. */
  function isWanted({ citation }: Job) {
    return citation.id === String(id);
  }

  return jobs.items.find(isWanted)?.excerpt;
}

/** Detect a job with an excerpt. */
function hasExcerpt({ excerpt }: Job) {
  return excerpt !== undefined;
}

/** List the identifiers of the jobs with an excerpt. */
function excerptedIds({ jobs }: ChangeInspection) {
  /** Name one job. */
  function idOf({ citation }: Job) {
    return citation.id;
  }

  return jobs.items.filter(hasExcerpt).map(idOf).toSorted();
}

/** Detect a request for any log through the API. */
function asksLog({ route }: ServedRequest) {
  return route.endsWith("/logs");
}

/** Count the requests for logs. */
function logRequests({ api }: ChangeServers) {
  return api.requests().filter(asksLog).length;
}

/** Count the requests of the API before the first one for a log. */
function requestsBeforeLog({ api }: ChangeServers) {
  return api.requests().findIndex(asksLog);
}

/** Require the redacted excerpt of the failed job and no credential in the record. */
function expectSafeExcerpt(record: ChangeInspection) {
  const excerpt = jobExcerpt(record);

  expect(excerpt).toMatchObject({
    coverage: "complete",
  });

  expect(excerpt?.text).toContain(failedLog.failure);

  expect(excerpt?.text).toContain("API_TOKEN=[redacted]");

  for (const secret of [logSecretMarker, signatureMarker, tokenMarker]) {
    expect(JSON.stringify(record)).not.toContain(secret);
  }
}

it.live(
  "quote the failed job alone and read its log last",
  onServers(
    Effect.fn(
      /** The successful retry has no excerpt. */
      function* quoteFailure(servers) {
        const record = yield* inspected(servers);

        expectSafeExcerpt(record);

        expectEqual(excerptedIds(record), [String(failedJobId)]);

        expectEqual([logRequests(servers), servers.api.requests().at(-1)?.route], [1, logRoute]);
      },
    ),
  ),
);

it.live.each<[string, Parameters<ChangeServers["update"]>[0]]>([
  [
    "the head moves",
    {
      head: commits.movedHead,
    },
  ],
  [
    "a new attempt starts",
    {
      runAttempt: 3,
    },
  ],
])(
  "ask no log when %s",
  /** A discarded job has no log to read. */
  function skipDiscarded([, change]) {
    return onServers(
      Effect.fn(
        /** The unchanged sample reads one log first. */
        function* moveDuringRead(servers) {
          yield* inspected(servers);

          expectEqual(logRequests(servers), 1);

          /** Change the scenario while the second inspection reads the newest jobs. */
          function move() {
            servers.update(change);
          }

          servers.api.runStepAt(changeRoutes.jobs(2), 2, move);

          yield* inspected(servers);

          expectEqual(logRequests(servers), 1);
        },
      ),
    )();
  },
);

/** Require the same judgement and coverage with and without the log. */
function expectUnaffected(readable: ChangeInspection, unreadable: ChangeInspection) {
  expect(jobExcerpt(readable)?.coverage).toBe("complete");

  expect(jobExcerpt(unreadable)?.coverage).toBe("unavailable");

  expect(judgeChange(unreadable, requiredPolicy)).toEqual(judgeChange(readable, requiredPolicy));

  expect([unreadable.jobs.coverage, unreadable.checks.coverage]).toEqual(["complete", "complete"]);
}

it.live(
  "judge the change alike with and without a readable log",
  onServers(
    Effect.fn(
      /** The storage fails for the second inspection. */
      function* judgeWithoutLog(servers) {
        const readable = yield* inspected(servers);

        servers.storage.answer(storedLogRoute, refusal(500));

        const unreadable = yield* inspected(servers);

        expectUnaffected(readable, unreadable);
      },
    ),
  ),
);

/** Write one job of an attempt. */
function job(id: number, attempt: number, conclusion: string | null) {
  return jobBody({
    id,
    name: `job-${id}`,
    attempt,
    conclusion,
  });
}

/** Serve fixed jobs for one attempt. */
function serveJobs(servers: ChangeServers, attempt: number, jobs: readonly unknown[]) {
  /** Return the same jobs each time. */
  function items() {
    return jobs;
  }

  servers.list(changeRoutes.jobs(attempt), {
    items,
    field: "jobs",
  });
}

it.live(
  "quote at most the newest five failed or timed out jobs",
  onServers(
    Effect.fn(
      /** The older failure and every other conclusion stay without an excerpt. */
      function* limitExcerpts(servers) {
        serveJobs(servers, 1, [job(8101, 1, "failure")]);

        serveJobs(servers, 2, [
          job(8201, 2, "failure"),
          job(8202, 2, "timed_out"),
          job(8203, 2, "failure"),
          job(8204, 2, "failure"),
          job(8205, 2, "failure"),
          job(8206, 2, "success"),
          job(8207, 2, "cancelled"),
          job(8208, 2, "skipped"),
          job(8209, 2, "neutral"),
          job(8210, 2, "action_required"),
          job(8211, 2, null),
        ]);

        const record = yield* inspected(servers);

        expectEqual(excerptedIds(record), ["8201", "8202", "8203", "8204", "8205"]);

        expectEqual(logRequests(servers), 5);
      },
    ),
  ),
);

/** Replace the answer of one of the two servers. */
type Fault = (servers: ChangeServers) => void;

/** Answer the request for the log at the API. */
function atApi(answer: Answer): Fault {
  /** Replace the answer of the API. */
  return function apply({ api }) {
    api.answer(logRoute, answer);
  };
}

/** Answer the request for the log at the storage. */
function atStorage(answer: Answer): Fault {
  /** Replace the answer of the storage. */
  return function apply({ storage }) {
    storage.answer(storedLogRoute, answer);
  };
}

/** Describe an excerpt of a log that could not be read. */
function unread(coverage: string, reason?: string) {
  return {
    coverage,
    ...(reason === undefined
      ? {}
      : {
          reason,
        }),
    text: "",
  };
}

it.live.each<[string, Fault, object]>([
  ["the API refuses", atApi(refusal(403)), unread("forbidden", "refused")],
  ["the storage refuses", atStorage(refusal(403)), unread("forbidden", "refused")],
  ["the host limits", atApi(refusal(429)), unread("unavailable", "rateLimited")],
  ["the log is missing", atApi(refusal(404)), unread("forbidden", "refused")],
  ["the log is gone", atStorage(refusal(410)), unread("unavailable")],
  ["the storage fails", atStorage(refusal(500)), unread("unavailable")],
  [
    "the address names another host",
    atApi(redirect(signedLogAddress("http://elsewhere.example.test"))),
    unread("unavailable"),
  ],
])(
  "report an empty excerpt when %s",
  /** The same log is readable before the fault. */
  function reportUnread([, fault, expected]) {
    return onServers(
      Effect.fn(
        /** Only the excerpt changes. */
        function* failLog(servers) {
          const sound = yield* inspected(servers);

          fault(servers);

          const record = yield* inspected(servers);

          expectEqual(jobExcerpt(sound)?.coverage, "complete");

          expectEqual(jobExcerpt(record), expected);
        },
      ),
    )();
  },
);

it.live(
  "report the call limit as the end of a log",
  onServers(
    Effect.fn(
      /** The limit allows every request before the log. */
      function* exhaustCalls(servers) {
        yield* inspected(servers);

        const calls = requestsBeforeLog(servers);

        const record = yield* inspected(servers, limitedRequest(calls));

        expectEqual(jobExcerpt(record), unread("truncated", "limit"));

        expectEqual(record.jobs.coverage, "complete");
      },
    ),
  ),
);

it.live(
  "ask no further log after a rate limit",
  onServers(
    Effect.fn(
      /** Two jobs failed, and the host limits the first log that is asked. */
      function* stopLogs(servers) {
        serveJobs(servers, 1, [job(8101, 1, "failure"), job(8102, 1, "failure")]);

        servers.api.answer(logRoute, refusal(429));

        servers.api.answer(changeRoutes.log(8102), refusal(429));

        const record = yield* inspected(servers);

        expectEqual(logRequests(servers), 1);

        expectEqual(
          [jobExcerpt(record, 8101), jobExcerpt(record, 8102)],
          [unread("unavailable", "rateLimited"), unread("unavailable", "rateLimited")],
        );
      },
    ),
  ),
);

/** Read like GitHub, but let time pass while the jobs of the first attempt are read. */
function delayedJobs({ instance }: ChangeServers, milliseconds: number): ChangeReader {
  const reader = githubChanges(instance);

  /** Delay the last list of jobs, which is read before any log. */
  function jobs(...[source, subject, page]: Parameters<ChangeReader["jobs"]>) {
    const delay = subject.attempt === 1 ? milliseconds : 0;

    return Effect.gen(
      /** Move the clock after the answer, so that no request is open meanwhile. */
      function* delayAnswer() {
        const answer = yield* reader.jobs(source, subject, page);

        yield* TestClock.adjust(delay);

        return answer;
      },
    );
  }

  return {
    ...reader,
    jobs,
  };
}

/** Name the coverage of one list, or nothing for a missing list. */
function coverageOf(
  section:
    /** The record has this list. */
    | {
        /** Receive how much of the list was read. */
        readonly coverage: Coverage;
      }
    /** The record omits the list. */
    | undefined,
) {
  return section?.coverage;
}

/** List the coverage of every list of a record. */
function listCoverage(record: ChangeInspection) {
  const { files, reviews, threads, comments, checks, statuses, runs, jobs } = record;

  return [files, reviews, threads, comments, checks, statuses, runs, jobs].map(coverageOf);
}

it.effect(
  "request no log later than 50 seconds after the start of the collection",
  onServers(
    Effect.fn(
      /** The first inspection has time left and reads the log. */
      function* startNoLateLog(servers) {
        const early = yield* inspectChange(
          servers.host(),
          delayedJobs(servers, 49_000),
          changeRequest(),
        );

        expectEqual([jobExcerpt(early.value)?.coverage, logRequests(servers)], ["complete", 1]);

        const late = yield* inspectChange(
          servers.host(),
          delayedJobs(servers, 50_001),
          changeRequest(),
        );

        expectEqual([jobExcerpt(late.value), logRequests(servers)], [unread("unavailable"), 1]);

        // The three lists of discussions end after 40 seconds, and every other list stays complete.
        expectEqual(listCoverage(late.value), [
          "complete",
          "unavailable",
          "unavailable",
          "unavailable",
          "complete",
          "complete",
          "complete",
          "complete",
        ]);
      },
    ),
  ),
);

/** Require the refusal of a withdrawn grant. */
function expectDenied(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "AccessDenied",
    },
  });
}

it.live(
  "fail the call when access ends during a log",
  onServers(
    Effect.fn(
      /** The grant ends at the log of the second inspection. */
      function* revokeAtLog(servers) {
        const grant = revocableGrant();

        servers.api.runStepAt(logRoute, 2, grant.revoke);

        yield* inspected(servers, grant.request);

        const second = yield* Effect.result(inspection(servers, grant.request));

        expectDenied(second);
      },
    ),
  ),
);
