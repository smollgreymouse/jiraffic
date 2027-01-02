# Contributing to jiraffic

Thanks for taking a look at the project.

## Reporting a bug

Open an issue with the **Bug report** template and include:

- your OpenCode version and surface (Desktop/Rune or TUI),
- your Jira type and version (Server / Data Center, auth mode: Basic, PAT, mTLS, SSL verification on/off),
- exact steps to reproduce and what you expected instead,
- logs from the plugin / server part where relevant.

**Never paste credentials, tokens, cookies, or full Jira URLs with embedded auth.** Redact them before posting.

## Proposing a feature

Open an issue with the **Feature request** template first so the design can be discussed. Atlassian Cloud support is intentionally out of scope for v1.

## Development

- No build step: the server/TUI parts are TypeScript loaded by the host's Bun transpiler; the Desktop GUI is plain CommonJS over `@opencode/ui`.
- Run tests from the repository root: `bun test` (pure logic) and `bun run test:gui` (Desktop GUI harness against stubbed host APIs).
- `bun run typecheck` runs `tsc --noEmit`.
- Desktop GUI plugin fields need editor versions in the settings `view.Memo` key (`editors.*.Version()`), otherwise the caret/typing never repaints.
- The Desktop app does not hot-reload GUI plugins in installed builds: after editing `gui/*`, use Settings → Extensions → Plugins → Reload (or restart the app).

## Pull requests

- Keep each PR focused on one logical change.
- Use a conventional-commit style title: `type(scope): summary` (`feat`, `fix`, `docs`, `chore`, `refactor`, `test`).
- Describe what changed and how you verified it. UI changes should include a screenshot or short recording when practical.
- Do not commit generated artifacts, `node_modules`, or secrets.

By contributing, you agree that your contributions are licensed under the MIT License.
