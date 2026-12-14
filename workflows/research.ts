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
  ...Study.fields,
  sources: S.NonEmptyArray(evidence).check(S.isUnique()),
});

const citation = S.Struct({ source: evidence, locator: text });
const finding = S.Struct({ claim: text, citations: S.NonEmptyArray(citation) });

/** The evaluator checks the meaning of citations and testability of proposed hypotheses. */
export const ResearchFindings = S.Struct({
  schemaVersion: S.Literal(1),
  approaches: S.NonEmptyArray(text),
  findings: S.NonEmptyArray(finding),
  uncertainties: S.Array(text),
  hypotheses: S.NonEmptyArray(text),
});

/** Replay research with fresh read authorizations and the original checked handoff, if any. */
export const ResearchSnapshot = S.Struct({
  protocol: ResearchProtocol,
  verified,
  result: S.NullOr(S.Struct({ output: Output, artifact: ResearchFindings })),
});

const decode = S.decodeUnknownSync(ResearchSnapshot, { onExcessProperty: "error" });

function checkCitations(
  plan: typeof ResearchProtocol.Type,
  artifact: typeof ResearchFindings.Type,
) {
  const cited = artifact.findings.flatMap(({ citations }) => citations.map(({ source }) => source));

  if (!cited.every((ref) => available(plan.sources, ref))) throw Error("Undeclared citation");
  if (!plan.sources.every((ref) => available(cited, ref))) throw Error("Missing citation");
}

/** Request or accept standalone research. Lost access blocks replay; malformed handoffs throw. */
export function researchRoute(input: unknown) {
  const { protocol, result, verified } = decode(input);
  if (!protocol.sources.every((ref) => available(verified, ref))) return blocked;

  const target = request(protocol, "research", null);
  if (!result) return { ...target, protocol };

  checkOutput(target, result.output, result.artifact);
  checkCitations(protocol, result.artifact);

  const artifact = { _tag: "research", schemaVersion: 1, protocol, result } as const;

  return { status: "accepted", artifact, reference: fingerprint(artifact) } as const;
}
