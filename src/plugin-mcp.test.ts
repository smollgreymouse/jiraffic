import { describe, expect, test } from "bun:test"
import { createServer } from "node:net"
import plugin, { linkedSessionTitle } from "./index.js"

describe("linkedSessionTitle", () => {
  test("honors explicit override, falls back to the [KEY] summary template and truncates", () => {
    expect(linkedSessionTitle({ key: "PROJ-1", summary: "Fix login" }, "  custom title  ")).toBe("custom title")
    expect(linkedSessionTitle({ key: "PROJ-1", summary: "Fix login" })).toBe("[PROJ-1] Fix login")
    expect(linkedSessionTitle({ key: "PROJ-1", summary: "x".repeat(200) }, "   ")).toHaveLength(120)
  })
})

type Stored = Map<string, unknown>

function storage(initial: Record<string, unknown> = {}) {
  const map: Stored = new Map(Object.entries(initial))
  return {
    map,
    async get(key: string) {
      return map.get(key)
    },
    async set(key: string, value: unknown) {
      map.set(key, value)
    },
    async remove(key: string) {
      map.delete(key)
    },
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function withEnvCleared<T>(run: () => Promise<T>): Promise<T> {
  const keys = ["JIRA_URL", "JIRA_TOKEN", "JIRA_PERSONAL_TOKEN", "JIRA_USERNAME", "JIRA_PASSWORD"]
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

describe("plugin MCP integration", () => {
  test("registers direct MCP + keeps session tools plain + serves loopback HTTP tools", async () => {
    await withEnvCleared(async () => {
      const port = await freePort()
      const store = storage({
        conn: {
          url: "https://jira.example.com",
          authMode: "basic",
          username: "u",
          password: "p",
          sslVerify: true,
          savedAt: 1,
        },
        board: { boardID: 7, sprintID: null, jql: null, quickFilterIDs: ["qf1"] },
        "task:jira.example.com:PROJ-1": {
          sessions: [{ sessionID: "ses_1", directory: "/work", createdAt: 1 }],
          updatedAt: 1,
        },
        "sess:ses_1": { site: "jira.example.com", key: "PROJ-1" },
      })
      const handlers: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>> = {}
      const toolSpecs: { name: string }[] = []
      let mcpRender: ((editor: { set(name: string, config: Record<string, unknown>): void }) => void) | undefined
      const mcpConfigs: Record<string, Record<string, unknown>> = {}
      const mcpEditor = {
        set(name: string, config: Record<string, unknown>) {
          mcpConfigs[name] = config
        },
      }
      const ctx = {
        options: { jira: { mcpPort: port } },
        location: { directory: "/work" },
        storage: store,
        session: {
          async get({ sessionID }: { sessionID: string }) {
            if (sessionID !== "ses_1") {
              const error = new Error("missing")
              error.name = "SessionNotFoundError"
              throw error
            }
            return { id: sessionID, title: "Linked session", archived: false, metadata: {} }
          },
          async create() {
            throw new Error("not used")
          },
          async update() {
            return undefined
          },
        },
        rpc: {
          async register(_definition: unknown, table: typeof handlers) {
            Object.assign(handlers, table)
            return { events: { emit: async () => undefined } }
          },
        },
        event: {
          async *subscribe({ signal }: { types: readonly string[]; signal: AbortSignal }) {
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve()
              else signal.addEventListener("abort", () => resolve(), { once: true })
            })
          },
        },
        tool: {
          async transform(render: (editor: { add(spec: { name: string }): void }) => void) {
            render({ add: (spec) => toolSpecs.push(spec) })
            return undefined
          },
        },
        mcp: {
          async transform(render: (editor: { set(name: string, config: Record<string, unknown>): void }) => void) {
            mcpRender = render
            render(mcpEditor)
            return undefined
          },
          async reload() {
            mcpConfigs && mcpRender?.(mcpEditor)
          },
        },
      }
      const cleanup = await plugin.setup(ctx as never)
      try {
        // Direct MCP child config (OpenCode) with resolved connection + selection.
        const config = mcpConfigs.jira
        expect(config.type).toBe("local")
        const command = config.command as string[]
        expect(command.slice(1)).toEqual([expect.stringContaining("src/mcp/server.ts"), "--stdio"])
        const environment = config.environment as Record<string, string>
        expect(environment.JIRA_URL).toBe("https://jira.example.com")
        expect(environment.JIRA_USERNAME).toBe("u")
        expect(environment.JIRA_PASSWORD).toBe("p")
        expect(environment.JIRAFFIC_DEFAULT_BOARD_ID).toBe("7")
        expect(environment.JIRAFFIC_DIRECTORY).toBe("/work")

        // Plain tools: only stateful session tools remain.
        expect(toolSpecs.map((spec) => spec.name)).toEqual([
          "jira_session_create",
          "jira_session_link",
          "jira_session_unlink",
        ])

        // Lightweight metadata RPC methods used by the proxy bridge.
        const selected = (await handlers["board.selection"]({}, { signal: new AbortController().signal })) as {
          selected: { boardID: number; quickFilterIDs: string[] }
        }
        expect(selected.selected).toMatchObject({ boardID: 7, quickFilterIDs: ["qf1"] })
        const sessions = (await handlers["mapping.sessions"]({ key: "PROJ-1" }, { signal: new AbortController().signal })) as {
          sessions: { sessionID: string; title: string }[]
        }
        expect(sessions.sessions).toEqual([
          expect.objectContaining({ sessionID: "ses_1", title: "Linked session" }),
        ])
        const counts = (await handlers["mapping.counts"]({ keys: ["PROJ-1", "PROJ-2"] }, { signal: new AbortController().signal })) as {
          counts: Record<string, number>
        }
        expect(counts.counts).toEqual({ "PROJ-1": 1, "PROJ-2": 0 })

        // Loopback Streamable HTTP endpoint (LeanCTX mode) lists the curated tools.
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        })
        expect(response.status).toBe(200)
        const payload = (await response.json()) as { result: { tools: { name: string }[] } }
        expect(payload.result.tools.map((tool) => tool.name)).toEqual([
          "issue_get",
          "issue_transitions",
          "issue_transition",
          "board_list",
          "board_get",
          "board_issues",
        ])
      } finally {
        await cleanup()
      }
    })
  })
})
