import type { Layer } from "./settings.ts";

/**
 * Identify a declaration consistently in both accepted settings and diagnostics.
 * @param layer Trusted configuration scope and its root-relative filename.
 * @returns The scope and filename separated by a colon, with no path normalization.
 */
export function formatLayerOrigin(layer: Layer) {
  return `${layer.kind}:${layer.file}`;
}

/**
 * Expose resolved fields or their origins as a plain record at the settings boundary.
 * @param entries - Final values keyed by setting or path name in resolution order.
 * @returns A shallow snapshot with the same keys and values, including arrays.
 */
export function layerFields<Value>(entries: ReadonlyMap<string, Value>) {
  return Object.fromEntries(entries);
}
