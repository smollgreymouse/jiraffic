import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { JiraClient, type ConnProfile } from "./jira/client.js"
import { assertServerUrl, sanitizeError, siteIdFromUrl, type AuthMode } from "./jira/auth.js"
import { myself } from "./jira/agile.js"

/**
 * Connection profile resolution: plugin options (URL/mode hints, never secrets)
 * → environment (complete env profile) → plugin storage (saved from the UI).
 * Credentials are bound to the origin they were saved with.
 */

export type Storage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export type ProfileSource = "options" | "env" | "storage"

export type ResolvedProfile = ConnProfile & { source: ProfileSource }

export type StoredConn = {
  url: string
  authMode: AuthMode
  username?: string
  password?: string
  token?: string
  sslVerify: boolean
  certPem?: string
  keyPem?: string
  savedAt: number
}

export type StoredStatus = { ok: boolean; error?: string; checkedAt: number }

const CONN_KEY = "conn"
const STATUS_KEY = "connStatus"

function originOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin
  } catch {
    return rawUrl
  }
}

function envProfile(): Partial<ResolvedProfile> | null {
  const url = process.env.JIRA_URL
  if (!url) return null
  const token = process.env.JIRA_TOKEN ?? process.env.JIRA_PERSONAL_TOKEN
  const username = process.env.JIRA_USERNAME
  const password = process.env.JIRA_PASSWORD
  const sslVerify = parseSslVerify(process.env.JIRA_SSL_VERIFY)
  const secrets: Partial<ResolvedProfile> =
    token !== undefined && token !== ""
      ? { authMode: "pat", token }
      : username
        ? { authMode: "basic", username, password }
        : {}
  const certPem = readCertValue(process.env.JIRA_CLIENT_CERT)
  const keyPem = readCertValue(process.env.JIRA_CLIENT_KEY)
  return {
    url,
    sslVerify,
    source: "env",
    ...(certPem && keyPem ? { certPem, keyPem } : {}),
    ...secrets,
  }
}

/** Accept either a PEM file path (~ expanded) or inline PEM content. */
export function readCertValue(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined
  const value = raw.trim()
  if (!value) return undefined
  const path = value.startsWith("~/") ? `${homedir()}${value.slice(1)}` : value
  if (path.startsWith("/")) {
    try {
      return readFileSync(path, "utf8").trim() || undefined
    } catch {
      return undefined
    }
  }
  return value.includes("-----BEGIN") ? value : undefined
}

function parseSslVerify(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined
  return !/^(false|0|no)$/i.test(raw.trim())
}

function complete(profile: Partial<ResolvedProfile>): ResolvedProfile | null {
  if (!profile.url || !profile.authMode) return null
  if (profile.authMode === "pat" && !profile.token) return null
  if (profile.authMode === "basic" && !profile.username) return null
  return { sslVerify: true, ...profile } as ResolvedProfile
}

function fromStored(raw: unknown): StoredConn | null {
  if (!raw || typeof raw !== "object") return null
  const stored = raw as Partial<StoredConn>
  if (typeof stored.url !== "string" || (stored.authMode !== "basic" && stored.authMode !== "pat")) return null
  return { sslVerify: true, savedAt: 0, ...stored } as StoredConn
}

export async function loadStoredConn(ctx: { storage: Storage }): Promise<StoredConn | null> {
  return fromStored(await ctx.storage.get(CONN_KEY).catch(() => undefined))
}

export async function resolveProfile(ctx: { options?: { jira?: Record<string, unknown> }; storage: Storage }): Promise<ResolvedProfile | null> {
  const env = envProfile()
  const stored = fromStored(await ctx.storage.get(CONN_KEY).catch(() => undefined))
  const options = (ctx.options?.jira ?? {}) as Record<string, unknown>

  // 1. A complete env profile wins outright.
  const completeEnv = env ? complete(env) : null
  if (completeEnv) return completeEnv

  // 2. Options URL hints the endpoint; creds come from env or storage — but only for the same origin.
  const optionsUrl = typeof options.url === "string" && options.url ? options.url : undefined
  if (optionsUrl) {
    const origin = originOf(optionsUrl)
    const envCreds = env && originOf(env.url) === origin ? env : undefined
    const storedCreds = stored && originOf(stored.url) === origin ? stored : undefined
    const source: ProfileSource = envCreds ? "env" : storedCreds ? "storage" : "options"
    const candidate: Partial<ResolvedProfile> = {
      url: optionsUrl,
      authMode:
        asAuthMode(options.authMode) ??
        envCreds?.authMode ??
        storedCreds?.authMode ??
        "basic",
      username: envCreds?.username ?? storedCreds?.username,
      password: envCreds?.password ?? storedCreds?.password,
      token: envCreds?.token ?? storedCreds?.token,
      sslVerify:
        parseOptionSsl(options.sslVerify) ??
        env?.sslVerify ??
        storedCreds?.sslVerify ??
        true,
      source,
    }
    const resolved = complete(candidate)
    if (resolved) return resolved
  }

  // 3. Stored profile from the login UI.
  if (stored) return complete({ ...stored, source: "storage" })
  return null
}

function asAuthMode(value: unknown): AuthMode | undefined {
  return value === "basic" || value === "pat" ? value : undefined
}

function parseOptionSsl(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

export async function loadStatus(ctx: { storage: Storage }): Promise<StoredStatus | null> {
  const raw = (await ctx.storage.get(STATUS_KEY).catch(() => undefined)) as StoredStatus | null
  return raw && typeof raw.checkedAt === "number" ? raw : null
}

export async function saveStatus(ctx: { storage: Storage }, status: StoredStatus): Promise<void> {
  await ctx.storage.set(STATUS_KEY, status)
}

export async function saveConn(ctx: { storage: Storage }, conn: StoredConn): Promise<void> {
  await ctx.storage.set(CONN_KEY, conn)
}

export async function clearConn(ctx: { storage: Storage }): Promise<void> {
  await ctx.storage.remove(CONN_KEY)
  await ctx.storage.remove(STATUS_KEY)
}

export function clientFor(profile: ResolvedProfile): JiraClient {
  assertServerUrl(profile.url)
  return new JiraClient(profile)
}

export async function testConnection(profile: ConnProfile): Promise<{ ok: true; identity: string } | { ok: false; error: string }> {
  try {
    assertServerUrl(profile.url)
    const identity = await myself(new JiraClient(profile))
    const name = identity.name ?? identity.emailAddress ?? "unknown user"
    return { ok: true, identity: name }
  } catch (error) {
    return { ok: false, error: sanitizeError(error) }
  }
}

/** Connection view for RPC/UI: no secrets, origin and source included. */
export function publicConn(profile: ResolvedProfile | null, status: StoredStatus | null) {
  if (!profile) return { configured: false as const }
  const view: Record<string, unknown> = {
    configured: true,
    url: profile.url,
    site: siteIdFromUrl(profile.url),
    authMode: profile.authMode,
    source: profile.source,
    sslVerify: profile.sslVerify,
    hasClientCert: Boolean(profile.certPem && profile.keyPem),
  }
  if (profile.authMode === "basic" && profile.username) view.username = profile.username
  if (status?.ok === false && status.error) view.lastError = status.error
  if (status) view.lastCheckedAt = status.checkedAt
  return view
}
