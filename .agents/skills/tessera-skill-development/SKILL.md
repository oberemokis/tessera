---
name: tessera-skill-development
description: "Create, revise or evaluate Tessera agent skills and their activation descriptions. Excludes product skill loader changes."
---

# Skill development

Start with a real failure or recurring task. Specify the trigger, a near miss and the observable result before writing the procedure.

Use .agents/skills/tessera-<topic>/SKILL.md with matching lowercase name and a description of when to load it. Keep examples and deep guidance in linked references. Use the [Agent Skills standard](https://agentskills.io/specification); do not require a Tessera runtime.

## Verify

Try the same tasks with and without the skill in fresh contexts. Record selection, outcome, mistakes and context cost separately. Reject changes that merely lengthen responses. See [evaluation cases](../../evals/README.md).

## Example

A request to explain Git history must not trigger a publish procedure. Check references from the skill folder, not the repository root.
