#!/usr/bin/env node
/**
 * Thin CLI for driving the jira plugin RPC from the terminal (live checks, E2E).
 * Talks to the opencode server's POST /api/rpc/:id/:method with HTTP Basic auth.
 * Zero dependencies: reads service.json for the URL and `opencode service get password` for auth.
 *
 * Usage: node scripts/jira-cli.mjs <method> [json-input]
 *   node scripts/jira-cli.mjs conn.get
 *   node scripts/jira-cli.mjs conn.set '{"url":"https://jira.example.com","authMode":"basic","username":"u","password":"p"}'
 *   node scripts/jira-cli.mjs boards.list
 */
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

function serviceFile() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(state, "opencode", "service.json")
}

function readService() {
  if (process.env.JIRA_CLI_SERVER) return { url: process.env.JIRA_CLI_SERVER }
  try {
    const raw = JSON.parse(readFileSync(serviceFile(), "utf8"))
    if (raw && typeof raw.url === "string") return raw
  } catch {
    // fall through to the default endpoint
  }
  return { url: "http://127.0.0.1:4096" }
}

function readPassword() {
  if (process.env.JIRA_CLI_PASSWORD) return process.env.JIRA_CLI_PASSWORD
  try {
    return execSync("opencode service get password", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return ""
  }
}

const [method, rawInput] = process.argv.slice(2)
if (!method) {
  console.error("usage: jira-cli.mjs <rpc-method> [json-input]")
  process.exit(2)
}

const service = readService()
const password = readPassword()
const auth = Buffer.from(`opencode:${password}`).toString("base64")
const rpcID = process.env.JIRA_CLI_RPC || "jira"

const response = await fetch(`${service.url.replace(/\/+$/, "")}/api/rpc/${rpcID}/${method}`, {
  method: "POST",
  headers: {
    Authorization: `Basic ${auth}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ input: rawInput ? JSON.parse(rawInput) : {} }),
})
const text = await response.text()
if (!response.ok) {
  console.error(`HTTP ${response.status}: ${text.slice(0, 500)}`)
  process.exit(1)
}
console.log(text)
