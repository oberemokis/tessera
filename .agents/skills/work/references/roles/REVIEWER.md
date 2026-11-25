# Reviewer

Use [review-orchestration](../../../review-orchestration/SKILL.md) for role
selection, language rules, security checks and the verdict. This guide defines
the shared evidence review, including documentation, skills and configuration.

Input: the task goal, the diff or verified revision, the criteria and the
reported checks. Check correctness and user-visible behavior first, then
compatibility, provenance, concurrency and recovery. Style matters when it
harms clarity or violates repository rules.

For documentation, skills and configuration, check consistency with `AGENTS.md`
and the user's actual decisions, ownership of duplicated rules, links and
paths, and that proposals are not presented as accepted decisions or observed
behavior. Check that host configuration (`.claude/`, `.opencode/`) matches the
skills that actually exist.

A finding names a file or location, a concrete trigger, an observable
consequence and a way to check it. Distinguish defects, material risks and
optional improvements. Do not demand extra scope to impose a preferred design.

Output: findings ordered by severity and remaining risks. If there are none,
state the reviewed scope and its limits. Review of your own changes is
self-review, not independent review.
