import { Schema as S } from "effect";
import { RepositoryAlias } from "./repository.ts";

/** Supply a string containing at least one character. */
const text = S.NonEmptyString;

/** Supply an integer greater than or equal to zero. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply an integer greater than zero. */
const positive = S.Int.check(S.isGreaterThan(0));

/** Supply a possibly empty list of nonempty strings. */
const names = S.Array(text);

/** Map nonempty names to nonempty text values. */
const named = S.Record(text, text);

/** Choose either true or false for the setting. */
const flag = S.Boolean;

/** Replace an entire list or extend it with additional entries. */
const list = S.Union([
  /** Supply a new list in place of all existing entries. */
  S.Struct({
    /** List nonempty replacement strings or supply an empty list. */
    replace: names,
  }),
  /** Add entries to the list without replacing existing entries. */
  S.Struct({
    /** Supply a list of nonempty strings to add. */
    extend: names,
  }),
]).annotate({
  identifier: "ListEdit",
});

/** Callers may omit any setting marked optional. */
const optional = S.optionalKey;

/** A single vocabulary for shared defaults, private overrides and profile preferences. */
export const groups = {
  /** Optionally set language, autonomy, priority and tags for this layer. */
  general: optional(
    S.Struct({
      /** Optionally enable or disable the configuration. */
      enabled: optional(flag),

      /** Optionally specify the general language preference using nonempty text. */
      language: optional(text),

      /** Optionally describe the general autonomy preference in nonempty text. */
      autonomy: optional(text),

      /** Optionally set priority to a nonnegative integer. */
      priority: optional(count),

      /** Optionally replace the tag list or add more tags. */
      tags: optional(list),
    }),
  ),
  /** Optionally describe the goals, constraints and evidence required for completion. */
  objectives: optional(
    S.Struct({
      /** Optionally replace existing goals or add more goals. */
      goals: optional(list),

      /** Optionally replace or extend the list of objectives outside scope. */
      nonGoals: optional(list),

      /** Optionally list constraints using nonempty text for each. */
      constraints: optional(names),

      /** Optionally describe each acceptance criterion with nonempty text. */
      acceptanceCriteria: optional(names),

      /** Optionally list required artifacts by nonempty name. */
      requiredArtifacts: optional(names),
    }),
  ),
  /** Optionally choose agent roles, multiplicities and delegation rules. */
  agents: optional(
    S.Struct({
      /** Optionally map nonempty agent role names to nonempty text values. */
      roles: optional(named),

      /** Optionally map nonempty names to nonnegative integer agent counts. */
      counts: optional(S.Record(text, count)),

      /** Optionally describe agent delegation in nonempty text. */
      delegation: optional(text),

      /** Optionally specify agent independence using nonempty text. */
      independence: optional(text),

      /** Optionally choose whether agents can reuse sessions. */
      sessionReuse: optional(flag),
    }),
  ),
  /** Optionally route work to model providers with the required capabilities. */
  models: optional(
    S.Struct({
      /** Optionally map nonempty model aliases to nonempty model names. */
      aliases: optional(named),

      /** Optionally name the model provider using nonempty text. */
      provider: optional(text),

      /** Optionally identify the model variant using nonempty text. */
      variant: optional(text),

      /** Optionally map nonempty names to nonempty model routing values. */
      routing: optional(named),

      /** Optionally replace or extend the list of fallback models. */
      fallback: optional(list),

      /** Optionally list required model capabilities by nonempty name. */
      requiredCapabilities: optional(names),
    }),
  ),
  /** Optionally select the execution adapter, connection and isolation requirements. */
  runtime: optional(
    S.Struct({
      /** Optionally identify the runtime adapter with nonempty text. */
      adapter: optional(text),

      /** Optionally specify the runtime connection using nonempty text. */
      connection: optional(text),

      /** Optionally describe runtime isolation using nonempty text. */
      isolation: optional(text),

      /** Optionally list required runtime capabilities by nonempty name. */
      requiredCapabilities: optional(names),

      /** Optionally list runtime capabilities whose absence is recorded instead of refused. */
      optionalCapabilities: optional(names),
    }),
  ),
  /** Optionally supply instruction sources, examples and template inputs. */
  instructions: optional(
    S.Struct({
      /** Optionally replace or extend the list of instruction sources. */
      sources: optional(list),

      /** Optionally map nonempty template names to nonempty instruction text. */
      templates: optional(named),

      /** Optionally map nonempty instruction variable names to nonempty text values. */
      variables: optional(named),

      /** Optionally replace existing instruction examples or add more. */
      examples: optional(list),
    }),
  ),
  /** Optionally control which skills load automatically or on request. */
  skills: optional(
    S.Struct({
      /** Optionally list required skills by nonempty name. */
      required: optional(names),

      /** Optionally replace or extend the list of skills to use automatically. */
      automatic: optional(list),

      /** Optionally replace or extend the list of recommended skills. */
      recommended: optional(list),

      /** Optionally replace or extend the list of skills available on demand. */
      onDemand: optional(list),

      /** Optionally replace or extend the list of skills for manual use. */
      manual: optional(list),

      /** Optionally list disabled skills by nonempty name. */
      disabled: optional(names),

      /** Optionally map nonempty skill option names to nonempty text values. */
      options: optional(named),
    }),
  ),
  /** Optionally restrict the tools exposed to agents and their usage limits. */
  tools: optional(
    S.Struct({
      /** Optionally replace or extend the list of toolsets. */
      toolsets: optional(list),

      /** Optionally list required tools by nonempty name. */
      required: optional(names),

      /** Optionally list tools whose absence is recorded instead of refused. */
      optional: optional(names),

      /** Optionally replace or extend the list of tools agents can access. */
      agentAccessible: optional(list),

      /** Optionally map nonempty names to nonnegative integer tool limits. */
      limits: optional(S.Record(text, count)),
    }),
  ),
  /** Optionally control context sources, ranking, compression and token limits. */
  context: optional(
    S.Struct({
      /** Optionally replace or extend the list of context sources. */
      sources: optional(list),

      /** Optionally specify a context ranking method in nonempty text. */
      ranking: optional(text),

      /** Optionally describe the context compression method in nonempty text. */
      compression: optional(text),

      /** Optionally budget a positive whole number of tokens for context. */
      tokenBudget: optional(positive),

      /** Optionally describe context inheritance in nonempty text. */
      inheritance: optional(text),
    }),
  ),
  /** Optionally constrain memory access, retention and validation. */
  memory: optional(
    S.Struct({
      /** Optionally replace or extend the list of scopes for reading memory. */
      readScopes: optional(list),

      /** Optionally replace or extend the list of scopes for writing memory. */
      writeScopes: optional(list),

      /** Optionally specify a memory retention policy in nonempty text. */
      retention: optional(text),

      /** Optionally describe memory validation in nonempty text. */
      validation: optional(text),
    }),
  ),
  /** Optionally define workflow order, parallelism and termination conditions. */
  workflow: optional(
    S.Struct({
      /** Optionally specify the workflow strategy in nonempty text. */
      strategy: optional(text),

      /** Optionally replace existing workflow steps or add more. */
      steps: optional(list),

      /** Optionally replace or extend the list of workflow conditions. */
      conditions: optional(list),

      /** Optionally set workflow parallelism to a positive integer. */
      parallelism: optional(positive),

      /** Optionally replace existing workflow checkpoints or add more. */
      checkpoints: optional(list),

      /** Optionally specify a workflow termination rule in nonempty text. */
      termination: optional(text),
    }),
  ),
  /** Optionally restrict child workflows, nesting and failure propagation. */
  composition: optional(
    S.Struct({
      /** Optionally replace or extend the list of children in the composition. */
      children: optional(list),

      /** Optionally map nonempty names to nonempty text values for composition. */
      mappings: optional(named),

      /** Optionally set the maximum composition depth to a nonnegative integer. */
      maxDepth: optional(count),

      /** Optionally set the maximum child count to a nonnegative integer. */
      maxChildren: optional(count),

      /** Optionally specify the composition failure policy in nonempty text. */
      failurePolicy: optional(text),

      /** Optionally specify the composition cancellation policy in nonempty text. */
      cancellationPolicy: optional(text),
    }),
  ),
  /** Optionally choose workspace ownership, base revision, setup and retention. */
  workspace: optional(
    S.Struct({
      /** Optionally name the workspace provider using nonempty text. */
      provider: optional(text),

      /** Optionally specify workspace ownership using nonempty text. */
      ownership: optional(text),

      /** Optionally identify the workspace's base revision with nonempty text. */
      baseRevision: optional(text),

      /** Optionally select the workspace's repository among those the trusted host registered. */
      repository: optional(
        S.Struct({
          /**
           * Name a repository that trusted host configuration registers. Origins, credentials and
           * accounts do not belong in a project file, which anyone with write access can change.
           */
          alias: RepositoryAlias,
        }),
      ),

      /** Optionally replace or extend the workspace setup list. */
      setup: optional(list),

      /** Optionally describe the workspace retention policy in nonempty text. */
      retention: optional(text),
    }),
  ),
  /** Optionally constrain permissions, approvals and data access. */
  policies: optional(
    S.Struct({
      /** Optionally list policy permissions by nonempty name. */
      permissions: optional(names),

      /** Optionally list policy approvals by nonempty name. */
      approvals: optional(names),

      /** Optionally list data access rules using nonempty text for each. */
      dataAccess: optional(names),
    }),
  ),
  /** Optionally cap costs, time, tokens, calls and concurrency. */
  resources: optional(
    S.Struct({
      /** Optionally specify a finite, nonnegative resource cost. */
      cost: optional(S.Finite.check(S.isGreaterThanOrEqualTo(0))),

      /** Optionally set a duration budget as a positive integer. */
      duration: optional(positive),

      /** Optionally budget a positive whole number of tokens. */
      tokens: optional(positive),

      /** Optionally budget a positive whole number of calls. */
      calls: optional(positive),

      /** Optionally set the resource concurrency limit to a positive integer. */
      concurrency: optional(positive),

      /** Optionally describe the resource exhaustion policy in nonempty text. */
      exhaustion: optional(text),
    }),
  ),
  /** Optionally specify the checks, evidence and review required for a verdict. */
  evaluation: optional(
    S.Struct({
      /** Optionally list evaluation checks by nonempty name. */
      checks: optional(names),

      /** Optionally map nonempty names to finite numeric evaluation thresholds. */
      thresholds: optional(S.Record(text, S.Finite)),

      /** Optionally describe each item of evaluation evidence with nonempty text. */
      evidence: optional(names),

      /** Optionally set the maximum correction count to a nonnegative integer. */
      maxCorrections: optional(count),

      /** Optionally choose whether evaluation includes human review. */
      humanReview: optional(flag),
    }),
  ),
  /** Optionally specify retry and resume behavior after interrupted work. */
  recovery: optional(
    S.Struct({
      /** Optionally specify a nonnegative integer number of recovery attempts. */
      attempts: optional(count),

      /** Optionally supply a backoff interval as a nonnegative integer. */
      backoff: optional(count),

      /** Optionally set the recovery timeout as a positive integer. */
      timeout: optional(positive),

      /** Optionally use nonempty text to describe how to resume. */
      resume: optional(text),

      /** Optionally use nonempty text to describe recovery from ambiguous outcomes. */
      ambiguousOutcome: optional(text),
    }),
  ),
  /** Optionally configure response format, artifacts, telemetry and redaction. */
  output: optional(
    S.Struct({
      /** Optionally choose a short, standard, or detailed response. */
      responseLength: optional(
        S.Literals([
          /** Choose short to request a brief response. */
          "short",
          /** Choose standard to request a response of regular length. */
          "standard",
          /** Choose detailed to request a more extensive response. */
          "detailed",
        ]),
      ),

      /** Optionally replace or extend the list of output artifacts. */
      artifacts: optional(list),

      /** Optionally specify the output language using nonempty text. */
      language: optional(text),

      /** Optionally describe the output format using nonempty text. */
      format: optional(text),

      /** Optionally specify the output retention policy in nonempty text. */
      retention: optional(text),

      /** Optionally choose whether to include logs in the output. */
      logs: optional(flag),

      /** Optionally choose whether to include metrics in the output. */
      metrics: optional(flag),

      /** Optionally choose whether to include traces in the output. */
      traces: optional(flag),

      /** Optionally specify the output redaction policy in nonempty text. */
      redaction: optional(text),
    }),
  ),
};

/** Supply a nonempty stage identifier with optional activation, attempt limit, prerequisites, and output. */
const stage = S.Struct({
  /** Identify the stage with a nonempty string. */
  id: text,

  /** Optionally enable or disable this stage. */
  enabled: optional(flag),

  /** Optionally set the stage's attempt limit to a positive integer. */
  maxAttempts: optional(positive),

  /** Optionally list stage prerequisites by nonempty name. */
  requires: optional(names),

  /** Optionally name the stage's output using nonempty text. */
  produces: optional(text),
});

/** Name an orchestrator with optional attempt limits, concurrency, planning, delegation, autonomy, and approvals. */
const orchestrator = S.Struct({
  /** Identify the orchestrator to use with a nonempty string. */
  use: text,

  /** Optionally set the orchestrator's attempt limit to a positive integer. */
  maxAttempts: optional(positive),

  /** Optionally set orchestrator concurrency to a positive integer. */
  concurrency: optional(positive),

  /** Optionally specify the orchestrator's planning approach in nonempty text. */
  planning: optional(text),

  /** Optionally describe the orchestrator's delegation policy in nonempty text. */
  delegation: optional(text),

  /** Optionally specify the orchestrator's autonomy using nonempty text. */
  autonomy: optional(text),

  /** Optionally list orchestrator approvals by nonempty name. */
  approvals: optional(names),
});

/** A profile replaces one complete route by name and cannot redirect selection. */
export const Profile = S.Struct({
  /** Supply the orchestrator configuration for the profile's route. */
  orchestrator,

  /** Supply at least one stage naming a harness, agent, tool, or decision. */
  stages: S.NonEmptyArray(
    S.Union([
      /** Identify a stage and name the harness it uses. */
      S.Struct({
        /** Supply the harness stage's identifier and optional execution settings. */
        ...stage.fields,
        /** Identify the stage's harness with a nonempty name. */
        harness: text,
        /** Optionally name the adapter for this stage, overriding the runtime default. */
        adapter: optional(text),
      }),

      /** Identify a stage and name the agent it uses. */
      S.Struct({
        /** Supply the agent stage's identifier and optional execution settings. */
        ...stage.fields,
        /** Specify the agent this profile stage uses. */
        agent: text,
      }),

      /** Define a tool stage with shared stage details and a tool name. */
      S.Struct({
        /** Supply the common stage details for this tool stage. */
        ...stage.fields,
        /** Name the tool this stage uses. */
        tool: text,
      }),

      /** Define a decision stage with shared stage details and a decision name. */
      S.Struct({
        /** Supply the common stage details for this decision stage. */
        ...stage.fields,
        /** Specify the decision for this stage as text. */
        decision: text,
      }),
    ]),
  ),

  /** Optionally supply grouped settings for this profile. */
  settings: optional(S.Struct(groups)),
});
