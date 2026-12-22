# Tessera

- Follow the requested scope. A plan or review alone does not authorize edits.
  Preserve unrelated work. Keep secrets out of prompts, files, logs and Git.
- Write repository content and commits in English. Reply in the user's
  language, briefly by default. Lead with the outcome and disclose blockers.
- Start at [docs](docs/README.md) for product questions. Check the owning
  module and installed versions. Distinguish proposals from verified behavior.
- Use only relevant [project skills](.agents/skills) from this checkout's
  `.agents/skills/tessera-*/SKILL.md`. This applies to the loop controller and
  every subagent, regardless of model. The only exception is OpenCode's
  built-in `browser` skill for the [controller](.opencode/handbook.md#controller-access)
  when the user authorizes browser use. Never load global or provider skills,
  even as fallbacks. Verify the source path when names collide. If a required
  skill is missing or its origin is uncertain, stop that stage and report it.
  Propose a [project skill](.agents/skills/tessera-skill-development/SKILL.md)
  for a recurring gap.
- Paths in prose start at the repository root; Markdown links resolve from
  the containing file.
- For TypeScript changes use `tessera-typescript` and `tessera-clean-code`.
  For Effect code use [tessera-effect](.agents/skills/tessera-effect/SKILL.md)
  and its relevant references. Keep domain decisions pure and execution explicit.
- Use [short English notes](.agents/skills/tessera-code-documentation/SKILL.md)
  beside non-obvious lines. Document public contracts. Prefer names and
  straightforward control flow over comments that translate syntax.
- Separate logical steps with blank lines throughout production code, tests
  and experiments. Decompose aggressively: give each distinct responsibility
  a small named function and keep orchestration readable at a glance.
- Run `bun run check` for code, `bun run lint` and targeted content checks
  for docs. Report actual results and remaining uncertainty.
- Review the intended diff before committing. Push only on explicit request.
- Assign the responsible developer on every GitHub task. Before closing,
  check off each acceptance criterion against its published passing report
  and verify the checklist and assignee on GitHub.
- For [implementation issues](docs/tasks/README.md), use tessera-task-creation
  for new contracts, tessera-task for delivery and tessera-acceptance for
  evidence. Run tessera-loop only for an explicitly authorized queue. Keep
  serial execution unless the owner requests [parallel delivery](.opencode/handbook.md#parallel-delivery).
- For OpenCode delivery select the [Tessera orchestrator](.opencode/agents/tessera-orchestrator.md).
  Follow the [role and handoff rules](.opencode/handbook.md). Selecting the
  profile alone does not authorize a queue, provider transfer or push.
