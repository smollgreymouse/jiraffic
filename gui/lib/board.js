"use strict"

/**
 * Pure board logic for the Jira kanban GUI: column tones from status categories,
 * column building, and grouping issues into columns. No host APIs.
 */

// Semantic tone ids resolved to host tokens by init.js. Categories follow Jira's
// statusCategory.key: new = not started, indeterminate = in progress, done = done.
const CATEGORY_TONES = {
  new: "neutral",
  indeterminate: "progress",
  done: "done",
}

const CUSTOM_TONES = ["violet", "teal", "amber", "blue", "green", "slate"]

function slugify(name) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
  return slug || "column"
}

function hashTone(name) {
  let hash = 0
  const text = String(name || "")
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0
  }
  return CUSTOM_TONES[hash % CUSTOM_TONES.length]
}

function columnTone(column) {
  const category = (column.statuses || []).map((status) => status.categoryKey).find(Boolean)
  if (!category) return hashTone(column.name)
  return CATEGORY_TONES[category] || hashTone(column.name)
}

function buildColumns(rawColumns) {
  if (!Array.isArray(rawColumns)) return []
  return rawColumns
    .filter((column) => column && typeof column.name === "string")
    .map((column) => {
      const statuses = Array.isArray(column.statuses) ? column.statuses : []
      const normalized = {
        id: slugify(column.name),
        name: column.name,
        tone: columnTone({ name: column.name, statuses }),
        statuses: statuses.map((status) => ({
          id: String(status.id),
          name: String(status.name || status.id),
          categoryKey: status.categoryKey,
        })),
      }
      return normalized
    })
}

function issueColumnIndex(issue, columns) {
  const statusID = issue && issue.status && issue.status.id !== undefined ? String(issue.status.id) : ""
  const index = columns.findIndex((column) => statusID && column.statuses.some((status) => status.id === statusID))
  if (index >= 0) return index
  const category = issue && issue.status && issue.status.categoryKey
  if (category) {
    const byCategory = columns.findIndex((column) => column.statuses.some((status) => status.categoryKey === category))
    if (byCategory >= 0) return byCategory
  }
  return -1
}

/** Group issues into per-column lists; issues outside every column land in an trailing group. */
function groupIssues(issues, columns) {
  const lists = columns.map(() => [])
  const orphans = []
  for (const issue of Array.isArray(issues) ? issues : []) {
    const index = issueColumnIndex(issue, columns)
    if (index >= 0) lists[index].push(issue)
    else orphans.push(issue)
  }
  return { lists, orphans }
}

function issueCounts(issues, counts) {
  const map = counts && typeof counts === "object" ? counts : {}
  const out = new Map()
  for (const issue of Array.isArray(issues) ? issues : []) {
    const value = map[issue.key]
    out.set(issue.key, typeof value === "number" ? value : 0)
  }
  return out
}

function relativeTime(iso) {
  const time = Date.parse(String(iso || ""))
  if (!Number.isFinite(time)) return ""
  const diff = Date.now() - time
  const minutes = Math.round(diff / 60000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d`
  return `${Math.round(days / 30)}mo`
}

/** Menu position for an in-window popup beside a captured pointer point. */
function menuPanelPosition(anchor, width = 240, margin = 8) {
  if (!anchor || typeof anchor !== "object") return null
  if (typeof anchor.x !== "number" || !Number.isFinite(anchor.x)) return null
  if (typeof anchor.y !== "number" || !Number.isFinite(anchor.y)) return null
  return {
    left: Math.max(margin, anchor.x - width + 24),
    top: Math.max(margin, anchor.y + margin),
  }
}

module.exports = {
  CATEGORY_TONES,
  CUSTOM_TONES,
  buildColumns,
  columnTone,
  groupIssues,
  issueColumnIndex,
  issueCounts,
  menuPanelPosition,
  relativeTime,
  slugify,
}
