import { Schema as S } from "effect";
import { ArtifactReference } from "../core/vocabulary.ts";
import { jsonDigest } from "../digest.ts";

/** Use 1-128 ASCII letters, digits, dots, underscores or hyphens. */
const identifier = S.String.check(S.isPattern(/^[A-Za-z0-9._-]{1,128}$/u));

/** Supply a lowercase SHA-256 digest in hexadecimal form. */
const digest = ArtifactReference.fields.digest;

/** Name one part of the effective settings. A decision judges the controls in this order. */
export const Control = S.Literals([
  /** The agent that runs the stage. */
  "agent",
  /** The model that serves the agent. */
  "model",
  /** The tools that the agent can call. */
  "tools",
  /** The child agents that the stage can start. */
  "children",
  /** The commands that the stage can run. */
  "shell",
  /** The plugins that the service activates. */
  "plugins",
  /** The MCP connections that the service opens. */
  "mcp",
  /** The skill bodies that the service can load. */
  "skills",
  /** The instructions that the service adds to the session. */
  "instructions",
  /** The hooks that run beside the stage. */
  "hooks",
  /** The saved native grants that can replace a question. */
  "grants",
  /** The background model calls that keep a session warm. */
  "warming",
  /** The way in which the service shortens a long session. */
  "compaction",
]);

/** Refer to one part of the effective settings. */
export type Control = typeof Control.Type;

/** Restrict one stage. Every control that is not listed as optional is mandatory. */
export const Restriction = S.Struct({
  /** Name the restricted stage. Findings repeat this name. */
  stage: identifier,

  /** List each control whose failure is a gap instead of a blocker, at most once. */
  optional: S.Array(Control).check(S.isUnique()),
});

/** Name a stage and the controls that it can run without. */
export type Restriction = typeof Restriction.Type;

/** Report what one source says about one control. */
export const ControlEvidence = S.Struct({
  /** Name the observed control. */
  control: Control,

  /** State whether the source allows the control for this stage. */
  verdict: S.Literals([
    /** The source satisfies the restriction. */
    "allow",
    /** The source conflicts with the restriction. */
    "deny",
    /** The source cannot prove either. */
    "unknown",
  ]),

  /** Name the kind of place that the evidence comes from, never its path. */
  source: S.Literals([
    /** The running service. */
    "service",
    /** The settings approved for the stage. */
    "settings",
    /** The settings of the machine, which belong to its administrator. */
    "system",
    /** The settings that an account or an organization publishes for the service. */
    "account",
    /** The personal settings, which the service may also read. */
    "personal",
    /** A directory above the worktree, which the service may also read. */
    "ancestor",
    /** The worktree itself, which the service may also read. */
    "worktree",
    /** The effective agent. */
    "agent",
    /** The live session. */
    "session",
    /** The open connections. */
    "connections",
    /** The saved native grants. */
    "grants",
    /** The context that the session loads. */
    "context",
  ]),

  /** Explain the verdict with a stable code. */
  rule: S.Literals([
    /** The observed value equals the approved one. */
    "Matched",
    /** A conflicting setting exists, but the service does not load it. */
    "Isolated",
    /** The observed value differs from the approved one. */
    "Differs",
    /** Nothing approves the observed value. */
    "Unapproved",
    /** The source cannot prove the value. */
    "Unprovable",
    /** No observation exists. */
    "Missing",
  ]),

  /** Identify the observed content. An absent key means that no content was digested. */
  digest: S.optionalKey(digest),

  /** An optional control does not excuse this item. */
  mandatory: S.optionalKey(S.Literal(true)),
});

/** Describe one observation of one control. */
export type ControlEvidence = typeof ControlEvidence.Type;

/** Choose the moment of the decision, which fixes the controls that it judges. */
export type Gate =
  /** Judge only the controls that can act while the service starts. */
  | "activation"
  /** Judge every control before work is submitted. */
  | "submission"
  /** Judge every control before saved work continues. */
  | "resume"
  /** Judge every control before another attempt. */
  | "attempt";

/** Explain one observation without its digest or any private path or text. */
type Finding = {
  /** Name the restricted stage. */
  readonly stage: string;

  /** Name the control that the finding is about. */
  readonly control: Control;

  /** Repeat the verdict of the source. */
  readonly verdict: ControlEvidence["verdict"];

  /** Name the kind of place that the evidence comes from. */
  readonly source: ControlEvidence["source"];

  /** Repeat the code that explains the verdict. */
  readonly rule: ControlEvidence["rule"];
};

/** Admit the stage at the judged gate and list what the caller must still disclose. */
type Admission = {
  /** Nothing mandatory failed at this gate. */
  readonly admitted: true;

  /** Identify the restriction that was judged. */
  readonly digest: string;

  /** List the failed observations that an optional control excuses. */
  readonly gaps: readonly Finding[];

  /** List the conflicting settings that the service does not load. */
  readonly isolated: readonly Finding[];
};

/** Refuse the stage at the judged gate. */
type Refusal = {
  /** At least one mandatory control or mandatory item failed. */
  readonly admitted: false;

  /** List every failed observation that no optional control excuses. */
  readonly blockers: readonly Finding[];
};

/** Tell whether a stage passes one gate. */
export type Decision =
  /** The stage passes the gate. */
  | Admission
  /** The stage must stop before the gate. */
  | Refusal;

/**
 * List the only controls that can cause an effect before any work is submitted. The `activation`
 * gate judges them in this order.
 */
export const startupControls = [
  "plugins",
  "mcp",
  "hooks",
  "warming",
] as const satisfies readonly Control[];

/** Select the controls of a gate in the order in which they are judged. */
function judgedControls(gate: Gate): readonly Control[] {
  return gate === "activation" ? startupControls : Control.literals;
}

/** Treat silence about a control as an unknown verdict of the service. */
function missingEvidence(control: Control): ControlEvidence {
  return {
    control,
    verdict: "unknown",
    source: "service",
    rule: "Missing",
  };
}

/** Select the evidence of one control in its given order. */
function suppliedEvidence(control: Control, evidence: readonly ControlEvidence[]) {
  /** The item describes the requested control. */
  function describesControl(item: ControlEvidence) {
    return item.control === control;
  }

  return evidence.filter(describesControl);
}

/** Return the evidence of one control, which is never empty. */
function evidenceFor(control: Control, evidence: readonly ControlEvidence[]) {
  const supplied = suppliedEvidence(control, evidence);

  return supplied.length > 0 ? supplied : [missingEvidence(control)];
}

/**
 * Copy only the public fields, so that a finding never carries a digest or the mandatory mark.
 * @param stage Name of the restricted stage.
 * @param item Evidence to explain.
 * @returns A frozen finding under the name of the stage.
 */
export function findingFor(stage: string, item: ControlEvidence): Finding {
  const { control, verdict, source, rule } = item;

  return Object.freeze({
    stage,
    control,
    verdict,
    source,
    rule,
  });
}

/** Refuse the stage and name only what blocks it. */
function refuse(blockers: Finding[]): Refusal {
  return Object.freeze({
    admitted: false as const,
    blockers: Object.freeze(blockers),
  });
}

/** Admit the stage under the digest of its restriction. */
function admit(restriction: Restriction, gaps: Finding[], isolated: Finding[]): Admission {
  return Object.freeze({
    admitted: true as const,
    digest: restrictionDigest(restriction),
    gaps: Object.freeze(gaps),
    isolated: Object.freeze(isolated),
  });
}

/**
 * Decide whether a stage may pass a gate with the observed settings.
 * A mandatory control needs evidence, and an allow never removes a conflict beside it.
 * A failed item that is marked as mandatory blocks even if its control is optional.
 */
export function decideRestriction(
  restriction: Restriction,
  evidence: readonly ControlEvidence[],
  gate: Gate,
): Decision {
  const { stage, optional } = restriction;

  const blockers: Finding[] = [];

  const gaps: Finding[] = [];

  const isolated: Finding[] = [];

  for (const control of judgedControls(gate)) {
    const isOptional = optional.includes(control);

    for (const item of evidenceFor(control, evidence)) {
      if (item.verdict !== "allow") {
        const isExcused = isOptional && !item.mandatory;

        const failures = isExcused ? gaps : blockers;

        failures.push(findingFor(stage, item));
      } else if (item.rule === "Isolated") {
        isolated.push(findingFor(stage, item));
      }
    }
  }

  if (blockers.length > 0) {
    return refuse(blockers);
  }

  return admit(restriction, gaps, isolated);
}

/** Name the side whose restriction alone lists an optional control. */
type Side =
  /** Only the restriction of the stage lists the control. */
  | "stage"
  /** Only the restriction of the adapter lists the control. */
  | "adapter";

/** Name one difference between the restriction of a stage and the one of its adapter. */
export type RestrictionDifference =
  /** The adapter was built without a restriction. */
  | {
      /** Nothing else can be compared. */
      readonly field: "absent";
    }
  /** The adapter was built for another stage. */
  | {
      /** The difference repeats neither of the two names. */
      readonly field: "stage";
    }
  /** The two sides excuse different controls. */
  | {
      /** One entry covers one control. */
      readonly field: "optional";

      /** Name the control that only one side lists as optional. */
      readonly control: Control;

      /** Name the side that lists it. */
      readonly only: Side;
    };

/** List the optional controls of one side that the other side does not have. */
function optionalOnlyFor(
  only: Side,
  own: readonly Control[],
  other: readonly Control[],
): RestrictionDifference[] {
  /** The other side does not list this control. */
  function isUnshared(control: Control) {
    return !other.includes(control);
  }

  /** Name the control together with the side that lists it. */
  function describeDifference(control: Control): RestrictionDifference {
    return {
      field: "optional",
      control,
      only,
    };
  }

  return own.filter(isUnshared).map(describeDifference);
}

/** Report another stage without repeating its name. */
function stageDifference(required: Restriction, offered: Restriction): RestrictionDifference[] {
  if (required.stage === offered.stage) {
    return [];
  }

  return [
    {
      field: "stage",
    },
  ];
}

/**
 * Compare the restriction of a stage with the one that an adapter was built for.
 * @param required Restriction of the stage.
 * @param offered Restriction of the adapter. It is absent when the adapter reports none.
 * @returns Every difference. The list is empty for equal restrictions, whatever the order of their
 * optional controls.
 */
export function restrictionDifferences(
  required: Restriction,
  offered?: Restriction,
): readonly RestrictionDifference[] {
  if (!offered) {
    return [
      {
        field: "absent",
      },
    ];
  }

  return [
    ...stageDifference(required, offered),
    ...optionalOnlyFor("stage", required.optional, offered.optional),
    ...optionalOnlyFor("adapter", offered.optional, required.optional),
  ];
}

/** Sort a copy of the names in code unit order, which does not depend on the control list. */
function sortedNames(controls: readonly Control[]) {
  return [...controls].sort();
}

/**
 * Identify a restriction independently of the order of its optional controls.
 * @param restriction Stage and optional controls to identify.
 * @returns Lowercase SHA-256 hex of the stage and the sorted optional controls.
 */
export function restrictionDigest({ stage, optional }: Restriction): string {
  return jsonDigest({
    stage,
    optional: sortedNames(optional),
  });
}
