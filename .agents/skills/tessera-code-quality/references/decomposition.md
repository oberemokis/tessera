# Decomposition

## Feature layers

Status: Approved

**Rule.** Separate every feature into four explicit layers:

- **Scenario.** Express the use case through named operations.
- **Composable.** Use the hooks pattern to bind stable dependencies and
  expose those operations. Pass request-specific data to each operation
  and keep the order of effects visible there.
- **Domain rules.** Make business decisions in pure functions with
  explicit inputs and outputs.
- **Adapters.** Isolate I/O and translate external data for the feature.

**Example.** [`repository`](../../../../memory/retrieval.ts#L142-L183) reads
the source, consults a provider, rechecks access and chooses how to return
the requested evidence. Two different questions sit close together:

- Is the provider reply still valid for this source and caller?
- May this request use a local fallback?

**Example split.** `createRepositoryReader` and `chooseRoute` illustrate
the target structure; they are not current APIs.

- **Scenario.** [`resolve`](../../../../memory/retrieval.ts#L185-L196)
  chooses artifact or repository evidence. It asks the reader for evidence
  without knowing how a provider responds.
- **Composable.** `createRepositoryReader` binds `access` and `provider`
  and exposes `read(scope, need)`. The operation owns authorization, the initial read,
  the provider request and revalidation. Bind dependencies once, never a
  previous request's grant, scope or source digest.
- **Domain rules.** A pure `chooseRoute` decides which routes are eligible
  from the request kind and provider outcome. A route still requires a
  live grant. Only explicit provider unavailability permits switching to a
  local fallback after a provider request.
- **Adapters.** [`leanContext`](../../../../memory/retrieval.ts#L67-L83)
  translates provider calls. Source reads and local search stay behind
  `source` and `literal`. Adapters do not choose the fallback policy.

Use ordinary functions for these roles. A composable needs no UI runtime,
mandatory `use` prefix or separate file for each layer.

**Contrast.** Renaming `repository` to `useRepository` leaves all decisions
mixed together. A single `tryFallback` for every failure hides the distinction
between denial, transport failure and explicit unavailability.

**Check.** Identify the scenario, composable, pure rules and adapters.
Can you change the provider client without editing route rules and explain
those rules without making a provider call? Trace
[the fallback cases](../../../../memory/retrieval.test.ts#L115-L134) and
[revalidation](../../../../memory/retrieval.test.ts#L200-L226). Denial
must stop the request. An available fallback still needs its own grant.

## Utility functions

Status: Approved

**Rule.** Call a named utility for a self-contained operation such as
hashing, normalization or unit conversion. Look for an existing utility
with the same input, output and failure behavior before writing another.
Pass inputs explicitly and keep business decisions with the caller.
Give every utility a short JSDoc description, one `@param` per parameter
and an `@returns` tag describing the result. Explain the meaning and
format instead of repeating TypeScript types.

**Example.** [`managedSlot`](../../../../workspace/allocation.ts#L56-L69)
owns the workspace naming rule shared by allocation and the
[approval preview](../../../../local-api.ts#L146-L150). It delegates the
technical operation to `digest`. Document that utility as follows:

```diff
+/**
+ * Computes a stable SHA-256 digest.
+ * @param value Text to encode as UTF-8 before hashing.
+ * @returns Lowercase hexadecimal digest.
+ */
 function digest(value: string) {
   return createHash("sha256").update(value).digest("hex");
 }
```

**Contrast.** Repeating the hash expression in the preview duplicates a
workspace rule. The [YouTrack digest](../../../../memory/youtrack-source.ts#L45-L48)
is not interchangeable: it serializes the input as JSON first.

**Check.** Match each `@param` to the signature and `@returns` to the
actual result. Can a reader tell which representation the utility accepts
without opening its implementation?

## Higher-order functions

Status: Approved

**Rule.** Move operations that use `map`, `find`, `reduce`, `filter` and
other higher-order functions into named function declarations. Name the
operation after its purpose and return its result directly. Do not assign
the transformation to a variable or replace it with a `const` arrow function.

Declare every callback as a named function and pass it by name, even
when it only reads one property. Put its [JSDoc](understandability.md#function-documentation)
above the declaration.

**Example.** [`choose`](../../../../orchestration/settings.ts#L76-L93)
collects stage IDs only to detect duplicates. Name that decision at the
call site:

```diff
-const ids = selected.profile.stages.map((stage) => stage.id);
-if (new Set(ids).size !== ids.length)
-  return Result.fail({ reason: "DuplicateStage", sources: [selected.source] });
+if (hasDuplicateStageIds(selected.profile.stages)) {
+  return Result.fail({
+    reason: "DuplicateStage",
+    sources: [selected.source],
+  });
+}
```

`hasDuplicateStageIds` owns the check. `stageId` selects the field to compare.

```ts
type Stages = (typeof Profile.Type)["stages"];

/** Use the configured ID regardless of the stage's execution kind. */
function stageId(stage: Stages[number]) {
  return stage.id;
}

/** Detect repeated IDs within the selected profile. */
function hasDuplicateStageIds(stages: Stages) {
  return new Set(stages.map(stageId)).size !== stages.length;
}
```

**Contrast.** `stages.map((stage) => stage.id)` leaves the callback inline.
`const ids = stages.map(stageId)` names the callback but still makes the
caller reconstruct the duplicate check.

**Check.** Does each higher-order call reference a named callback? Can a
reader tell what `choose` rejects without tracing a collection operation?
Distinct IDs must pass this check. Repeated IDs
must still report [`DuplicateStage`](../../../../orchestration/settings.test.ts#L266-L272).
