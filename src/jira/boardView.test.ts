import { describe, expect, test } from "bun:test"
import { boardJqlParts, boardViewJql, doneStatusIDs, type BoardSelection } from "./boardView.js"

describe("boardView", () => {
  const columns = [
    {
      name: "To Do",
      statuses: [{ id: "1", name: "Open", categoryKey: "new" }],
    },
    {
      name: "In Progress",
      statuses: [{ id: "3", name: "In Progress", categoryKey: "indeterminate" }],
    },
    {
      name: "Done",
      statuses: [
        { id: "5", name: "Done", categoryKey: "done" },
        { id: "6", name: "Closed (legacy)" },
      ],
    },
  ]

  test("doneStatusIDs includes done-category statuses and done-column statuses", () => {
    expect([...doneStatusIDs(columns)].sort()).toEqual(["5", "6"])
  })

  test("boardJqlParts mirrors columns, cutoff, subquery, quick filters, sprint and jql", () => {
    const selection: BoardSelection = { boardID: 7, sprintID: 12, jql: "project = PROJ", quickFilterIDs: ["qf1"] }
    const viewConfig = {
      quickFilters: [{ id: "qf1", name: "Mine", query: "assignee = currentUser()" }],
      subqueries: ["labels != hidden"],
      oldDoneIssuesCutoff: "-30d",
    }
    expect(boardJqlParts(selection, columns, viewConfig)).toEqual([
      "status in (1,3,5,6)",
      "(status not in (5,6) OR updated >= -30d)",
      "(labels != hidden)",
      "(assignee = currentUser())",
      "sprint = 12",
      "(project = PROJ)",
    ])
  })

  test("without view config done statuses are excluded", () => {
    const parts = boardJqlParts({ boardID: 7, sprintID: null, jql: null, quickFilterIDs: [] }, columns, null)
    expect(parts).toEqual(["status in (1,3,5,6)", "status not in (5,6)"])
  })

  test("boardViewJql joins parts and returns undefined when empty", () => {
    expect(boardViewJql({ boardID: 7, sprintID: null, jql: null, quickFilterIDs: [] }, [], null)).toBeUndefined()
    expect(boardViewJql({ boardID: 7, sprintID: null, jql: "project = X", quickFilterIDs: [] }, [], null)).toBe(
      "project = X",
    )
  })
})
