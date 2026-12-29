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
