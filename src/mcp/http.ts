import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { ProxyRuntime } from "./proxy.js"

type Json = Record<string, unknown>

const MAX_BODY_BYTES = 4 * 1024 * 1024

function jsonResponse(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end()
    return
  }
  res.writeHead(status, { "Content-Type": "application/json" })
  res.end(JSON.stringify(body))
}

function parseErrorMessage(): Json {
  return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error("request body too large")
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/**
 * Minimal MCP Streamable HTTP endpoint: POST /mcp accepts JSON-RPC (single or batch),
 * answers with JSON (or 202 for notifications); GET/DELETE return 405 (sessionless server).
 */
export function createMcpHttpHandler(runtime: ProxyRuntime): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
      return
    }
    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" })
      res.end(JSON.stringify({ error: "method not allowed" }))
      return
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" })
      res.end(JSON.stringify({ error: "method not allowed" }))
      return
    }
    let raw: string
    try {
      raw = await readBody(req)
    } catch (error) {
      jsonResponse(res, 413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: (error as Error).message } })
      return
    }
    let payload: unknown
    try {
      payload = raw.trim() ? JSON.parse(raw) : null
    } catch {
      jsonResponse(res, 400, parseErrorMessage())
      return
    }
    if (payload === null) {
      jsonResponse(res, 400, parseErrorMessage())
      return
    }
    if (Array.isArray(payload)) {
      const responses: Json[] = []
      for (const message of payload) {
        const response = await runtime.handleRpc(message)
        if (response) responses.push(response)
      }
      if (responses.length === 0) jsonResponse(res, 202)
      else jsonResponse(res, 200, responses)
      return
    }
    const response = await runtime.handleRpc(payload)
    if (!response) jsonResponse(res, 202)
    else jsonResponse(res, 200, response)
  }
}

export type McpHttpServer = {
  server: Server
  url: string
  port: number
  close(): Promise<void>
}

export async function startMcpHttpServer(options: {
  runtime: ProxyRuntime
  host?: string
  port: number
}): Promise<McpHttpServer> {
  const host = options.host ?? "127.0.0.1"
  const handler = createMcpHttpHandler(options.runtime)
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      if (!res.headersSent) jsonResponse(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32603, message: String((error as Error)?.message ?? error) } })
      else res.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(options.port, host)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : options.port
  return {
    server,
    port,
    url: `http://${host}:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
