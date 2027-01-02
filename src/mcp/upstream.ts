import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import type { ProxyEnv } from "./config.js"

type Pending = {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
}

/** Extract the text payload of an MCP tools/call result. */
export function upstreamResultText(result: unknown): string {
  const object = asObject(result)
  const content = Array.isArray(object.content) ? object.content : []
  const texts: string[] = []
  for (const item of content) {
    const entry = asObject(item)
    if (entry.type === "text" && typeof entry.text === "string") texts.push(entry.text)
  }
  if (texts.length > 0) return texts.join("\n")
  if (typeof result === "string") return result
  if (object.structuredContent !== undefined) return JSON.stringify(object.structuredContent)
  return JSON.stringify(result ?? null)
}

/**
 * Minimal stdio MCP client for the upstream mcp-atlassian child process.
 * Speaks newline-delimited JSON-RPC, lazily initializes once and restarts on exit.
 */
export class UpstreamMcpClient {
  private child?: ChildProcessWithoutNullStreams
  private ready?: Promise<void>
  private buffer = ""
  private nextId = 1
  private pending = new Map<number, Pending>()
  private disposed = false

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: ProxyEnv,
    private readonly cwd: string,
    private readonly timeoutMs = 60_000,
  ) {}

  async callTool(name: string, args: JsonObject): Promise<string> {
    await this.ensureReady()
    const result = await this.request("tools/call", { name, arguments: args })
    const object = asObject(result)
    const text = upstreamResultText(result)
    if (object.isError === true) throw new Error(text || `upstream tool ${name} failed`)
    return text
  }

  async listTools(): Promise<string[]> {
    await this.ensureReady()
    const result = asObject(await this.request("tools/list", {}))
    const tools = Array.isArray(result.tools) ? result.tools : []
    return tools.map((tool) => String(asObject(tool).name ?? "")).filter(Boolean)
  }

  close(): void {
    this.disposed = true
    this.ready = undefined
    this.failAll(new Error("upstream client closed"))
    const child = this.child
    this.child = undefined
    if (child) {
      try {
        child.kill()
      } catch {
        // already gone
      }
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.disposed) throw new Error("upstream client is closed")
    if (!this.ready) {
      const start = this.start()
      this.ready = start
      try {
        await start
      } catch (error) {
        if (this.ready === start) this.ready = undefined
        throw error
      }
    } else {
      await this.ready
    }
  }

  private async start(): Promise<void> {
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child = child
    this.buffer = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => this.onData(chunk))
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      if (process.env.JIRAFFIC_DEBUG) process.stderr.write(`[jiraffic-upstream] ${chunk}`)
    })
    child.on("error", (error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)))
    })
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = undefined
      if (this.ready) this.ready = undefined
      if (!this.disposed) {
        this.failAll(new Error(`mcp-atlassian exited (${code ?? signal ?? "unknown"})`))
      }
    })
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "jiraffic-mcp-proxy", version: "0.1.0" },
    })
    this.notify("notifications/initialized", {})
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    for (;;) {
      const newline = this.buffer.indexOf("\n")
      if (newline < 0) break
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const object = asObject(message)
      const id = typeof object.id === "number" ? object.id : undefined
      if (id === undefined) continue
      const pending = this.pending.get(id)
      if (!pending) continue
      this.pending.delete(id)
      clearTimeout(pending.timer)
      if (object.error) {
        const error = asObject(object.error)
        pending.reject(new Error(String(error.message ?? "upstream MCP error")))
      } else {
        pending.resolve(object.result)
      }
    }
  }

  private notify(method: string, params: JsonObject): void {
    const child = this.child
    if (!child || !child.stdin.writable) return
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
  }

  private request(method: string, params: JsonObject): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const child = this.child
      if (!child || !child.stdin.writable) {
        reject(new Error("mcp-atlassian is not running"))
        return
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`upstream ${method} timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    })
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }
}
