import { Schema as S } from "effect";

const text = S.NonEmptyString;
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));
const positive = S.Int.check(S.isGreaterThan(0));
const names = S.Array(text);
const named = S.Record(text, text);
const flag = S.Boolean;
const list = S.Union([S.Struct({ replace: names }), S.Struct({ extend: names })]).annotate({
  identifier: "ListEdit",
});
const optional = S.optionalKey;

/** A single vocabulary for shared defaults, private overrides and profile preferences. */
export const groups = {
  general: optional(
    S.Struct({
      enabled: optional(flag),
      language: optional(text),
      autonomy: optional(text),
      priority: optional(count),
      tags: optional(list),
    }),
  ),
  objectives: optional(
    S.Struct({
      goals: optional(list),
      nonGoals: optional(list),
      constraints: optional(names),
      acceptanceCriteria: optional(names),
      requiredArtifacts: optional(names),
    }),
  ),
  agents: optional(
    S.Struct({
      roles: optional(named),
      counts: optional(S.Record(text, count)),
      delegation: optional(text),
      independence: optional(text),
      sessionReuse: optional(flag),
    }),
  ),
  models: optional(
    S.Struct({
      aliases: optional(named),
      provider: optional(text),
      variant: optional(text),
      routing: optional(named),
      fallback: optional(list),
      requiredCapabilities: optional(names),
    }),
  ),
  runtime: optional(
    S.Struct({
      adapter: optional(text),
      connection: optional(text),
      isolation: optional(text),
      requiredCapabilities: optional(names),
    }),
  ),
  instructions: optional(
    S.Struct({
      sources: optional(list),
      templates: optional(named),
      variables: optional(named),
      examples: optional(list),
    }),
  ),
  skills: optional(
    S.Struct({
      required: optional(names),
      automatic: optional(list),
      recommended: optional(list),
      onDemand: optional(list),
      manual: optional(list),
      disabled: optional(names),
      options: optional(named),
    }),
  ),
  tools: optional(
    S.Struct({
      toolsets: optional(list),
      required: optional(names),
      agentAccessible: optional(list),
      limits: optional(S.Record(text, count)),
    }),
  ),
  context: optional(
    S.Struct({
      sources: optional(list),
      ranking: optional(text),
      compression: optional(text),
      tokenBudget: optional(positive),
      inheritance: optional(text),
    }),
  ),
  memory: optional(
    S.Struct({
      readScopes: optional(list),
      writeScopes: optional(list),
      retention: optional(text),
      validation: optional(text),
    }),
  ),
  workflow: optional(
    S.Struct({
      strategy: optional(text),
      steps: optional(list),
      conditions: optional(list),
      parallelism: optional(positive),
      checkpoints: optional(list),
      termination: optional(text),
    }),
  ),
  composition: optional(
    S.Struct({
      children: optional(list),
      mappings: optional(named),
      maxDepth: optional(count),
      maxChildren: optional(count),
      failurePolicy: optional(text),
      cancellationPolicy: optional(text),
    }),
  ),
  workspace: optional(
    S.Struct({
      provider: optional(text),
      ownership: optional(text),
      baseRevision: optional(text),
      setup: optional(list),
      retention: optional(text),
    }),
  ),
  policies: optional(
    S.Struct({
      permissions: optional(names),
      approvals: optional(names),
      dataAccess: optional(names),
    }),
  ),
  resources: optional(
    S.Struct({
      cost: optional(S.Finite.check(S.isGreaterThanOrEqualTo(0))),
      duration: optional(positive),
      tokens: optional(positive),
      calls: optional(positive),
      concurrency: optional(positive),
      exhaustion: optional(text),
    }),
  ),
  evaluation: optional(
    S.Struct({
      checks: optional(names),
      thresholds: optional(S.Record(text, S.Finite)),
      evidence: optional(names),
      maxCorrections: optional(count),
      humanReview: optional(flag),
    }),
  ),
  recovery: optional(
    S.Struct({
      attempts: optional(count),
      backoff: optional(count),
      timeout: optional(positive),
      resume: optional(text),
      ambiguousOutcome: optional(text),
    }),
  ),
  output: optional(
    S.Struct({
      responseLength: optional(S.Literals(["short", "standard", "detailed"])),
      artifacts: optional(list),
      language: optional(text),
      format: optional(text),
      retention: optional(text),
      logs: optional(flag),
      metrics: optional(flag),
      traces: optional(flag),
      redaction: optional(text),
    }),
  ),
};

const stage = S.Struct({
  id: text,
  enabled: optional(flag),
  maxAttempts: optional(positive),
  requires: optional(names),
  produces: optional(text),
});

const orchestrator = S.Struct({
  use: text,
  maxAttempts: optional(positive),
  concurrency: optional(positive),
  planning: optional(text),
  delegation: optional(text),
  autonomy: optional(text),
  approvals: optional(names),
});

/** A profile replaces one complete route by name and cannot redirect selection. */
export const Profile = S.Struct({
  orchestrator,
  stages: S.NonEmptyArray(
    S.Union([
      S.Struct({ ...stage.fields, harness: text }),
      S.Struct({ ...stage.fields, agent: text }),
      S.Struct({ ...stage.fields, tool: text }),
      S.Struct({ ...stage.fields, decision: text }),
    ]),
  ),
  settings: optional(S.Struct(groups)),
});
