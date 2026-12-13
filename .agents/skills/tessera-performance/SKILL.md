---
name: tessera-performance
description: "Investigate a Tessera latency, throughput, memory or resource bottleneck using measurements. Excludes speculative optimization."
---

# Performance

Define a workload, target metric and resource limit. Reproduce the baseline and isolate application work from model, network and database delays.

Use spans, profiles or query plans to identify the dominant cost. Change one factor. Bound concurrency and memory; preserve cancellation, ordering and recovery.

## Verify

Repeat under comparable load and inspect tail latency, errors, resource use and output equivalence. Report the trade-off and revert an unsupported optimization.

## Example

Faster event delivery that drops records during reconnect is a correctness regression.
