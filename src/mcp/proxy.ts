import { createHash } from "node:crypto"
import type { ResolvedProfile } from "../conn.js"
import type { ProxyMetadata } from "./metadata.js"
import { findTool, PROXY_TOOLS, type ToolContext } from "./tools.js"
import { upstreamCommand, upstreamEnv } from "./config.js"
import { UpstreamMcpClient } from "./upstream.js"

type Json = Record<string, unknown>

export type UpstreamLike = {
  callTool(name: string, args: Record<string, unknown>): Promise<string>
}

export type UpstreamFactory = (profile: ResolvedProfile) => { client: UpstreamLike; cleanup?: () => void }

export type ProxyRuntimeOptions = {
  getProfile(): Promise<ResolvedProfile | null>
  metadata: ProxyMetadata
  defaultBoardID?: number
  createUpstream?: UpstreamFactory
}

export type ProxyRuntime = {
  handleRpc(message: unknown): Promise<Json | null>
  close(): Promise<void>
  /** Test/debug helper: call a curated tool directly. */
  callTool(name: string, args?: Record<string, unknown>): Promise<string>
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"])
const DEFAULT_PROTOCOL_VERSION = "2025-06-18"

function asObject(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {}
}

function profileFingerprint(profile: ResolvedProfile): string {
  const payload = JSON.stringify({
    url: profile.url,
    authMode: profile.authMode,
    username: profile.username ?? "",
    password: profile.password ?? "",
    token: profile.token ?? "",
    sslVerify: profile.sslVerify,
    certPem: profile.certPem ?? "",
    keyPem: profile.keyPem ?? "",
  })
  return createHash("sha256").update(payload).digest("hex")
}

function defaultUpstreamFactory(profile: ResolvedProfile): { client: UpstreamLike; cleanup: () => void } {
  const { env, tempDir, cleanup } = upstreamEnv(profile)
  const { command, args } = upstreamCommand()
  const client = new UpstreamMcpClient(command, args, env, tempDir)
  return {
    client,
    cleanup() {
      client.close()
      cleanup()
    },
  }
}

export function createProxyRuntime(options: ProxyRuntimeOptions): ProxyRuntime {
  const factory = options.createUpstream ?? defaultUpstreamFactory
  let upstream: UpstreamLike | null = null
  let upstreamKey = ""
  let upstreamCleanup: (() => void) | undefined

  function resetUpstream() {
    if (upstreamCleanup) {
      try {
        upstreamCleanup()
      } catch {
        // best-effort cleanup
      }
    }
    upstream = null
    upstreamKey = ""
    upstreamCleanup = undefined
  }

  async function ensureUpstream(profile: ResolvedProfile): Promise<UpstreamLike> {
    const key = options.createUpstream ? "injected" : profileFingerprint(profile)
    if (upstream && upstreamKey === key) return upstream
    resetUpstream()
    const built = factory(profile)
    upstream = built.client
    upstreamCleanup = built.cleanup
    upstreamKey = key
    return upstream
  }

  async function buildToolContext(profile: ResolvedProfile): Promise<ToolContext> {
    const client = await ensureUpstream(profile)
    return {
      metadata: options.metadata,
      ...(options.defaultBoardID ? { defaultBoardID: options.defaultBoardID } : {}),
      async callUpstream(name, args) {
        return client.callTool(name, args)
      },
    }
  }

  function errorResult(message: string): Json {
    return { content: [{ type: "text", text: message }], isError: true }
  }

  async function handleRpc(message: unknown): Promise<Json | null> {
    const request = asObject(message)
    if (Object.keys(request).length === 0) return null
    const method = typeof request.method === "string" ? request.method : ""
    const hasID = request.id !== undefined && request.id !== null
    const id = request.id
    const params = asObject(request.params)

    const respond = (result: unknown): Json => ({ jsonrpc: "2.0", id, result })
    const fail = (code: number, message: string): Json => ({ jsonrpc: "2.0", id, error: { code, message } })

    if (!method) {
      return hasID ? fail(-32600, "Invalid Request") : null
    }
    if (method.startsWith("notifications/") || !hasID) {
      if (method === "initialize") return null
      return null
    }

    try {
      if (method === "initialize") {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : ""
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION
        return respond({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "jiraffic", version: "0.1.0" },
          instructions:
            "Curated Jira tools backed by mcp-atlassian and Jiraffic board semantics. Use issue_get for task text and transitions.",
        })
      }
      if (method === "ping") return respond({})
      if (method === "tools/list") {
        return respond({
          tools: PROXY_TOOLS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations,
          })),
        })
      }
      if (method === "tools/call") {
        const name = typeof params.name === "string" ? params.name : ""
        const args = asObject(params.arguments)
        const tool = findTool(name)
        if (!tool) return respond(errorResult(`Unknown tool: ${name}`))
        const profile = await options.getProfile()
        if (!profile) {
          return respond(errorResult("Jira is not configured — configure Jira in Jiraffic settings or set JIRA_URL credentials"))
        }
        const context = await buildToolContext(profile)
        const text = await tool.run(args, context)
        return respond({ content: [{ type: "text", text }] })
      }
      return fail(-32601, `Method not found: ${method}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (method === "tools/call") return respond(errorResult(message))
      return fail(-32603, message)
    }
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const tool = findTool(name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    const profile = await options.getProfile()
    if (!profile) throw new Error("Jira is not configured — configure Jira in Jiraffic settings or set JIRA_URL credentials")
    const context = await buildToolContext(profile)
    return tool.run(args, context)
  }

  return {
    handleRpc,
    callTool,
    async close() {
      resetUpstream()
    },
  }
}
