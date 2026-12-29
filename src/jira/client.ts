import { authHeaders, type AuthMode, type AuthSecrets } from "./auth.js"

export type ConnProfile = {
  url: string
  authMode: AuthMode
  username?: string
  password?: string
  token?: string
  sslVerify: boolean
  /** Optional mTLS client identity (PEM). When set, requests go through node:https. */
  certPem?: string
  keyPem?: string
}

export class JiraError extends Error {
  status: number
  retryAfterMs?: number

  constructor(message: string, status = 0, retryAfterMs?: number) {
    super(message)
    this.name = "JiraError"
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_RETRIES = 2
const MAX_RETRY_AFTER_MS = 5_000
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])

type RawResponse = {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export class JiraClient {
  readonly profile: ConnProfile

  constructor(profile: ConnProfile) {
    this.profile = profile
  }

  private headers(): Record<string, string> {
    return {
      ...authHeaders(this.profile.authMode, this.profile),
      Accept: "application/json",
    }
  }

  private url(path: string, query?: Record<string, string | number | undefined>): string {
    const base = this.profile.url.replace(/\/+$/, "")
    let url: URL
    try {
      url = new URL(base + path)
    } catch (error) {
      throw new JiraError(`Invalid URL: base=${JSON.stringify(base)} path=${JSON.stringify(path)} err=${String((error as Error)?.message)}`)
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    return url.toString()
  }

  /**
   * One REST call. Reads are retried a bounded number of times on 429/502/503/504
   * honoring Retry-After; writes never retry. Redirects are treated as errors so
   * credentials can never follow to another origin.
   */
  async request<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const write = method !== "GET"
    let attempt = 0
    for (;;) {
      const response = await this.once(method, path, opts)
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location") ?? "unknown origin"
        throw new JiraError(`Jira redirected to ${location} — refusing`, response.status)
      }
      if (response.status >= 200 && response.status < 300) {
        if (response.status === 204) return undefined as T
        const text = await response.text()
        if (!text) return undefined as T
        return JSON.parse(text) as T
      }
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"))
      if (!write && RETRYABLE_STATUSES.has(response.status) && attempt < MAX_RETRIES) {
        await sleep(Math.min(retryAfterMs ?? 500 * 2 ** attempt, MAX_RETRY_AFTER_MS))
        attempt += 1
        continue
      }
      const detail = (await response.text().catch(() => "")).slice(0, 200)
      throw new JiraError(`Jira ${response.status} on ${path}${detail ? `: ${detail}` : ""}`, response.status)
    }
  }

  private async once(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown },
  ): Promise<RawResponse> {
    const headers = this.headers()
    const target = this.url(path, opts.query)
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    if (body !== undefined) headers["Content-Type"] = "application/json"
    if (this.profile.certPem && this.profile.keyPem) {
      return this.onceTls(target, method, headers, body)
    }
    const init: RequestInit & { tls?: { rejectUnauthorized: boolean } } = {
      method,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      tls: { rejectUnauthorized: this.profile.sslVerify },
      ...(body !== undefined ? { body } : {}),
    }
    const response = await fetch(target, init)
    const text = await response.text()
    return {
      status: response.status,
      headers: { get: (name) => response.headers.get(name) },
      text: async () => text,
    }
  }

  /**
   * mTLS transport over node:https: Bun's fetch cannot present client certificates,
   * while node:https accepts PEM cert/key (works inside the Bun-hosted daemon too).
   */
  private onceTls(target: string, method: string, headers: Record<string, string>, body: string | undefined): Promise<RawResponse> {
    return import("node:http").then(({ request: httpRequest }) =>
      import("node:https").then(({ request: httpsRequest }) => {
        const parsed = new URL(target)
        const requester = parsed.protocol === "http:" ? httpRequest : httpsRequest
        return new Promise<RawResponse>((resolve, reject) => {
          const req = requester(
            {
              method,
              hostname: parsed.hostname,
              port: parsed.port || undefined,
              path: parsed.pathname + parsed.search,
              headers,
              cert: this.profile.certPem,
              key: this.profile.keyPem,
              rejectUnauthorized: this.profile.sslVerify,
              timeout: DEFAULT_TIMEOUT_MS,
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
              res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8")
                resolve({
                  status: res.statusCode ?? 0,
                  headers: { get: (name) => valueOrNull(res.headers[name.toLowerCase()]) },
                  text: async () => text,
                })
              })
            },
          )
          req.on("timeout", () => req.destroy(new Error("Jira request timed out")))
          req.on("error", reject)
          if (body !== undefined) req.write(body)
          req.end()
        })
      }),
    )
  }

  /**
   * Walk a startAt-paginated agile/api endpoint until isLast, total or a cap.
   * DC agile boards use `values`, while `/board/{id}/issue` uses `issues`;
   * `itemKey` selects the array key explicitly (`values` is the default).
   */
  async paged<T>(
    path: string,
    opts: {
      query?: Record<string, string | number | undefined>
      maxResults?: number
      maxPages?: number
      maxItems?: number
      itemKey?: string
      pick: (item: Record<string, unknown>) => T
    },
  ): Promise<{ items: T[]; total?: number; truncated: boolean }> {
    const out: T[] = []
    const maxPages = opts.maxPages ?? 20
    const maxResults = opts.maxResults ?? 50
    let total: number | undefined
    let truncated = false
    for (let page = 0, startAt = 0; page < maxPages; page += 1, startAt += maxResults) {
      const raw = await this.request<Record<string, unknown>>("GET", path, {
        query: { ...opts.query, startAt, maxResults },
      })
      const items = Array.isArray(raw)
        ? raw
        : ((raw[opts.itemKey ?? "values"] as unknown[] | undefined) ?? (raw.values as unknown[] | undefined) ?? [])
      total = Array.isArray(raw) ? out.length + items.length : (raw.total as number | undefined)
      const remaining = opts.maxItems === undefined ? Infinity : opts.maxItems - out.length
      if (items.length > remaining) {
        out.push(...items.slice(0, Math.max(0, remaining)).map((item) => opts.pick((item ?? {}) as Record<string, unknown>)))
        truncated = true
        break
      }
      out.push(...items.map((item) => opts.pick((item ?? {}) as Record<string, unknown>)))
      if (opts.maxItems !== undefined && out.length >= opts.maxItems) {
        const more = typeof total === "number" ? out.length < total : !!items.length
        truncated = more
        break
      }
      const isLast = Array.isArray(raw) ? true : (raw.isLast as boolean | undefined)
      if (isLast === true) break
      if (typeof total === "number" && startAt + items.length >= total) break
      if (items.length === 0) break
    }
    return { items: out, total, truncated }
  }
}

function valueOrNull(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value[0] ?? null
  return null
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header)
  return Number.isFinite(seconds) ? seconds * 1000 : undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
