import type { BoardIssue, BoardTransition } from "../../rpc/index.js"
import type { JiraClient } from "./client.js"
import { ISSUE_DETAIL_FIELDS, mapIssue, mapTransition } from "./models.js"

const API2 = "/rest/api/2"

export async function getIssue(client: JiraClient, key: string): Promise<BoardIssue> {
  const raw = await client.request<Record<string, unknown>>("GET", `${API2}/issue/${encodeURIComponent(key)}`, {
    query: { fields: ISSUE_DETAIL_FIELDS },
  })
  return mapIssue(raw)
}

export async function getTransitions(client: JiraClient, key: string): Promise<BoardTransition[]> {
  const raw = await client.request<Record<string, unknown>>(
    "GET",
    `${API2}/issue/${encodeURIComponent(key)}/transitions`,
    { query: { expand: "transitions.fields" } },
  )
  const values = Array.isArray(raw.transitions) ? raw.transitions : []
  return values.map((item) => mapTransition((item ?? {}) as Record<string, unknown>))
}

export async function doTransition(client: JiraClient, key: string, transitionId: string): Promise<void> {
  await client.request("POST", `${API2}/issue/${encodeURIComponent(key)}/transitions`, {
    body: { transition: { id: transitionId } },
  })
}
