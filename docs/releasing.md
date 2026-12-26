# Releasing

Run `/release` in OpenCode. The agent reads the changes since the last release,
chooses a version, runs the full check and shows a preview in chat. It publishes to
GitHub only after you confirm that preview in the same conversation. A push or a merge
never starts a release, and no package is published to npm.

The command loads the [release skill](../.agents/skills/tessera-release/SKILL.md), which
calls two scripts. `scripts/release-version.ts` suggests and checks the version.
`scripts/release.ts` prepares the preview and publishes it.

## Before you start

- `main` is checked out, clean and equal to `main` on GitHub. `origin` is a GitHub URL
  without a user name and password, and the release tags are the same on both sides.
- `CHANGELOG.md` is committed as a regular file, not as a symbolic link.
- Docker is running, `rg` is installed and `opencode --version` prints 2.5.1. The full
  check needs them.
- A token with the permission `Contents: write`, from an account that can push:
  `GITHUB_TOKEN`, then `GH_TOKEN`, then the login of `gh`.

## Preview

```sh
bun scripts/release.ts prepare
bun scripts/release.ts preview /tmp/release.json
```

`prepare` checks the requirements and returns the [proposal](#propose). It answers
`no-release` if nothing changed and `unfinished` if an approved release was interrupted.
`unfinished` comes with the saved preview, so you see again what you confirm.

`preview` takes the reviewed decision and the changes that users can notice:

```json
{
  "decision": {
    "proposal": "<digest from the proposal>",
    "version": "0.1.1",
    "rationale": "Adds write() and keeps every existing export.",
    "evidence": []
  },
  "changes": [
    { "kind": "added", "text": "Add write().", "commits": ["<full SHA from the range>"] }
  ]
}
```

`kind` is `breaking`, `added`, `changed`, `removed`, `fixed` or `security`. The entry in
[CHANGELOG.md](../CHANGELOG.md) and the release notes are built from the same list.
`entry` shows that entry exactly as the release commit adds it. If a commit hook or a
clean filter changes anything else in the changelog, the preview stops.

`uncited` names the commits that no change mentions. An invisible character in one of
their subjects appears as text, such as `\u{202e}`.

The commit, the tag and the check live in a separate clone under
`$XDG_STATE_HOME/tessera/releases`, by default `~/.local/state/tessera/releases`. Your
checkout, its refs and GitHub stay as they were. The check is the one that CI runs, with
PostgreSQL. If it fails or a test is missing, `approval` is null and nothing can be
published.

`writeAccess` is always `unproven`. GitHub tells the script what the account may do, but
not what the token may do. A token without `Contents: write` therefore fails only when
the GitHub Release is created, after the push. The saved preview in `unfinished` leaves
this field out, because the next command can use another token.

## Confirm

`approval` is a digest of the commit, the tag, their authors and messages, the version,
the changelog and its `entry`, the notes and the check results. `authorship` names the
author, the committer and the tagger, and says whether the commit and the tag carry a
signature. Nobody has verified that signature.

`messages` shows the complete messages of the commit and the tag, because a hook of the
checkout can change them. Hidden characters appear as text. A message that holds a secret
stops the preview.

Confirming the preview means running:

```sh
bun scripts/release.ts publish <approval>
```

release-it pushes the commit and the tag together and creates the GitHub Release. The
script then reads all three back from GitHub itself, through its API, and compares them
with the preview. Afterwards run `git pull` to get the release commit.

The result has a `notice` only if `main` already had later commits. It names the commit
that `main` is at and the commit that the release contains.

The script cannot tell who confirmed. Only the skill makes the agent wait for your
answer, and an agent with a shell could publish by other means as well. If that matters,
require permission for `bun scripts/release.ts publish` in OpenCode. The rule must cover
every shell tool that the agent has, including MCP tools such as `lean-ctx_ctx_shell`. A
rule for the built-in shell alone does not stop them.

The clone takes your identity, signing settings and SSH command from the checkout. After
the install, and again before each attempt to publish, the clone gets a new `.git` with
only the expected commits and tag. Settings, refs and other files that the install, the
check or an earlier attempt left in the old one have no effect.

The hooks of the checkout run for the commit, the tag and the push, so the
`pre-push` hook runs as for any other push. The script pushes objects, so the hook reads
their IDs where it would otherwise read the names of local refs. The install and the
check use the clone's own hooks directory, so a hook manager that they start cannot
write into yours. If a variable of the environment names another hooks directory, the
command stops.

Until you confirm, a `git push` in a hook, the install or the check reaches only the
private clone, also if it names `origin` or its address. A push to an address that a hook
writes in another form, or to another repository, is not stopped.

The GitHub Release is created in a temporary repository that holds only the approved
commit, tag and notes. This step holds the token, so it reads none of your Git settings
and runs no hooks. Every step reads its release-it settings from a new directory. Neither
a `release-it` key in the repository's `package.json` nor a file that the check or a hook
leaves beside the clone has an effect on them.

The clone does not copy credential helpers or URL rewrites. If only a conditional include
or the checkout's own configuration sets them, the push cannot sign in: move them to your
global configuration.

Git applies your own URL rewrites (`url.*.insteadOf` and `pushInsteadOf`) to the push,
but not to the step that creates the GitHub Release. The script compares only the address
in `remote.origin.url` with the preview, so a rewrite must not lead to another
repository. If one does, the push arrives there. The script then finds nothing at GitHub,
creates no release and reports `Interrupted publication`. It does not take back the push
to the other repository. An SSH alias for `github.com` has the same effect.

Your global configuration must not set `remote.origin.push`, `remote.origin.pushurl` or
`remote.origin.mirror`, or another `remote.origin.url`. Each of them changes what Git
pushes or where, so the release stops. If only the checkout sets them, they are not used.

To drop a preview, run `bun scripts/release.ts cancel`. A new preview drops the earlier
one as soon as its request is accepted, even if the build then fails. A refused request
changes nothing.

## Propose

`prepare` includes the proposal. To see it alone, without the requirements above:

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

`preview` checks the decision. To check it alone, write it to a file outside the
repository:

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

After `Interrupted publication` or `Conflicting publication`, a part of the release can
already be public. `GitHub request failed` during `publish` leaves this open too. Any
other message below means that this command changed nothing on GitHub. A message that
quotes the output of a failed command shows `[hidden]` in the place of each GitHub token
that the script recognizes.

| Message | What to do |
| --- | --- |
| `Not on main`, `Uncommitted changes`, `Not synchronized` | Bring your checkout to the state of `main` on GitHub. |
| `Release tags differ` | Compare `git tag` with `git ls-remote --tags origin`. Fetch missing tags. Never move a published one. |
| `Unsupported remote` | Set `origin` to the GitHub URL without a user name and password. |
| `Missing credentials` | Run `gh auth login` with an account that can push. |
| `Unsafe environment` | Unset the variable that the message names. It makes Bun print the token. |
| `Missing prerequisite` | Start Docker, install the named program or remove the Git setting that the message names. |
| `Missing prerequisite: Git takes hooks from` | Remove `core.hooksPath` from the environment variables that the message names and run the same command again. A parent `git -c` sets one of them. |
| `Incomplete history` | Run `git fetch --unshallow --tags`. |
| `No release tag` | Run `git fetch --tags`. If the remote has none either, ask the owner. |
| `Stale proposal` | The candidate, the base or the tools changed. Propose again and review the new range. Do not just copy the new digest. |
| `Already released` | The version has a release, a draft or a changelog entry. Propose again. |
| `Invalid request`, `Invalid changes`, `Invalid decision`, `Invalid evidence` | Correct the file. The message names the reason. |
| `Invalid release message` | A hook wrote a secret into the commit message. Correct the hook and preview again. |
| `Invalid version` | Choose one step above the base, as the [policy](#version-policy) says. |
| `No release` | The candidate is already released. Stop. |
| `Stale preview` | `main`, your checkout or the preview changed. Prepare and confirm a new one. |
| `Stale preview` after an interrupted attempt | If the message names `origin`, set it back and publish the same approval. Otherwise run `cancel`. If that is refused too, compare GitHub with the preview by hand and follow [Give up a conflicting release](#give-up-a-conflicting-release). |
| `release-it failed` | The clone does not hold the expected commit or tag. Read the reason in the message, fix it and preview again. |
| `release-it failed: CHANGELOG.md of the release commit differs` | Correct the commit hook or the clean filter that changes the changelog and preview again. |
| `Unknown approval` | No preview has this approval. Prepare a new one. |
| `Interrupted publication`, `GitHub request failed` | Run `publish` with the same approval. It reads GitHub and adds only what is missing. If the message says that `main` moved on right after the push, review the later commits first: the next attempt accepts them. If it keeps saying that GitHub lacks `main` and the tag, the push may go to another repository: check `git ls-remote --get-url origin` and your SSH aliases. |
| `Interrupted publication` with `The saved notes.md differs` | Run `publish` with the same approval. It restores the approved notes. |
| `Interrupted publication` with `GitHub refused to create the release` | Provide a token with `Contents: write` and run `publish` with the same approval. |
| `Unfinished release` | Finish the approved release first: `prepare` returns its approval. |
| `Conflicting publication` | GitHub has another tag or release with this name. Compare both and decide by hand. A part of this release may be public already. If the message names `main`, somebody may have deleted the tag after later commits. To give up, see [below](#give-up-a-conflicting-release). |
| `Already published` | A part is public, so it cannot be cancelled. Finish it with the same approval. |
| `Another release command is running` | Wait for it. The lock of a process that has ended is taken over. |

If `publish` itself was killed, a `git push` that it started can still be running. Wait
until that push has ended before you run `cancel`. Otherwise `cancel` can report success
for a release that arrives on GitHub afterwards.

### Give up a conflicting release

First settle the tag and the release on GitHub by hand. Then delete the directory that
holds the `check.log` named in `checks.log` of the preview. Until then neither `cancel`
nor a new preview gets past the conflict.
