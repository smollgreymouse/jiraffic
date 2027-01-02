import type { BoardColumn } from "../../rpc/index.js"
import type { BoardSelection } from "../jira/boardView.js"

/** Linked session summary as seen by the MCP proxy (metadata only, never fetched from Jira). */
export type SessionLite = {
  sessionID: string
  title?: string
  directory?: string
  archived?: boolean
  createdAt?: number
}

/** Board metadata returned by the plugin: board view config + columns + selection. */
export type BoardMetadata = {
  board: { id: number; name: string; type?: string; projectKey?: string } | null
  columns: BoardColumn[]
  quickFilters: { id: string; name: string; query: string }[]
  subqueries: string[]
  oldDoneIssuesCutoff?: string
  sprints: { id: number; name: string; state?: string; goal?: string }[]
  selected: BoardSelection | null
}

/**
 * Optional plugin metadata adapter. Every method is best-effort: the proxy degrades
 * (no linked sessions, no default board, no view config) when the plugin is unavailable.
 */
export type ProxyMetadata = {
  selection(): Promise<BoardSelection | null>
  counts(keys: string[]): Promise<Record<string, number>>
  sessions(key: string): Promise<SessionLite[]>
  boardGet(): Promise<BoardMetadata | null>
}

export function emptyMetadata(): ProxyMetadata {
  return {
    async selection() {
      return null
    },
    async counts() {
      return {}
    },
    async sessions() {
      return []
    },
    async boardGet() {
      return null
    },
  }
}
