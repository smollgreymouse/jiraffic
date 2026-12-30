import { JiraRpc } from "../rpc/index.js"
import { sanitizeError, siteIdFromUrl } from "./jira/auth.js"
import {
  getBoard,
  getBoardIssues,
  getBoardSprints,
  getBoardViewConfig,
  boardColumns,
  columnsFromIssues,
  listBoards,
  type BoardViewConfig,
} from "./jira/agile.js"
import { doTransition, getIssue, getTransitions } from "./jira/issues.js"
import type { BoardIssue } from "../rpc/index.js"
import {
  clearConn,
  clientFor,
  loadStatus,
  loadStoredConn,
  publicConn,
  readCertValue,
  resolveProfile,
  saveConn,
  saveStatus,
  testConnection,
  type ResolvedProfile,
  type Storage,
} from "./conn.js"
import { addSession, isNotFound, jiraMetaFromMetadata, listSessions, removeSession, setJiraMetadata } from "./mapping.js"

type SessionInfoLite = {
  id: string
  title?: string
  archived?: boolean
  metadata?: Record<string, unknown>
  location?: { directory?: string }
}

type SessionDomain = {
  get(input: { sessionID: string }): Promise<SessionInfoLite>
  create(input: {
    title: string
    location: { directory: string }
    metadata?: Record<string, unknown>
    agent?: string
    model?: Record<string, unknown>
  }): Promise<SessionInfoLite>
  update(input: {
    sessionID: string
    title?: string
    metadata?: Record<string, unknown>
    archived?: boolean
  }): Promise<unknown>
}

type ToolSpec = {
  name: string
  description: string
  input: Record<string, unknown>
  execute(raw: unknown, context: { sessionID?: string }): Promise<{ content: string }>
}

type PluginCtx = {
  options: { jira?: Record<string, unknown> }
  storage: Storage
  session: SessionDomain
  rpc: {
    register(
      definition: unknown,
      handlers: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>>,
    ): Promise<{ events: { emit(name: string, data?: unknown): Promise<void> } }>
  }
  event: {
    subscribe(options: { types: readonly string[]; signal: AbortSignal }): AsyncIterable<{ type: string; data?: unknown }>
  }
  tool: {
    transform(render: (editor: { add(spec: ToolSpec): void }) => void): Promise<unknown>
  }
}

type BoardSelection = { boardID: number; sprintID: number | null; jql: string | null; quickFilterIDs: string[] }

const SELECTION_KEY = "board"

const plugin = {
  id: "jira",
  async setup(ctx: PluginCtx) {
    const registration = await ctx.rpc.register(JiraRpc, {
      "conn.get": async () => publicConn(await resolveProfile(ctx), await loadStatus(ctx)),

      "conn.set": async (raw) => {
        const input = raw as {
          url: string
          authMode: "basic" | "pat"
          username?: string
          password?: string
          token?: string
          sslVerify?: boolean
          cert?: string
          key?: string
        }
        const certPem = readCertValue(input.cert)
        const keyPem = readCertValue(input.key)
        if ((certPem && !keyPem) || (!certPem && keyPem)) {
          return { ok: false, error: "client certificate requires both cert and key PEM" }
        }
        // Re-saving without cert/secret fields keeps what was saved for the same origin
        // (same auth mode for credentials), so "Save and connect" works without retyping secrets.
        const existing = await loadStoredConn(ctx)
        const sameOrigin = Boolean(existing && originOf(existing.url) === originOf(input.url))
        const inheritCert = !certPem && existing?.certPem && existing.keyPem && sameOrigin ? { certPem: existing.certPem, keyPem: existing.keyPem } : {}
        const inputToken = typeof input.token === "string" ? input.token.trim() : ""
        const inputPassword = typeof input.password === "string" ? input.password : ""
        const inputUsername = typeof input.username === "string" ? input.username.trim() : ""
        const sameMode = Boolean(existing && existing.authMode === input.authMode)
        const inheritCreds: { token?: string; username?: string; password?: string } =
          sameOrigin && sameMode
            ? input.authMode === "pat"
              ? { token: inputToken || existing?.token }
              : { username: inputUsername || existing?.username, password: inputPassword || existing?.password }
            : input.authMode === "pat"
              ? { token: inputToken || undefined }
              : { username: inputUsername || undefined, password: inputPassword || undefined }
        const candidate = {
          url: input.url,
          authMode: input.authMode,
          username: input.authMode === "basic" ? inheritCreds.username : undefined,
          password: input.authMode === "basic" ? inheritCreds.password : undefined,
          token: input.authMode === "pat" ? inheritCreds.token : undefined,
          sslVerify: input.sslVerify ?? true,
          ...(certPem && keyPem ? { certPem, keyPem } : inheritCert),
        }
        const result = await testConnection(candidate)
        if (result.ok) {
          await saveConn(ctx, { ...candidate, savedAt: Date.now() })
          await saveStatus(ctx, { ok: true, checkedAt: Date.now() })
          await emit({ what: "conn" })
          return { ok: true, identity: result.identity }
        }
        await saveStatus(ctx, { ok: false, error: result.error, checkedAt: Date.now() })
        return { ok: false, error: result.error }
      },

      "conn.clear": async () => {
        await clearConn(ctx)
        await emit({ what: "conn" })
        return { ok: true }
      },

      "boards.list": async () => {
        const client = await requireClient(ctx)
        return { boards: await listBoards(client) }
      },


      "board.select": async (raw) => {
        const input = raw as { boardID: number; sprintID?: number | null; jql?: string | null; quickFilterIDs?: unknown }
        const boardID = Number(input.boardID)
        if (!Number.isFinite(boardID) || boardID <= 0) throw new Error("boardID must be a positive number")
        const selection: BoardSelection = {
          boardID,
          sprintID: normalizeSprintID(input.sprintID),
          jql: normalizeJql(input.jql),
          quickFilterIDs: normalizeQuickFilterIDs(input.quickFilterIDs),
        }
        await ctx.storage.set(SELECTION_KEY, selection)
        await emit({ what: "board" })
        return { ok: true, selected: selection }
      },

      "board.get": async () => {
        try {
          const client = await requireClient(ctx)
          const selection = await readSelection(ctx)
          if (!selection) return { board: null, columns: [], quickFilters: [], sprints: [], selected: null }
          const board = await getBoard(client, selection.boardID)
          let { columns } = await boardColumns(client, selection.boardID, [])
          if (columns.length === 0) {
            const fallback = await getBoardIssues(client, selection.boardID, { maxItems: 200 })
            columns = columnsFromIssues(fallback.issues)
          }
          const viewConfig = await getBoardViewConfig(client, selection.boardID)
          const sprints = board.type === "scrum" ? await getBoardSprints(client, selection.boardID) : []
          return { board, columns, quickFilters: viewConfig?.quickFilters ?? [], sprints, selected: selection }
        } catch (error) {
          return { board: null, columns: [], quickFilters: [], sprints: [], selected: null, error: sanitizeError(error) }
        }
      },

      "board.issues": async () => {
        try {
          const client = await requireClient(ctx)
          const selection = await readSelection(ctx)
          if (!selection) return { issues: [], counts: {}, sessionsByIssue: {}, selected: null }
          const site = siteIdFromUrl(client.profile.url)
          // Default view mirrors Jira's board: board columns, subquery, Done cutoff
          // and the selected quick filters, so only issues Jira itself shows are fetched.
          const config = await boardColumns(client, selection.boardID, [])
          const viewConfig = await getBoardViewConfig(client, selection.boardID)
          const result = await getBoardIssues(client, selection.boardID, {
            jql: boardViewJql(selection, config.columns, viewConfig),
            maxItems: 500,
          })
          const counts: Record<string, number> = {}
          const sessionsByIssue: Record<string, { sessionID: string; archived?: boolean; missing?: boolean }[]> = {}
          for (const issue of result.issues) {
            const sessions = await listSessions(ctx, site, issue.key)
            counts[issue.key] = sessions.length
            sessionsByIssue[issue.key] = sessions.map((entry) => ({
              sessionID: entry.sessionID,
              ...(entry.archived ? { archived: true } : {}),
              ...(entry.missing ? { missing: true } : {}),
            }))
          }
          return {
            issues: result.issues,
            counts,
            sessionsByIssue,
            selected: selection,
            total: result.total ?? result.issues.length,
            truncated: result.truncated,
          }
        } catch (error) {
          return { issues: [], counts: {}, sessionsByIssue: {}, selected: null, error: sanitizeError(error) }
        }
      },

      "issue.get": async (raw) => {
        const input = raw as { key: string }
        try {
          const client = await requireClient(ctx)
          const site = siteIdFromUrl(client.profile.url)
          const issue = await getIssue(client, input.key)
          const transitions = await getTransitions(client, input.key)
          const sessions = await listSessions(ctx, site, issue.key)
          return { issue, transitions, sessions }
        } catch (error) {
          return { issue: null, transitions: [], sessions: [], error: sanitizeError(error) }
        }
      },

      "issue.transitions": async (raw) => {
        const input = raw as { key: string }
        const client = await requireClient(ctx)
        return { transitions: await getTransitions(client, input.key) }
      },

      "issue.transition": async (raw) => {
        const input = raw as { key: string; transitionId: string }
        try {
          const target = await applyTransition(input.key, input.transitionId)
          return { ok: true, to: target.to.name }
        } catch (error) {
          return { ok: false, error: sanitizeError(error) }
        }
      },

      "session.create": async (raw) => {
        const input = raw as { issueKey: string; directory: string; agent?: string; model?: Record<string, unknown> }
        const created = await createLinkedSession(input)
        return { sessionID: created.sessionID }
      },

      "session.link": async (raw) => {
        try {
          const input = raw as { issueKey: string; sessionID: string }
          await linkExistingSession(input.issueKey, input.sessionID)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: sanitizeError(error) }
        }
      },

      "session.unlink": async (raw) => {
        const input = raw as { sessionID: string }
        await unlinkExistingSession(input.sessionID)
        return { ok: true }
      },
    })

    // session.deleted: drop the mapping entry; the session's own metadata is gone with it.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
          const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
          if (!sessionID) continue
          await removeSession(ctx, sessionID)
          await emit({ what: "mapping" })
        }
      } catch {
        // The subscription ends with the plugin instance.
      }
    })()

    // Agent tools: let the agent read issues (full description + transitions),
    // move issues through their workflow, list the board and manage sessions.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "jira_issue_get",
        description:
          "Read a Jira issue: summary, FULL description, status, assignee, available workflow transitions, and the OpenCode sessions linked to it. Call this first to see the task text and which transitions exist before jira_issue_transition.",
        input: {
          type: "object",
          properties: {
            key: { type: "string", description: "Jira issue key, for example PROJ-123." },
          },
          required: ["key"],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const input = raw as { key: string }
          const client = await requireClient(ctx)
          const site = siteIdFromUrl(client.profile.url)
          const issue = await getIssue(client, input.key)
          const transitions = await getTransitions(client, input.key)
          const sessions = await listSessions(ctx, site, issue.key)
          const comments = issue.comments ?? []
          const links = issue.links ?? []
          const browse = (key: string) => `${client.profile.url.replace(/\/+$/, "")}/browse/${key}`
          const lines = [
            `[${issue.key}] ${issue.summary}`,
            `Status: ${issue.status.name}${issue.status.categoryKey ? ` (${issue.status.categoryKey})` : ""} · Type: ${issue.type || "-"} · Priority: ${issue.priority ?? "-"} · Assignee: ${issue.assignee ?? "-"} · Updated: ${issue.updated}`,
            `URL: ${browse(issue.key)}`,
            issue.labels.length > 0 ? `Labels: ${issue.labels.join(", ")}` : "",
            "",
            "Description:",
            issue.description ?? "(empty)",
            "",
            links.length > 0 ? `Linked issues (${links.length}):` : "Linked issues: none",
            ...links.map(
              (link) =>
                `- ${link.relation}: ${link.key}${link.summary ? ` — ${link.summary}` : ""}${link.status ? ` [${link.status}]` : ""} (${browse(link.key)})`,
            ),
            "",
            comments.length > 0 ? `Comments (${comments.length}):` : "Comments: none",
            ...comments.map((comment) => `- ${comment.author} (${comment.created}): ${comment.body}`),
            "",
            transitions.length > 0 ? "Available transitions:" : "Available transitions: none",
            ...transitions.map(
              (transition) =>
                `- ${transition.id}: ${transition.name} → ${transition.to.name}${transition.hasScreen ? " (requires form fields — cannot be applied via API)" : ""}`,
            ),
            "",
            `Linked sessions (${sessions.length}):`,
            ...(sessions.length > 0
              ? sessions.map((entry) => `- ${entry.sessionID} ${entry.title ?? ""}${entry.directory ? ` [${entry.directory}]` : ""}${entry.archived ? " (archived)" : ""}`)
              : ["- none"]),
          ]
          return { content: lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n") }
        },
      })

      editor.add({
        name: "jira_issue_transition",
        description:
          "Move a Jira issue through a workflow transition. Provide transitionId from jira_issue_get or the target status name. Transitions that require form fields (hasScreen) are refused with an explanation — those must be done in the Jira UI.",
        input: {
          type: "object",
          properties: {
            key: { type: "string", description: "Jira issue key, for example PROJ-123." },
            transitionId: { type: "string", description: "Transition id from jira_issue_get, e.g. \"31\"." },
            status: { type: "string", description: "Target status name instead of an id (e.g. \"In Progress\")." },
          },
          required: ["key"],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const input = raw as { key: string; transitionId?: string; status?: string }
          const client = await requireClient(ctx)
          const transitions = await getTransitions(client, input.key)
          const wantedStatus = typeof input.status === "string" ? input.status.trim().toLowerCase() : ""
          const wantedID = typeof input.transitionId === "string" ? input.transitionId.trim() : ""
          const target = wantedID
            ? transitions.find((transition) => transition.id === wantedID)
            : wantedStatus
              ? transitions.find(
                  (transition) =>
                    transition.to.name.toLowerCase() === wantedStatus || transition.name.toLowerCase() === wantedStatus,
                )
              : undefined
          if (!target) {
            throw new Error(
              `Unknown transition for ${input.key}. Available: ${transitions.map((t) => `${t.id}:${t.name}→${t.to.name}`).join(", ") || "none"}`,
            )
          }
          if (target.hasScreen) {
            throw new Error(`Transition "${target.name}" on ${input.key} requires form fields in Jira — do it in the UI`)
          }
          await doTransition(client, input.key, target.id)
          await emit({ what: "issues", key: input.key })
          return { content: `Moved ${input.key} → ${target.to.name} (transition ${target.id}: ${target.name})` }
        },
      })

      editor.add({
        name: "jira_board_issues",
        description:
          "List issues on the currently selected Jira board (bounded, first 50 by default) with status, assignee and linked-session count. Optional jql narrows within the board and its column statuses.",
        input: {
          type: "object",
          properties: {
            jql: { type: "string", description: "Extra JQL filter ANDed with the board view." },
            limit: { type: "number", description: "Maximum issues to return (1-200, default 50)." },
          },
          additionalProperties: false,
        },
        execute: async (raw) => {
          const input = raw as { jql?: string; limit?: number }
          const client = await requireClient(ctx)
          const selection = await readSelection(ctx)
          if (!selection) throw new Error("No Jira board is selected — pick one in the Jiraffic board window")
          const site = siteIdFromUrl(client.profile.url)
          const config = await boardColumns(client, selection.boardID, [])
          const viewConfig = await getBoardViewConfig(client, selection.boardID)
          const parts = boardJqlParts(selection, config.columns, viewConfig)
          const extraJql = typeof input.jql === "string" ? normalizeJql(input.jql) : null
          if (extraJql) parts.push(parts.length > 0 ? `(${extraJql})` : extraJql)
          const limit = Math.max(1, Math.min(200, Math.floor(Number(input.limit) || 50)))
          const result = await getBoardIssues(client, selection.boardID, {
            jql: parts.length > 0 ? parts.join(" AND ") : undefined,
            maxItems: limit,
          })
          const lines: string[] = []
          for (const issue of result.issues) {
            const linked = await listSessions(ctx, site, issue.key)
            lines.push(
              `- ${issue.key} [${issue.status.name}] ${issue.summary} · ${issue.assignee ?? "unassigned"} · ${linked.length} session${linked.length === 1 ? "" : "s"}`,
            )
          }
          const header = `Board #${selection.boardID}: showing ${result.issues.length}${result.total && result.total > result.issues.length ? ` of ${result.total}` : ""}${result.truncated ? " (truncated — narrow with jql)" : ""}`
          return { content: [header, ...(lines.length > 0 ? lines : ["- no issues"])].join("\n") }
        },
      })

      editor.add({
        name: "jira_session_create",
        description:
          "Create a new OpenCode session linked to a Jira issue (the task can carry many sessions). Uses the calling session's workspace directory unless directory is given. After creating it, tell the user the session id/title (or prompt it yourself if you want it to start working).",
        input: {
          type: "object",
          properties: {
            issueKey: { type: "string", description: "Jira issue key, for example PROJ-123." },
            directory: { type: "string", description: "Absolute workspace folder for the new session. Defaults to the calling session's folder." },
            title: { type: "string", description: "Optional session title override." },
            agent: { type: "string", description: "Optional agent id for the new session." },
          },
          required: ["issueKey"],
          additionalProperties: false,
        },
        execute: async (raw, context) => {
          const input = raw as { issueKey: string; directory?: string; title?: string; agent?: string }
          let directory = typeof input.directory === "string" && input.directory.trim() ? input.directory.trim() : ""
          if (!directory && context.sessionID) {
            try {
              const caller = await ctx.session.get({ sessionID: context.sessionID })
              directory = caller.location?.directory ?? ""
            } catch {
              // Fall through to the explicit-directory error below.
            }
          }
          if (!directory) throw new Error("directory is required: pass it explicitly or call from a session with a workspace folder")
          const created = await createLinkedSession({ ...input, directory })
          return { content: `Created session ${created.sessionID} (${created.title}) linked to ${input.issueKey}` }
        },
      })

      editor.add({
        name: "jira_session_link",
        description: "Link an existing OpenCode session to a Jira issue. If the session was linked to another issue it is moved to this one.",
        input: {
          type: "object",
          properties: {
            issueKey: { type: "string", description: "Jira issue key." },
            sessionID: { type: "string", description: "OpenCode session id to link." },
          },
          required: ["issueKey", "sessionID"],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const input = raw as { issueKey: string; sessionID: string }
          await linkExistingSession(input.issueKey, input.sessionID)
          return { content: `Linked ${input.sessionID} → ${input.issueKey}` }
        },
      })

      editor.add({
        name: "jira_session_unlink",
        description: "Remove the Jira link from an OpenCode session (the session itself is kept).",
        input: {
          type: "object",
          properties: { sessionID: { type: "string", description: "OpenCode session id to unlink." } },
          required: ["sessionID"],
          additionalProperties: false,
        },
        execute: async (raw) => {
          const input = raw as { sessionID: string }
          await unlinkExistingSession(input.sessionID)
          return { content: `Unlinked ${input.sessionID}` }
        },
      })
    })

    return () => controller.abort()

    async function emit(data: { what: string; key?: string }) {
      await registration.events.emit("changed", data)
    }

    async function createLinkedSession(input: {
      issueKey: string
      directory: string
      agent?: string
      model?: Record<string, unknown>
    }): Promise<{ sessionID: string; title: string }> {
      const profile = await requireProfile(ctx)
      const client = clientFor(profile)
      const site = siteIdFromUrl(profile.url)
      const issue = await getIssue(client, input.issueKey)
      const selection = await readSelection(ctx)
      const jira = { key: issue.key, boardID: selection?.boardID ?? 0, site }
      const title = `[${issue.key}] ${issue.summary}`.slice(0, 120)
      const created = await ctx.session.create({
        title,
        location: { directory: input.directory },
        metadata: { jira },
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.model ? { model: input.model } : {}),
      })
      await addSession(ctx, site, issue.key, {
        sessionID: created.id,
        directory: input.directory,
        createdAt: Date.now(),
      })
      await emit({ what: "mapping", key: issue.key })
      return { sessionID: created.id, title }
    }

    async function linkExistingSession(issueKey: string, sessionID: string): Promise<void> {
      const profile = await requireProfile(ctx)
      const site = siteIdFromUrl(profile.url)
      const info = await ctx.session.get({ sessionID })
      const previous = jiraMetaFromMetadata(info.metadata)
      const selection = await readSelection(ctx)
      // Index first (under the write chain), metadata last — KV stays the authority.
      if (previous) await removeSession(ctx, sessionID)
      await addSession(ctx, site, issueKey, {
        sessionID,
        directory: info.location?.directory,
        createdAt: Date.now(),
      })
      await setJiraMetadata(ctx, sessionID, {
        key: issueKey,
        boardID: selection?.boardID ?? 0,
        site,
      })
      await emit({ what: "mapping", key: issueKey })
    }

    async function unlinkExistingSession(sessionID: string): Promise<void> {
      await ctx.session.get({ sessionID })
      await removeSession(ctx, sessionID)
      await setJiraMetadata(ctx, sessionID, null)
      await emit({ what: "mapping" })
    }

    async function applyTransition(key: string, transitionId: string) {
      const client = await requireClient(ctx)
      const transitions = await getTransitions(client, key)
      const target = transitions.find((transition) => transition.id === transitionId)
      if (!target) throw new Error(`unknown transition ${transitionId} for ${key}`)
      if (target.hasScreen) {
        throw new Error(`transition "${target.name}" requires form fields on ${key} — do it in Jira`)
      }
      await doTransition(client, key, target.id)
      await emit({ what: "issues", key })
      return target
    }
  },
}

export default plugin

async function requireProfile(ctx: PluginCtx): Promise<ResolvedProfile> {
  const profile = await resolveProfile(ctx)
  if (!profile) throw new Error("Jira is not configured — call conn.set first")
  return profile
}

async function requireClient(ctx: PluginCtx) {
  return clientFor(await requireProfile(ctx))
}

function originOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin
  } catch {
    return rawUrl
  }
}

async function readSelection(ctx: PluginCtx): Promise<BoardSelection | null> {
  const raw = (await ctx.storage.get(SELECTION_KEY).catch(() => undefined)) as Partial<BoardSelection> | null
  if (!raw || typeof raw.boardID !== "number" || !Number.isFinite(raw.boardID)) return null
  return {
    boardID: raw.boardID,
    sprintID: normalizeSprintID(raw.sprintID),
    jql: normalizeJql(raw.jql),
    quickFilterIDs: normalizeQuickFilterIDs((raw as { quickFilterIDs?: unknown }).quickFilterIDs),
  }
}

function normalizeQuickFilterIDs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value
    .map((item) => (typeof item === "string" || typeof item === "number" ? String(item).trim() : ""))
    .filter(Boolean)
  return [...new Set(ids)]
}

function normalizeSprintID(value: unknown): number | null {
  const sprintID = Number(value)
  return Number.isInteger(sprintID) && sprintID > 0 ? sprintID : null
}

function normalizeJql(value: unknown): string | null {
  if (typeof value !== "string") return null
  const jql = value.trim()
  return jql ? jql.slice(0, 1000) : null
}

/** Done statuses: done-category statuses plus every status of a done column. */
function doneStatusIDs(columns: { statuses: { id: string; categoryKey?: string }[] }[]): Set<string> {
  const ids = new Set<string>()
  for (const column of columns) {
    const statuses = column.statuses || []
    const doneCount = statuses.filter((status) => status.categoryKey === "done").length
    const doneColumn = statuses.length > 0 && doneCount * 2 >= statuses.length
    for (const status of statuses) {
      if (status.categoryKey === "done" || doneColumn) ids.add(String(status.id))
    }
  }
  return ids
}

/**
 * JQL matching what Jira's own board shows: configured column statuses, board subquery,
 * Done-column cutoff (old done issues hidden unless the board set "show all") and active
 * quick filters. Falls back to active columns when the board view config is unavailable.
 */
function boardJqlParts(
  selection: BoardSelection,
  columns: { statuses: { id: string; categoryKey?: string }[] }[],
  viewConfig: BoardViewConfig | null,
): string[] {
  const parts: string[] = []
  const statuses = columns
    .flatMap((column) => column.statuses || [])
    .map((status) => String(status.id))
    .filter((id) => /^\d+$/.test(id))
  if (statuses.length > 0) parts.push(`status in (${[...new Set(statuses)].join(",")})`)
  const doneIDs = [...doneStatusIDs(columns)].filter((id) => /^\d+$/.test(id))
  if (doneIDs.length > 0) {
    if (viewConfig?.oldDoneIssuesCutoff) {
      parts.push(`(status not in (${doneIDs.join(",")}) OR updated >= ${viewConfig.oldDoneIssuesCutoff})`)
    } else if (!viewConfig) {
      // Without the Jira view config Done holds thousands of historical issues that
      // would crowd out active ones under the item cap.
      parts.push(`status not in (${doneIDs.join(",")})`)
    }
  }
  for (const subquery of viewConfig?.subqueries ?? []) {
    if (subquery.trim()) parts.push(`(${subquery.trim()})`)
  }
  if (viewConfig) {
    const byID = new Map(viewConfig.quickFilters.map((filter) => [filter.id, filter]))
    for (const id of selection.quickFilterIDs) {
      const filter = byID.get(id)
      if (filter?.query) parts.push(`(${filter.query})`)
    }
  }
  if (selection.sprintID) parts.push(`sprint = ${selection.sprintID}`)
  if (selection.jql) parts.push(parts.length > 0 ? `(${selection.jql})` : selection.jql)
  return parts
}

function boardViewJql(
  selection: BoardSelection,
  columns: { statuses: { id: string; categoryKey?: string }[] }[],
  viewConfig: BoardViewConfig | null,
): string | undefined {
  const parts = boardJqlParts(selection, columns, viewConfig)
  return parts.length > 0 ? parts.join(" AND ") : undefined
}
