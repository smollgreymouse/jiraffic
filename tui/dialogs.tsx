import type { jiraRpc } from "./board"

export interface Dialogs {
  alert(options: { title: string; message: string }): Promise<void>
  confirm(options: { title: string; message: string }): Promise<boolean | undefined>
  prompt(options: { title: string; description?: string; placeholder?: string; value?: string }): Promise<string | undefined>
  select<Value>(options: {
    title: string
    options: readonly { title: string; description?: string; value: Value }[]
    current?: Value
  }): Promise<Value | undefined>
}

type SessionRow = { id: string; title?: string; directory?: string; archived?: boolean }

export async function pickBoardDialog(
  context: { ui: { dialog: Dialogs } },
  rpc: ReturnType<typeof jiraRpc>,
): Promise<boolean> {
  const result = await rpc["boards.list"]({})
  const boards = result.boards ?? []
  if (boards.length === 0) {
    await context.ui.dialog.alert({ title: "No boards", message: "The Jira account has no visible agile boards." })
    return false
  }
  const picked = await context.ui.dialog.select({
    title: "Select board",
    options: boards.map((board) => ({
      title: board.name,
      description: board.projectKey,
      value: board.id,
    })),
  })
  if (!picked) return false
  await rpc["board.select"]({ boardID: picked, sprintID: null, jql: null })
  return true
}

export async function pickSprintDialog(
  context: { ui: { dialog: Dialogs } },
  rpc: ReturnType<typeof jiraRpc>,
  sprints: { id: number; name: string; state?: string }[],
  current: number | null,
  boardID: number | null,
): Promise<boolean> {
  if (!boardID) return false
  if (!sprints || sprints.length === 0) {
    await context.ui.dialog.alert({ title: "No sprints", message: "This board has no active or future sprints." })
    return false
  }
  const picked = await context.ui.dialog.select({
    title: "Sprint filter",
    current: current ?? undefined,
    options: [
      { title: "All board issues", value: 0 },
      ...sprints.map((sprint) => ({
        title: sprint.name,
        description: sprint.state,
        value: sprint.id,
      })),
    ],
  })
  if (picked === undefined) return false
  await rpc["board.select"]({ boardID, sprintID: picked === 0 ? null : picked, jql: null })
  return true
}

async function listSessions(context: { client: unknown }, directory: string): Promise<SessionRow[]> {
  const client = context.client as { session?: { list?: (options: Record<string, unknown>) => Promise<{ data?: unknown[] }> } }
  const list = client.session?.list
  if (typeof list !== "function") return []
  try {
    const page = await list({ directory, limit: 100 })
    const rows = Array.isArray(page?.data) ? page.data : []
    return rows.filter((row): row is SessionRow => Boolean(row && typeof (row as SessionRow).id === "string"))
  } catch {
    return []
  }
}

export async function pickLinkSessionDialog(
  context: { ui: { dialog: Dialogs }; location?: { directory?: string } },
  exclude: Set<string>,
): Promise<string | null> {
  const directory = context.location?.directory
  if (!directory) return null
  const sessions = (await listSessions(context, directory)).filter((session) => !exclude.has(session.id))
  if (sessions.length === 0) {
    await context.ui.dialog.alert({ title: "Nothing to link", message: "No unlinked sessions in this workspace." })
    return null
  }
  const picked = await context.ui.dialog.select({
    title: "Link session",
    options: sessions.map((session) => ({
      title: session.title || session.id,
      description: session.directory,
      value: session.id,
    })),
  })
  return picked ?? null
}

export async function pickUnlinkSessionDialog(
  context: { ui: { dialog: Dialogs } },
  sessions: { sessionID: string; title?: string; archived?: boolean; missing?: boolean }[],
): Promise<string | null> {
  const linked = sessions.filter((session) => !session.missing)
  if (linked.length === 0) {
    await context.ui.dialog.alert({ title: "No linked sessions", message: "This task has no linked sessions yet." })
    return null
  }
  const picked = await context.ui.dialog.select({
    title: "Unlink session",
    options: linked.map((session) => ({
      title: session.title || session.sessionID,
      description: session.archived ? "archived" : undefined,
      value: session.sessionID,
    })),
  })
  return picked ?? null
}
