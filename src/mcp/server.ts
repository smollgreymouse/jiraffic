#!/usr/bin/env bun
/**
 * jiraffic MCP proxy entrypoint.
 *
 *   --stdio            MCP over stdio (OpenCode direct MCP + plugin)
 *   --http             streamable-HTTP MCP on 127.0.0.1:<port>/mcp (LeanCTX / headless)
 *   --port <port>      HTTP port (default: JIRAFFIC_MCP_PORT or 47921)
 *   --host <host>      HTTP bind host (default: 127.0.0.1)
 *   --env-file <path>  load KEY=VALUE connection env before resolving the profile
 *
 * stdout is reserved for MCP JSON-RPC in stdio mode; diagnostics go to stderr.
 */
import { pathToFileURL } from "node:url"
import { DEFAULT_MCP_PORT, loadEnvFile, profileFromEnv } from "./config.js"
import { HttpMetadata } from "./bridge.js"
import { createProxyRuntime, type ProxyRuntime } from "./proxy.js"
import { startMcpHttpServer } from "./http.js"

type Args = {
  mode: "stdio" | "http"
  host: string
  port: number
  envFile?: string
}

export function parseArgs(argv: string[]): Args {
  let mode: Args["mode"] = "stdio"
  let host = "127.0.0.1"
  let port = Number(process.env.JIRAFFIC_MCP_PORT) || DEFAULT_MCP_PORT
  let envFile: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--stdio") mode = "stdio"
    else if (arg === "--http") mode = "http"
    else if (arg === "--host" && argv[index + 1]) host = argv[++index]
    else if (arg === "--port" && argv[index + 1]) {
      const parsed = Number(argv[++index])
      if (Number.isInteger(parsed) && parsed >= 0) port = parsed
    } else if (arg === "--env-file" && argv[index + 1]) envFile = argv[++index]
  }
  return { mode, host, port }
}

function writeMessage(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + "\n")
}

async function runStdio(runtime: ProxyRuntime): Promise<void> {
  process.stdin.setEncoding("utf8")
  let buffer = ""
  let queue: Promise<void> = Promise.resolve()
  const shutdown = () => {
    void runtime.close().finally(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk
    const lines: string[] = []
    for (;;) {
      const newline = buffer.indexOf("\n")
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) lines.push(line)
    }
    if (lines.length === 0) return
    queue = queue.then(async () => {
      for (const line of lines) {
        let payload: unknown
        try {
          payload = JSON.parse(line)
        } catch {
          writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
          continue
        }
        try {
          if (Array.isArray(payload)) {
            const responses: unknown[] = []
            for (const message of payload) {
              const response = await runtime.handleRpc(message)
              if (response) responses.push(response)
            }
            if (responses.length > 0) writeMessage(responses)
          } else {
            const response = await runtime.handleRpc(payload)
            if (response) writeMessage(response)
          }
        } catch (error) {
          writeMessage({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: (error as Error)?.message ?? String(error) },
          })
        }
      }
    })
  })
  process.stdin.on("end", () => {
    void queue.then(() => runtime.close()).finally(() => process.exit(0))
  })
  process.stdin.resume()
}

export async function startProxyHttp(options: {
  runtime: ProxyRuntime
  host: string
  port: number
}): Promise<{ url: string; close(): Promise<void> }> {
  const started = await startMcpHttpServer({ runtime: options.runtime, host: options.host, port: options.port })
  return {
    url: started.url,
    async close() {
      await started.close()
      await options.runtime.close()
    },
  }
}

export function createRuntimeFromEnv(): ProxyRuntime {
  return createProxyRuntime({
    async getProfile() {
      return profileFromEnv()
    },
    metadata: new HttpMetadata(),
  })
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.envFile) loadEnvFile(args.envFile)
  const runtime = createRuntimeFromEnv()
  if (args.mode === "http") {
    const server = await startProxyHttp({ runtime, host: args.host, port: args.port })
    process.stderr.write(`[jiraffic-mcp] listening on ${server.url}\n`)
    const shutdown = () => {
      void server.close().finally(() => process.exit(0))
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
    return
  }
  await runStdio(runtime)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    process.stderr.write(`[jiraffic-mcp] fatal: ${(error as Error)?.stack ?? String(error)}\n`)
    process.exit(1)
  })
}
