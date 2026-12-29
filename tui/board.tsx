import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { JiraRpc, type BoardIssue } from "../rpc/index"
import { DetailView, type DetailData } from "./detail"
import { pickBoardDialog, pickLinkSessionDialog, pickSprintDialog, pickUnlinkSessionDialog, type Dialogs } from "./dialogs"

const COLUMN_WIDTH = 26
const VISIBLE_COLUMNS = 4

type HostContext = {
  client: unknown
  keymap: { layer(factory: () => unknown): unknown }
  location?: { directory?: string }
  theme: { background: { base: string }; text: { base: string; muted: string } }
  ui: {
    dialog: Dialogs
    router: { navigate(route: Record<string, unknown>): void; register(options: unknown): void }
  }
}

/** Build the typed-by-contract RPC client for this plugin. */
export function jiraRpc(context: HostContext) {
  const raw = context.client as { rpc: (definition: unknown) => Record<string, (input?: unknown) => Promise<unknown>> }
  const client = raw.rpc(JiraRpc) as unknown as {
    "conn.get": (input?: unknown) => Promise<Record<string, unknown>>
    "board.get": (input?: unknown) => Promise<{ board?: BoardData["board"]; columns?: BoardData["columns"]; sprints?: BoardData["sprints"]; selected?: BoardData["selected"] }>
    "board.issues": (input?: unknown) => Promise<{ issues?: BoardIssue[]; counts?: Record<string, number>; selected?: BoardData["selected"] }>
    "issue.get": (input: { key: string }) => Promise<{ issue?: BoardIssue; transitions?: DetailData["transitions"]; sessions?: DetailData["sessions"] }>
    "issue.transitions": (input: { key: string }) => Promise<{ transitions?: DetailData["transitions"] }>
    "issue.transition": (input: { key: string; transitionId: string }) => Promise<{ ok?: boolean; error?: string }>
    "boards.list": (input?: unknown) => Promise<{ boards?: { id: number; name: string; projectKey?: string }[] }>
    "board.select": (input: { boardID: number; sprintID?: number | null; jql?: string | null }) => Promise<{ ok?: boolean }>
    "session.create": (input: { issueKey: string; directory: string }) => Promise<{ sessionID?: string }>
    "session.link": (input: { issueKey: string; sessionID: string }) => Promise<{ ok?: boolean }>
    "session.unlink": (input: { sessionID: string }) => Promise<{ ok?: boolean }>
    events: { on: (name: string, handler: () => void) => () => void }
  }
  return client
}

type BoardData = {
  board: { id: number; name: string; type?: string } | null
  columns: { name: string; statuses: { id: string; name: string }[] }[]
  sprints: { id: number; name: string; state?: string }[]
  selected: { boardID: number; sprintID: number | null; jql: string | null } | null
  issues: BoardIssue[]
  counts: Record<string, number>
}

const EMPTY: BoardData = { board: null, columns: [], sprints: [], selected: null, issues: [], counts: {} }

export function groupByColumns(issues: BoardIssue[], columns: BoardData["columns"]): BoardIssue[][] {
  const lists = columns.map(() => [] as BoardIssue[])
  const orphans: BoardIssue[] = []
  for (const issue of issues) {
    const statusID = issue.status?.id ?? ""
    const index = columns.findIndex((column) => statusID && column.statuses.some((status) => status.id === statusID))
    if (index >= 0) lists[index].push(issue)
    else orphans.push(issue)
  }
  return [...lists, orphans]
}

export function BoardView(props: { context: HostContext }) {
  const context = props.context
  const rpc = jiraRpc(context)
  const theme = context.theme

  const [data, setData] = createSignal<BoardData>(EMPTY)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [mode, setMode] = createSignal<"board" | "detail">("board")
  const [sel, setSel] = createSignal({ col: 0, row: 0 })
  const [detail, setDetail] = createSignal<DetailData | null>(null)
  const [detailLoading, setDetailLoading] = createSignal(false)
  const [detailError, setDetailError] = createSignal("")

  const groups = () => groupByColumns(data().issues, data().columns)

  async function load() {
    setLoading(true)
    setError("")
    try {
      const boardGet = await rpc["board.get"]({})
      const issuesGet = await rpc["board.issues"]({})
      setData({
        board: boardGet.board ?? null,
        columns: boardGet.columns ?? [],
        sprints: boardGet.sprints ?? [],
        selected: boardGet.selected ?? null,
        issues: issuesGet.issues ?? [],
        counts: issuesGet.counts ?? {},
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
    setSel((current) => ({ col: clampIndex(current.col, groups().length), row: current.row }))
    clampSelection()
  }

  function clampIndex(value: number, max: number): number {
    if (max <= 0) return 0
    return Math.max(0, Math.min(value, max - 1))
  }

  function clampSelection() {
    setSel((current) => {
      const col = clampIndex(current.col, groups().length)
      const rows = groups()[col]?.length ?? 0
      return { col, row: rows === 0 ? 0 : clampIndex(current.row, rows) }
    })
  }

  function moveSelection(dc: number, dr: number) {
    setSel((current) => {
      const col = clampIndex(current.col + dc, groups().length)
      const rows = groups()[col]?.length ?? 0
      return { col, row: rows === 0 ? 0 : clampIndex(current.row + dr, rows) }
    })
  }

  function issueForAction(): BoardIssue | null {
    if (mode() === "detail") return detail()?.issue ?? null
    return groups()[sel().col]?.[sel().row] ?? null
  }

  async function loadDetail(issueKey: string) {
    setDetailLoading(true)
    setDetailError("")
    try {
      const result = await rpc["issue.get"]({ key: issueKey })
      if (result.issue) setDetail({ issue: result.issue, transitions: result.transitions ?? [], sessions: result.sessions ?? [] })
    } catch (cause) {
      setDetailError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setDetailLoading(false)
    }
  }

  function openDetail() {
    const issue = groups()[sel().col]?.[sel().row]
    if (!issue) return
    setMode("detail")
    void loadDetail(issue.key)
  }

  async function transition(issueKey: string) {
    const transitions = (await rpc["issue.transitions"]({ key: issueKey })).transitions ?? []
    if (transitions.length === 0) {
      await context.ui.dialog.alert({ title: "No transitions", message: `${issueKey} has no available transitions.` })
      return
    }
    const picked = await context.ui.dialog.select({
      title: `Move ${issueKey}`,
      options: transitions.map((transition) => ({
        title: transition.name,
        description: transition.to?.name,
        value: transition.id,
      })),
    })
    if (!picked) return
    const result = await rpc["issue.transition"]({ key: issueKey, transitionId: picked })
    if (!result.ok) {
      await context.ui.dialog.alert({ title: "Transition rejected", message: result.error ?? "unknown error" })
    }
    await load()
    if (mode() === "detail") await loadDetail(issueKey)
  }

  async function createSession(issueKey: string) {
    const directory = context.location?.directory
    if (!directory) {
      await context.ui.dialog.alert({ title: "No directory", message: "Current route has no workspace directory." })
      return
    }
    await rpc["session.create"]({ issueKey, directory })
    await load()
    if (mode() === "detail") await loadDetail(issueKey)
  }

  async function linkSession(issueKey: string) {
    const exclude = new Set((detail()?.sessions ?? []).map((session) => session.sessionID))
    const sessionID = await pickLinkSessionDialog(context, exclude)
    if (!sessionID) return
    await rpc["session.link"]({ issueKey, sessionID })
    await loadDetail(issueKey)
    await load()
  }

  async function unlinkSession(issueKey: string) {
    const sessions = detail()?.sessions ?? []
    const sessionID = await pickUnlinkSessionDialog(context, sessions)
    if (!sessionID) return
    await rpc["session.unlink"]({ sessionID })
    await loadDetail(issueKey)
    await load()
  }

  onMount(() => {
    const unsubscribe = rpc.events.on("changed", () => {
      void load()
    })
    onCleanup(unsubscribe)
    void load()
  })

  context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Jiraffic: back",
        run() {
          if (mode() === "detail") setMode("board")
          else context.ui.router.navigate({ type: "home" })
        },
      },
      { bind: "left", title: "Jiraffic: previous column", run: () => mode() === "board" && moveSelection(-1, 0) },
      { bind: "right", title: "Jiraffic: next column", run: () => mode() === "board" && moveSelection(1, 0) },
      { bind: "down", title: "Jiraffic: next issue", run: () => mode() === "board" && moveSelection(0, 1) },
      { bind: "up", title: "Jiraffic: previous issue", run: () => mode() === "board" && moveSelection(0, -1) },
      {
        bind: "return",
        title: "Jiraffic: task details",
        run: () => mode() === "board" && openDetail(),
      },
      {
        bind: "m",
        title: "Jiraffic: move task",
        run: () => {
          const issue = issueForAction()
          if (issue) void transition(issue.key)
        },
      },
      {
        bind: "c",
        title: "Jiraffic: create session",
        run: () => {
          const issue = issueForAction()
          if (issue) void createSession(issue.key)
        },
      },
      {
        bind: "l",
        title: "Jiraffic: link session",
        run: () => {
          if (mode() === "detail" && detail()?.issue) void linkSession(detail()!.issue.key)
        },
      },
      {
        bind: "u",
        title: "Jiraffic: unlink session",
        run: () => {
          if (mode() === "detail" && detail()?.issue) void unlinkSession(detail()!.issue.key)
        },
      },
      {
        bind: "b",
        title: "Jiraffic: select board",
        run: () => {
          void (async () => {
            if (await pickBoardDialog(context, rpc)) await load()
          })()
        },
      },
      {
        bind: "s",
        title: "Jiraffic: sprint filter",
        run: () => {
          void (async () => {
            const current = data()
            if (await pickSprintDialog(context, rpc, current.sprints, current.selected?.sprintID ?? null, current.selected?.boardID ?? null)) {
              await load()
            }
          })()
        },
      },
      { bind: "r", title: "Jiraffic: refresh", run: () => void load() },
    ],
  }))

  const visibleStart = () => {
    const col = sel().col
    return Math.max(0, Math.min(col - Math.floor(VISIBLE_COLUMNS / 2), Math.max(0, groups().length - VISIBLE_COLUMNS)))
  }

  return (
    <box flexGrow={1} flexDirection="column" backgroundColor={theme.background.base}>
      <Show
        when={!loading()}
        fallback={
          <box paddingTop={1} paddingLeft={2} flexDirection="column">
            <text fg={theme.text.muted}>loading jira board…</text>
          </box>
        }
      >
        <Show
          when={!error()}
          fallback={
            <box paddingTop={1} paddingLeft={2} flexDirection="column">
              <text fg={theme.text.base}>jira board error</text>
              <text fg={theme.text.muted}>{error()}</text>
              <text fg={theme.text.muted}>press r to retry</text>
            </box>
          }
        >
          <Show
            when={data().selected}
            fallback={
              <box paddingTop={1} paddingLeft={2} flexDirection="column">
                <text fg={theme.text.base}>No board selected</text>
                <text fg={theme.text.muted}>press b to select a board</text>
              </box>
            }
          >
            <Show
              when={mode() === "board"}
              fallback={<DetailView data={detail()} loading={detailLoading()} error={detailError()} theme={theme} />}
            >
              <box flexDirection="row" paddingLeft={1} paddingTop={1} flexGrow={1}>
                <For each={groups().slice(visibleStart(), visibleStart() + VISIBLE_COLUMNS)}>
                  {(issues) => <ColumnView issues={issues} sel={sel()} theme={theme} counts={data().counts} />}
                </For>
                <box flexDirection="column" paddingLeft={1}>
                  <text fg={theme.text.muted}>
                    {data().board ? `${data().board.name}` : ""}{" "}
                    {groups().length > VISIBLE_COLUMNS
                      ? `(cols ${visibleStart() + 1}-${Math.min(visibleStart() + VISIBLE_COLUMNS, groups().length)}/${groups().length})`
                      : ""}
                  </text>
                  <text fg={theme.text.muted}>enter details · m move · c session · b board · s sprint · r refresh · esc home</text>
                </box>
              </box>
            </Show>
          </Show>
        </Show>
      </Show>
    </box>
  )
}

function ColumnView(props: {
  issues: BoardIssue[]
  sel: { col: number; row: number }
  theme: { text: { base: string; muted: string } }
  counts: Record<string, number>
}) {
  return (
    <box width={COLUMN_WIDTH} shrink={false} flexDirection="column" paddingRight={1}>
      <text fg={props.theme.muted}>{props.issues.length} issues</text>
      <For each={props.issues}>
        {(issue, row) => (
          <text fg={props.sel.row === row() ? props.theme.base : props.theme.muted}>
            {props.sel.row === row() ? "› " : "  "}
            {issue.key} {issue.summary.slice(0, COLUMN_WIDTH - 12)} [{props.counts[issue.key] ?? 0}s]
          </text>
        )}
      </For>
    </box>
  )
}
