import { test, expect } from "bun:test"
import { boardLabel, boardOptions, filterItems, sanitizeError, transitionsForColumn, transitionOptions } from "./jira.js"

const TRANSITIONS = [
  { id: "11", name: "Start", to: { id: "3", name: "In Progress" } },
  { id: "31", name: "Close", to: { id: "10002", name: "Done" }, hasScreen: true },
]

test("transitionsForColumn keeps only transitions into the column", () => {
  const column = { statuses: [{ id: "3" }] }
  const kept = transitionsForColumn(TRANSITIONS, column)
  expect(kept.map((t) => t.id)).toEqual(["11"])
})

test("transitionOptions labels target statuses", () => {
  expect(transitionOptions(TRANSITIONS)[1]).toEqual({ value: "31", label: "Close → Done" })
})

test("sanitizeError trims and bounds messages", () => {
  expect(sanitizeError(new Error("boom\n  detail"))).toBe("boom detail")
  expect(sanitizeError(undefined)).toBe("unknown error")
  expect(sanitizeError(new Error("x".repeat(500))).length).toBeLessThanOrEqual(300)
})

test("boardLabel formats project suffix", () => {
  expect(boardLabel({ name: "Sprint Board", projectKey: "ADS" })).toBe("Sprint Board (ADS)")
  expect(boardLabel(null)).toBe("no board")
})

test("filterItems matches label and description case-insensitively", () => {
  const items = [
    { value: "1", label: "DMP Analytics", description: "DMP · kanban" },
    { value: "2", label: "Аврора Scrum", description: "DCB · scrum" },
    { value: "3", label: "Build Bundle", description: "BB · kanban" },
  ]
  expect(filterItems(items, "").length).toBe(3)
  expect(filterItems(items, "dmp").map((i) => i.value)).toEqual(["1"])
  expect(filterItems(items, "kanban").map((i) => i.value)).toEqual(["1", "3"])
  expect(filterItems(items, "аврора").map((i) => i.value)).toEqual(["2"])
  expect(filterItems(items, "scrum").map((i) => i.value)).toEqual(["2"])
  expect(filterItems(items, "zzz")).toEqual([])
})

test("boardOptions maps boards to picker items with project and type", () => {
  expect(boardOptions([{ id: 20504, name: "DMP", projectKey: "DMP", type: "kanban" }])).toEqual([
    { value: "20504", label: "DMP", description: "DMP · kanban" },
  ])
})
