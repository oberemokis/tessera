# Changeability

Status: Approved

**Rule.** Put a shared business policy in its own
[composable](decomposition.md#feature-layers) module. Pass stable dependencies
to its factory and request-specific inputs to a named operation. Evaluate
the rule at each decision point. Keep failure handling with the caller.

**Example.** In [`assignment`](../../../../runtime/opencode.ts#L86-L119),
`authorize` and `check` repeat the same condition:

```ts
!valid(target) || target.workspace !== workspace || allow(target, action) !== true
```

**Apply the rule.** In a separate `runtime/access-policy.ts` module, move
[target validation](../../../../runtime/opencode.ts#L30-L34) alongside
the policy and expose `canAccess`:

```diff
+/** Creates an access policy for a workspace. */
+export function createAccessPolicy(
+  workspace: string,
+  allow: Options["allow"],
+) {
+  /** Checks the current access permissions. */
+  function canAccess(target: Target, action: string) {
+    return (
+      valid(target) &&
+      target.workspace === workspace &&
+      allow(target, action) === true
+    );
+  }
+
+  return {
+    canAccess,
+  };
+}
```

In `assignment`, call `createAccessPolicy(workspace, allow)` once. Both
`authorize` and `check` call `canAccess(target, action)` each time they run.
On denial, `authorize` throws `denied` and `check` yields the Effect failure.

**Contrast.** A nested function inside `assignment` removes duplication
but ties the rule to client setup. Caching its first answer would ignore
revocation between history pages.

**Check.** A policy change should require one edit. The
[revocation scenario](../../../../runtime/research.test.ts#L463-L474) must
still stop before the second page.
