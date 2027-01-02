# jiraffic

**A kanban board for your real Jira Server/Data Center board, right inside OpenCode — every card is a Jira issue and can carry any number of agent sessions.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![OpenCode plugin](https://img.shields.io/badge/OpenCode-plugin-6e56cf)
![Surfaces](https://img.shields.io/badge/surfaces-Desktop%20(Rune)%20%2B%20TUI-2ea44f)

Unlike a 1-session-per-card board, jiraffic maps **1 Jira task → N OpenCode sessions**: create a session for a card or link an existing one, then work the board while agents do the code.

## Why jiraffic

- **Your Jira stays the source of truth.** jiraffic does not keep its own task store: columns, transitions, assignees, sprints and issue links come from the Jira board you already work with.
- **Many sessions per task.** One Jira issue can hold several parallel OpenCode sessions (different agents, different attempts), and every session shows which task it belongs to.
- **Two surfaces, one state.** The board works as a Desktop window with drag & drop and as a keyboard-driven fullscreen TUI route; both read the same server-side state.
- **Agents can reach the same board.** Curated MCP tools (`jira_issue_get`, `jira_board_issues`, `jira_session_create`, …) let the agent read a task and start or link a session for it.

## Features

- Drag & drop across columns; transitions are written straight to Jira.
- Inline board / sprint / assignee pickers with type-to-search; the assignee filter remembers your choice.
- Per-task window: Jira description rendered as markdown, comments, issue links, and linked sessions.
- Settings page for the connection (URL, Basic or PAT, optional mTLS client certificate) and board selection.
- Session ↔ issue links stored server-side, with a `jira` key in session metadata as a backlink; deleting a session cleans the index.
- Credentials never leave the server part: RPC output carries no secrets, and options carry none either.

## Quick start

Requirements:

- [OpenCode](https://github.com/anomalyco/opencode) with Desktop GUI plugin contract `1.20` (e.g. `v2.6.7-fork.2`+) and the TUI/server parts.
- A reachable **Jira Server / Data Center** instance (Atlassian Cloud is intentionally **not supported in v1** — fail-closed detection).

### 1. Install the plugin

```sh
opencode plugin add github:smollgreymouse/jiraffic
```

Or install from a local clone:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [{ "package": "/path/to/jiraffic" }]
}
```

and run `bun install` inside the plugin folder (the TUI part needs its pinned `solid-js` / `@opentui/*` resolvable).

### 2. Connect to Jira

Easiest: the Desktop plugin's **Settings → Jiraffic** page — instance URL plus Basic auth or a PAT, and optional client certificate/key PEM paths or contents for mTLS portals (the socket field accepts either a PEM file path or inline PEM content).

Headless, the plugin's own contract is entirely from the environment:

- `JIRA_URL` — base URL of the instance
- `JIRA_TOKEN` (or `JIRA_PERSONAL_TOKEN`) — PAT → auth mode `pat`
- `JIRA_USERNAME` + `JIRA_PASSWORD` — Basic auth
- `JIRA_SSL_VERIFY` — `false` disables TLS verification for the exact origin only
- `JIRA_CLIENT_CERT` + `JIRA_CLIENT_KEY` — PEM file paths for mTLS portals (a Jira behind an Apache that requires client certificates)

For NSS-backed identities (e.g. a client certificate kept in the NSS database `~/.pki/nssdb`), export the identity once with the helper — it reads the `JIRA_CLIENT_CERT_NSS` nickname from a Jira MCP env file (pass the path as the first argument, default `~/.config/harr/mcp/jira.env`):
`python3 scripts/export-nss-client-cert.py` → writes `~/.config/opencode/jiraffic/certs/client-cert.pem` and `client-key.pem`, then point the two fields at those paths.

### 3. Open the board

- **Desktop (Rune)** — `View → Jiraffic` window, or the **Jiraffic** pill in the titlebar. Pick a board from the toolbar or Settings.
- **TUI** — the `/jira-board` slash command opens the fullscreen board (keyboard-driven board, task details, transitions).

## Configuration surface

- One global connection per OpenCode server; credentials are stored server-side (plugin KV) and never leave the server part.
- One globally selected board (+ optional sprint / extra JQL), chosen from the board toolbar or Settings.
- Sessions are linked via server-side plugin storage (authoritative index) and a `jira` key in session metadata (derived backlink). Deleting a session cleans the index via `session.deleted`.

## RPC

All data flows through `POST /api/rpc/jira/<method>` (see `rpc/index.ts`): `conn.get/set/clear`, `boards.list`, `board.select`, `board.get`, `board.selection`, `board.issues`, `issue.get/transitions/transition`, `mapping.sessions/counts`, `session.create/link/unlink`, plus the `rpc.jira.changed` event.

## Agent tools (MCP)

Jira data tools are exposed through an MCP proxy (`src/mcp/`, entry `src/mcp/server.ts`) that spawns the Harr-managed Atlassian MCP server (`uvx mcp-atlassian==0.25.2`) and curates its output into compact text. Jiraffic's own Jira client stays the UI path; the MCP proxy never caches Jira data.

Curated tools (`issue_get`, `issue_transitions`, `issue_transition`, `board_list`, `board_get`, `board_issues`) are available in two forms:

- **Direct MCP + plugin (OpenCode):** the plugin registers the `jira` MCP server as a local stdio child through `ctx.mcp.transform`, so the agent sees `jira_issue_get`, `jira_board_issues`, etc. The plugin keeps the stateful session tools plain: `jira_session_create {issueKey, directory?, title?, agent?}`, `jira_session_link {issueKey, sessionID}`, `jira_session_unlink {sessionID}`.
- **LeanCTX tools + plugin (ZCode/Harr):** the plugin also serves a loopback Streamable-HTTP endpoint on `127.0.0.1:47921/mcp` (override with `JIRAFFIC_MCP_PORT` or the `jira.mcpPort` option — if you change it, update `.harr/mcp.json` too and re-run `harr mcp project trust`). The repo ships `.harr/mcp.json` declaring that endpoint as the `jiraffic` extension; trust it once with `harr mcp project trust` (and again after any edit to the manifest, which changes its digest). Tools are then discovered/called through `ctx_tools` as `jiraffic::issue_get`, etc. Headless: `bun src/mcp/server.ts --http --port 47921 --env-file <env>`.

Session links and the selected board are read best-effort from the running plugin over its HTTP RPC (`/api/rpc/jira/...`); without the plugin, `issue_get` simply omits linked sessions and `board_issues` requires an explicit `boardId`. Secrets never enter the MCP manifest or logs; the child process gets credentials through its environment only.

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

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately rather than in a public issue.

## License

[MIT](LICENSE)
