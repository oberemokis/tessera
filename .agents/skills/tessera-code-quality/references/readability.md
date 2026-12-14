# Readability

## Object literals

Status: Approved

**Rule.** Expand every nonempty object literal. Start a new line after
the opening brace, put each property or spread on its own line and close
the object on a separate line. Apply this to nested objects, return values
and function arguments. Keep empty objects as `{}`.

**Example.** In [`selectSkills`](../../../../agents/selection.ts#L173-L179),
show both sources of the error payload passed to `Result.fail`:

```diff
 const plan = resolve(catalog, request);
-if (Result.isFailure(plan)) return Result.fail({ stage, ...plan.failure });
+if (Result.isFailure(plan)) {
+  return Result.fail({
+    stage,
+    ...plan.failure,
+  });
+}
```

**Contrast.** `Result.fail({ stage, ...plan.failure })` puts the explicit
field and the spread on the same line. Short objects follow the same rule
as longer ones.

**Check.** Can you scan the properties and spreads vertically, including
inside function calls? Only empty object literals stay on one line.

## Steps and guards

Status: Approved

**Rule.** Name intermediate results by their role. Keep each operation and
its failure check together. Separate the next logical step with a blank line.
Give every `if` and `else` body braces, even for an early return. Start the
body on a new line. Extract every compound condition into a named predicate.
Name the decision at the call site and keep the individual tests inside
the predicate.

**Example.** [`selectSkills`](../../../../agents/selection.ts#L172-L186)
must reject an invalid byte budget before resolving skills. Give the
decision and the [failure builder](simplicity.md) separate names:

```diff
+/** Identify budgets that cannot represent a safe, nonnegative byte count. */
+function isInvalidBudget(budget: number) {
+  return (
+    !Number.isSafeInteger(budget) ||
+    budget < 0
+  );
+}
+
+/** Report an invalid budget against the stage before selecting any skill. */
+function invalidBudget(stage: string) {
+  return Result.fail({
+    stage,
+    id: stage,
+    reason: "Budget",
+  });
+}
```

```diff
 const stage = request.stage;
-if (!Number.isSafeInteger(request.budget) || request.budget < 0)
-  return Result.fail({ stage, id: stage, reason: "Budget" });
+if (isInvalidBudget(request.budget)) {
+  return invalidBudget(stage);
+}

 const plan = resolve(catalog, request);
```

**Contrast.** Splitting `!Number.isSafeInteger(request.budget)` and
`request.budget < 0` across lines inside `if` still makes the reader
infer the budget rule from its parts.

**Check.** Can you identify the rejected condition and the next step from
the scenario alone? Zero passes this guard. Negative values, fractions and
unsafe integers must fail before `resolve` runs.
