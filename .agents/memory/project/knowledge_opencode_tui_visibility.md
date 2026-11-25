---
name: OpenCode TUI visibility of plugin output
description: Why plugin messages and commands can be invisible in the OpenCode 2.4.1 TUI, and which TUI slots and navigation a plugin can use.
metadata:
  type: reference
  modified: 2026-11-25
---

## Confirmed fact

- A synthetic message posted with `POST /api/session/{id}/synthetic` is drawn
  in the TUI only through its `description`, and the TUI shows the
  `description`, not the `text`. Without a `description` the message is
  invisible to the user, although the model still reads `text`. The body also
  takes `resume` (`false` keeps the session idle) and `delivery`
  (`steer` | `queue`).
- A TUI keymap layer whose commands should appear in the command palette and
  in the `/` list must declare `mode: "global"`. Without it the command exists
  (dispatch works) but is not listed.
- TUI slots a plugin can render into include `sidebar.content`,
  `sidebar.footer`, `session.composer.top`, `prompt.footer.status`,
  `session.panel` and `app`; nothing can be inserted into the message list.
  Slots render only from a `.tsx` entry using `@opentui/solid` and
  `solid-js`. The sidebar shows only when the terminal is wider than 120
  columns and not in child sessions.
- `ui.router.navigate({ type: "session", sessionID })` switches the TUI to a
  session of another directory.

## Why

In the first live run the user saw nothing in the main chat although the
runtime had posted every summary, because the summaries carried a fixed label as
`description`. The palette command recommended in the README was not listed.

## How to apply

Give every user-facing synthetic message a short readable `description` that
carries the phrase itself. Declare `mode: "global"` on command layers. Plan TUI
blocks for the slots above and keep a non-sidebar fallback for narrow
terminals.

Sources: the synthetic and keymap findings were reproduced on a probe plugin in
an isolated OpenCode 2.4.1 TUI and fixed in commit `934370c`; slot and
navigation facts come from the same probe and the TUI typings; 2026-11-25. Not
yet confirmed on the developer's own TUI: the questions panel and mouse clicks
in the sidebar.
