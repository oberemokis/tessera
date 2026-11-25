# Working modes

These portable working modes are resources of the [work skill](../../SKILL.md),
not host agent configuration. Read the root [AGENTS.md](../../../../../AGENTS.md)
first, then load only the needed mode. General constraints take precedence.

| Mode | When to use it | Output |
| --- | --- | --- |
| [Coordinator](COORDINATOR.md) | Decomposing work and choosing the next step | A bounded brief and the next executable step |
| [Researcher](RESEARCHER.md) | An unverified external contract or material assumption | Sources with versions, a checked hypothesis, limits |
| [Implementer](IMPLEMENTER.md) | Changing code, configuration or documentation | The change and checks supporting it |
| [Reviewer](REVIEWER.md) | Checking a completed diff | Concrete findings with consequences |
| [Validator](VALIDATOR.md) | Checking acceptance criteria and real integrations | Criteria mapped to observed outcomes |

A mode changes focus, not access rights or model selection. One agent may
switch modes. Separate subagents need authorization from the user or the
environment; the reviewer roles under `.agents/agents/` are run that way by the
coordinator through review-orchestration.
