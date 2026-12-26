import { Result, Schema as S } from "effect";
import { ArtifactReference } from "./vocabulary.ts";

/** Use the identifier schemas that name every other stored artifact. */
const { ownerId, digest } = ArtifactReference.fields;

/** Bound the actions of one check. */
const stepLimit = 20;

/** Bound the assertions of one check, so that their verdicts fit the output of a tool. */
const assertionLimit = 20;

/** Bound every text of a check in UTF-16 units. */
const textLimit = 2048;

/** Bound every free text of a result in UTF-16 units, so that the result fits 4,096 of them. */
const labelLimit = 128;

/** Allow a capture of 5 MiB. */
const captureSizeLimit = 5_242_880;

/** Supply a text that is compared or typed as it is. It can be empty. */
const content = S.String.check(S.isMaxLength(textLimit));

/** Supply a role or a name with at least one character that is not white space. */
const locatorText = content.check(S.isPattern(/\S/u));

/** Name one element of a page. Both texts match by equality, and exactly one element may match. */
export const Locator = S.Struct({
  /** Supply the accessible role, such as `button`. */
  role: locatorText,

  /** Supply the whole accessible name. It is never a pattern. */
  name: locatorText,
});

/** Receive the name of one element. */
export type Locator = typeof Locator.Type;

/** One action on the page. */
export const Step = S.Union([
  /** Click an element. */
  S.Struct({
    /** Mark a click. */
    action: S.Literal("click"),

    /** Name the element to click. */
    target: Locator,
  }),

  /** Enter a text into a form field. */
  S.Struct({
    /** Mark an input. */
    action: S.Literal("fill"),

    /** Name the field to fill. */
    target: Locator,

    /** Supply the new content of the field. An empty text clears it. */
    value: content,
  }),
]);

/** Receive one action on the page. */
export type Step = typeof Step.Type;

/** Identify an assertion within its check, and its verdict within the result. */
const assertionId = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/u));

/** One expectation about the page after the last step. */
export const Assertion = S.Union([
  /** Expect that the element is there. */
  S.Struct({
    /** Identify the assertion. No other assertion of the check has this ID. */
    id: assertionId,

    /** Mark an expectation that says nothing about the content. */
    kind: S.Literal("visible"),

    /** Name the expected element. */
    target: Locator,
  }),

  /** Expect that the element has exactly this content. */
  S.Struct({
    /** Identify the assertion. No other assertion of the check has this ID. */
    id: assertionId,

    /** Choose the content to compare. */
    kind: S.Literals([
      /** Compare the rendered text. */
      "text",
      /** Compare the value of a form field. */
      "value",
    ]),

    /** Name the element whose content is compared. */
    target: Locator,

    /** Supply the whole expected content. An empty text does not match a missing content. */
    equals: content,
  }),
]);

/** Receive one expectation about the page. */
export type Assertion = typeof Assertion.Type;

/** Anything that is told apart by its ID. */
type Identified = {
  /** Supply the ID that no other item of the list may have. */
  readonly id: string;
};

/** Read the ID of an item. */
function itemId({ id }: Identified) {
  return id;
}

/** Refuse a second item under one ID, because a verdict names its assertion by the ID alone. */
function hasDistinctIds(items: readonly Identified[]) {
  return new Set(items.map(itemId)).size === items.length;
}

/** Find what a browser rewrites: it reads `\` as `/` and drops a tab or a line break. */
const rewrittenCharacter = /[\\\p{Cc}]/u;

/** Find white space at the end. A browser drops it, and then reads `/a/.. ` as `/`. */
const trailingSpace = /\s$/u;

/** Find the query and the fragment. Dots and slashes in them do not change the place. */
const querySuffix = /[?#].*$/su;

/** Decode the percent escapes of a path, or fail for escapes that are not UTF-8. */
function decodePath(path: string) {
  /** Throw on a broken escape, because a server could read it in a way of its own. */
  function decode() {
    return decodeURIComponent(path);
  }

  return Result.try(decode);
}

/** The decoded path starts at the root of the origin and never climbs. */
function isRootedPath(path: string) {
  // A second slash would turn the first segment into a host.
  const hasOneLeadingSlash = path.startsWith("/") && !path.startsWith("//");

  const hasParentSegment = path.split("/").includes("..");

  return hasOneLeadingSlash && !hasParentSegment && !rewrittenCharacter.test(path);
}

/** The text is a path of the approved origin, with an optional query and fragment. */
function staysOnOrigin(text: string) {
  // The query is not decoded below, so the whole text is searched here.
  const isRewritten = rewrittenCharacter.test(text) || trailingSpace.test(text);

  if (isRewritten) {
    return false;
  }

  // The suffix goes first. Decoded first, an escaped `?` would hide the segments behind it.
  const path = decodePath(text.replace(querySuffix, ""));

  return Result.isSuccess(path) && isRootedPath(path.success);
}

/** What to do on one page and what to expect there. This is the input contract of a tool. */
export const BrowserCheck = S.Struct({
  /** Supply the path to open on the approved origin. It cannot name a scheme or a host. */
  path: S.String.check(S.isMaxLength(textLimit), S.makeFilter(staysOnOrigin)),

  /** Name the element that proves that the expected page is open. */
  marker: Locator,

  /** List at most 20 actions in their order. An empty list only looks at the page. */
  steps: S.Array(Step).check(S.isMaxLength(stepLimit)),

  /** List 1 to 20 expectations with distinct IDs. Their order is the order of the verdicts. */
  assertions: S.NonEmptyArray(Assertion).check(
    S.isMaxLength(assertionLimit),
    S.makeFilter(hasDistinctIds),
  ),

  /** Ask for a picture of the page. Without the picture such a check cannot pass. */
  capture: S.Boolean,
});

/** Receive what to do on one page and what to expect there. */
export type BrowserCheck = typeof BrowserCheck.Type;

/** One element as an adapter read it. All of its texts are untrusted and are only compared. */
export const Element = S.Struct({
  /** Supply the accessible role. */
  role: S.String,

  /** Supply the accessible name. It is empty for an element without a name. */
  name: S.String,

  /** Supply the handle that the adapter gave the element in this one reading. */
  ref: S.String,

  /** Supply the rendered text. An absent key means that the element has none. */
  text: S.optionalKey(S.String),

  /** Supply the value of a form field. An absent key means that the element has none. */
  value: S.optionalKey(S.String),
});

/** Receive one element as an adapter read it. */
export type Element = typeof Element.Type;

/** The outcome of one assertion or of a whole check. */
const checkStatus = S.Literals([
  /** Everything that was asked holds. */
  "passed",
  /** The page contradicts an expectation. */
  "failed",
  /** The page or the host does not allow a decision. */
  "inconclusive",
]);

/** Receive the outcome of one assertion or of a whole check. */
type Status = typeof checkStatus.Type;

/** The outcome of one assertion. It carries no text of the page. */
const verdict = S.Struct({
  /** Repeat the ID of the assertion. */
  id: assertionId,

  /** Supply the outcome. */
  status: checkStatus,
});

/** Receive the outcome of one assertion. */
type Verdict = typeof verdict.Type;

/** Explain what kept a check from its regular end. */
const resultReason = S.Literals([
  /** The host offers no browser. */
  "unavailable",
  /** The host cannot guarantee an isolated profile. */
  "isolation",
  /** The page or its host is gone. */
  "lost",
  /** The host, the profile or the page is not the saved one. */
  "stale",
  /** The page left its address. */
  "moved",
  /** The page did not have the focus that the capture needs. */
  "unfocused",
  /** The host refused an operation. */
  "refused",
  /** The answer to an action was lost, so nobody knows whether it took effect. */
  "uncertain",
  /** The marker is missing or appears more than once. */
  "marker",
  /** A foreign cookie proved that the profile is shared. */
  "profile",
  /** The candidate changed during the check. */
  "candidate",
  /** The gate refused a part of the page, so the page is incomplete. */
  "gate",
]);

/**
 * Supply a short text for a result. JSON writes a control character and a lone surrogate as six
 * characters, which would break the limit of the output.
 */
const label = S.String.check(
  S.isMaxLength(labelLimit),
  S.isPattern(/\S/u),
  S.isPattern(/^[^\p{Cc}\p{Cs}]*$/u),
);

/** Identify what was checked. */
const candidate = S.Struct({
  /** Identify the project. */
  project: label,

  /** Identify the revision of the project. */
  revision: label,

  /** Identify the inputs of the check by their lowercase SHA-256 digest. */
  inputs: digest,
});

/** Receive the identity of what was checked. */
type Candidate = typeof candidate.Type;

/** Name a stored artifact with an owner of bounded length. */
const artifact = {
  /** Identify the actor who owns the artifact, in at most 128 characters. */
  ownerId: ownerId.check(S.isMaxLength(labelLimit)),

  /** Identify the bytes by their lowercase SHA-256 digest. */
  digest,
};

/** Bound every field of a result. Whether the fields agree is a question for `BrowserResult`. */
const boundedResult = S.Struct({
  /** Supply the outcome of the whole check. */
  status: checkStatus,

  /** Explain what left the check open. Only an inconclusive result can have a reason. */
  reason: S.optionalKey(resultReason),

  /** List the verdicts in the order of the check. The list is empty if nothing was judged. */
  assertions: S.Array(verdict).check(S.isMaxLength(assertionLimit), S.makeFilter(hasDistinctIds)),

  /** Identify what was checked. */
  candidate,

  /** Identify what ran the browser. */
  host: S.Struct({
    /** Name the adapter. */
    adapter: label,

    /** Name the exact build of the host. */
    build: label,
  }),

  /** Report on the gate between the page and everything else. */
  gate: S.Struct({
    /** Count the requests and answers that the gate refused. */
    refused: S.Int.check(S.isGreaterThanOrEqualTo(0)),
  }),

  /** Name the stored picture of the page, or null when there is none. */
  capture: S.NullOr(
    S.Struct({
      /** Name the stored bytes. */
      ...artifact,

      /** Count the bytes of the picture, at most 5 MiB. */
      size: S.Int.check(
        S.isBetween({
          minimum: 1,
          maximum: captureSizeLimit,
        }),
      ),
    }),
  ),

  /** Name the stored report, or null when there is none. */
  report: S.NullOr(S.Struct(artifact)),

  /** Say what became of the page that the check opened. It changes no verdict. */
  cleanup: S.Literals([
    /** The page is closed. */
    "closed",
    /** The page may still be open. */
    "left",
  ]),
});

/** Read the status of a verdict. */
function verdictStatus({ status }: Verdict) {
  return status;
}

/** One failed assertion decides, even beside an inconclusive one. */
function judgeVerdicts(verdicts: readonly Verdict[]): Status {
  const statuses = verdicts.map(verdictStatus);

  if (statuses.includes("failed")) {
    return "failed";
  }

  return statuses.includes("inconclusive") ? "inconclusive" : "passed";
}

/** The status follows from the verdicts. Without a verdict nothing can pass or fail. */
function agreesWithVerdicts({ status, assertions }: typeof boundedResult.Type) {
  // A marker, a capture or a host can leave the check open, whatever the verdicts say.
  if (status === "inconclusive") {
    return true;
  }

  return assertions.length > 0 && status === judgeVerdicts(assertions);
}

/** A decided check ran to its end, so a reason beside `passed` or `failed` contradicts it. */
function explainsOnlyOpenResult({ status, reason }: typeof boundedResult.Type) {
  return status === "inconclusive" || reason === undefined;
}

/**
 * The output of a browser check. Its bounds keep the JSON within 4,096 characters. A status that
 * contradicts the verdicts or the reason is refused.
 */
export const BrowserResult = boundedResult.check(
  S.makeFilter(agreesWithVerdicts),
  S.makeFilter(explainsOnlyOpenResult),
);

/** Receive the output of a browser check. */
export type BrowserResult = typeof BrowserResult.Type;

/** What a locator found on a page. */
type Finding =
  /** Exactly one element matches. */
  | {
      /** Mark the only finding that can be acted on. */
      readonly _tag: "one";

      /** Supply the element that matches. */
      readonly element: Element;
    }
  /** No element matches. */
  | {
      /** Mark a missing element. */
      readonly _tag: "none";
    }
  /** Several elements match, and nothing tells which one is meant. */
  | {
      /** Mark an ambiguous locator. */
      readonly _tag: "many";
    };

/** Report the only match. */
function foundOne(element: Element): Finding {
  return {
    _tag: "one",
    element,
  };
}

/** Report that nothing matches. */
function foundNone(): Finding {
  return {
    _tag: "none",
  };
}

/** Report several matches without choosing one of them. */
function foundMany(): Finding {
  return {
    _tag: "many",
  };
}

/**
 * Find the element that a locator names. Role and name are compared as they are, without a
 * pattern, trimming or another case.
 * @param elements The elements of one reading of the page.
 * @param locator The role and the name to look for.
 * @returns The element if it is the only match, else whether none or several match.
 */
export function findElement(elements: readonly Element[], locator: Locator): Finding {
  /** The element has exactly this role and this name. */
  function isNamed({ role, name }: Element) {
    return role === locator.role && name === locator.name;
  }

  const [element, another] = elements.filter(isNamed);

  if (!element) {
    return foundNone();
  }

  return another ? foundMany() : foundOne(element);
}

/** The element is what the assertion expects. */
function meetsAssertion(element: Element, assertion: Assertion) {
  if (assertion.kind === "visible") {
    return true;
  }

  // An absent content is undefined here, so it never equals an expected empty text.
  return element[assertion.kind] === assertion.equals;
}

/** Judge one assertion by what its locator found. */
function judgeFinding(finding: Finding, assertion: Assertion): Status {
  switch (finding._tag) {
    case "none":
      return "failed";
    case "many":
      return "inconclusive";
    case "one":
      return meetsAssertion(finding.element, assertion) ? "passed" : "failed";
  }
}

/**
 * Judge every assertion on one reading of the page. No text of the page gets into a verdict.
 * @param elements The elements that were read after the last step.
 * @param assertions The assertions of the check.
 * @returns One verdict for each assertion, in the order of the check.
 */
export function judgeAssertions(
  elements: readonly Element[],
  assertions: readonly Assertion[],
): readonly Verdict[] {
  /** Judge one assertion under its own ID. */
  function judgeAssertion(assertion: Assertion): Verdict {
    const finding = findElement(elements, assertion.target);

    return {
      id: assertion.id,
      status: judgeFinding(finding, assertion),
    };
  }

  return assertions.map(judgeAssertion);
}

/** Everything that decides the status of a whole check. */
type CheckFacts = {
  /** Supply what the locator of the marker found. */
  readonly marker: Finding;

  /** Supply the verdict of every assertion. */
  readonly verdicts: readonly Verdict[];

  /** Say what became of the capture. */
  readonly captured:
    /** The check did not ask for a capture. */
    | "unasked"
    /** The capture that was asked for is there. */
    | "present"
    /** The capture that was asked for is not there. */
    | "missing";
};

/**
 * Decide the status of a whole check. The marker comes first, then the verdicts, then the capture.
 * @param facts The finding of the marker, the verdicts and the state of the capture.
 * @returns `passed` only if nothing failed, nothing is open and nothing that was asked is missing.
 */
export function judgeCheck({ marker, verdicts, captured }: CheckFacts): Status {
  // Without its one marker the page is not the expected one, and its verdicts mean nothing.
  if (marker._tag !== "one") {
    return "inconclusive";
  }

  const status = judgeVerdicts(verdicts);

  // A missing capture only takes a pass away. It must not hide a failed assertion.
  const lacksCapture = status === "passed" && captured === "missing";

  return lacksCapture ? "inconclusive" : status;
}

/** Read the text of a result again, and refuse every field that it does not declare. */
const decodeResult = S.decodeUnknownResult(S.fromJsonString(BrowserResult), {
  onExcessProperty: "error",
});

/** Compare every field of two candidates, also one that is added later. */
const isSameCandidate = S.toEquivalence(candidate);

/** The check passed, and it passed for this candidate. */
function isPassedFor(expected: Candidate, result: BrowserResult) {
  return result.status === "passed" && isSameCandidate(result.candidate, expected);
}

/** What a host learns from a result. There is no retry, because it would repeat the actions. */
type Judgment =
  /** The check passed for the expected candidate. */
  | "passed"
  /** Anything else, also a text that is not a result. */
  | "failed";

/**
 * Judge the text of an observation without trusting it.
 * @param observation The JSON text that the tool returned.
 * @param expected The candidate that the host wanted to have checked.
 * @returns `passed` only for a consistent passed result of exactly this candidate.
 */
export function judgeResult(observation: string, expected: Candidate): Judgment {
  const result = decodeResult(observation);

  if (Result.isFailure(result)) {
    return "failed";
  }

  return isPassedFor(expected, result.success) ? "passed" : "failed";
}
