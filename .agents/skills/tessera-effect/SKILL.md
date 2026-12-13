---
name: tessera-effect
description: Write, refactor or review Effect 4 programs in Tessera, including services, typed errors, layers, Schema, scopes, fibers and Effect tests. Excludes Effect 3 guidance.
---

# Readable Effect 4

Check the installed version in package.json and the matching declarations
under node_modules/effect/dist. These examples target 4.2.1. Use the
[upstream guide](https://github.com/Effect-TS/effect/tree/main/.agents/skills/effect-development)
as a source of ideas, not a substitute for the local API.

1. Name the outcome and the caller's contract. Keep pure decisions outside
   the generator. Read public types as success, expected failures, dependencies.
2. Write the successful path in execution order. Prefer Effect.gen for dependent
   steps, Effect.fn for named traced operations and pipe for short transformations.
   Return early on a blocked path. Avoid nested pipelines that hide branching.
3. Identify who runs each Effect, owns each resource and observes each failure.
   Keep runPromise and runtime construction at entry points. Never make a
   generator async. Do not turn interruption into an ordinary business error.
4. Read the result as a newcomer. Replace vague names before adding comments.
   Leave a short note at the line whose reason or ordering might be lost.
   Document public contracts, not implementation mechanics.

## Read only the relevant examples

- [Execution and types](references/fundamentals.md)
- [Linear control flow](references/readability.md)
- [Pipelines and generators](references/composition.md)
- [Service contracts](references/services.md)
- [Layer ownership](references/layers.md)
- [Boundary decoding](references/schema.md)
- [Typed failures](references/errors.md)
- [Concurrency and interruption](references/concurrency.md)
- [Resource lifetime](references/resources.md)
- [Configuration and secrets](references/configuration.md)
- [Effect tests](references/testing.md)
- [Tracing and logs](references/observability.md)
- [Promise adapters and retries](references/anti-patterns.md)

## Review

Trace success, failure and interruption. Check for discarded Effects,
unexpected eager work, unsafe retries, escaped handles and hidden requirements.
Verify edge cases with the installed compiler and focused tests.
The avoid snippets are illustrative fragments; each preferred block stands alone.
