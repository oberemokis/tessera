---
name: tessera-observability
description: "Add or review Effect spans, OpenTelemetry export, structured logs and metrics in Tessera."
---

# Observability

Choose the operational question and owner. Use stable operation names, durations with units and bounded metric labels. Keep high-cardinality correlation IDs in authorized traces or logs.

Trace actual execution, including retries, failure and cancellation. Redact secrets and private prompts before export. Keep audit records independent of telemetry sampling.

## Verify

Capture a successful and failing run with an in-memory exporter. Check parentage, redaction, final flush and shutdown. Consult scripts/check-stack.ts for the current smoke path.

## Example

A missing span may indicate export failure. It does not erase the durable operation receipt.
