import { describe, expect, test } from "bun:test"
import {
  parseUpstreamJson,
  renderBoardInfoText,
  renderBoardIssuesText,
  renderBoardListText,
  renderIssueText,
  renderTransitionsText,
} from "./render.js"

describe("mcp render", () => {
  test("renders an upstream simplified issue with transitions and linked sessions", () => {
    const issueJson = JSON.stringify({
      key: "PROJ-1",
      summary: "Fix login",
      description: "Full task text",
      status: { name: "In Progress", category: "In Progress" },
      issue_type: { name: "Task" },
      priority: { name: "High" },
      assignee: { display_name: "Alice" },
      updated: "2026-12-30T10:00:00",
      browse_url: "https://jira.example.com/browse/PROJ-1",
      labels: ["backend", "urgent"],
      comments: [{ author: { display_name: "Bob" }, created: "2026-12-29", body: "Looks good" }],
      issuelinks: [
        {
          type: { name: "Blocks", outward: "blocks", inward: "is blocked by" },
          outward_issue: { key: "PROJ-2", summary: "Follow-up", status: { name: "Open" } },
        },
      ],
    })
    const transitionsJson = JSON.stringify([
      { id: "31", name: "Done", to: { id: "5", name: "Done", statusCategory: { key: "done" } }, has_screen: false },
      { id: "41", name: "Review", to: { id: "6", name: "Review" }, has_screen: true },
    ])
    const text = renderIssueText(
      "PROJ-1",
      parseUpstreamJson(issueJson),
      parseUpstreamJson(transitionsJson),
      [{ sessionID: "ses_1", title: "[PROJ-1] Fix login", directory: "/repo", archived: false }],
      issueJson,
    )
    expect(text).toContain("[PROJ-1] Fix login")
    expect(text).toContain("Status: In Progress (In Progress) · Type: Task · Priority: High · Assignee: Alice")
    expect(text).toContain("Description:\nFull task text")
    expect(text).toContain("- Bob (2026-12-29): Looks good")
    expect(text).toContain("- blocks: PROJ-2 — Follow-up [Open]")
    expect(text).toContain('- 31: Done → Done (done)')
    expect(text).toContain("- 41: Review → Review (requires form fields — cannot be applied via API)")
    expect(text).toContain("Linked sessions (1):")
    expect(text).toContain("- ses_1 [PROJ-1] Fix login [/repo]")
  })

  test("renders unassigned and missing optional sections", () => {
    const issueJson = JSON.stringify({
      key: "PROJ-2",
      summary: "Plain",
      assignee: { display_name: "Unassigned" },
      status: { name: "Open" },
    })
    const text = renderIssueText("PROJ-2", parseUpstreamJson(issueJson), parseUpstreamJson("[]"), [], issueJson)
    expect(text).toContain("Assignee: -")
    expect(text).toContain("Comments: none")
    expect(text).toContain("Linked issues: none")
    expect(text).toContain("Linked sessions (0):\n- none")
  })

  test("degrades to raw output on malformed upstream payloads", () => {
    const text = renderIssueText("PROJ-3", parseUpstreamJson("oops not json"), { ok: false, raw: "oops not json" }, [], "oops not json")
    expect(text).toContain("[PROJ-3]")
    expect(text).toContain("[degraded: unexpected upstream response")
    expect(text).toContain("oops not json")
  })

  test("renders transitions text", () => {
    const json = JSON.stringify([
      { id: "11", name: "In Progress", to: { name: "In Progress", statusCategory: { key: "indeterminate" } }, has_screen: false },
    ])
    const text = renderTransitionsText(parseUpstreamJson(json), json)
    expect(text).toBe("Available transitions:\n- 11: In Progress → In Progress (indeterminate)")
  })

  test("renders board list and degrades cleanly", () => {
    const json = JSON.stringify([{ id: 7, name: "Main Board", type: "scrum" }])
    expect(renderBoardListText(parseUpstreamJson(json), json)).toBe("Boards (1):\n- #7 Main Board (scrum)")
    expect(renderBoardListText(parseUpstreamJson("raw"), "raw")).toContain("[degraded")
  })

  test("renders board info with columns, quick filters, sprints and selection", () => {
    const text = renderBoardInfoText({
      board: { id: 7, name: "Main", type: "scrum" },
      columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open", categoryKey: "new" }] }],
      quickFilters: [{ id: "qf1", name: "Mine", query: "assignee = currentUser()" }],
      subqueries: [],
      sprints: [{ id: 12, name: "Sprint 1", state: "active" }],
      selected: { boardID: 7, sprintID: 12, jql: null, quickFilterIDs: ["qf1"] },
    })
    expect(text).toContain("Board #7: Main (scrum)")
    expect(text).toContain("- To Do: Open (new)")
    expect(text).toContain("- qf1: Mine — assignee = currentUser()")
    expect(text).toContain("- 12: Sprint 1 [active]")
    expect(text).toContain("Selected: board #7 · sprint 12 · quick filters: qf1")
  })

  test("renders board issues with total/truncation and linked-session counts", () => {
    const json = JSON.stringify({
      total: 120,
      start_at: 0,
      max_results: 2,
      issues: [
        { key: "PROJ-1", summary: "One", status: { name: "In Progress" }, assignee: { display_name: "Alice" } },
        { key: "PROJ-2", summary: "Two", status: { name: "Open" }, assignee: { display_name: "Unassigned" } },
      ],
    })
    const text = renderBoardIssuesText(parseUpstreamJson(json), json, 7, { "PROJ-1": 2 })
    expect(text).toBe(
      [
        "Board #7: showing 2 of 120 (truncated — narrow with jql)",
        "- PROJ-1 [In Progress] One · Alice · 2 sessions",
        "- PROJ-2 [Open] Two · unassigned · 0 sessions",
      ].join("\n"),
    )
  })
})
