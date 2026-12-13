# Agents

Planned home of product agent roles and execution profiles.

## Responsibilities

- Define each role's purpose, capabilities and expected output.
- Provide role instructions and execution configuration.
- Apply the resolved [reply length](../docs/specs/configuration.json) to
  user-facing instructions without shortening evidence or handoffs.
- Describe the tools and permissions a role requires.
- Make role profiles available for selection and validation.

## Collaboration

[Orchestration](../orchestration/README.md) selects profiles,
[policies](../policies/README.md) checks their permissions, and
[runtime](../runtime/README.md) applies supported settings when executing work.

This directory describes agents used by the product. Repository-development
reviewer roles remain in [`.agents/agents/`](../.agents/agents/).
