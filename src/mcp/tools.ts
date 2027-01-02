import type { BoardColumn } from "../../rpc/index.js"
import { boardViewJql, type BoardSelection, type BoardViewConfig } from "../jira/boardView.js"
import type { ProxyMetadata } from "./metadata.js"
import {
  parseUpstreamJson,
  readBoards,
  readTransitions,
  renderBoardInfoText,
  renderBoardIssuesText,
  renderBoardListText,
  renderIssueText,
  renderTransitionsText,
} from "./render.js"

export type ProxyTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: Record<string, unknown>
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>
}

export type ToolContext = {
  callUpstream(name: string, args: Record<string, unknown>): Promise<string>
  metadata: ProxyMetadata
  defaultBoardID?: number
}

const ISSUE_FIELDS =
  "summary,description,status,assignee,issuetype,priority,labels,created,updated,subtasks,issuelinks,comment"
const BOARD_ISSUE_FIELDS = "summary,status,assignee,issuetype,priority,labels,updated"
const MAX_BOARD_LIMIT = 50
// Same shape mcp-atlassian validates upstream; checked here for a clean curated error.
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+(?:-\d+)*$/

function assertIssueKey(key: string): void {
  if (!ISSUE_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid Jira issue key "${key}" — expected the PROJ-123 format`)
  }
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : ""
}

function asNumber(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(number) ? number : undefined
}

function normalizeQuickFilterIDs(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const ids = value
    .map((item) => (typeof item === "string" || typeof item === "number" ? String(item).trim() : ""))
    .filter(Boolean)
  return [...new Set(ids)]
}

function normalizeJql(value: unknown): string | null {
  if (typeof value !== "string") return null
  const jql = value.trim()
  return jql ? jql.slice(0, 1000) : null
}

function envDefaultBoardID(): number | undefined {
  const raw = process.env.JIRAFFIC_DEFAULT_BOARD_ID
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

async function resolveBoardID(
  input: Record<string, unknown>,
  ctx: ToolContext,
  meta: Awaited<ReturnType<ProxyMetadata["boardGet"]>>,
): Promise<number | null> {
  const explicit = asNumber(input.boardId) ?? asNumber(input.boardID)
  if (explicit !== undefined && Number.isInteger(explicit) && explicit > 0) return explicit
  if (meta?.board?.id) return meta.board.id
  if (meta?.selected?.boardID) return meta.selected.boardID
  if (ctx.defaultBoardID && ctx.defaultBoardID > 0) return ctx.defaultBoardID
  const fromEnv = envDefaultBoardID()
  if (fromEnv) return fromEnv
  const selected = await ctx.metadata.selection()
  return selected?.boardID ?? null
}

export const PROXY_TOOLS: ProxyTool[] = [
  {
    name: "issue_get",
    description:
      "Read a Jira issue: summary, FULL description, status, assignee, linked issues, comments, available workflow transitions, and the sessions linked to it in Jiraffic. Call this first to see the task text and which transitions exist before issue_transition.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Jira issue key, for example PROJ-123." },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { title: "Get Jira Issue", readOnlyHint: true },
    async run(args, ctx) {
      const key = asString(args.key)
      if (!key) throw new Error("key is required (Jira issue key, e.g. PROJ-123)")
      assertIssueKey(key)
      const [issueText, transitionsText, sessions] = await Promise.all([
        ctx.callUpstream("jira_get_issue", { issue_key: key, fields: ISSUE_FIELDS, comment_limit: 10 }),
        ctx.callUpstream("jira_get_transitions", { issue_key: key }),
        ctx.metadata.sessions(key).catch(() => []),
      ])
      return renderIssueText(key, parseUpstreamJson(issueText), parseUpstreamJson(transitionsText), sessions, issueText)
    },
  },
  {
    name: "issue_transitions",
    description: "List the available workflow transitions for a Jira issue.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Jira issue key, for example PROJ-123." },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { title: "Get Transitions", readOnlyHint: true },
    async run(args, ctx) {
      const key = asString(args.key)
      if (!key) throw new Error("key is required (Jira issue key, e.g. PROJ-123)")
      assertIssueKey(key)
      const text = await ctx.callUpstream("jira_get_transitions", { issue_key: key })
      return renderTransitionsText(parseUpstreamJson(text), text)
    },
  },
  {
    name: "issue_transition",
    description:
      "Move a Jira issue through a workflow transition. Provide transitionId from issue_get/issue_transitions, or the target status/transition name. Transitions that require form fields are refused — those must be done in the Jira UI.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Jira issue key, for example PROJ-123." },
        transitionId: { type: "string", description: 'Transition id from issue_transitions, e.g. "31".' },
        status: { type: "string", description: 'Target status name instead of an id (e.g. "In Progress").' },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: { title: "Transition Issue", destructiveHint: true },
    async run(args, ctx) {
      const key = asString(args.key)
      if (!key) throw new Error("key is required (Jira issue key, e.g. PROJ-123)")
      assertIssueKey(key)
      const wantedID = asString(args.transitionId)
      const wantedStatus = asString(args.status).toLowerCase()
      const transitionsText = await ctx.callUpstream("jira_get_transitions", { issue_key: key })
      const transitions = readTransitions(parseUpstreamJson(transitionsText)) ?? []
      const target = wantedID
        ? transitions.find((transition) => transition.id === wantedID)
        : wantedStatus
          ? transitions.find(
              (transition) =>
                transition.toName.toLowerCase() === wantedStatus || transition.name.toLowerCase() === wantedStatus,
            )
          : undefined
      if (!target) {
        throw new Error(
          `Unknown transition for ${key}. Available: ${
            transitions.map((transition) => `${transition.id}:${transition.name}→${transition.toName}`).join(", ") || "none"
          }`,
        )
      }
      if (target.hasScreen) {
        throw new Error(`Transition "${target.name}" on ${key} requires form fields in Jira — do it in the Jira UI`)
      }
      await ctx.callUpstream("jira_transition_issue", { issue_key: key, transition_id: target.id })
      return `Moved ${key} → ${target.toName} (transition ${target.id}: ${target.name})`
    },
  },
  {
    name: "board_list",
    description: "List agile boards visible to the configured Jira connection (up to 50).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List Board", readOnlyHint: true },
    async run(_args, ctx) {
      const text = await ctx.callUpstream("jira_get_agile_boards", { limit: 50 })
      return renderBoardListText(parseUpstreamJson(text), text)
    },
  },
  {
    name: "board_get",
    description:
      "Get the selected Jira board: columns/statuses, quick filters, sprints and current selection (sprint/jql/quick filters). Optional boardId defaults to the board selected in Jiraffic.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "number", description: "Agile board id. Defaults to the selected board." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Get Board", readOnlyHint: true },
    async run(args, ctx) {
      const meta = await ctx.metadata.boardGet()
      const boardID = await resolveBoardID(args, ctx, meta)
      if (!boardID) throw new Error("No board selected — pick a board in Jiraffic or pass boardId")
      if (meta?.board && meta.board.id === boardID) return renderBoardInfoText(meta)
      const text = await ctx.callUpstream("jira_get_agile_boards", { limit: 50 })
      const boards = readBoards(parseUpstreamJson(text))
      const match = boards?.find((board) => Number(board.id) === boardID)
      if (!match) {
        if (boards) throw new Error(`Board #${boardID} not found in the first 50 boards`)
        return renderBoardListText(parseUpstreamJson(text), text)
      }
      return renderBoardInfoText({
        board: { id: Number(match.id), name: match.name, ...(match.type ? { type: match.type } : {}), ...(match.projectKey ? { projectKey: match.projectKey } : {}) },
        columns: [],
        quickFilters: [],
        subqueries: [],
        sprints: [],
        selected: null,
      })
    },
  },
  {
    name: "board_issues",
    description:
      "List issues on a Jira board (bounded, first 50 by default) with status, assignee and linked-session count. Mirrors Jira's board view: column statuses, Done cutoff, subquery and quick filters; optional jql narrows within the board.",
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "number", description: "Agile board id. Defaults to the board selected in Jiraffic." },
        jql: { type: "string", description: "Extra JQL filter ANDed with the board view." },
        sprintId: { type: "number", description: "Filter by sprint id (defaults to the selected sprint)." },
        quickFilterIds: {
          type: "array",
          items: { type: "string" },
          description: "Board quick-filter ids to apply (defaults to the selected quick filters).",
        },
        limit: { type: "number", description: "Maximum issues to return (1-50, default 50)." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Get Board Issues", readOnlyHint: true },
    async run(args, ctx) {
      const meta = await ctx.metadata.boardGet()
      const boardID = await resolveBoardID(args, ctx, meta)
      if (!boardID) throw new Error("No board selected — pick a board in Jiraffic or pass boardId")
      const metaApplies = Boolean(meta?.board && meta.board.id === boardID)
      const columns: BoardColumn[] = metaApplies ? (meta!.columns ?? []) : []
      const viewConfig: BoardViewConfig | null = metaApplies
        ? {
            quickFilters: meta!.quickFilters ?? [],
            subqueries: meta!.subqueries ?? [],
            ...(meta!.oldDoneIssuesCutoff ? { oldDoneIssuesCutoff: meta!.oldDoneIssuesCutoff } : {}),
          }
        : null
      const selected: BoardSelection | null =
        metaApplies && meta?.selected && meta.selected.boardID === boardID ? meta.selected : null
      const explicitSprint = asNumber(args.sprintId)
      const explicitFilters = normalizeQuickFilterIDs(args.quickFilterIds)
      const selection: BoardSelection = {
        boardID,
        sprintID:
          explicitSprint !== undefined && Number.isInteger(explicitSprint) && explicitSprint > 0
            ? explicitSprint
            : (selected?.sprintID ?? null),
        jql: normalizeJql(args.jql) ?? selected?.jql ?? null,
        quickFilterIDs: explicitFilters ?? selected?.quickFilterIDs ?? [],
      }
      const jql = boardViewJql(selection, columns, viewConfig) ?? selection.jql ?? ""
      const limit = Math.max(1, Math.min(MAX_BOARD_LIMIT, Math.floor(asNumber(args.limit) ?? MAX_BOARD_LIMIT)))
      const text = await ctx.callUpstream("jira_get_board_issues", {
        board_id: String(boardID),
        jql,
        fields: BOARD_ISSUE_FIELDS,
        limit,
      })
      const parsed = parseUpstreamJson(text)
      const keys = extractIssueKeys(parsed)
      const counts = keys.length > 0 ? await ctx.metadata.counts(keys).catch(() => ({})) : {}
      return renderBoardIssuesText(parsed, text, boardID, counts)
    },
  },
]

function extractIssueKeys(parsed: ReturnType<typeof parseUpstreamJson>): string[] {
  if (!parsed.ok) return []
  const value = parsed.value
  const object = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const list = Array.isArray(value)
    ? value
    : Array.isArray(object.issues)
      ? object.issues
      : Array.isArray(object.values)
        ? object.values
        : []
  return list
    .map((item) => {
      const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {}
      return typeof entry.key === "string" ? entry.key : ""
    })
    .filter(Boolean)
}

export function findTool(name: string): ProxyTool | undefined {
  return PROXY_TOOLS.find((tool) => tool.name === name)
}
