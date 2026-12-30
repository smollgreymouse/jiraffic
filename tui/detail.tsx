import { For, Show } from "solid-js"
import type { BoardIssue } from "../rpc/index"

export type DetailData = {
  issue: BoardIssue
  transitions: { id: string; name: string; to?: { name?: string } }[]
  sessions: { sessionID: string; title?: string; archived?: boolean; missing?: boolean }[]
}

export function DetailView(props: {
  data: DetailData | null
  loading: boolean
  error: string
  theme: { text: { base: string; muted: string } }
}) {
  return (
    <box flexGrow={1} flexDirection="column" paddingLeft={2} paddingTop={1}>
      <Show
        when={props.data}
        keyed
        fallback={
          <text fg={props.theme.muted}>{props.error || (props.loading ? "loading task…" : "select a task with enter")}</text>
        }
      >
        {(detail) => (
          <scrollbox flexGrow={1} minHeight={0}>
            <box flexDirection="column" gap={1}>
            <text fg={props.theme.base}>
              [{detail.issue.key}] {detail.issue.summary}
            </text>
            <text fg={props.theme.muted}>
              {[detail.issue.status?.name, detail.issue.type, detail.issue.assignee, detail.issue.priority]
                .filter(Boolean)
                .join(" · ")}
            </text>
            <Show when={detail.issue.description}>
              <text fg={props.theme.muted}>{String(detail.issue.description)}</text>
            </Show>
            <Show when={(detail.issue.links ?? []).length > 0}>
              <text fg={props.theme.base}>links ({detail.issue.links?.length ?? 0})</text>
              <For each={detail.issue.links ?? []}>
                {(link) => (
                  <text fg={props.theme.muted}>
                    {link.relation}: {link.key} {link.summary ?? ""} {link.status ? `[${link.status}]` : ""}
                  </text>
                )}
              </For>
            </Show>
            <Show when={(detail.issue.comments ?? []).length > 0}>
              <text fg={props.theme.base}>comments ({detail.issue.comments?.length ?? 0})</text>
              <For each={detail.issue.comments ?? []}>
                {(comment) => (
                  <text fg={props.theme.muted}>
                    {comment.author}: {String(comment.body).replace(/\s+/g, " ").slice(0, 300)}
                  </text>
                )}
              </For>
            </Show>
            <text fg={props.theme.base}>sessions ({detail.sessions.length}) — c create · l link · u unlink · m move</text>
            <For each={detail.sessions}>
              {(session) => (
                <text fg={props.theme.muted}>
                  {session.missing ? "x " : session.archived ? "a " : "  "}
                  {session.title || session.sessionID}
                </text>
              )}
            </For>
            <text fg={props.theme.muted}>esc back</text>
            </box>
          </scrollbox>
        )}
      </Show>
    </box>
  )
}
