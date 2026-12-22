# Choosing a release version

`propose` collects the changes since the last release and asks release-it for a version.
`decide` checks the version that an agent chose after reading the code. Neither command
changes the repository, creates a tag, contacts the remote or publishes anything.

## Propose

```sh
bun scripts/release-version.ts propose
```

Add a commit name to propose something other than `HEAD`. The base is the highest tag
of the form `v1.2.3` that the candidate reaches. The result lists every commit and
changed file since that tag, the suggestion and a `digest` that identifies the proposal.

- `proposed`: release-it suggests a version. Review the change, then accept or override.
- `no-signal`: no commit calls for a version. Review the change and choose a version with
  evidence, or stop if nothing needs a release.
- `no-release`: the candidate is the base release. Stop; `decide` refuses it.

## Review the change

Commit subjects are only a hint: a `fix:` can remove an export. Read the diff between
the base and the candidate and check:

- public behavior: exports, commands, output, defaults and stored data;
- compatibility: whether existing callers and data still work without changes;
- tests: which expectations changed, and which changed behavior has no test.

## Decide

Write the decision to a file outside the repository:

```json
{
  "proposal": "<digest from the proposal>",
  "version": "2.0.0",
  "rationale": "The fix removes close(), so existing callers no longer compile.",
  "evidence": [
    { "path": "api.ts", "line": 5, "side": "base", "impact": "Callers of close() break." }
  ]
}
```

```sh
bun scripts/release-version.ts decide /tmp/decision.json
```

Name the same commit as in `propose` if it was not `HEAD`. The outcome is one of:

- `accepted`: the suggested version stays. Evidence is optional.
- `overridden`: another version replaces it. The result shows both.
- `agent-only`: there was no signal, so the version rests on the agent's review.

The last two need at least one evidence entry: a changed file, an existing line and its
impact on users. `side` is `candidate` by default; use `base` for a removed line. The
command checks that the line exists, not that the argument is right.

## Version policy

The version must be exactly one increment above the base and must not be tagged yet.

- **Before 1.0.0:** an incompatible change raises the minor version, everything else,
  including a feature, the patch version. Moving to 1.0.0 is the owner's own decision,
  and the command refuses it.
- **From 1.0.0:** plain SemVer. Incompatible changes raise the major version, features
  the minor version and fixes the patch version.

## Recover from an error

- `Incomplete history`: run `git fetch --unshallow --tags`, then propose again.
- `No release tag`: run `git fetch --tags`. If the remote has none either, ask the owner.
- `Stale proposal`: the candidate, the base or the tools changed. Propose again and
  review the new range. Do not just copy the new digest.
