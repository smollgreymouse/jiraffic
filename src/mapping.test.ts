import { describe, expect, test } from "bun:test"
import { addSession, isNotFound, listSessions, removeSession, setJiraMetadata, type JiraMeta } from "./mapping.js"
import type { Storage } from "./conn.js"

function fakeStorage(): Storage {
  const map = new Map<string, unknown>()
  return {
    async get(key) {
      return map.get(key)
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

function fakeSession(existing: { id: string; title?: string; metadata?: Record<string, unknown> }[]) {
  const byID = new Map(existing.map((info) => [info.id, info]))
  const updates: { sessionID: string; metadata?: Record<string, unknown> }[] = []
  return {
    domain: {
      async get(input: { sessionID: string }) {
        const info = byID.get(input.sessionID)
        if (!info) {
          const error = new Error("Session not found")
          error.name = "SessionNotFoundError"
          throw error
        }
        return { id: info.id, title: info.title, metadata: info.metadata, archived: false }
      },
      async update(input: { sessionID: string; metadata?: Record<string, unknown> }) {
        // Core replaces metadata wholesale — mirror that here.
        const info = byID.get(input.sessionID)
        if (info) info.metadata = input.metadata
        updates.push({ sessionID: input.sessionID, metadata: input.metadata })
      },
    },
    byID,
    updates,
  }
}

const META: JiraMeta = { key: "ADS-1", boardID: 861, site: "jira.example.com" }

describe("mapping", () => {
  test("isNotFound matches the tagged error name", () => {
    const error = new Error("nope")
    error.name = "SessionNotFoundError"
    expect(isNotFound(error)).toBe(true)
    expect(isNotFound(new Error("boom"))).toBe(false)
  })

  test("addSession is idempotent and keeps the reverse index", async () => {
    const storage = fakeStorage()
    const ctx = { storage, session: fakeSession([{ id: "ses_1" }]).domain }
    await addSession(ctx, "site", "ADS-1", { sessionID: "ses_1", directory: "/tmp", createdAt: 1 })
    await addSession(ctx, "site", "ADS-1", { sessionID: "ses_1", directory: "/tmp", createdAt: 2 })
    const sessions = await listSessions(ctx, "site", "ADS-1")
    expect(sessions).toHaveLength(1)
    expect(await storage.get("sess:ses_1")).toEqual({ site: "site", key: "ADS-1" })
  })

  test("removeSession clears both the task set and the backlink", async () => {
    const storage = fakeStorage()
    const ctx = { storage, session: fakeSession([{ id: "ses_1" }]).domain }
    await addSession(ctx, "site", "ADS-1", { sessionID: "ses_1", createdAt: 1 })
    await removeSession(ctx, "ses_1")
    expect(await listSessions(ctx, "site", "ADS-1")).toHaveLength(0)
    expect(await storage.get("sess:ses_1")).toBeUndefined()
  })

  test("listSessions prunes entries whose session no longer exists", async () => {
    const storage = fakeStorage()
    const ctx = { storage, session: fakeSession([{ id: "ses_1" }]).domain }
    await addSession(ctx, "site", "ADS-1", { sessionID: "ses_1", createdAt: 1 })
    await addSession(ctx, "site", "ADS-1", { sessionID: "ses_gone", createdAt: 2 })
    const sessions = await listSessions(ctx, "site", "ADS-1")
    expect(sessions.map((session) => session.sessionID)).toEqual(["ses_1"])
    expect(await storage.get("sess:ses_gone")).toBeUndefined()
  })

  test("setJiraMetadata preserves foreign metadata keys via RMW", async () => {
    const storage = fakeStorage()
    const { domain, updates } = fakeSession([{ id: "ses_1", metadata: { "teama.tasks": { tasks: [] } } }])
    const ctx = { storage, session: domain }
    await setJiraMetadata(ctx, "ses_1", META)
    expect(updates[0]?.metadata).toEqual({ "teama.tasks": { tasks: [] }, jira: META })
    await setJiraMetadata(ctx, "ses_1", null)
    expect(updates[1]?.metadata).toEqual({ "teama.tasks": { tasks: [] } })
  })
})
