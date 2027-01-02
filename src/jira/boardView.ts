/**
 * Jira board view semantics shared by the plugin (RPC/plain tools) and the MCP proxy:
 * what Jira's own board shows — column statuses, board subquery, Done-column cutoff and
 * the selected quick filters.
 */

export type BoardViewConfig = {
  quickFilters: { id: string; name: string; query: string }[]
  subqueries: string[]
  oldDoneIssuesCutoff?: string
}

export type BoardSelection = {
  boardID: number
  sprintID: number | null
  jql: string | null
  quickFilterIDs: string[]
}

export type BoardViewColumns = { statuses: { id: string; name?: string; categoryKey?: string }[] }[]

/** Done statuses: done-category statuses plus every status of a done column. */
export function doneStatusIDs(columns: BoardViewColumns): Set<string> {
  const ids = new Set<string>()
  for (const column of columns) {
    const statuses = column.statuses || []
    const doneCount = statuses.filter((status) => status.categoryKey === "done").length
    const doneColumn = statuses.length > 0 && doneCount * 2 >= statuses.length
    for (const status of statuses) {
      if (status.categoryKey === "done" || doneColumn) ids.add(String(status.id))
    }
  }
  return ids
}

/**
 * JQL parts matching what Jira's own board shows: configured column statuses, board subquery,
 * Done-column cutoff (old done issues hidden unless the board set "show all") and active
 * quick filters. Falls back to active columns when the board view config is unavailable.
 */
export function boardJqlParts(
  selection: BoardSelection,
  columns: BoardViewColumns,
  viewConfig: BoardViewConfig | null,
): string[] {
  const parts: string[] = []
  const statuses = columns
    .flatMap((column) => column.statuses || [])
    .map((status) => String(status.id))
    .filter((id) => /^\d+$/.test(id))
  if (statuses.length > 0) parts.push(`status in (${[...new Set(statuses)].join(",")})`)
  const doneIDs = [...doneStatusIDs(columns)].filter((id) => /^\d+$/.test(id))
  if (doneIDs.length > 0) {
    if (viewConfig?.oldDoneIssuesCutoff) {
      parts.push(`(status not in (${doneIDs.join(",")}) OR updated >= ${viewConfig.oldDoneIssuesCutoff})`)
    } else if (!viewConfig) {
      // Without the Jira view config Done holds thousands of historical issues that
      // would crowd out active ones under the item cap.
      parts.push(`status not in (${doneIDs.join(",")})`)
    }
  }
  for (const subquery of viewConfig?.subqueries ?? []) {
    if (subquery.trim()) parts.push(`(${subquery.trim()})`)
  }
  if (viewConfig) {
    const byID = new Map(viewConfig.quickFilters.map((filter) => [filter.id, filter]))
    for (const id of selection.quickFilterIDs) {
      const filter = byID.get(id)
      if (filter?.query) parts.push(`(${filter.query})`)
    }
  }
  if (selection.sprintID) parts.push(`sprint = ${selection.sprintID}`)
  if (selection.jql) parts.push(parts.length > 0 ? `(${selection.jql})` : selection.jql)
  return parts
}

export function boardViewJql(
  selection: BoardSelection,
  columns: BoardViewColumns,
  viewConfig: BoardViewConfig | null,
): string | undefined {
  const parts = boardJqlParts(selection, columns, viewConfig)
  return parts.length > 0 ? parts.join(" AND ") : undefined
}
