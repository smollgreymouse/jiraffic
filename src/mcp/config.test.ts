import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadEnvFile, profileFromEnv, upstreamCommand, upstreamEnv } from "./config.js"

describe("MCP connection config", () => {
  test("profileFromEnv parses basic, PAT, SSL flag and inline PEM", () => {
    const basic = profileFromEnv({
      JIRA_URL: "https://jira.example.com",
      JIRA_USERNAME: "u",
      JIRA_PASSWORD: "p",
      JIRA_SSL_VERIFY: "false",
      JIRA_CLIENT_CERT: "-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----",
      JIRA_CLIENT_KEY: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
    })
    expect(basic).toMatchObject({
      url: "https://jira.example.com",
      authMode: "basic",
      username: "u",
      password: "p",
      sslVerify: false,
      source: "env",
    })
    expect(basic?.certPem).toContain("BEGIN CERTIFICATE")
    expect(basic?.keyPem).toContain("BEGIN PRIVATE KEY")
    const pat = profileFromEnv({ JIRA_URL: "https://jira.example.com", JIRA_PERSONAL_TOKEN: "tok" })
    expect(pat).toMatchObject({ authMode: "pat", token: "tok", sslVerify: true })
    expect(profileFromEnv({ JIRA_URL: "https://jira.example.com" })).toBeNull()
    expect(profileFromEnv({})).toBeNull()
  })

  test("upstreamEnv maps jiraffic basic dialect into mcp-atlassian env and isolates temp certs", () => {
    const profile = profileFromEnv({
      JIRA_URL: "https://jira.example.com",
      JIRA_USERNAME: "u",
      JIRA_PASSWORD: "p",
      READ_ONLY_MODE: "true",
    })!
    const built = upstreamEnv(profile, {
      PATH: "/bin",
      JIRA_USER_PASS: "ignored",
      JIRA_PERSONAL_TOKEN: "stale-pat",
      READ_ONLY_MODE: "true",
    })
    try {
      expect(built.env.JIRA_URL).toBe("https://jira.example.com")
      expect(built.env.JIRA_USERNAME).toBe("u")
      expect(built.env.JIRA_API_TOKEN).toBe("p")
      expect(built.env.JIRA_PERSONAL_TOKEN).toBeUndefined()
      expect(built.env.READ_ONLY_MODE).toBeUndefined()
      expect(built.env.ENABLED_TOOLS).toContain("jira_get_issue")
      expect(built.env.PATH).toBe("/bin")
    } finally {
      built.cleanup()
    }
    expect(existsSync(built.tempDir)).toBe(false)
  })

  test("upstreamEnv keeps PAT mode and writes PEM files for mTLS", () => {
    const profile = profileFromEnv({
      JIRA_URL: "https://jira.example.com",
      JIRA_TOKEN: "tok",
      JIRA_CLIENT_CERT: "-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----",
      JIRA_CLIENT_KEY: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
    })!
    const built = upstreamEnv(profile, { JIRA_USERNAME: "stale", JIRA_API_TOKEN: "stale" })
    try {
      expect(built.env.JIRA_PERSONAL_TOKEN).toBe("tok")
      expect(built.env.JIRA_USERNAME).toBeUndefined()
      expect(built.env.JIRA_API_TOKEN).toBeUndefined()
      expect(built.env.JIRA_CLIENT_CERT).toBe(join(built.tempDir, "client-cert.pem"))
      expect(readFileSync(built.env.JIRA_CLIENT_CERT!, "utf8")).toContain("BEGIN CERTIFICATE")
      expect(readFileSync(built.env.JIRA_CLIENT_KEY!, "utf8")).toContain("BEGIN PRIVATE KEY")
    } finally {
      built.cleanup()
    }
  })

  test("upstreamCommand pins mcp-atlassian and honors the override", () => {
    const previous = process.env.JIRAFFIC_UPSTREAM_CMD
    try {
      delete process.env.JIRAFFIC_UPSTREAM_CMD
      expect(upstreamCommand()).toEqual({
        command: "uvx",
        args: ["--from", "mcp-atlassian==0.25.2", "mcp-atlassian"],
      })
      process.env.JIRAFFIC_UPSTREAM_CMD = "/usr/bin/bun /tmp/fake.mjs"
      expect(upstreamCommand()).toEqual({ command: "/usr/bin/bun", args: ["/tmp/fake.mjs"] })
    } finally {
      if (previous === undefined) delete process.env.JIRAFFIC_UPSTREAM_CMD
      else process.env.JIRAFFIC_UPSTREAM_CMD = previous
    }
  })

  test("loadEnvFile sets only missing variables and strips quotes", () => {
    const dir = mkdtempSync(join(tmpdir(), "jiraffic-env-"))
    try {
      const file = join(dir, "jira.env")
      writeFileSync(
        file,
        ["# comment", 'JIRAFFIC_TEST_NEW="hello world"', "JIRAFFIC_TEST_EXISTING=from-file", "INVALID LINE", ""].join("\n"),
      )
      process.env.JIRAFFIC_TEST_EXISTING = "from-env"
      delete process.env.JIRAFFIC_TEST_NEW
      loadEnvFile(file)
      expect(process.env.JIRAFFIC_TEST_NEW).toBe("hello world")
      expect(process.env.JIRAFFIC_TEST_EXISTING).toBe("from-env")
    } finally {
      delete process.env.JIRAFFIC_TEST_NEW
      delete process.env.JIRAFFIC_TEST_EXISTING
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
