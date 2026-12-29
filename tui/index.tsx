import { JIRA_RPC_ID } from "../rpc/index"
import { BoardView } from "./board"

/**
 * TUI part of the jira plugin: a fullscreen board route + slash command.
 * Bare default export (no @opencode/plugin import) — the host loader only needs
 * `{ id, setup }`, which keeps this package free of a runtime dependency on it.
 */

export default {
  id: JIRA_RPC_ID,
  setup(context) {
    context.ui.router.register({
      name: "jira-board",
      render: () => <BoardView context={context} />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "jira.board.open",
          title: "Open Jiraffic board",
          group: "Jiraffic",
          palette: true,
          slash: { name: "jira-board" },
          run() {
            context.ui.router.navigate({ type: "plugin", name: "jira-board" })
          },
        },
      ],
    }))
  },
}
