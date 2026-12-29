import { describe, expect, test } from "bun:test"
import { columnsFromIssues, mapBoard, mapBoardConfiguration, mapComments, mapLinks, mapIssue, mapTransition, unwrapPaged } from "./models.js"

const DC_ISSUE = {
  key: "ADS-123",
  fields: {
    summary: "Fix the login flow",
    description: "Users cannot log in.",
    status: { id: "3", name: "In Progress", statusCategory: { key: "indeterminate", name: "In Progress", colorName: "yellow" } },
    assignee: { displayName: "Николай", name: "nikolay" },
    reporter: { displayName: "QA" },
    issuetype: { name: "Bug" },
    priority: { name: "High" },
    labels: ["auth", "regress"],
    updated: "2026-12-28T10:00:00.000+0000",
    subtasks: [{ key: "ADS-124" }, { key: "ADS-125" }],
  },
}

describe("mapIssue", () => {
  test("maps DC fields into the flat board issue", () => {
    const issue = mapIssue(DC_ISSUE)
    expect(issue.key).toBe("ADS-123")
    expect(issue.summary).toBe("Fix the login flow")
    expect(issue.status).toEqual({ id: "3", name: "In Progress", categoryKey: "indeterminate", categoryName: "In Progress" })
    expect(issue.assignee).toBe("Николай")
    expect(issue.type).toBe("Bug")
    expect(issue.priority).toBe("High")
    expect(issue.labels).toEqual(["auth", "regress"])
    expect(issue.subtaskCount).toBe(2)
    expect(issue.description).toBe("Users cannot log in.")
  })

  test("tolerates missing assignee and priority", () => {
    const issue = mapIssue({ key: "X-1", fields: { summary: "s", status: { name: "Open" } } })
    expect(issue.assignee).toBeNull()
    expect(issue.priority).toBeNull()
    expect(issue.status.categoryKey).toBeUndefined()
    expect(issue.comments).toBeUndefined()
    expect(issue.links).toBeUndefined()
  })

  test("maps comments and issue links from detail fields", () => {
    const issue = mapIssue({
      key: "ADS-2",
      fields: {
        summary: "s",
        status: { name: "Open" },
        comment: { comments: [{ author: { displayName: "Bob" }, created: "2026-12-28T10:00:00", body: "Looks good" }] },
        issuelinks: [
          {
            type: { name: "Blocks", outward: "blocks", inward: "is blocked by" },
            outwardIssue: { key: "ADS-3", fields: { summary: "Other", status: { name: "In Progress", statusCategory: { key: "indeterminate" } } } },
          },
          {
            type: { name: "Relates", inward: "relates to", outward: "relates to" },
            inwardIssue: { key: "ADS-1", fields: { summary: "First" } },
          },
        ],
      },
    })
    expect(issue.comments).toEqual([{ author: "Bob", created: "2026-12-28T10:00:00", body: "Looks good" }])
    expect(issue.links).toEqual([
      { relation: "blocks", key: "ADS-3", summary: "Other", status: "In Progress", categoryKey: "indeterminate" },
      { relation: "relates to", key: "ADS-1", summary: "First" },
    ])
  })

  test("mapComments and mapLinks tolerate malformed input", () => {
    expect(mapComments(undefined)).toEqual([])
    expect(mapComments({ comments: [{ body: "" }] })).toEqual([])
    expect(mapLinks(undefined)).toEqual([])
    expect(mapLinks([{ type: { name: "Relates" } }])).toEqual([])
  })
})

describe("boards and columns", () => {
  test("mapBoard reads project location", () => {
    expect(mapBoard({ id: 861, name: "ADS Sprint", type: "scrum", location: { projectKey: "ADS" } })).toEqual({
      id: 861,
      name: "ADS Sprint",
      type: "scrum",
      projectKey: "ADS",
    })
  })

  test("mapBoardConfiguration enriches statuses with categories from allStatuses", () => {
    const raw = { columnConfig: { columns: [{ name: "To Do", statuses: [{ id: "1", name: "Open" }] }] } }
    const columns = mapBoardConfiguration(raw, [{ id: "1", name: "Open", categoryKey: "new", categoryName: "To Do" }])
    expect(columns).toEqual([{ name: "To Do", statuses: [{ id: "1", name: "Open", categoryKey: "new", categoryName: "To Do" }] }])
  })

  test("columnsFromIssues builds the category fallback", () => {
    const columns = columnsFromIssues([
      mapIssue(DC_ISSUE),
      mapIssue({ key: "A-1", fields: { summary: "s", status: { id: "1", name: "Open", statusCategory: { key: "new" } } } }),
    ])
    expect(columns.map((column) => column.name)).toEqual(["To Do", "In Progress"])
  })

  test("mapTransition carries hasScreen and target", () => {
    expect(
      mapTransition({ id: "31", name: "Close", to: { id: "10002", name: "Done", statusCategory: { key: "done" } }, hasScreen: true }),
    ).toEqual({ id: "31", name: "Close", to: { id: "10002", name: "Done", categoryKey: "done" }, hasScreen: true })
  })

  test("unwrapPaged accepts arrays and envelopes", () => {
    expect(unwrapPaged([{ id: 1 }, { id: 2 }], (item) => item).values).toHaveLength(2)
    const paged = unwrapPaged({ values: [{ id: 5 }], isLast: true, total: 1 }, (item) => item)
    expect(paged.isLast).toBe(true)
    expect(paged.total).toBe(1)
  })
})
