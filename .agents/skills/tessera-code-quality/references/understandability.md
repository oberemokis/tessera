# Understandability

## Function documentation

Status: Approved

**Rule.** Put a short English JSDoc comment (`/** ... */`) immediately
above every function, including private helpers, utilities, methods, nested
functions and callbacks. For an arrow or an `Effect.fn` operation, document
the binding. For [higher-order functions](decomposition.md#higher-order-functions),
document the named callback at its declaration.

State the purpose or observable result in one sentence. Include units,
failure conditions or side effects when they change how a caller uses it.
For ordinary functions, use tags only when they add information. For
[utilities](decomposition.md#utility-functions), parameter and return
documentation is mandatory. Update comments when behavior changes.

**Example.** [`selectSkills`](../../../../agents/selection.ts#L172-L186)
states what happens when the full set of dependencies cannot be selected:

```ts
/** Select a complete dependency closure or block this stage without partial instructions. */
export function selectSkills(catalog: ReadonlyMap<string, Skill>, request: Request) {
```

**Contrast.** `/** Select skills. */` repeats the function name and omits
the guarantee that a blocked stage receives no partial instructions.

**Check.** Inspect every function, including local ones. Can a reader
explain what it does from its signature and comment alone?

## Contract members

Status: Approved

**Rule.** Give every type, interface and schema its own English JSDoc
(`/** ... */`) immediately above the declaration. Give every member a
separate JSDoc, including required, optional and nested fields, methods,
union variants and schema fields. Put each field on its own line.
Document generated types at their source schema.

Explain the field's role. Specify units, scope, allowed values, defaults or
the meaning of absence where relevant. A summary above the contract does
not replace individual field comments.

**Example.** [`Reference`](../../../../memory/retrieval.ts#L14) uses two
strings with different meanings. [Artifact storage](../../../../state/postgres-artifacts.ts#L19-L39)
defines whose ID to use and which bytes to hash.

```diff
-type Reference = { readonly ownerId: string; readonly digest: string };
+/** Identifies stored evidence within the authenticated project. */
+type Reference = {
+  /** Actor who owns the artifact, even when another actor reads it. */
+  readonly ownerId: string;
+
+  /** Lowercase SHA-256 hex digest of the stored bytes. */
+  readonly digest: string;
+};
```

**Contrast.** `/** Owner ID. */` does not distinguish the owner from the
authorized reader. `//` notes do not provide field-level JSDoc.

**Check.** Read each field independently. Does its JSDoc explain what
value a caller must supply? Check the [reader grant](../../../../memory/retrieval.test.ts#L228-L244)
before assuming the owner and reader are the same actor.

## Reasons for surprising decisions

Status: Approved

**Rule.** For every non-obvious decision, use both a descriptive function
name and a short English comment immediately above the decision. Name the
intent in domain terms. Explain why the decision is necessary and what
could go wrong if someone removed or reordered it. Keep this explanation
distinct from the [function's JSDoc](#function-documentation).

**Example.** [`verify`](../../../../guided.ts#L217-L238) compares the revision
before and after running a check. The second comparison protects the verdict:

```ts
// A check may not publish a verdict on files it modified.
if ((yield* archive(host.project, lease)) !== work.revision) return yield* drift;
```

For the second comparison, a name such as `requireUnchangedRevisionForVerdict`
would express the intent. Keep the comment at the call site: the check
itself can change the files after the first comparison.

**Contrast.** A comment saying “check the revision again” restates the code.
It does not explain why the first comparison is insufficient.

**Check.** Does the function name communicate the intent? Does the nearby
comment explain the risk of publishing a verdict on a different revision?
