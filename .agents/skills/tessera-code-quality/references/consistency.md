# Consistency

Status: Approved

**Rule.** Use one named [utility](decomposition.md#utility-functions) to
format the same domain value everywhere, including success and failure
paths. Reuse an existing formatter before introducing another one.

**Example.** [`bindPaths`](../../../../orchestration/paths.ts#L50-L96)
identifies an alias or path declaration by its layer and file:

```ts
origins.set(`paths.${key}`, [`${layer.kind}:${layer.file}`]);
```

[`invalid`](../../../../orchestration/paths.ts#L45-L47) repeats that
format for errors. Settings already has an
[`origin`](../../../../orchestration/settings.ts#L35-L37) function.
Move it to a shared utility as `formatLayerOrigin` and call it from
settings, both origin lookups in `bindPaths` and `invalid`.

```diff
-origins.set(`paths.${key}`, [`${layer.kind}:${layer.file}`]);
+origins.set(`paths.${key}`, [formatLayerOrigin(layer)]);
```

**Contrast.** Repeating the same template in each caller lets one copy
drift. Keep `aliases.` and `paths.` with the callers: they identify
different keys, not the layer that declared them.

**Check.** Compare a valid binding with a rejected declaration from the same
layer. Both must report the same `kind:file` value. The same filename in
[different layers](../../../../orchestration/settings.test.ts#L98-L99)
must still yield distinct origins. A format change should require one edit.
