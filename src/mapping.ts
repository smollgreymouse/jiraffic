/**
 * The authoritative "one Jira task ↔ N sessions" index, kept in server-wide plugin
 * storage. Every write goes through a module-level write chain (all plugin instances
 * in this process share the store), additions are idempotent set-operations, and the
 * session metadata `jira` backlink is a derived RMW copy that preserves foreign keys.
 */

import type { Storage } from "./conn.js"

export type JiraMeta = { key: string; boardID: number; site: string }

export type TaskEntry = { sessionID: string; directory?: string; createdAt: number }

export type TaskRecord = { sessions: TaskEntry[]; updatedAt: number }

type SessionDomain = {
  get(input: { sessionID: string }): Promise<{ id: string; title?: string; archived?: boolean; metadata?: Record<string, unknown> }>
  create(input: {
    title: string
    location: { directory: string }
    metadata?: Record<string, unknown>
    agent?: string
    model?: Record<string, unknown>
  }): Promise<{ id: string }>
  update(input: { sessionID: string; title?: string; metadata?: Record<string, unknown>; archived?: boolean }): Promise<unknown>
}

type Ctx = { storage: Storage; session: SessionDomain }

const taskKey = (site: string, key: string) => `task:${site}:${key}`
const sessKey = (sessionID: string) => `sess:${sessionID}`

// One process-wide write chain: mapping writes are tiny and rare, and a single
// chain also serializes cross-key moves that per-key queues cannot.
let chain: Promise<unknown> = Promise.resolve()

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work)
  chain = next.catch(() => undefined)
  return next
}

async function readTask(ctx: Ctx, site: string, key: string): Promise<TaskRecord> {
  const raw = (await ctx.storage.get(taskKey(site, key)).catch(() => undefined)) as TaskRecord | null
  return raw && Array.isArray(raw.sessions) ? { sessions: raw.sessions, updatedAt: raw.updatedAt } : { sessions: [], updatedAt: 0 }
}

async function writeTask(ctx: Ctx, site: string, key: string, record: TaskRecord): Promise<void> {
  if (record.sessions.length === 0) {
    await ctx.storage.remove(taskKey(site, key))
    return
  }
  await ctx.storage.set(taskKey(site, key), record)
}

async function readBacklink(ctx: Ctx, sessionID: string): Promise<JiraMeta | null> {
  const raw = (await ctx.storage.get(sessKey(sessionID)).catch(() => undefined)) as { site: string; key: string } | null
  return raw && typeof raw.site === "string" && typeof raw.key === "string" ? { site: raw.site, key: raw.key, boardID: 0 } : null
}

/** Add a session to a task's set. Idempotent: re-linking the same session writes nothing. */
export function addSession(ctx: Ctx, site: string, key: string, entry: TaskEntry): Promise<void> {
  return enqueue(async () => {
    const record = await readTask(ctx, site, key)
    if (record.sessions.some((item) => item.sessionID === entry.sessionID)) return
    await writeTask(ctx, site, key, { sessions: [...record.sessions, entry], updatedAt: Date.now() })
    await ctx.storage.set(sessKey(entry.sessionID), { site, key })
  })
}

/** Remove a session from one task. Idempotent: missing entries write nothing. */
export function removeSession(ctx: Ctx, sessionID: string): Promise<void> {
  return enqueue(async () => {
    const backlink = await readBacklink(ctx, sessionID)
    if (!backlink) return
    const record = await readTask(ctx, backlink.site, backlink.key)
    const sessions = record.sessions.filter((item) => item.sessionID !== sessionID)
    if (sessions.length === record.sessions.length) {
      await ctx.storage.remove(sessKey(sessionID))
      return
    }
    await writeTask(ctx, backlink.site, backlink.key, { sessions, updatedAt: Date.now() })
    await ctx.storage.remove(sessKey(sessionID))
  })
}

/** Sessions linked to a task, validated lazily: entries whose session no longer exists are pruned. */
export async function listSessions(ctx: Ctx, site: string, key: string): Promise<(TaskEntry & { title?: string; archived?: boolean; missing?: boolean })[]> {
  const record = await readTask(ctx, site, key)
  const checked = await Promise.all(
    record.sessions.map(async (entry) => {
      try {
        const info = await ctx.session.get({ sessionID: entry.sessionID })
        return {
          ...entry,
          ...(info.title ? { title: info.title } : {}),
          archived: info.archived === true,
        }
      } catch (error) {
        if (isNotFound(error)) return { ...entry, missing: true }
        // Transient failure: keep the entry, surface it without state.
        return { ...entry }
      }
    }),
  )
  const missing = checked.filter((entry) => entry.missing)
  if (missing.length > 0) {
    await enqueue(async () => {
      const current = await readTask(ctx, site, key)
      const alive = current.sessions.filter((entry) => !missing.some((dead) => dead.sessionID === entry.sessionID))
      if (alive.length === current.sessions.length) return
      await writeTask(ctx, site, key, { sessions: alive, updatedAt: Date.now() })
      for (const dead of missing) await ctx.storage.remove(sessKey(dead.sessionID))
    })
  }
  return checked.filter((entry) => !entry.missing)
}

export function isNotFound(error: unknown): boolean {
  return (error as { name?: string } | null | undefined)?.name === "SessionNotFoundError"
}

/**
 * Derived metadata backlink: read → merge → update so foreign metadata keys survive
 * (core replaces metadata wholesale). Writing only `jira`-related changes keeps
 * title/archived updates free of metadata entirely.
 */
export async function setJiraMetadata(ctx: Ctx, sessionID: string, jira: JiraMeta | null): Promise<void> {
  const info = await ctx.session.get({ sessionID })
  const current = info.metadata ?? {}
  const metadata: Record<string, unknown> = { ...current }
  if (jira) metadata.jira = { key: jira.key, boardID: jira.boardID, site: jira.site }
  else delete metadata.jira
  await ctx.session.update({ sessionID, metadata })
  // Read-back: the write is a wholesale replace, so confirm our key landed.
  const after = await ctx.session.get({ sessionID })
  if (jira && !(after.metadata as Record<string, unknown> | undefined)?.jira) {
    throw new Error("jira metadata did not persist — metadata was replaced by another writer")
  }
}

/** Sessions carrying a `jira` metadata backlink from another writer: derive the index from it. */
export function jiraMetaFromMetadata(metadata: Record<string, unknown> | undefined): JiraMeta | null {
  const raw = metadata?.jira as Record<string, unknown> | undefined
  if (!raw || typeof raw.key !== "string" || typeof raw.site !== "string") return null
  return { key: raw.key, site: raw.site, boardID: typeof raw.boardID === "number" ? raw.boardID : 0 }
}
