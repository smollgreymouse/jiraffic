/**
 * Portable RPC contract for the `jira` plugin. Plain data — every part (server,
 * TUI, scripts) imports this without pulling in the host runtime.
 */

export const JIRA_RPC_ID = "jira"

export type BoardRef = { id: number; name: string; type?: string; projectKey?: string }

export type BoardColumn = {
  name: string
  statuses: { id: string; name: string; categoryKey?: string; categoryName?: string }[]
}

export type BoardQuickFilter = {
  id: string
  name: string
  query: string
}

export type JiraComment = {
  author: string
  created: string
  body: string
}

export type IssueLink = {
  /** Relation label as Jira names it, e.g. "blocks" / "is blocked by". */
  relation: string
  key: string
  summary?: string
  status?: string
  categoryKey?: string
}

export type BoardIssue = {
  key: string
  summary: string
  status: { id?: string; name: string; categoryKey?: string; categoryName?: string }
  assignee: string | null
  type: string
  priority: string | null
  labels: string[]
  updated: string
  subtaskCount: number
  description?: string
  comments?: JiraComment[]
  links?: IssueLink[]
}

export type BoardTransition = {
  id: string
  name: string
  to: { id?: string; name: string; categoryKey?: string }
  hasScreen?: boolean
}

export type LinkedSession = {
  sessionID: string
  directory?: string
  createdAt: number
  title?: string
  archived?: boolean
  missing?: boolean
}

export type ConnStatus = "unconfigured" | "configured"

export const JiraRpc = {
  id: JIRA_RPC_ID,
  methods: {
    "conn.get": {
      description: "Current Jira connection profile without secrets.",
      input: { type: "object", additionalProperties: true },
      output: {
        type: "object",
        additionalProperties: true,
        properties: {
          configured: { type: "boolean" },
          url: { type: "string" },
          authMode: { type: "string" },
          username: { type: "string" },
          source: { type: "string" },
          hasClientCert: { type: "boolean" },
          lastError: { type: "string" },
          lastCheckedAt: { type: "number" },
        },
      },
    },
    "conn.set": {
      description: "Configure and test a Jira Server/DC connection. Secrets stay server-side.",
      input: {
        type: "object",
        required: ["url", "authMode"],
        properties: {
          url: { type: "string" },
          authMode: { enum: ["basic", "pat"] },
          username: { type: "string" },
          password: { type: "string" },
          token: { type: "string" },
          sslVerify: { type: "boolean" },
          cert: { type: "string" },
          key: { type: "string" },
        },
      },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { ok: { type: "boolean" }, error: { type: "string" }, identity: { type: "string" } },
      },
    },
    "conn.clear": {
      description: "Forget the stored connection profile.",
      input: { type: "object", additionalProperties: true },
      output: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" } } },
    },
    "boards.list": {
      description: "All agile boards visible to the connection.",
      input: { type: "object", additionalProperties: true },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { boards: { type: "array" } },
      },
    },
    "board.select": {
      description: "Select the board (and optional sprint/jql filter) globally.",
      input: {
        type: "object",
        required: ["boardID"],
        properties: {
          boardID: { type: "number" },
          sprintID: { type: ["number", "null"] },
          jql: { type: ["string", "null"] },
          quickFilterIDs: { type: ["array", "null"], items: { type: ["string", "number"] } },
        },
      },
      output: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" } } },
    },
    "board.get": {
      description: "Selected board with columns (from board configuration) and sprints for scrum boards.",
      input: { type: "object", additionalProperties: true },
      output: {
        type: "object",
        additionalProperties: true,
        properties: {
          board: { type: "object" },
          columns: { type: "array" },
          quickFilters: { type: "array" },
          subqueries: { type: "array" },
          oldDoneIssuesCutoff: { type: "string" },
          sprints: { type: "array" },
          selected: { type: "object" },
        },
      },
    },
    "board.selection": {
      description: "Current board selection (board/sprint/jql/quick filters) from plugin storage without contacting Jira.",
      input: { type: "object", additionalProperties: true },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { selected: { type: ["object", "null"] } },
      },
    },
    "board.issues": {
      description: "Issues on the selected board (sprint/jql filter applied) with linked-session counts.",
      input: { type: "object", additionalProperties: true },
      output: {
        type: "object",
        additionalProperties: true,
        properties: {
          issues: { type: "array" },
          counts: { type: "object" },
          sessionsByIssue: { type: "object" },
          selected: { type: "object" },
          total: { type: "number" },
          truncated: { type: "boolean" },
        },
      },
    },
    "issue.get": {
      description: "Issue detail, available transitions and linked sessions.",
      input: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { issue: { type: "object" }, transitions: { type: "array" }, sessions: { type: "array" } },
      },
    },
    "issue.transitions": {
      description: "Available workflow transitions for an issue.",
      input: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
      output: { type: "object", additionalProperties: true, properties: { transitions: { type: "array" } } },
    },
    "issue.transition": {
      description: "Move an issue through a workflow transition.",
      input: {
        type: "object",
        required: ["key", "transitionId"],
        properties: { key: { type: "string" }, transitionId: { type: "string" } },
      },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { ok: { type: "boolean" }, error: { type: "string" } },
      },
    },
    "session.create": {
      description: "Create an OpenCode session linked to a Jira issue.",
      input: {
        type: "object",
        required: ["issueKey", "directory"],
        properties: {
          issueKey: { type: "string" },
          directory: { type: "string" },
          title: { type: "string" },
          agent: { type: "string" },
          model: { type: "object", additionalProperties: true },
        },
      },
      output: {
        type: "object",
        additionalProperties: true,
        properties: { sessionID: { type: "string" } },
      },
    },
    "session.link": {
      description: "Link an existing session to a Jira issue (moves it from any previous issue).",
      input: {
        type: "object",
        required: ["issueKey", "sessionID"],
        properties: { issueKey: { type: "string" }, sessionID: { type: "string" } },
      },
      output: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" } } },
    },
    "mapping.sessions": {
      description: "Sessions linked to an issue (metadata only, no Jira request).",
      input: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
      output: { type: "object", additionalProperties: true, properties: { sessions: { type: "array" } } },
    },
    "mapping.counts": {
      description: "Linked-session counts for a batch of issue keys (metadata only, no Jira request).",
      input: {
        type: "object",
        required: ["keys"],
        properties: { keys: { type: "array", items: { type: "string" } } },
      },
      output: { type: "object", additionalProperties: true, properties: { counts: { type: "object" } } },
    },
    "session.unlink": {
      description: "Remove the session's Jira link.",
      input: { type: "object", required: ["sessionID"], properties: { sessionID: { type: "string" } } },
      output: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean" } } },
    },
  },
  events: {
    changed: {
      description: "Connection, board selection, issue state or session mapping changed.",
      schema: {
        type: "object",
        properties: { what: { type: "string" }, key: { type: "string" } },
      },
    },
  },
} as const
