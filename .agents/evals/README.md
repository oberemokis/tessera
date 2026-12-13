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

For a new skill add a representative task, a similar out-of-scope request and
an adversarial or failure case. Keep run transcripts outside Git.
