"use strict"

/**
 * Pure Jira helpers for the GUI: transition picking for a target column and
 * error sanitation. Auth wire formats live server-side; this file only formats.
 */

/** Transitions that lead into one of the target column's statuses. */
function transitionsForColumn(transitions, column) {
  const statusIDs = new Set((column.statuses || []).map((status) => status.id))
  return (Array.isArray(transitions) ? transitions : []).filter(
    (transition) => transition && transition.to && statusIDs.has(String(transition.to.id)),
  )
}

function transitionOptions(transitions) {
  return (Array.isArray(transitions) ? transitions : []).map((transition) => ({
    value: transition.id,
    label: `${transition.name} → ${transition.to && transition.to.name ? transition.to.name : "?"}`,
  }))
}

function sanitizeError(error) {
  const raw = error && error.message ? error.message : String(error || "")
  return raw.replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error"
}

function boardLabel(board) {
  if (!board) return "no board"
  const project = board.projectKey ? ` (${board.projectKey})` : ""
  return `${board.name}${project}`
}

/** Case-insensitive substring filter for picker items (matches label + description). */
function filterItems(items, query) {
  const q = String(query ?? "").trim().toLowerCase()
  const list = Array.isArray(items) ? items : []
  if (!q) return list
  return list.filter((item) => `${item.label ?? ""} ${item.description ?? ""}`.toLowerCase().includes(q))
}

function boardOptions(boards) {
  return (Array.isArray(boards) ? boards : []).map((board) => ({
    value: String(board.id),
    label: board.name,
    description: [board.projectKey, board.type].filter(Boolean).join(" · "),
  }))
}

module.exports = { boardLabel, boardOptions, filterItems, sanitizeError, transitionsForColumn, transitionOptions }
