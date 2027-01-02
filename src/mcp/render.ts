import type { BoardMetadata, SessionLite } from "./metadata.js"

type Json = Record<string, unknown>

export type Parsed = { ok: true; value: unknown } | { ok: false; raw: string }

function asObject(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function str(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function first(...values: unknown[]): string {
  for (const value of values) {
    const text = str(value).trim()
    if (text) return text
  }
  return ""
}

function truncateLines(text: string, maxLines = 200): string {
  const lines = text.split("\n")
  if (lines.length <= maxLines) return text
  return `${lines.slice(0, maxLines).join("\n")}\n… (${lines.length - maxLines} more lines)`
}

/** Tolerant JSON parse: mcp-atlassian returns JSON text, but a drift should never crash a tool. */
export function parseUpstreamJson(text: string): Parsed {
  const trimmed = text.trim()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return { ok: true, value: JSON.parse(trimmed) }
    } catch {
      // fall through to raw
    }
  }
  return { ok: false, raw: text }
}

function degraded(context: string, raw: string): string {
  return `${context}\n[degraded: unexpected upstream response — showing raw output]\n${truncateLines(raw.trim(), 120)}`
}

function extractIssueArray(parsed: Parsed): { issues: Json[]; total?: number; truncated: boolean } | null {
  if (!parsed.ok) return null
  const value = parsed.value
  if (Array.isArray(value)) {
    return { issues: value.map(asObject), truncated: false }
  }
  const object = asObject(value)
  const source = Array.isArray(object.issues)
    ? object.issues
    : Array.isArray(object.values)
      ? object.values
      : Array.isArray(object.results)
        ? object.results
        : null
  if (!source) return null
  const total = typeof object.total === "number" ? object.total : undefined
  const issues = source.map(asObject)
  return {
    issues,
    ...(total !== undefined ? { total } : {}),
    truncated: typeof total === "number" && total > issues.length,
  }
}

function extractTransitions(parsed: Parsed): { id: string; name: string; toName: string; categoryKey?: string; hasScreen: boolean }[] | null {
  if (!parsed.ok) return null
  const value = parsed.value
  const source = Array.isArray(value) ? value : Array.isArray(asObject(value).transitions) ? (asObject(value).transitions as unknown[]) : null
  if (!source) return null
  return source.map((item) => {
    const entry = asObject(item)
    const to = asObject(entry.to)
    const category = asObject(to.statusCategory ?? to.status_category)
    return {
      id: first(entry.id),
      name: first(entry.name),
      toName: first(to.name, entry.to_status, entry.status, entry.to),
      ...(first(category.key, to.categoryKey) ? { categoryKey: first(category.key, to.categoryKey) } : {}),
      hasScreen: entry.has_screen === true || entry.hasScreen === true,
    }
  })
}

function extractUser(raw: unknown): string {
  if (typeof raw === "string") return /^(unassigned|-|null)$/i.test(raw.trim()) ? "" : raw.trim()
  const user = asObject(raw)
  const name = first(user.display_name, user.displayName, user.name, user.key)
  if (!name || /^unassigned$/i.test(name)) return ""
  return name
}

function extractComments(raw: unknown): { author: string; created: string; body: string }[] {
  const source = Array.isArray(raw) ? raw : asArray(asObject(raw).comments)
  return source
    .map((item) => {
      const comment = asObject(item)
      const body = first(comment.body)
      const created = first(comment.created)
      const author = extractUser(comment.author)
      return { author: author || "unknown", created, body }
    })
    .filter((comment) => comment.body)
}

function extractLinks(raw: unknown): { relation: string; key: string; summary?: string; status?: string; categoryKey?: string }[] {
  const links: { relation: string; key: string; summary?: string; status?: string; categoryKey?: string }[] = []
  for (const item of asArray(raw)) {
    const link = asObject(item)
    const type = asObject(link.type)
    const outward = asObject(link.outward_issue ?? link.outwardIssue)
    const inward = asObject(link.inward_issue ?? link.inwardIssue)
    const target = Object.keys(outward).length > 0 ? outward : inward
    const direction = Object.keys(outward).length > 0 ? "outward" : "inward"
    const key = first(target.key)
    if (!key) continue
    const rawFields = asObject(target.fields)
    const status = asObject(target.status ?? rawFields.status)
    const category = asObject(status.statusCategory ?? status.status_category)
    links.push({
      relation: first(type[direction], type.outward, type.inward, type.name) || "relates to",
      key,
      ...(first(target.summary, rawFields.summary) ? { summary: first(target.summary, rawFields.summary) } : {}),
      ...(first(status.name) ? { status: first(status.name) } : {}),
      ...(first(category.key) ? { categoryKey: first(category.key) } : {}),
    })
  }
  return links
}

/** Compact issue rendering in the style of the plugin's `jira_issue_get` tool. */
export function renderIssueText(
  key: string,
  issueParsed: Parsed,
  transitionsParsed: Parsed,
  sessions: SessionLite[],
  rawIssue: string,
): string {
  if (!issueParsed.ok) return degraded(`[${key}]`, rawIssue)
  const issue = asObject(issueParsed.value)
  const fields = asObject(issue.fields)
  if (Object.keys(issue).length === 0) return degraded(`[${key}]`, rawIssue)
  const status = asObject(issue.status ?? fields.status)
  const category = first(asObject(status.statusCategory ?? status.status_category).key, status.category)
  const issueKey = first(issue.key) || key
  const summary = first(issue.summary, fields.summary)
  const type = first(asObject(issue.issue_type ?? issue.issuetype ?? fields.issuetype).name, issue.type)
  const priority = first(asObject(issue.priority ?? fields.priority).name, issue.priority)
  const assignee = extractUser(issue.assignee ?? fields.assignee) || "-"
  const updated = first(issue.updated, fields.updated)
  const labels = asArray(issue.labels ?? fields.labels)
    .map((label) => str(label))
    .filter(Boolean)
  const description =
    typeof issue.description === "string"
      ? issue.description
      : typeof fields.description === "string"
        ? fields.description
        : issue.description || fields.description
          ? JSON.stringify(issue.description ?? fields.description)
          : ""
  const links = extractLinks(issue.issuelinks ?? fields.issuelinks)
  const comments = extractComments(issue.comments ?? issue.comment ?? fields.comment)
  const transitions = extractTransitions(transitionsParsed)
  const url = first(issue.browse_url, issue.url)
  const lines: string[] = [
    `[${issueKey}] ${summary}`,
    `Status: ${first(status.name, issue.status) || "-"}${category ? ` (${category})` : ""} · Type: ${type || "-"} · Priority: ${priority || "-"} · Assignee: ${assignee} · Updated: ${updated || "-"}`,
    ...(url ? [`URL: ${url}`] : []),
    ...(labels.length > 0 ? [`Labels: ${labels.join(", ")}`] : []),
    "",
    "Description:",
    description || "(empty)",
    "",
    links.length > 0 ? `Linked issues (${links.length}):` : "Linked issues: none",
    ...links.map(
      (link) =>
        `- ${link.relation}: ${link.key}${link.summary ? ` — ${link.summary}` : ""}${link.status ? ` [${link.status}]` : ""}`,
    ),
    "",
    comments.length > 0 ? `Comments (${comments.length}):` : "Comments: none",
    ...comments.map((comment) => `- ${comment.author}${comment.created ? ` (${comment.created})` : ""}: ${comment.body}`),
    "",
  ]
  if (transitions) {
    lines.push(transitions.length > 0 ? "Available transitions:" : "Available transitions: none")
    for (const transition of transitions) {
      lines.push(
        `- ${transition.id}: ${transition.name} → ${transition.toName}${transition.categoryKey ? ` (${transition.categoryKey})` : ""}${transition.hasScreen ? " (requires form fields — cannot be applied via API)" : ""}`,
      )
    }
  } else if (!transitionsParsed.ok) {
    lines.push("Available transitions: (unavailable — could not read upstream response)")
  } else {
    lines.push("Available transitions: none")
  }
  lines.push("", `Linked sessions (${sessions.length}):`)
  if (sessions.length === 0) lines.push("- none")
  for (const session of sessions) {
    lines.push(
      `- ${session.sessionID} ${session.title ?? ""}${session.directory ? ` [${session.directory}]` : ""}${session.archived ? " (archived)" : ""}`,
    )
  }
  // Collapse duplicate blank lines introduced by optional sections.
  return lines
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n")
    .trimEnd()
}

export function readTransitions(parsed: Parsed) {
  return extractTransitions(parsed)
}

export function readBoards(parsed: Parsed): { id: string; name: string; type: string; projectKey: string }[] | null {
  if (!parsed.ok) return null
  const value = parsed.value
  const source = Array.isArray(value)
    ? value
    : Array.isArray(asObject(value).values)
      ? (asObject(value).values as unknown[])
      : Array.isArray(asObject(value).boards)
        ? (asObject(value).boards as unknown[])
        : null
  if (!source) return null
  return source
    .map((item) => {
      const board = asObject(item)
      const location = asObject(board.location)
      return {
        id: first(board.id),
        name: first(board.name),
        type: first(board.type),
        projectKey: first(board.projectKey, board.project_key, location.projectKey),
      }
    })
    .filter((board) => board.id && board.name)
}

export function renderTransitionsText(parsed: Parsed, raw: string): string {
  const transitions = extractTransitions(parsed)
  if (!transitions) return degraded("Available transitions:", raw)
  const lines = transitions.length > 0 ? ["Available transitions:"] : ["Available transitions: none"]
  for (const transition of transitions) {
    lines.push(
      `- ${transition.id}: ${transition.name} → ${transition.toName}${transition.categoryKey ? ` (${transition.categoryKey})` : ""}${transition.hasScreen ? " (requires form fields — cannot be applied via API)" : ""}`,
    )
  }
  return lines.join("\n")
}

export function renderBoardListText(parsed: Parsed, raw: string): string {
  if (!parsed.ok) return degraded("Boards:", raw)
  const boards = readBoards(parsed)
  if (!boards) return degraded("Boards:", raw)
  if (boards.length === 0) return "Boards: none"
  return [
    `Boards (${boards.length}):`,
    ...boards.map((board) => `- #${board.id} ${board.name}${board.type ? ` (${board.type}${board.projectKey ? `, ${board.projectKey}` : ""})` : board.projectKey ? ` (${board.projectKey})` : ""}`),
  ].join("\n")
}

export function renderBoardInfoText(meta: BoardMetadata): string {
  const board = meta.board
  if (!board) return "No board selected"
  const lines: string[] = [
    `Board #${board.id}: ${board.name}${board.type ? ` (${board.type})` : ""}${board.projectKey ? ` [${board.projectKey}]` : ""}`,
  ]
  if (meta.columns.length > 0) {
    lines.push(`Columns (${meta.columns.length}):`)
    for (const column of meta.columns) {
      const statuses = (column.statuses ?? [])
        .map((status) => `${status.name || status.id}${status.categoryKey ? ` (${status.categoryKey})` : ""}`)
        .join(", ")
      lines.push(`- ${column.name}${statuses ? `: ${statuses}` : ""}`)
    }
  }
  if (meta.quickFilters.length > 0) {
    lines.push(`Quick filters (${meta.quickFilters.length}):`)
    for (const filter of meta.quickFilters) {
      lines.push(`- ${filter.id}: ${filter.name} — ${filter.query}`)
    }
  }
  if (meta.sprints.length > 0) {
    lines.push(`Sprints (${meta.sprints.length}):`)
    for (const sprint of meta.sprints) {
      lines.push(`- ${sprint.id}: ${sprint.name}${sprint.state ? ` [${sprint.state}]` : ""}${sprint.goal ? ` — ${sprint.goal}` : ""}`)
    }
  }
  if (meta.selected) {
    const filters = meta.selected.quickFilterIDs.length > 0 ? ` · quick filters: ${meta.selected.quickFilterIDs.join(", ")}` : ""
    lines.push(
      `Selected: board #${meta.selected.boardID}${meta.selected.sprintID ? ` · sprint ${meta.selected.sprintID}` : ""}${meta.selected.jql ? ` · jql: ${meta.selected.jql}` : ""}${filters}`,
    )
  }
  return lines.join("\n")
}

export function renderBoardIssuesText(
  parsed: Parsed,
  raw: string,
  boardID: number,
  counts: Record<string, number>,
): string {
  const extracted = extractIssueArray(parsed)
  if (!extracted) return degraded(`Board #${boardID}:`, raw)
  const { issues, total, truncated } = extracted
  const header = `Board #${boardID}: showing ${issues.length}${total !== undefined && total > issues.length ? ` of ${total}` : ""}${truncated ? " (truncated — narrow with jql)" : ""}`
  if (issues.length === 0) return `${header}\n- no issues`
  const lines = [header]
  for (const issue of issues) {
    const fields = asObject(issue.fields)
    const key = first(issue.key)
    if (!key) continue
    const status = asObject(issue.status ?? fields.status)
    const summary = first(issue.summary, fields.summary)
    const assignee = extractUser(issue.assignee ?? fields.assignee) || "unassigned"
    const linked = counts[key] ?? 0
    lines.push(
      `- ${key} [${first(status.name, issue.status) || "-"}] ${summary} · ${assignee} · ${linked} session${linked === 1 ? "" : "s"}`,
    )
  }
  return lines.join("\n")
}
