import type { BoardColumn, BoardIssue, BoardRef, BoardTransition, IssueLink, JiraComment } from "../../rpc/index.js"

/** Default read fields for board/issue requests (DC REST v2). */
export const ISSUE_FIELDS = [
  "summary",
  "status",
  "assignee",
  "issuetype",
  "priority",
  "labels",
  "created",
  "updated",
  "description",
  "subtasks",
].join(",")

/** Detail fields add comments and issue links on top of the board fields. */
export const ISSUE_DETAIL_FIELDS = `${ISSUE_FIELDS},comment,issuelinks`

type Json = Record<string, unknown>

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function mapStatus(raw: unknown): BoardIssue["status"] {
  const status = (raw ?? {}) as Json
  const category = (status.statusCategory ?? {}) as Json
  const id = typeof status.id === "string" ? status.id : ""
  const categoryKey = str(category.key)
  const categoryName = str(category.name)
  return {
    ...(id ? { id } : {}),
    name: str(status.name),
    ...(categoryKey ? { categoryKey } : {}),
    ...(categoryName ? { categoryName } : {}),
  }
}

function mapAssignee(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null
  const assignee = raw as Json
  return str(assignee.displayName) || str(assignee.name) || str(assignee.key) || null
}

export function mapComments(raw: unknown): JiraComment[] {
  if (!raw || typeof raw !== "object") return []
  const container = raw as Json
  const rows = Array.isArray(container.comments) ? container.comments : []
  return rows
    .map((row) => {
      const comment = (row ?? {}) as Json
      const author = (comment.author ?? {}) as Json
      return {
        author: str(author.displayName) || str(author.name) || "unknown",
        created: str(comment.created),
        body: typeof comment.body === "string" ? comment.body : "",
      }
    })
    .filter((comment) => comment.body)
}

export function mapLinks(raw: unknown): IssueLink[] {
  if (!Array.isArray(raw)) return []
  const links: IssueLink[] = []
  for (const row of raw) {
    const link = (row ?? {}) as Json
    const type = (link.type ?? {}) as Json
    const outward = link.outwardIssue as Json | undefined
    const inward = link.inwardIssue as Json | undefined
    const target = outward ?? inward
    if (!target || !target.key) continue
    const fields = (target.fields ?? {}) as Json
    const status = (fields.status ?? {}) as Json
    const category = (status.statusCategory ?? {}) as Json
    links.push({
      relation: str(outward ? type.outward : type.inward) || str(type.name) || "relates to",
      key: str(target.key),
      ...(str(fields.summary) ? { summary: str(fields.summary) } : {}),
      ...(str(status.name) ? { status: str(status.name) } : {}),
      ...(str(category.key) ? { categoryKey: str(category.key) } : {}),
    })
  }
  return links
}

export function mapIssue(raw: Json): BoardIssue {
  const fields = (raw.fields ?? {}) as Json
  const subtasks = Array.isArray(fields.subtasks) ? fields.subtasks : []
  const labels = Array.isArray(fields.labels) ? fields.labels.filter((l): l is string => typeof l === "string") : []
  const description = fields.description
  const comments = mapComments(fields.comment)
  const links = mapLinks(fields.issuelinks)
  return {
    key: str(raw.key),
    summary: str(fields.summary),
    status: mapStatus(fields.status),
    assignee: mapAssignee(fields.assignee),
    type: str((fields.issuetype as Json | undefined)?.name),
    priority: str((fields.priority as Json | undefined)?.name) || null,
    labels,
    updated: str(fields.updated),
    subtaskCount: subtasks.length,
    ...(typeof description === "string" && description ? { description } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(links.length > 0 ? { links } : {}),
  }
}

export function mapBoard(raw: Json): BoardRef {
  const location = (raw.location ?? {}) as Json
  const type = str(raw.type)
  const projectKey = str(location.projectKey)
  return {
    id: typeof raw.id === "number" ? raw.id : Number(raw.id),
    name: str(raw.name),
    ...(type ? { type } : {}),
    ...(projectKey ? { projectKey } : {}),
  }
}

export type StatusInfo = { id: string; name: string; categoryKey?: string; categoryName?: string }

function mapStatusRef(raw: unknown): StatusInfo {
  const status = (raw ?? {}) as Json
  const category = (status.statusCategory ?? {}) as Json
  const categoryKey = str(category.key)
  const categoryName = str(category.name)
  return {
    id: str(status.id),
    name: str(status.name),
    ...(categoryKey ? { categoryKey } : {}),
    ...(categoryName ? { categoryName } : {}),
  }
}

/** Board configuration → columns. Raw statuses carry no statusCategory; enrichment happens via allStatuses. */
export function mapBoardConfiguration(raw: Json, allStatuses: StatusInfo[] = []): BoardColumn[] {
  const config = (raw.columnConfig ?? raw) as Json
  const columns = Array.isArray(config.columns) ? config.columns : []
  const byID = new Map(allStatuses.map((status) => [status.id, status]))
  return columns.map((raw) => {
    const column = (raw ?? {}) as Json
    const statuses = Array.isArray(column.statuses) ? column.statuses.map(mapStatusRef) : []
    return {
      name: str(column.name),
      statuses: statuses.map((status) => {
        const known = byID.get(status.id)
        return known ? { ...status, name: status.name || known.name, categoryKey: known.categoryKey, categoryName: known.categoryName } : status
      }),
    }
  })
}

/** Fallback when the board-configuration endpoint is unavailable: derive columns from issue status categories. */
export function columnsFromIssues(issues: BoardIssue[]): BoardColumn[] {
  const order = [
    { key: "new", name: "To Do" },
    { key: "indeterminate", name: "In Progress" },
    { key: "done", name: "Done" },
  ]
  const seen = new Map(
    order.map((entry) => [entry.key, { name: entry.name, statuses: new Map<string, { id: string; name: string }>() }]),
  )
  for (const issue of issues) {
    const key = issue.status.categoryKey ?? "new"
    const bucket = seen.get(key) ?? seen.get("new")!
    if (issue.status.id) bucket.statuses.set(issue.status.id, { id: issue.status.id, name: issue.status.name })
  }
  return [...seen.entries()]
    .filter(([, bucket]) => bucket.statuses.size > 0)
    .map(([categoryKey, bucket]) => ({
      name: bucket.name,
      statuses: [...bucket.statuses.values()].map((status) => ({
        ...status,
        categoryKey,
        categoryName: undefined,
      })),
    }))
}

export function mapSprint(raw: Json): { id: number; name: string; state: string; goal?: string } {
  return {
    id: typeof raw.id === "number" ? raw.id : Number(raw.id),
    name: str(raw.name),
    state: str(raw.state),
    goal: str(raw.goal) || undefined,
  }
}

export function mapTransition(raw: Json): BoardTransition {
  const to = mapStatusRef(raw.to)
  return {
    id: str(raw.id),
    name: str(raw.name),
    to: { id: to.id, name: to.name, ...(to.categoryKey ? { categoryKey: to.categoryKey } : {}) },
    hasScreen: raw.hasScreen === true,
  }
}

export type Paged<T> = { values: T[]; isLast?: boolean; total?: number; startAt?: number }

/** Accept both plain arrays (older DC) and paged envelopes. */
export function unwrapPaged<T>(raw: Json | T[], pick: (item: Json) => T): Paged<T> {
  if (Array.isArray(raw)) return { values: raw.map((item) => pick(item as Json)) }
  const values = Array.isArray(raw.values) ? raw.values : []
  return {
    values: values.map((item) => pick((item ?? {}) as Json)),
    isLast: typeof raw.isLast === "boolean" ? raw.isLast : undefined,
    total: typeof raw.total === "number" ? raw.total : undefined,
    startAt: typeof raw.startAt === "number" ? raw.startAt : undefined,
  }
}
