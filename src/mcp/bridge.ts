import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { BoardMetadata, ProxyMetadata, SessionLite } from "./metadata.js"
import type { BoardSelection } from "../jira/boardView.js"

type BridgeOptions = {
  serverUrl?: string
  password?: string
  directory?: string
  rpcID?: string
}

type JsonObject = Record<string, unknown>

function serviceFile(): string {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode", "service.json")
}

function readServiceFile(): { url?: string; password?: string } {
  try {
    const raw = JSON.parse(readFileSync(serviceFile(), "utf8")) as JsonObject
    return {
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.password === "string" ? { password: raw.password } : {}),
    }
  } catch {
    return {}
  }
}

function resolveServerUrl(explicit?: string): string {
  return (
    explicit ||
    process.env.JIRAFFIC_RPC_SERVER ||
    process.env.JIRA_CLI_SERVER ||
    readServiceFile().url ||
    "http://127.0.0.1:4096"
  ).replace(/\/+$/, "")
}

function resolvePassword(explicit?: string): string {
  if (explicit) return explicit
  if (process.env.JIRAFFIC_RPC_PASSWORD) return process.env.JIRAFFIC_RPC_PASSWORD
  if (process.env.JIRA_CLI_PASSWORD) return process.env.JIRA_CLI_PASSWORD
  const fromFile = readServiceFile().password
  if (fromFile) return fromFile
  try {
    return execSync("opencode service get password", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim()
  } catch {
    return ""
  }
}

/**
 * Plugin metadata adapter over the OpenCode HTTP RPC bridge (read-only, best-effort).
 * It reuses the running plugin's selection and session mapping without touching Jira.
 */
export class HttpMetadata implements ProxyMetadata {
  private passwordCache?: string
  private readonly serverUrl: string
  private readonly rpcID: string
  private readonly directory?: string

  constructor(private readonly options: BridgeOptions = {}) {
    this.serverUrl = resolveServerUrl(options.serverUrl)
    this.rpcID = options.rpcID ?? process.env.JIRA_CLI_RPC ?? "jira"
    this.directory = options.directory ?? process.env.JIRAFFIC_DIRECTORY
  }

  async call(method: string, input: JsonObject, timeoutMs = 8000): Promise<unknown> {
    if (!this.passwordCache) this.passwordCache = resolvePassword(this.options.password)
    const url = new URL(`${this.serverUrl}/api/rpc/${this.rpcID}/${method}`)
    if (this.directory) url.searchParams.set("location[directory]", this.directory)
    const auth = Buffer.from(`opencode:${this.passwordCache}`).toString("base64")
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`RPC ${method} HTTP ${response.status}: ${text.slice(0, 200)}`)
    const payload = text ? (JSON.parse(text) as JsonObject) : {}
    return payload.output
  }

  private async safeCall(method: string, input: JsonObject, timeoutMs = 8000): Promise<unknown> {
    try {
      return await this.call(method, input, timeoutMs)
    } catch (error) {
      if (process.env.JIRAFFIC_DEBUG) {
        process.stderr.write(`[jiraffic-mcp] plugin bridge unavailable (${method}): ${(error as Error).message}\n`)
      }
      return undefined
    }
  }

  async selection(): Promise<BoardSelection | null> {
    const output = (await this.safeCall("board.selection", {}, 4000)) as JsonObject | undefined
    return output && (output.selected as BoardSelection | null) ? (output.selected as BoardSelection) : null
  }

  async counts(keys: string[]): Promise<Record<string, number>> {
    if (keys.length === 0) return {}
    const output = (await this.safeCall("mapping.counts", { keys }, 6000)) as JsonObject | undefined
    const counts = output?.counts
    return counts && typeof counts === "object" ? (counts as Record<string, number>) : {}
  }

  async sessions(key: string): Promise<SessionLite[]> {
    const output = (await this.safeCall("mapping.sessions", { key }, 6000)) as JsonObject | undefined
    const sessions = output?.sessions
    return Array.isArray(sessions) ? (sessions as SessionLite[]) : []
  }

  async boardGet(): Promise<BoardMetadata | null> {
    const output = (await this.safeCall("board.get", {}, 15000)) as JsonObject | undefined
    if (!output || typeof output !== "object") return null
    return {
      board: (output.board as BoardMetadata["board"]) ?? null,
      columns: Array.isArray(output.columns) ? (output.columns as BoardMetadata["columns"]) : [],
      quickFilters: Array.isArray(output.quickFilters) ? (output.quickFilters as BoardMetadata["quickFilters"]) : [],
      subqueries: Array.isArray(output.subqueries) ? (output.subqueries as string[]) : [],
      ...(typeof output.oldDoneIssuesCutoff === "string" ? { oldDoneIssuesCutoff: output.oldDoneIssuesCutoff } : {}),
      sprints: Array.isArray(output.sprints) ? (output.sprints as BoardMetadata["sprints"]) : [],
      selected: (output.selected as BoardSelection | null) ?? null,
    }
  }
}
