import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { JiraClient } from "./jira/client.js"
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
} from "./jira/agile.js"
import {
  boardJqlParts,
  boardViewJql,
  type BoardSelection,
  type BoardViewConfig,
} from "./jira/boardView.js"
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
import { DEFAULT_MCP_PORT } from "./mcp/config.js"
import { startMcpHttpServer } from "./mcp/http.js"
import type { BoardMetadata, ProxyMetadata, SessionLite } from "./mcp/metadata.js"
import { createProxyRuntime } from "./mcp/proxy.js"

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
  location?: { directory?: string }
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
  mcp?: {
    transform(render: (editor: { set(name: string, config: Record<string, unknown>): void }) => void): Promise<unknown>
    reload?(): Promise<unknown>
  }
}

const SELECTION_KEY = "board"

const plugin = {
  id: "jira",
  async setup(ctx: PluginCtx) {
    let mcpEnv: Record<string, string> = {}
    let mcpRegistered = false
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
          await refreshMcpEnv()
          await emit({ what: "conn" })
          return { ok: true, identity: result.identity }
        }
        await saveStatus(ctx, { ok: false, error: result.error, checkedAt: Date.now() })
        return { ok: false, error: result.error }
      },

      "conn.clear": async () => {
        await clearConn(ctx)
        await refreshMcpEnv()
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
        await refreshMcpEnv()
        await emit({ what: "board" })
        return { ok: true, selected: selection }
      },

      "board.get": async () => {
        try {
          const client = await requireClient(ctx)
          const selection = await readSelection(ctx)
          if (!selection) return { board: null, columns: [], quickFilters: [], subqueries: [], sprints: [], selected: null }
          return await boardMetadataFor(client, selection)
        } catch (error) {
          return { board: null, columns: [], quickFilters: [], subqueries: [], sprints: [], selected: null, error: sanitizeError(error) }
        }
      },

      "board.selection": async () => ({ selected: await readSelection(ctx) }),

      "mapping.sessions": async (raw) => {
        const input = raw as { key: string }
        const profile = await resolveProfile(ctx)
        if (!profile) return { sessions: [] }
        const site = siteIdFromUrl(profile.url)
        const entries = await listSessions(ctx, site, input.key)
        return { sessions: entries.map(sessionLite) }
      },

      "mapping.counts": async (raw) => {
        const input = raw as { keys?: unknown }
        const keys = Array.isArray(input.keys) ? input.keys.filter((key): key is string => typeof key === "string") : []
        const profile = await resolveProfile(ctx)
        if (!profile) return { counts: {} }
        const site = siteIdFromUrl(profile.url)
        const counts: Record<string, number> = {}
        for (const key of keys) counts[key] = (await listSessions(ctx, site, key)).length
        return { counts }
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

    // Agent tools: Jira data tools (issue/board/transitions) are exposed through the MCP
    // proxy (ctx.mcp.transform below); the plugin keeps the stateful session tools plain
    // because they need ctx.storage and the session API.
    await ctx.tool.transform((editor) => {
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

    // MCP proxy: direct MCP for OpenCode hosts (stdio) + loopback Streamable HTTP for LeanCTX.
    mcpEnv = await buildCurrentMcpEnv()
    if (ctx.mcp) {
      const serverPath = fileURLToPath(new URL("./mcp/server.ts", import.meta.url))
      await ctx.mcp.transform((editor) => {
        editor.set("jira", {
          type: "local",
          command: [bunExecutable(), serverPath, "--stdio"],
          environment: { ...mcpEnv },
        })
      })
      mcpRegistered = true
    }
    const proxyRuntime = createProxyRuntime({
      getProfile: () => resolveProfile(ctx),
      metadata: createInProcessMetadata(),
    })
    let httpServer: { url: string; close(): Promise<void> } | undefined
    try {
      const started = await startMcpHttpServer({
        runtime: proxyRuntime,
        host: "127.0.0.1",
        port: resolveMcpPort(ctx),
      })
      httpServer = {
        url: started.url,
        async close() {
          await started.close()
          await proxyRuntime.close()
        },
      }
    } catch (error) {
      // Listener unavailable (e.g. port busy): direct MCP still works; LeanCTX endpoint degrades.
      console.warn(
        `[jiraffic] MCP HTTP listener unavailable: ${sanitizeError(error)} — ` +
          `another process owns the port. Set JIRAFFIC_MCP_PORT (or the jira.mcpPort option) to a free port ` +
          `and update .harr/mcp.json, then run \`harr mcp project trust\` again.`,
      )
      await proxyRuntime.close()
    }

    return async () => {
      controller.abort()
      if (httpServer) await httpServer.close().catch(() => undefined)
      else await proxyRuntime.close().catch(() => undefined)
    }

    async function buildCurrentMcpEnv(): Promise<Record<string, string>> {
      const profile = await resolveProfile(ctx)
      const selection = await readSelection(ctx)
      return buildMcpEnvironment(profile, selection, ctx.location?.directory)
    }

    async function refreshMcpEnv(): Promise<void> {
      mcpEnv = await buildCurrentMcpEnv()
      if (mcpRegistered && ctx.mcp?.reload) {
        try {
          await ctx.mcp.reload()
        } catch {
          // A host reload failure must not break the RPC mutation that triggered it.
        }
      }
    }

    async function boardMetadataFor(client: JiraClient, selection: BoardSelection): Promise<BoardMetadata> {
      const board = await getBoard(client, selection.boardID)
      let { columns } = await boardColumns(client, selection.boardID, [])
      if (columns.length === 0) {
        const fallback = await getBoardIssues(client, selection.boardID, { maxItems: 200 })
        columns = columnsFromIssues(fallback.issues)
      }
      const viewConfig = await getBoardViewConfig(client, selection.boardID)
      const sprints = board.type === "scrum" ? await getBoardSprints(client, selection.boardID) : []
      return {
        board,
        columns,
        quickFilters: viewConfig?.quickFilters ?? [],
        subqueries: viewConfig?.subqueries ?? [],
        ...(viewConfig?.oldDoneIssuesCutoff ? { oldDoneIssuesCutoff: viewConfig.oldDoneIssuesCutoff } : {}),
        sprints,
        selected: selection,
      }
    }

    function createInProcessMetadata(): ProxyMetadata {
      return {
        selection: () => readSelection(ctx),
        async counts(keys) {
          const profile = await resolveProfile(ctx)
          if (!profile) return {}
          const site = siteIdFromUrl(profile.url)
          const counts: Record<string, number> = {}
          for (const key of keys) counts[key] = (await listSessions(ctx, site, key)).length
          return counts
        },
        async sessions(key) {
          const profile = await resolveProfile(ctx)
          if (!profile) return []
          const site = siteIdFromUrl(profile.url)
          return (await listSessions(ctx, site, key)).map(sessionLite)
        },
        async boardGet() {
          try {
            const client = await requireClient(ctx)
            const selection = await readSelection(ctx)
            if (!selection) return null
            return await boardMetadataFor(client, selection)
          } catch {
            return null
          }
        },
      }
    }

    async function emit(data: { what: string; key?: string }) {
      await registration.events.emit("changed", data)
    }

    async function createLinkedSession(input: {
      issueKey: string
      directory: string
      title?: string
      agent?: string
      model?: Record<string, unknown>
    }): Promise<{ sessionID: string; title: string }> {
      const profile = await requireProfile(ctx)
      const client = clientFor(profile)
      const site = siteIdFromUrl(profile.url)
      const issue = await getIssue(client, input.issueKey)
      const selection = await readSelection(ctx)
      const jira = { key: issue.key, boardID: selection?.boardID ?? 0, site }
      const title = linkedSessionTitle(issue, input.title)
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

/** Session title: explicit override, else the canonical `[KEY] summary` template. */
export function linkedSessionTitle(issue: { key: string; summary: string }, override?: string): string {
  const explicit = typeof override === "string" ? override.trim() : ""
  const title = explicit || `[${issue.key}] ${issue.summary}`
  return title.slice(0, 120)
}

function sessionLite(entry: {
  sessionID: string
  title?: string
  directory?: string
  createdAt?: number
  archived?: boolean
}): SessionLite {
  return {
    sessionID: entry.sessionID,
    ...(entry.title ? { title: entry.title } : {}),
    ...(entry.directory ? { directory: entry.directory } : {}),
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    archived: entry.archived === true,
  }
}

/** Environment passed to the direct (stdio) MCP child spawned by the OpenCode host. */
function buildMcpEnvironment(
  profile: ResolvedProfile | null,
  selection: BoardSelection | null,
  directory?: string,
): Record<string, string> {
  const env: Record<string, string> = {}
  if (directory) env.JIRAFFIC_DIRECTORY = directory
  if (selection) env.JIRAFFIC_DEFAULT_BOARD_ID = String(selection.boardID)
  if (!profile) return env
  env.JIRA_URL = profile.url
  env.JIRA_SSL_VERIFY = profile.sslVerify ? "true" : "false"
  if (profile.authMode === "pat" && profile.token) {
    env.JIRA_PERSONAL_TOKEN = profile.token
  } else if (profile.authMode === "basic") {
    if (profile.username) env.JIRA_USERNAME = profile.username
    if (profile.password !== undefined) env.JIRA_PASSWORD = profile.password
  }
  if (profile.certPem && profile.keyPem) {
    env.JIRA_CLIENT_CERT = profile.certPem
    env.JIRA_CLIENT_KEY = profile.keyPem
  }
  return env
}

function bunExecutable(): string {
  const override = process.env.JIRAFFIC_BUN?.trim()
  if (override) return override
  // In a Bun-compiled host (e.g. the OpenCode binary) process.execPath is the host
  // executable, not bun; only trust it when it actually is a bun binary.
  const execPath = process.execPath ?? ""
  if (/^bun(x)?(\.exe)?$/i.test(basename(execPath))) return execPath
  for (const candidate of [join(homedir(), ".local", "bin", "bun"), "/usr/local/bin/bun", "/usr/bin/bun"]) {
    if (existsSync(candidate)) return candidate
  }
  return "bun"
}

function resolveMcpPort(ctx: PluginCtx): number {
  const option = ctx.options?.jira?.mcpPort
  if (typeof option === "number" && Number.isInteger(option) && option > 0) return option
  const raw = process.env.JIRAFFIC_MCP_PORT
  if (raw) {
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return DEFAULT_MCP_PORT
}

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
