---
name: tessera-benchmarking
description: "Compare implementations or versions with a repeatable workload and quantitative measurements."
---

# Benchmarking

Declare the metric, unit, expected direction, acceptance threshold and workload before collecting samples. Fix inputs, versions, hardware and concurrency.

Record warm-up separately. Interleave variants, repeat independent trials and keep raw observations including failures. Separate remote service variability from local overhead.

## Verify

Report sample count, spread and effect size with limitations. Avoid percentiles unsupported by the sample size. Include a reproducible command and artifact location.

## Example

Compare replay engines on identical event histories. Invalid final states fail the trial even when replay is fast.
