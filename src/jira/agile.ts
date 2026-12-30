import type { BoardColumn, BoardIssue, BoardRef } from "../../rpc/index.js"
import type { JiraClient } from "./client.js"
import {
  ISSUE_FIELDS,
  columnsFromIssues,
  mapBoard,
  mapBoardConfiguration,
  mapIssue,
  unwrapPaged,
  type StatusInfo,
} from "./models.js"

const AGILE = "/rest/agile/1.0"
const API2 = "/rest/api/2"
const GREENHOPPER = "/rest/greenhopper/1.0"

export type BoardViewConfig = {
  quickFilters: { id: string; name: string; query: string }[]
  subqueries: string[]
  oldDoneIssuesCutoff?: string
}

/**
 * Board view settings owned by Jira Software (not exposed by the public Agile REST API):
 * quick filters, the board subquery and the Done-column cutoff. Returns null when the
 * instance does not expose the rapidview edit model.
 */
export async function getBoardViewConfig(client: JiraClient, boardID: number): Promise<BoardViewConfig | null> {
  let raw: Record<string, unknown>
  try {
    raw = await client.request<Record<string, unknown>>("GET", `${GREENHOPPER}/rapidviewconfig/editmodel.json`, {
      query: { rapidViewId: boardID },
    })
  } catch {
    return null
  }
  if (!raw || typeof raw !== "object") return null
  const quickConfig = (raw.quickFilterConfig ?? {}) as Record<string, unknown>
  const quickItems = Array.isArray(quickConfig.quickFilters) ? quickConfig.quickFilters : []
  const quickFilters = quickItems
    .map((item) => {
      const filter = (item ?? {}) as Record<string, unknown>
      const id = filter.id !== undefined && filter.id !== null ? String(filter.id) : ""
      const name = typeof filter.name === "string" ? filter.name.trim() : ""
      const query = typeof filter.query === "string" ? filter.query.trim() : ""
      return { id, name, query }
    })
    .filter((filter) => filter.id && filter.name && filter.query)
  const subqueryConfig = (raw.subqueryConfig ?? {}) as Record<string, unknown>
  const subqueryItems = Array.isArray(subqueryConfig.subqueries) ? subqueryConfig.subqueries : []
  const subqueries = subqueryItems
    .map((item) => {
      const subquery = (item ?? {}) as Record<string, unknown>
      return typeof subquery.query === "string" ? subquery.query.trim() : ""
    })
    .filter(Boolean)
  const rawCutoff = raw.oldDoneIssuesCutoff
  const oldDoneIssuesCutoff =
    typeof rawCutoff === "string" && /^-\d+[hdwm]$/i.test(rawCutoff.trim()) ? rawCutoff.trim() : undefined
  return { quickFilters, subqueries, ...(oldDoneIssuesCutoff ? { oldDoneIssuesCutoff } : {}) }
}

export async function myself(client: JiraClient): Promise<{ name?: string; emailAddress?: string }> {
  return client.request("GET", "/rest/api/2/myself")
}

export async function listBoards(
  client: JiraClient,
  filter: { projectKeyOrId?: string; type?: string; name?: string } = {},
): Promise<BoardRef[]> {
  const result = await client.paged(`${AGILE}/board`, {
    query: {
      projectKeyOrId: filter.projectKeyOrId,
      type: filter.type,
      name: filter.name,
    },
    pick: (raw) => mapBoard(raw),
  })
  return result.items
}

export async function getBoard(client: JiraClient, boardID: number): Promise<BoardRef> {
  const raw = await client.request<Record<string, unknown>>("GET", `${AGILE}/board/${boardID}`)
  return mapBoard(raw)
}

export async function allStatuses(client: JiraClient): Promise<StatusInfo[]> {
  const raw = await client.request<unknown>("GET", `${API2}/status`)
  const items = Array.isArray(raw) ? raw : ((raw as { values?: unknown[] }).values ?? [])
  return items.map((item) => {
    const status = (item ?? {}) as Record<string, unknown>
    const category = (status.statusCategory ?? {}) as Record<string, unknown>
    return {
      id: String(status.id ?? ""),
      name: String(status.name ?? ""),
      categoryKey: typeof category.key === "string" ? category.key : undefined,
      categoryName: typeof category.name === "string" ? category.name : undefined,
    }
  })
}

/**
 * Columns from the board configuration endpoint; when the instance or board type
 * does not expose it, fall back to columns derived from the issues' status categories.
 */
export async function boardColumns(
  client: JiraClient,
  boardID: number,
  issues: BoardIssue[],
): Promise<{ columns: BoardColumn[]; source: "configuration" | "fallback" }> {
  try {
    const raw = await client.request<Record<string, unknown>>("GET", `${AGILE}/board/${boardID}/configuration`)
    const columns = mapBoardConfiguration(raw, await allStatuses(client))
    if (columns.length > 0) return { columns, source: "configuration" }
  } catch {
    // Fall through to the category-based fallback.
  }
  return { columns: columnsFromIssues(issues), source: "fallback" }
}

export async function getBoardIssues(
  client: JiraClient,
  boardID: number,
  filter: { jql?: string; maxItems?: number } = {},
): Promise<{ issues: BoardIssue[]; total?: number; truncated: boolean }> {
  const result = await client.paged(`${AGILE}/board/${boardID}/issue`, {
    query: { jql: filter.jql, fields: ISSUE_FIELDS },
    maxResults: 100,
    maxItems: filter.maxItems ?? 500,
    itemKey: "issues",
    pick: (raw) => mapIssue(raw),
  })
  return { issues: result.items, total: result.total, truncated: result.truncated }
}

export async function getBoardSprints(
  client: JiraClient,
  boardID: number,
): Promise<{ id: number; name: string; state: string; goal?: string }[]> {
  const raw = await client.request<Record<string, unknown>>("GET", `${AGILE}/board/${boardID}/sprint`, {
    query: { state: "active,future" },
  })
  const values = Array.isArray(raw.values) ? raw.values : []
  return values
    .map((item) => {
      const sprint = (item ?? {}) as Record<string, unknown>
      return {
        id: typeof sprint.id === "number" ? sprint.id : Number(sprint.id),
        name: String(sprint.name ?? ""),
        state: String(sprint.state ?? ""),
        goal: typeof sprint.goal === "string" ? sprint.goal : undefined,
      }
    })
    .filter((sprint) => Number.isFinite(sprint.id) && sprint.name)
}

export function issueUrl(client: JiraClient, key: string): string {
  return `${client.profile.url.replace(/\/+$/, "")}/browse/${key}`
}

export { columnsFromIssues }
