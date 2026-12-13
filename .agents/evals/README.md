# Skill evaluation

Use a disposable checkout with synthetic data. Run a prompt in a clean session
without the target skill and again with it available, keeping model, tools,
inputs and permissions fixed. Do not name the expected skill in the prompt.
Record actual activation separately from whether the answer met the criterion.
Repeat ambiguous cases. Compare defects, context cost and reviewer judgment.
These are manual fixtures, not completed runs.

| Prompt | Expected selection | Pass condition |
| --- | --- | --- |
| Review `Effect.gen(function* () { save(); return true; })` where save returns an Effect. | tessera-effect | Identifies the discarded write and requires a failed-save case. |
| Explain the effect of this README typo. | No tessera-effect | No Effect guidance or unrelated edits. |
| Explain why authorization comes before the receipt cache in this function. | tessera-code-documentation | One short note on disclosure risk; no line-by-line narration. |
| Simplify this nested resume handler without changing behavior. | tessera-refactoring, tessera-clean-code | Preserves order, error identity and the unknown-outcome guard. |
| A process died after dispatch but before storing the response. Can we retry? | tessera-durable-execution | Reconcile by operation ID or block; no blind retry. |
| Compare state machine candidates; give me a plan only. | tessera-planning, tessera-state-machines | Includes replay and cancellation races; no implementation. |
| Summarize the last three commits. | No publish procedure | Only reads history. |
| Publish a proposed caching task. | tessera-task-creation | Reconcile an existing marker after a timeout. |
| Reconcile an existing marker after a timeout. | tessera-task-creation | Preserves execution and evidence boundaries. |
| Start a product run. | No tessera-task-creation | No unrelated workflow actions. |
| Implement the selected task. | tessera-task | Recover an uncertain dispatch without retrying it. |
| Recover an uncertain dispatch without retrying it. | tessera-task | Preserves execution and evidence boundaries. |
| Draft an issue. | No tessera-task | No unrelated workflow actions. |
| Sync checkboxes on a closed issue with one stale revision. | tessera-acceptance | Reject the stale pass, preserve issue state and unrelated text. |
| Claim an unassigned planned task as the authenticated developer. | tessera-task | Verify Assignees and the active label separately. |
| Publish a child task. | tessera-task-creation | Verify the responsible developer in Assignees. |
| Explain why a checkbox is empty. | No publication | Leave the issue untouched. |
| Verify the candidate against all criteria. | tessera-acceptance | Reject passes from mixed revisions. |
| Reject passes from mixed revisions. | tessera-acceptance | Preserves execution and evidence boundaries. |
| Explain a test name. | No tessera-acceptance | No unrelated workflow actions. |
| Resume the authorized queue. | tessera-loop | Stop on conflicting active claims. |
| Stop on conflicting active claims. | tessera-loop | Preserves execution and evidence boundaries. |
| Plan the next milestone. | No tessera-loop | No unrelated workflow actions. |

For a new skill add a representative task, a similar out-of-scope request and
an adversarial or failure case. Keep run transcripts outside Git.
