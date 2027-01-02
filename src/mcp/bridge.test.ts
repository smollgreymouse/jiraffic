import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { HttpMetadata } from "./bridge.js"

type Call = { method: string; directory: string | null; auth: string; input: Record<string, unknown> }

async function withServer<T>(handler: (call: Call) => { status?: number; body?: unknown }, run: (url: string, calls: Call[]) => Promise<T>): Promise<T> {
  const calls: Call[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { input?: Record<string, unknown> }
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const method = url.pathname.split("/").pop() ?? ""
    const call: Call = {
      method,
      directory: url.searchParams.get("location[directory]"),
      auth: String(req.headers.authorization ?? ""),
      input: body.input ?? {},
    }
    calls.push(call)
    const result = handler(call)
    res.writeHead(result.status ?? 200, { "Content-Type": "application/json" })
    res.end(JSON.stringify(result.body ?? {}))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  try {
    return await run(`http://127.0.0.1:${port}`, calls)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe("HttpMetadata plugin bridge", () => {
  test("calls plugin RPC with basic auth, location query and input wrapper", async () => {
    await withServer(
      (call) => {
        if (call.method === "board.selection") {
          return { body: { output: { selected: { boardID: 7, sprintID: 12, jql: null, quickFilterIDs: ["qf1"] } } } }
        }
        if (call.method === "mapping.counts") {
          return { body: { output: { counts: { "PROJ-1": 2 } } } }
        }
        if (call.method === "mapping.sessions") {
          return { body: { output: { sessions: [{ sessionID: "ses_1", title: "t" }] } } }
        }
        if (call.method === "board.get") {
          return {
            body: {
              output: {
                board: { id: 7, name: "Main", type: "scrum" },
                columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }],
                quickFilters: [{ id: "qf1", name: "Mine", query: "assignee = currentUser()" }],
                subqueries: ["labels != hidden"],
                oldDoneIssuesCutoff: "-30d",
                sprints: [{ id: 12, name: "Sprint 1", state: "active" }],
                selected: { boardID: 7, sprintID: 12, jql: null, quickFilterIDs: ["qf1"] },
              },
            },
          }
        }
        return { status: 404, body: { error: "nope" } }
      },
      async (url, calls) => {
        const bridge = new HttpMetadata({ serverUrl: url, password: "secret", directory: "/work/space" })
        expect(await bridge.selection()).toEqual({ boardID: 7, sprintID: 12, jql: null, quickFilterIDs: ["qf1"] })
        expect(await bridge.counts(["PROJ-1"])).toEqual({ "PROJ-1": 2 })
        expect(await bridge.sessions("PROJ-1")).toEqual([{ sessionID: "ses_1", title: "t" }])
        const meta = await bridge.boardGet()
        expect(meta?.board).toEqual({ id: 7, name: "Main", type: "scrum" })
        expect(meta?.subqueries).toEqual(["labels != hidden"])
        expect(meta?.oldDoneIssuesCutoff).toBe("-30d")
        expect(meta?.quickFilters[0]?.id).toBe("qf1")
        expect(calls.every((call) => call.directory === "/work/space")).toBe(true)
        expect(calls.every((call) => call.auth === `Basic ${Buffer.from("opencode:secret").toString("base64")}`)).toBe(true)
        expect(calls.find((call) => call.method === "mapping.counts")?.input).toEqual({ keys: ["PROJ-1"] })
      },
    )
  })

  test("degrades to empty metadata when the plugin is unreachable", async () => {
    const bridge = new HttpMetadata({ serverUrl: "http://127.0.0.1:1", password: "x" })
    expect(await bridge.selection()).toBeNull()
    expect(await bridge.counts(["PROJ-1"])).toEqual({})
    expect(await bridge.sessions("PROJ-1")).toEqual([])
    expect(await bridge.boardGet()).toBeNull()
  })
})
