import { describe, expect, test } from "bun:test"
import { createProxyRuntime, type UpstreamLike } from "./proxy.js"
import type { BoardMetadata, ProxyMetadata } from "./metadata.js"
import { startMcpHttpServer } from "./http.js"
import type { ResolvedProfile } from "../conn.js"

const profile: ResolvedProfile = {
  url: "https://jira.example.com",
  authMode: "basic",
  username: "u",
  password: "p",
  sslVerify: true,
  source: "storage",
}

function fakeUpstream(calls: { name: string; args: Record<string, unknown> }[]): UpstreamLike {
  return {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === "jira_get_issue") {
        return JSON.stringify({
          key: args.issue_key,
          summary: "Task title",
          description: "Task body",
          status: { name: "In Progress" },
          issue_type: { name: "Task" },
          priority: { name: "High" },
          assignee: { display_name: "Alice" },
          updated: "2026-12-30",
          browse_url: `https://jira.example.com/browse/${args.issue_key}`,
          labels: [],
          comments: [{ author: { display_name: "Bob" }, created: "2026-12-29", body: "note" }],
          issuelinks: [],
        })
      }
      if (name === "jira_get_transitions") {
        return JSON.stringify([
          { id: "31", name: "Done", to: { id: "5", name: "Done", statusCategory: { key: "done" } }, has_screen: false },
          { id: "41", name: "Review", to: { id: "6", name: "Review" }, has_screen: true },
        ])
      }
      if (name === "jira_transition_issue") return JSON.stringify({ ok: true })
      if (name === "jira_get_agile_boards") {
        return JSON.stringify([{ id: 7, name: "Main Board", type: "scrum" }])
      }
      if (name === "jira_get_board_issues") {
        return JSON.stringify({
          total: 3,
          start_at: 0,
          max_results: 50,
          issues: [
            { key: "PROJ-1", summary: "One", status: { name: "Open" }, assignee: { display_name: "Alice" } },
            { key: "PROJ-2", summary: "Two", status: { name: "Done" }, assignee: { display_name: "Unassigned" } },
          ],
        })
      }
      throw new Error(`unexpected upstream tool ${name}`)
    },
  }
}

function metadata(overrides: Partial<ProxyMetadata> = {}): ProxyMetadata {
  return {
    async selection() {
      return null
    },
    async counts() {
      return {}
    },
    async sessions() {
      return []
    },
    async boardGet() {
      return null
    },
    ...overrides,
  }
}

function boardMeta(): BoardMetadata {
  return {
    board: { id: 7, name: "Main Board", type: "scrum" },
    columns: [
      { name: "To Do", statuses: [{ id: "1", name: "Open", categoryKey: "new" }] },
      { name: "Done", statuses: [{ id: "5", name: "Done", categoryKey: "done" }] },
    ],
    quickFilters: [{ id: "qf1", name: "Mine", query: "assignee = currentUser()" }],
    subqueries: ["labels != hidden"],
    oldDoneIssuesCutoff: "-30d",
    sprints: [{ id: 12, name: "Sprint 1", state: "active" }],
    selected: { boardID: 7, sprintID: 12, jql: "project = PROJ", quickFilterIDs: ["qf1"] },
  }
}

describe("MCP proxy runtime", () => {
  test("initialize and tools/list expose the curated surface", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const init = await runtime.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    })
    expect((init?.result as Record<string, unknown>).protocolVersion).toBe("2025-03-26")
    expect((init?.result as Record<string, unknown>).serverInfo).toEqual({ name: "jiraffic", version: "0.1.0" })
    const list = await runtime.handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    const tools = (list?.result as { tools: { name: string; annotations: Record<string, unknown> }[] }).tools
    expect(tools.map((tool) => tool.name)).toEqual([
      "issue_get",
      "issue_transitions",
      "issue_transition",
      "board_list",
      "board_get",
      "board_issues",
    ])
    expect(tools.find((tool) => tool.name === "issue_get")?.annotations.readOnlyHint).toBe(true)
    await runtime.close()
  })

  test("issue_get calls upstream get_issue + get_transitions and merges linked sessions", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata({
        async sessions(key) {
          expect(key).toBe("PROJ-1")
          return [{ sessionID: "ses_9", title: "linked", directory: "/repo", archived: false }]
        },
      }),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const text = await runtime.callTool("issue_get", { key: "PROJ-1" })
    expect(calls.map((call) => call.name).sort()).toEqual(["jira_get_issue", "jira_get_transitions"])
    expect(calls.find((call) => call.name === "jira_get_issue")?.args.fields).toContain("description")
    expect(text).toContain("[PROJ-1] Task title")
    expect(text).toContain("Description:\nTask body")
    expect(text).toContain("- Bob (2026-12-29): note")
    expect(text).toContain("Linked sessions (1):")
    expect(text).toContain("- ses_9 linked [/repo]")
  })

  test("issue_transition resolves by status and refuses has_screen", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const moved = await runtime.callTool("issue_transition", { key: "PROJ-1", status: "done" })
    expect(moved).toBe("Moved PROJ-1 → Done (transition 31: Done)")
    expect(calls.find((call) => call.name === "jira_transition_issue")?.args).toEqual({
      issue_key: "PROJ-1",
      transition_id: "31",
    })
    await expect(runtime.callTool("issue_transition", { key: "PROJ-1", transitionId: "41" })).rejects.toThrow(
      'requires form fields in Jira',
    )
    await expect(runtime.callTool("issue_transition", { key: "PROJ-1", status: "nope" })).rejects.toThrow(
      "Unknown transition for PROJ-1",
    )
  })

  test("board_issues synthesizes board-view JQL and linked session counts", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata({
        async boardGet() {
          return boardMeta()
        },
        async counts(keys) {
          expect(keys).toEqual(["PROJ-1", "PROJ-2"])
          return { "PROJ-1": 2 }
        },
      }),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const text = await runtime.callTool("board_issues", { limit: 10 })
    const call = calls.find((entry) => entry.name === "jira_get_board_issues")
    expect(call?.args.board_id).toBe("7")
    expect(call?.args.limit).toBe(10)
    const jql = String(call?.args.jql)
    expect(jql).toContain("status in (1,5)")
    expect(jql).toContain("(status not in (5) OR updated >= -30d)")
    expect(jql).toContain("(labels != hidden)")
    expect(jql).toContain("(assignee = currentUser())")
    expect(jql).toContain("sprint = 12")
    expect(jql).toContain("(project = PROJ)")
    expect(text).toContain("Board #7: showing 2 of 3 (truncated — narrow with jql)")
    expect(text).toContain("- PROJ-1 [Open] One · Alice · 2 sessions")
    expect(text).toContain("- PROJ-2 [Done] Two · unassigned · 0 sessions")
  })

  test("board_issues degrades without plugin metadata: explicit boardId + jql still work", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const text = await runtime.callTool("board_issues", { boardId: 9, jql: "assignee = currentUser()" })
    const call = calls.find((entry) => entry.name === "jira_get_board_issues")
    expect(call?.args.board_id).toBe("9")
    expect(call?.args.jql).toBe("assignee = currentUser()")
    expect(text).toContain("Board #9: showing 2 of 3")
  })

  test("board_get uses plugin metadata when available and upstream board list otherwise", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const withMeta = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata({
        async boardGet() {
          return boardMeta()
        },
      }),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const rich = await withMeta.callTool("board_get", {})
    expect(rich).toContain("Board #7: Main Board (scrum)")
    expect(rich).toContain("- To Do: Open (new)")
    expect(rich).toContain("- qf1: Mine — assignee = currentUser()")
    const fallback = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    const minimal = await fallback.callTool("board_get", { boardId: 7 })
    expect(minimal).toBe("Board #7: Main Board (scrum)")
  })

  test("board_list renders upstream boards", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    expect(await runtime.callTool("board_list")).toBe("Boards (1):\n- #7 Main Board (scrum)")
  })

  test("issue tools reject malformed keys with a clean error before upstream", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = []
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream(calls) }),
    })
    await expect(runtime.callTool("issue_get", { key: "NO-SUCH-KEY-999999" })).rejects.toThrow(
      'Invalid Jira issue key "NO-SUCH-KEY-999999" — expected the PROJ-123 format',
    )
    await expect(runtime.callTool("issue_transitions", { key: "lower-1" })).rejects.toThrow("Invalid Jira issue key")
    expect(calls).toEqual([])
  })

  test("unconfigured profile and unknown tools return tool errors", async () => {
    const runtime = createProxyRuntime({
      async getProfile() {
        return null
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream([]) }),
    })
    const unconfigured = await runtime.handleRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "issue_get", arguments: { key: "PROJ-1" } },
    })
    expect((unconfigured?.result as { isError: boolean }).isError).toBe(true)
    expect((unconfigured?.result as { content: { text: string }[] }).content[0].text).toContain("Jira is not configured")
    const unknown = await runtime.handleRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    })
    expect((unknown?.result as { isError: boolean }).isError).toBe(true)
    const missing = await runtime.handleRpc({ jsonrpc: "2.0", id: 3, method: "resources/list", params: {} })
    expect((missing?.error as { code: number }).code).toBe(-32601)
    const notification = await runtime.handleRpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })
    expect(notification).toBeNull()
  })

  test("Streamable HTTP endpoint answers POST /mcp and rejects GET", async () => {
    const runtime = createProxyRuntime({
      async getProfile() {
        return profile
      },
      metadata: metadata(),
      createUpstream: () => ({ client: fakeUpstream([]) }),
    })
    const server = await startMcpHttpServer({ runtime, port: 0 })
    try {
      const init = await fetch(server.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream, application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rmcp", version: "1" } },
        }),
      })
      expect(init.status).toBe(200)
      expect(init.headers.get("content-type")).toContain("application/json")
      const body = (await init.json()) as { result: { serverInfo: { name: string } } }
      expect(body.result.serverInfo.name).toBe("jiraffic")

      const list = await fetch(server.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      })
      expect(list.status).toBe(200)
      const listBody = (await list.json()) as { result: { tools: unknown[] } }
      expect(listBody.result.tools.length).toBe(6)

      const notification = await fetch(server.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      })
      expect(notification.status).toBe(202)

      const get = await fetch(server.url, { method: "GET" })
      expect(get.status).toBe(405)
      const del = await fetch(server.url, { method: "DELETE" })
      expect(del.status).toBe(405)
      const notFound = await fetch(server.url.replace("/mcp", "/other"), { method: "POST", body: "{}" })
      expect(notFound.status).toBe(404)
    } finally {
      await server.close()
      await runtime.close()
    }
  })
})
