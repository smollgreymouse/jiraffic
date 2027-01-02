import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readCertValue, type ResolvedProfile } from "../conn.js"
import { assertServerUrl, type AuthMode } from "../jira/auth.js"

export type ProxyEnv = Record<string, string | undefined>

function parseSslVerify(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return true
  return !/^(false|0|no)$/i.test(raw.trim())
}

/** Build the jiraffic-dialect connection profile from process env (used by the MCP entry). */
export function profileFromEnv(env: ProxyEnv = process.env): ResolvedProfile | null {
  const url = env.JIRA_URL?.trim()
  if (!url) return null
  const token = (env.JIRA_TOKEN ?? env.JIRA_PERSONAL_TOKEN ?? "").trim()
  const username = (env.JIRA_USERNAME ?? "").trim()
  const password = env.JIRA_PASSWORD ?? ""
  let authMode: AuthMode | undefined
  let resolvedToken: string | undefined
  let resolvedUsername: string | undefined
  let resolvedPassword: string | undefined
  if (token) {
    authMode = "pat"
    resolvedToken = token
  } else if (username) {
    authMode = "basic"
    resolvedUsername = username
    resolvedPassword = password
  }
  if (!authMode) return null
  const certPem = readCertValue(env.JIRA_CLIENT_CERT)
  const keyPem = readCertValue(env.JIRA_CLIENT_KEY)
  return {
    url,
    authMode,
    ...(resolvedToken ? { token: resolvedToken } : {}),
    ...(resolvedUsername ? { username: resolvedUsername } : {}),
    ...(resolvedPassword !== undefined ? { password: resolvedPassword } : {}),
    sslVerify: parseSslVerify(env.JIRA_SSL_VERIFY),
    ...(certPem && keyPem ? { certPem, keyPem } : {}),
    source: "env",
  }
}

/** Map the jiraffic profile dialect into the upstream mcp-atlassian env dialect. */
export function upstreamEnv(
  profile: ResolvedProfile,
  base: ProxyEnv = process.env,
): { env: ProxyEnv; tempDir: string; cleanup(): void } {
  assertServerUrl(profile.url)
  const tempDir = mkdtempSync(join(tmpdir(), "jiraffic-mcp-"))
  chmodSync(tempDir, 0o700)
  const env: ProxyEnv = { ...base }
  // Drop variables that could override our connection choices.
  delete env.JIRA_PERSONAL_TOKEN
  delete env.JIRA_USERNAME
  delete env.JIRA_API_TOKEN
  delete env.JIRA_CLIENT_CERT
  delete env.JIRA_CLIENT_KEY
  delete env.READ_ONLY_MODE
  delete env.MCP_LOGGING_STDOUT
  env.JIRA_URL = profile.url
  env.JIRA_SSL_VERIFY = profile.sslVerify ? "true" : "false"
  env.JIRA_TIMEOUT = base.JIRAFFIC_UPSTREAM_TIMEOUT || "60000"
  env.ENABLED_TOOLS = CURATED_UPSTREAM_TOOLS.join(",")
  if (profile.authMode === "pat") {
    env.JIRA_PERSONAL_TOKEN = profile.token ?? ""
  } else {
    env.JIRA_USERNAME = profile.username ?? ""
    // Harr/mcp-atlassian basic mode maps the password into JIRA_API_TOKEN.
    env.JIRA_API_TOKEN = profile.password ?? ""
  }
  if (profile.certPem && profile.keyPem) {
    const certPath = join(tempDir, "client-cert.pem")
    const keyPath = join(tempDir, "client-key.pem")
    writeFileSync(certPath, profile.certPem, { mode: 0o600 })
    writeFileSync(keyPath, profile.keyPem, { mode: 0o600 })
    env.JIRA_CLIENT_CERT = certPath
    env.JIRA_CLIENT_KEY = keyPath
  }
  return {
    env,
    tempDir,
    cleanup() {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // Temp cleanup is best-effort.
      }
    },
  }
}

/** Upstream tool names the proxy calls; pinned to keep the mcp-atlassian surface deterministic. */
export const CURATED_UPSTREAM_TOOLS = [
  "jira_get_issue",
  "jira_get_transitions",
  "jira_transition_issue",
  "jira_get_agile_boards",
  "jira_get_board_issues",
]

export const UPSTREAM_PACKAGE = "mcp-atlassian==0.25.2"

/**
 * Fixed loopback port for the LeanCTX-facing HTTP MCP endpoint (static in .harr/mcp.json).
 * 47821 collided with an internal ZCode port; 47921 was verified free on the dev host.
 */
export const DEFAULT_MCP_PORT = 47921

export function upstreamCommand(): { command: string; args: string[] } {
  const override = process.env.JIRAFFIC_UPSTREAM_CMD
  if (override) {
    const parts = override.trim().split(/\s+/)
    return { command: parts[0], args: parts.slice(1) }
  }
  return { command: "uvx", args: ["--from", UPSTREAM_PACKAGE, "mcp-atlassian"] }
}

/** Parse a minimal KEY=VALUE env file (no interpolation, `#` comments, optional quotes). */
export function loadEnvFile(path: string): void {
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (!process.env[key]) process.env[key] = value
  }
}
