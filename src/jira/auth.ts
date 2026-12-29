/**
 * Auth header construction for Jira Server/DC (mirrors mcp-atlassian's wire formats).
 * v1 supports PAT (Bearer) and Basic (username + password). Secrets never leave the server part.
 */

export type AuthMode = "basic" | "pat"

export type AuthSecrets = {
  username?: string
  password?: string
  token?: string
}

export function authHeaders(mode: AuthMode, secrets: AuthSecrets): Record<string, string> {
  if (mode === "pat") {
    const token = (secrets.token ?? "").trim()
    if (!token) throw new Error("PAT auth mode requires a token")
    return { Authorization: `Bearer ${token}` }
  }
  const username = (secrets.username ?? "").trim()
  const password = secrets.password ?? ""
  if (!username) throw new Error("Basic auth mode requires a username")
  const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64")
  return { Authorization: `Basic ${encoded}` }
}

const CLOUD_HOST_SUFFIXES = [
  ".atlassian.net",
  ".jira.com",
  ".jira-dev.com",
  ".atlassian-us-gov-mod.net",
  ".atlassian-us-gov.net",
]

/** True for Atlassian Cloud hosts. v1 is Server/DC-only, so callers fail closed on true. */
export function isCloudUrl(rawUrl: string): boolean {
  let hostname: string
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return true // unparsable URL — treat as foreign and refuse
  }
  if (hostname === "api.atlassian.com" || hostname.endsWith(".atlassian.com")) return true
  return CLOUD_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
}

export function siteIdFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return "unknown"
  }
}

export function assertServerUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error("Jira URL is not a valid absolute URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Jira URL must be http(s)")
  }
  if (isCloudUrl(rawUrl)) {
    throw new Error("Atlassian Cloud is not supported in v1 — this plugin targets Jira Server/Data Center")
  }
  return url
}

/** Trim an upstream failure into a short, secret-free message for RPC/UI surfaces. */
export function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error"
}
