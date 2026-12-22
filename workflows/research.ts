import { Schema as S } from "effect";
import { Output } from "../core/harness.ts";
import { fingerprint } from "./artifacts.ts";
import {
  available,
  blocked,
  checkOutput,
  evidence,
  request,
  Study,
  text,
  verified,
} from "./study.ts";

/** Each declared source is mandatory. A locator identifies a passage within its pinned content. */
export const ResearchProtocol = S.Struct({
  /** Supply schema and protocol versions, project and run IDs, revision, and question. */
  ...Study.fields,

  /** List one or more distinct sources that the findings must cite. */
  sources: S.NonEmptyArray(evidence).check(S.isUnique()),
});

/** Pair a source reference with a locator for the cited passage. */
const citation = S.Struct({
  /** Identify the cited source by owner and content digest. */
  source: evidence,
  /** Locate the cited passage within the source's pinned content. */
  locator: text,
});

/** Supply a claim with at least one supporting citation. */
const finding = S.Struct({
  /** State the finding's claim in trimmed, nonblank text. */
  claim: text,
  /** Provide at least one citation for this specific claim. */
  citations: S.NonEmptyArray(citation),
});

/** The evaluator checks the meaning of citations and testability of proposed hypotheses. */
export const ResearchFindings = S.Struct({
  /** Use schema version 1 for the research findings. */
  schemaVersion: S.Literal(1),

  /** Describe at least one approach to the research question. */
  approaches: S.NonEmptyArray(text),

  /** Provide at least one finding with supporting citations. */
  findings: S.NonEmptyArray(finding),

  /** List any uncertainties or supply an empty list. */
  uncertainties: S.Array(text),

  /** Propose at least one hypothesis for evaluation. */
  hypotheses: S.NonEmptyArray(text),
});

/** Replay research with fresh read authorizations and the original checked handoff, if any. */
export const ResearchSnapshot = S.Struct({
  /** Supply the research protocol defining the question, scope, and required sources. */
  protocol: ResearchProtocol,

  /** List the sources the caller currently has permission to read. */
  verified,

  /** Supply null before completion or pair the checked output with its findings. */
  result: S.NullOr(
    S.Struct({
      /** Supply the harness receipt linking the research request to its findings. */
      output: Output,
      /** Supply the findings whose fingerprint must match the output reference. */
      artifact: ResearchFindings,
    }),
  ),
});

/** Reject malformed research snapshots before validating citations. */
const decode = S.decodeUnknownSync(ResearchSnapshot, {
  onExcessProperty: "error",
});

/** Throw if findings cite undeclared sources or omit any declared source. */
function checkCitations(
  plan: typeof ResearchProtocol.Type,
  artifact: typeof ResearchFindings.Type,
) {
  /** Return the source references from one finding's citations. */
  function findingSources({ citations }: NonNullable<typeof artifact.findings>[number]) {
    /** Extract the source reference without the passage locator. */
    function citationSource({ source }: NonNullable<typeof citations>[number]) {
      return source;
    }

    return citations.map(citationSource);
  }

  /** Collect source references across all findings, retaining duplicates in citation order. */
  function collectCitedSources() {
    return artifact.findings.flatMap(findingSources);
  }

  const cited = collectCitedSources();

  /** Return whether the cited source matches a declared reference exactly. */
  function isDeclaredSource(ref: NonNullable<typeof cited>[number]) {
    return available(plan.sources, ref);
  }

  /** Reject any citation outside the declared sources. */
  function citesOnlyDeclaredSources() {
    return cited.every(isDeclaredSource);
  }

  if (!citesOnlyDeclaredSources()) {
    throw Error("Undeclared citation");
  }

  /** Return whether any citation matches this declared source exactly. */
  function hasSourceCitation(ref: NonNullable<typeof plan.sources>[number]) {
    return available(cited, ref);
  }

  /** Require a citation for each planned source. */
  function citesEverySource() {
    return plan.sources.every(hasSourceCitation);
  }

  if (!citesEverySource()) {
    throw Error("Missing citation");
  }
}

/** Give the worker its research protocol alongside the verified stage request. */
function pendingResearch(
  target: ReturnType<typeof request>,
  protocol: typeof ResearchProtocol.Type,
) {
  return {
    ...target,
    protocol,
  };
}

/** Fingerprint the exact protocol and findings accepted by the citation checks. */
function acceptedResearch(
  protocol: typeof ResearchProtocol.Type,
  result: NonNullable<(typeof ResearchSnapshot.Type)["result"]>,
) {
  const artifact = {
    _tag: "research",
    schemaVersion: 1,
    protocol,
    result,
  } as const;

  return {
    status: "accepted",
    artifact,
    reference: fingerprint(artifact),
  } as const;
}

/** Report whether research is waiting for work, blocked on access, or accepted. */
type ResearchRoute =
  /** A missing grant withholds all protocol and result data. */
  | typeof blocked
  /** A pending request cannot provide accepted evidence. */
  | (ReturnType<typeof pendingResearch> & {
      /** No findings have been accepted. */
      readonly artifact?: never;
      /** There is no accepted artifact to fingerprint. */
      readonly reference?: never;
    })
  /** Verified findings carry their complete artifact and fingerprint. */
  | ReturnType<typeof acceptedResearch>;

/** Request or accept standalone research. Lost access blocks replay; malformed handoffs throw. */
export function researchRoute(input: unknown): ResearchRoute {
  const { protocol, result, verified } = decode(input);

  /** Return whether current read permissions cover this source's owner and digest. */
  function hasSourceAccess(ref: NonNullable<typeof protocol.sources>[number]) {
    return available(verified, ref);
  }

  /** Check access for every source in the protocol. */
  function allowsAllSources() {
    return protocol.sources.every(hasSourceAccess);
  }

  if (!allowsAllSources()) {
    return blocked;
  }

  const target = request(protocol, "research", null);

  if (!result) {
    return pendingResearch(target, protocol);
  }

  checkOutput(target, result.output, result.artifact);

  checkCitations(protocol, result.artifact);

  return acceptedResearch(protocol, result);
}
