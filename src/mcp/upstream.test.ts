import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { UpstreamMcpClient } from "./upstream.js"

const fixture = fileURLToPath(new URL("./test-fixtures/fake-mcp-atlassian.mjs", import.meta.url))
const serverEntry = fileURLToPath(new URL("./server.ts", import.meta.url))

function waitForResponses(child: ReturnType<typeof spawn>, count: number, timeoutMs = 10000): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const responses: Record<string, unknown>[] = []
    let buffer = ""
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} responses; got ${responses.length}`)), timeoutMs)
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf("\n")
        if (newline < 0) break
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (!line) continue
        responses.push(JSON.parse(line) as Record<string, unknown>)
        if (responses.length >= count) {
          clearTimeout(timer)
          resolve(responses)
          return
        }
      }
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function writeLine(child: ReturnType<typeof spawn>, message: unknown): void {
  child.stdin?.write(JSON.stringify(message) + "\n")
}

describe("upstream mcp-atlassian client", () => {
  test("initializes, lists tools and calls tools over stdio", async () => {
    const client = new UpstreamMcpClient(process.execPath, [fixture], { ...process.env }, tmpdir())
    try {
      const tools = await client.listTools()
      expect(tools).toContain("jira_get_issue")
      expect(tools).toContain("jira_get_board_issues")
      const issue = await client.callTool("jira_get_issue", { issue_key: "PROJ-9" })
      const parsed = JSON.parse(issue) as { key: string; description: string }
      expect(parsed.key).toBe("PROJ-9")
      expect(parsed.description).toBe("Fixture body")
    } finally {
      client.close()
    }
  })
})

describe("jiraffic MCP stdio entrypoint", () => {
  test("speaks MCP JSON-RPC and proxies curated tools to the upstream child", async () => {
    const child = spawn(process.execPath, [serverEntry, "--stdio"], {
      env: {
        ...process.env,
        JIRA_URL: "https://jira.example.com",
        JIRA_USERNAME: "u",
        JIRA_PASSWORD: "p",
        JIRAFFIC_UPSTREAM_CMD: `${process.execPath} ${fixture}`,
        JIRAFFIC_RPC_SERVER: "http://127.0.0.1:1",
        JIRAFFIC_RPC_PASSWORD: "none",
      },
      stdio: ["pipe", "pipe", "pipe"],
    })
    try {
      writeLine(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      })
      writeLine(child, { jsonrpc: "2.0", method: "notifications/initialized", params: {} })
      writeLine(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      writeLine(child, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "issue_get", arguments: { key: "PROJ-1" } } })
      writeLine(child, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "issue_transition", arguments: { key: "PROJ-1", status: "Done" } },
      })
      const responses = await waitForResponses(child, 4)
      const byId = new Map(responses.map((response) => [response.id, response]))
      expect(((byId.get(1)?.result as Record<string, unknown>).serverInfo as Record<string, unknown>).name).toBe("jiraffic")
      const tools = (byId.get(2)?.result as { tools: { name: string }[] }).tools
      expect(tools.map((tool) => tool.name)).toContain("issue_get")
      expect(tools.map((tool) => tool.name)).toContain("board_issues")
      const issueText = (byId.get(3)?.result as { content: { text: string }[] }).content[0].text
      expect(issueText).toContain("[PROJ-1] Fixture issue")
      expect(issueText).toContain("Description:\nFixture body")
      expect(issueText).toContain("31: Done → Done (done)")
      expect(issueText).toContain("Linked sessions (0):")
      const movedText = (byId.get(4)?.result as { content: { text: string }[] }).content[0].text
      expect(movedText).toBe("Moved PROJ-1 → Done (transition 31: Done)")
    } finally {
      child.stdin?.end()
      child.kill()
    }
  })
})
