#!/usr/bin/env bun
// Minimal mcp-atlassian stand-in for tests: newline-delimited JSON-RPC over stdio.
let buffer = ""

function write(message) {
  process.stdout.write(JSON.stringify(message) + "\n")
}

function handle(message) {
  const { id, method, params = {} } = message
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp-atlassian", version: "0.25.2" },
      },
    }
  }
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          { name: "jira_get_issue" },
          { name: "jira_get_transitions" },
          { name: "jira_transition_issue" },
          { name: "jira_get_agile_boards" },
          { name: "jira_get_board_issues" },
        ],
      },
    }
  }
  if (method === "tools/call") {
    const name = params.name
    const args = params.arguments ?? {}
    let text
    if (name === "jira_get_issue") {
      const key = args.issue_key ?? "UNKNOWN-1"
      text = JSON.stringify({
        key,
        summary: "Fixture issue",
        description: "Fixture body",
        status: { name: "Open" },
        issue_type: { name: "Task" },
        priority: { name: "Low" },
        assignee: { display_name: "Alice" },
        updated: "2026-12-30",
        browse_url: `https://jira.example.com/browse/${key}`,
        labels: ["fixture"],
        comments: [],
        issuelinks: [],
      })
    } else if (name === "jira_get_transitions") {
      text = JSON.stringify([
        { id: "31", name: "Done", to: { id: "5", name: "Done", statusCategory: { key: "done" } }, has_screen: false },
        { id: "41", name: "Review", to: { id: "6", name: "Review" }, has_screen: true },
      ])
    } else if (name === "jira_transition_issue") {
      text = JSON.stringify({ ok: true })
    } else if (name === "jira_get_agile_boards") {
      text = JSON.stringify([
        { id: 7, name: "Main Board", type: "scrum" },
        { id: 8, name: "Other Board", type: "kanban" },
      ])
    } else if (name === "jira_get_board_issues") {
      text = JSON.stringify({
        total: 1,
        start_at: 0,
        max_results: 50,
        issues: [
          { key: "PROJ-1", summary: "One", status: { name: "Open" }, assignee: { display_name: "Unassigned" } },
        ],
      })
    } else {
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `unknown ${name}` }], isError: true } }
    }
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }
  }
  if (id === undefined) return null
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  for (;;) {
    const index = buffer.indexOf("\n")
    if (index < 0) break
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    const response = handle(message)
    if (response) write(response)
  }
})
process.stdin.on("end", () => process.exit(0))
process.stdin.resume()
