# Simplicity

Status: Approved

**Rule.** Separate choosing a variant from constructing its result. The
selector decides which named function to call and passes only the inputs
that variant needs. Give each variant its own builder, even when it only
returns a small object.

**Example.** Apply this split to [`workspace`](../../../../local-api.ts#L146-L150).
The external builder uses the supplied identity. The managed builder derives
the ID with [`managedSlot`](../../../../workspace/allocation.ts#L60-L63).

```diff
+/** Describe an externally owned workspace. */
+function externalWorkspace(identity: string) {
+  return {
+    ownership: "external",
+    id: identity,
+  } as const;
+}
+
+/** Describe a managed workspace. */
+function managedWorkspace(executionId: string) {
+  return {
+    ownership: "managed",
+    id: managedSlot(executionId),
+  } as const;
+}
+
+/** Select the workspace assigned to a run. */
 function workspace({ external, command }: Run["definition"]) {
-  if (external) return { ownership: "external", id: external.identity } as const;
+  if (external) {
+    return externalWorkspace(external.identity);
+  }

-  return { ownership: "managed", id: managedSlot(command.executionId) } as const;
+  return managedWorkspace(command.executionId);
 }
```

**Contrast.** Returning both object literals inline makes `workspace` own
both the selection rule and the details of each representation.

**Check.** Can you change how the managed ID is computed without editing
the selector or the external builder? Does the external branch still use
the supplied identity without calling `managedSlot`?
