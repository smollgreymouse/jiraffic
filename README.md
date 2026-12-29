# jiraffic

OpenCode plugin: a Teama-style kanban board backed by a **real Jira Server/Data Center** board. Unlike Teama (1 session == 1 card), here **1 Jira task == N sessions**: a card is the Jira issue, and any number of OpenCode sessions can be created for or linked to it.

Runs in both OpenCode surfaces:

- **Desktop (Rune)** — `View → Jiraffic` window (also a **Jiraffic** pill in the titlebar) with drag&drop between columns, inline board/sprint/assignee pickers with type-to-search, a per-task window with Jira description (markdown), comments, issue links and sessions, and a settings page for login and board selection.
- **TUI** — fullscreen `/jira-board` route (keyboard-driven board, task details, transitions).

## Install

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [{ "package": "/path/to/jiraffic" }]
}
```

Then run `bun install` inside the plugin folder (the TUI part needs its pinned `solid-js` / `@opentui/*` resolvable), or use the folder after cloning with dependencies installed.

## Jira login (Server/DC)

Set up in the Desktop plugin's `Settings → Jiraffic` page (URL + Basic or PAT, plus optional client certificate/key PEM paths or contents for mTLS portals), or headless via env — the plugin's own contract, entirely from the environment:

- `JIRA_URL` — base URL of the instance
- `JIRA_TOKEN` (or `JIRA_PERSONAL_TOKEN`) — PAT → auth mode `pat`
- `JIRA_USERNAME` + `JIRA_PASSWORD` — Basic auth
- `JIRA_SSL_VERIFY` — `false` disables TLS verification for the exact origin only
- `JIRA_CLIENT_CERT` + `JIRA_CLIENT_KEY` — PEM file paths for mTLS portals (a Jira behind an Apache that requires client certificates); the socket field accepts either a PEM file path or inline PEM content

For NSS-backed identities (e.g. a client certificate kept in the NSS database `~/.pki/nssdb`), export the identity once with the helper — it reads the `JIRA_CLIENT_CERT_NSS` nickname from a Jira MCP env file (pass the path as the first argument, default `~/.config/harr/mcp/jira.env`):
`python3 scripts/export-nss-client-cert.py` → writes `~/.config/opencode/jiraffic/certs/client-cert.pem` and `client-key.pem`, then point the two fields at those paths.

Atlassian Cloud is intentionally **not supported in v1** (fail-closed detection).

## Configuration surface

- One global connection per OpenCode server; credentials are stored server-side (plugin KV) and never leave the server part (RPC output carries no secrets; options carry no secrets either).
- One globally selected board (+ optional sprint / extra JQL), chosen from the board toolbar or Settings.
- Sessions are linked via server-side plugin storage (authoritative index) and a `jira` key in session metadata (derived backlink). Deleting a session cleans the index via `session.deleted`.

## RPC

All data flows through `POST /api/rpc/jira/<method>` (see `rpc/index.ts`): `conn.get/set/clear`, `boards.list`, `board.select`, `board.get`, `board.issues`, `issue.get/transitions/transition`, `session.create/link/unlink`, plus the `rpc.jira.changed` event.

## Agent tools

The server part also registers tools an OpenCode agent can call:

- `jira_issue_get {key}` — summary, full description, status, assignee, comments, linked issues (with URLs), available workflow transitions and linked sessions
- `jira_issue_transition {key, transitionId? | status?}` — move a task through its workflow (transitions that require form fields are refused with an explanation)
- `jira_board_issues {jql?, limit?}` — issues on the selected board with status, assignee and linked-session counts
- `jira_session_create {issueKey, directory?, title?, agent?}` — create a new session linked to the issue
- `jira_session_link {issueKey, sessionID}` / `jira_session_unlink {sessionID}` — link or unlink an existing session

## CLI helper

```sh
node scripts/jira-cli.mjs conn.get
node scripts/jira-cli.mjs boards.list
node scripts/jira-cli.mjs board.select '{"boardID":861}'
node scripts/jira-cli.mjs board.issues
```

## Development notes

- No build step: the server/TUI parts are TypeScript loaded by the host's Bun transpiler; the Desktop GUI is plain CommonJS over `@opencode/ui`.
- `bun test` runs the pure-logic units (`gui/lib/*.test.mjs`, `src/*.test.ts`).
- `bun run test:gui` runs the GUI harness (`scripts/gui-harness.mjs`): renders the Desktop half against stubbed host APIs and fails on reference/runtime errors before you reload it in Rune.
- Hot reload of the TUI part re-runs setup, but the visible screen may keep stale pixels until the TUI restarts (host limitation observed on v2.6.7-fork.2).
- Desktop GUI plugin fields need editor versions in the settings `view.Memo` key (`editors.*.Version()`), otherwise the caret/typing never repaints.
- The Desktop app does not hot-reload GUI plugins in installed builds: after editing `gui/*`, use Settings → Extensions → Plugins → Reload (or restart the app).
