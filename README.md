# dsh-session-reset

Edit a user message and send it again by **branching** the DeepSeek Harness session at that input's previous reply — then the branch replaces the current session.

A pencil action (tooltip “编辑”) appears on every user message. Clicking it replaces that bubble in place with an inline editor prefilled with the message text — the conversation does not open a modal dialog. On “发送” the plugin looks up the fork boundary (just before the turn containing that input), forks the session there with the built-in `sessions.fork` API, **rolls back the files changed by the discarded turns to their state at that boundary**, sends the edited text in the new branch through the ordinary prompt path, switches the view to the branch, and archives the source session so the branch takes its place.

## Requirements

- DeepSeek Harness `>=0.3.0-rc.4 <0.5.0-0`.

## Install

From the DSH plugin market once listed, or directly from this repository:

```sh
dsh plugin add github:wengyirong/dsh-session-reset
```

Or in the Desktop **Plugins** page, add a plugin from a GitHub source / local directory (this repository root).

## Usage

1. Hover a user message in the conversation; click the pencil icon in its action row (tooltip: 编辑).
2. The message bubble turns into an inline editor in the conversation flow, prefilled with that message's text. Edit it; 取消 or Esc closes the editor and restores the bubble, Ctrl/Cmd+Enter sends.
3. Click 发送. The view switches to the new branch: inherited history up to the previous reply, then the edited input and its new reply. The harness’s “以上为继承的历史消息” divider is hidden in this branch. Files created/modified/deleted by the edited turn and every later turn are restored to their content at the fork boundary before the edited prompt is sent.

## File rollback

- **File tools** (`write` / `edit` / `apply_patch` / `str_replace_editor` / any `ctx.fs` write, edit or delete): the host captures the file’s whole content before the first mutation of that path in each turn. Captures are content-addressed under `$DSH_HOME/session-reset/` (`blobs/`, `sessions/`).
- **Shell commands** (`bash` / `pwsh` / `terminal`): before the first shell call of a turn the host takes a whole-workspace baseline (regular files under the session working directory, skipping VCS/dependency/build directories such as `.git`, `node_modules`, `dist`, `build`, and files larger than 8 MiB; up to 4,000 files / 64 MiB). Snapshots live under `$DSH_HOME/session-reset/snapshots/`. Baselines are capped: if a workspace is too large to snapshot, only file-tool edits are rolled back for that turn.
- On reset the host picks, for every path mutated after the fork boundary, the earliest pre-image after that boundary: existing files are rewritten only when their current bytes differ, files that did not exist at the boundary are deleted. Files under skipped heavy/VCS directories are never touched or snapshotted.
- Resets inside a branch created by this plugin keep working across the fork boundary: the host records a lineage link (`$DSH_HOME/session-reset/lineage.json`) so captures from the source session’s inherited prefix remain available to later resets in the branch.
- Rollback runs after the branch is forked and **before** the edited prompt is sent. If the rollback request fails, the unused branch is archived and the inline editor shows “文件回退失败，未发送修改后的消息，请稍后重试”; partial failures (e.g. a locked file) are logged to the console.

## How it works

- **Host** (`index.js`):
  - `GET /plugins/dsh-session-reset/fork-point?sessionId=…&messageId=…` is a read-only route. It finds the `user/message` carrying `messageId` in the session log, walks back from the `turn/start` that opened the edited input's turn past trailing queued-input splices (`agent/inbox/spliced`), step starts and user messages, and returns the seq of the last settled event (a completed `turn/end` or a session-level event) — the fork inherits only completed turns and never an open turn tail or a pending queued input — as `{ ok, atSeq, targetSeq }`.
  - `POST /plugins/dsh-session-reset/rollback` with `{ sessionId, messageId, childId? }` computes the same boundary and restores the files changed after it, returning `{ ok, atSeq, restored, deleted, failed }`; `childId` is recorded as a lineage link to the source. It also listens to `tools/pre-execute` and `fs/*-intent` events to capture pre-images. Both routes check Host/Origin on the loopback web server.
- **Client** (`client.js`): the inline editor (rendered in the message-source seat above the bubble, with the original bubble and action row hidden while editing) collects the edited text. On submit it calls the built-in `ctx.sessions.fork({ sessionId, atSeq, increaseTitle: false })` to branch just before that turn, calls the rollback route with the new child id, retains the branch and sends the edited text with `binding.session.prompt([{ type: 'text', text }], 'queue')` (normal runtime context and a new turn follow), switches the main view with `ctx.uiWorkspace.openSession(childId)`, and archives the source session with `ctx.workspaces.archiveSession(sessionId)` so the branch replaces it in the sidebar. The child id is recorded in localStorage as a branch created by this plugin; while such a branch is shown, its outermost chat flow gets a `data-dsh-session-reset` marker and CSS hides the inherited-history divider there (and any empty completed-turn group left at the seam by older branches), so the reset conversation reads as one continuous thread.

## Limitations

- Branching is the built-in fork: the branch is a new Session id. “Replacing the current session” means switching the view to the branch and archiving the source session; the source stays in the archive and can be restored from there.
- The branch is a seeded fork; Chat’s “以上为继承的历史消息 / Inherited history above” divider is hidden only inside branches this plugin created. Other forked sessions keep the default divider.
- The fork boundary sits before the edited input’s turn on a settled event (never on a queued `agent/inbox/spliced`), so the inherited prefix ends on closed turns and carries no pending queued input: the harness adds no synthetic `turn/end {kind:'forked'}` there (no stray “已完成，用时 x 秒” row at the seam), and the branch does not replay old queued messages on wake-up (a single resend sends exactly once).
- Only **user-authored** messages can be edited; only their **text** blocks are kept and resent (images/attachments on the original message are not carried over).
- The inherited title comes from the last title event before the fork boundary; a title generated after that reply is not part of the branch.
- Editing an input that has nothing before its turn (the very first turn of a session with no preceding events) returns `fork-unavailable`.
- File rollback covers `ctx.fs` file-tool mutations always, and shell-command mutations through per-turn workspace baselines. Baselines skip VCS/dependency/build directories (`.git`, `node_modules`, `dist`, `build`, …), files larger than 8 MiB, and whole workspaces over 4,000 files / 64 MiB; changes there or in skipped directories are not restored. Rolling back restores the whole snapshotted workspace to its boundary state, so manual edits to tracked workspace files made after the boundary are also reverted, and shell-created files under the workspace that are absent from the baseline are removed.
- If the branch was created but sending failed, the editor says so; send manually from the new branch's composer. Files have already been rolled back at that point.
- UI strings are Chinese; plugin metadata title/description are localized (zh/en).

## License

MIT
