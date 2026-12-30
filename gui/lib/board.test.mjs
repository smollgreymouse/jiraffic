import { test, expect } from "bun:test"
import { buildColumns, columnTone, groupIssues, issueColumnIndex, issueCounts, menuPanelPosition, relativeTime, slugify } from "./board.js"

const COLUMNS = [
  { name: "Backlog", statuses: [{ id: "10001", name: "Backlog", categoryKey: "new" }] },
  { name: "In Progress", statuses: [{ id: "3", name: "In Progress", categoryKey: "indeterminate" }] },
  { name: "Done", statuses: [{ id: "10002", name: "Done", categoryKey: "done" }] },
]

const ISSUES = [
  { key: "P-1", summary: "a", status: { id: "10001", name: "Backlog", categoryKey: "new" } },
  { key: "P-2", summary: "b", status: { id: "3", name: "In Progress", categoryKey: "indeterminate" } },
  { key: "P-3", summary: "c", status: { id: "10002", name: "Done", categoryKey: "done" } },
]

test("buildColumns normalizes statuses and tones from category", () => {
  const columns = buildColumns(COLUMNS)
  expect(columns.map((c) => c.tone)).toEqual(["neutral", "progress", "done"])
  expect(columns[0].id).toBe("backlog")
  expect(columns[2].statuses[0].id).toBe("10002")
})

test("columnTone falls back to a stable hash tone for custom categories", () => {
  const custom = { name: "Waiting", statuses: [{ id: "9", name: "Waiting" }] }
  expect(columnTone(custom)).toBe(columnTone(custom))
  expect(["violet", "teal", "amber", "blue", "green", "slate"]).toContain(columnTone(custom))
})

test("groupIssues places issues by status id and collects orphans", () => {
  const columns = buildColumns(COLUMNS)
  const { lists, orphans } = groupIssues([...ISSUES, { key: "P-9", summary: "x", status: { id: "777", name: "Odd" } }], columns)
  expect(lists[0].map((i) => i.key)).toEqual(["P-1"])
  expect(lists[1].map((i) => i.key)).toEqual(["P-2"])
  expect(lists[2].map((i) => i.key)).toEqual(["P-3"])
  expect(orphans.map((i) => i.key)).toEqual(["P-9"])
})

test("issueColumnIndex falls back to status category when ids drift", () => {
  const columns = buildColumns(COLUMNS)
  expect(issueColumnIndex({ status: { id: "999", categoryKey: "indeterminate" } }, columns)).toBe(1)
  expect(issueColumnIndex({ status: { id: "999" } }, columns)).toBe(-1)
})

test("issueCounts maps counts and defaults to zero", () => {
  const counts = issueCounts(ISSUES, { "P-2": 3 })
  expect(counts.get("P-1")).toBe(0)
  expect(counts.get("P-2")).toBe(3)
})

test("menuPanelPosition clamps near the pointer point", () => {
  expect(menuPanelPosition(null)).toBeNull()
  expect(menuPanelPosition({ x: 100, y: 200 }, 240, 8)).toEqual({ left: 8, top: 208 })
  expect(menuPanelPosition({ x: 600, y: 120 }, 240, 8)).toEqual({ left: 384, top: 128 })
})

test("slugify and relativeTime basics", () => {
  expect(slugify("In Progress!")).toBe("in-progress")
  expect(relativeTime("not-a-date")).toBe("")
  expect(relativeTime(new Date(Date.now() - 120000).toISOString())).toBe("2m")
})
