"use strict"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const boardLib = require("./lib/board.js")
const jiraLib = require("./lib/jira.js")

const EMPTY_DATA = () => ({
  conn: null,
  board: null,
  columns: [],
  quickFilters: [],
  sprints: [],
  selected: null,
  issues: [],
  counts: {},
  sessionsByIssue: {},
  total: 0,
  truncated: false,
  error: "",
})

module.exports = plugin.defineWindow((ctx) => {
  const Store = ctx.GetService("Store")
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Tabs = ctx.GetService("Tabs")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  let System = null
  try {
    System = ctx.GetService("System")
  } catch {
    // Older hosts have no System service; browser links fall back to a toast hint.
  }
  let Windows = null
  try {
    Windows = ctx.GetService("Windows")
  } catch {
    // OpenCode Web (wasm32) has no Windows service; board windows are desktop-only.
  }

  const boardStore = Store.Value("board", EMPTY_DATA())
  const prefs = Store.Value("prefs", { assigneeFilter: "" })
  const openRequest = Store.Value("openBoardRequest", 0)

  // Host builds without `ui.textInput` (contract 1.20) use `ui.field` over an editor.
  const renderTextField = (props, editor) => {
    if (typeof ui.textInput === "function") return ui.textInput(props)
    const { value: _value, ...fieldProps } = props
    return ui.field({ ...fieldProps, editor })
  }

  const syncSignal = ctx.CreateSignal()
  const cardUiSignal = ctx.CreateSignal()
  const settingsSignal = ctx.CreateSignal()
  const taskSignal = ctx.CreateSignal()
  const pickerSignal = ctx.CreateSignal()

  // Board data (kept in the store snapshot so renderers can Memo on it).
  let data = EMPTY_DATA()
  let loading = false
  let pendingSync = false
  let syncGeneration = 0

  // Task window state.
  let taskKey = ""
  let taskData = null
  let taskLoading = false
  let taskError = ""

  // Cards expanded inline and the in-window card menu.
  const expandedIssues = new Set()
  let cardMenu = null
  const sessionsByID = new Map()

  // Settings drafts.
  const editors = {
    url: ctx.CreateEditor(""),
    username: ctx.CreateEditor(""),
    secret: ctx.CreateEditor(""),
    cert: ctx.CreateEditor(""),
    key: ctx.CreateEditor(""),
    jql: ctx.CreateEditor(""),
    pickerSearch: ctx.CreateEditor(""),
  }
  let authModeDraft = "basic"
  let sslVerifyDraft = true
  let settingsSynced = false
  let settingsDirty = false

  editors.pickerSearch.Changed.Connect((text) => {
    if (!picker) return
    picker.query = typeof text === "string" ? text : editors.pickerSearch.Text()
    pickerSignal.Fire()
  })
  for (const field of ["url", "username", "secret", "cert", "key"]) {
    editors[field].Changed.Connect(() => {
      settingsDirty = true
    })
  }

  function setData(patch) {
    data = { ...data, ...patch }
    boardStore.Set(data)
    syncSignal.Fire()
  }

  // ---------- RPC plumbing ----------

  function responsePayload(response) {
    if (!response || typeof response !== "object") return undefined
    let payload = response.json
    if ((!payload || typeof payload !== "object") && typeof response.text === "string" && response.text) {
      try {
        payload = JSON.parse(response.text)
      } catch {
        payload = undefined
      }
    }
    return payload
  }

  function unwrapRpcResult(response) {
    const payload = responsePayload(response)
    if (!payload || typeof payload !== "object") return payload
    const nested = payload.data && typeof payload.data === "object" ? payload.data.output : undefined
    return payload.output ?? nested ?? payload.data ?? payload
  }

  async function rpc(method, input) {
    const response = await Server.RpcAsync("jira", method, input ?? {}, { timeout: 60 })
    return unwrapRpcResult(response)
  }

  // ---------- Data loading ----------

  async function sync() {
    if (loading) {
      pendingSync = true
      return
    }
    loading = true
    syncGeneration += 1
    try {
      const conn = await rpc("conn.get")
      if (!conn || conn.configured === false) {
        setData({ ...EMPTY_DATA(), conn })
        return
      }
      const boardGet = await rpc("board.get")
      if (boardGet && boardGet.error) {
        setData({ ...EMPTY_DATA(), conn, error: String(boardGet.error) })
        return
      }
      if (!boardGet || !boardGet.selected) {
        setData({ ...EMPTY_DATA(), conn })
        return
      }
      const issuesResult = await rpc("board.issues")
      if (issuesResult && issuesResult.error) {
        setData({
          ...EMPTY_DATA(),
          conn,
          board: boardGet.board,
          columns: boardLib.buildColumns(boardGet.columns),
          quickFilters: Array.isArray(boardGet.quickFilters) ? boardGet.quickFilters : [],
          selected: boardGet.selected,
          error: String(issuesResult.error),
        })
        return
      }
      refreshSessions()
      setData({
        conn,
        board: boardGet.board,
        columns: boardLib.buildColumns(boardGet.columns),
        quickFilters: Array.isArray(boardGet.quickFilters) ? boardGet.quickFilters : [],
        sprints: Array.isArray(boardGet.sprints) ? boardGet.sprints : [],
        selected: issuesResult.selected,
        issues: Array.isArray(issuesResult.issues) ? issuesResult.issues : [],
        counts: issuesResult.counts && typeof issuesResult.counts === "object" ? issuesResult.counts : {},
        sessionsByIssue:
          issuesResult.sessionsByIssue && typeof issuesResult.sessionsByIssue === "object" ? issuesResult.sessionsByIssue : {},
        total: typeof issuesResult.total === "number" ? issuesResult.total : (Array.isArray(issuesResult.issues) ? issuesResult.issues.length : 0),
        truncated: issuesResult.truncated === true,
        error: "",
      })
    } catch (error) {
      setData({ error: jiraLib.sanitizeError(error) })
    } finally {
      loading = false
      if (pendingSync) {
        pendingSync = false
        void sync()
      }
    }
  }

  function refreshSessions() {
    try {
      const list = Sessions.List({ server: "*" })
      sessionsByID.clear()
      for (const session of Array.isArray(list) ? list : []) {
        if (session && typeof session.id === "string") sessionsByID.set(session.id, session)
      }
    } catch {
      // Sessions service is optional; the board still works without running dots.
    }
  }

  function runningCount(sessionList) {
    let count = 0
    for (const entry of sessionList || []) {
      const session = sessionsByID.get(entry.sessionID)
      if (session && session.running) count += 1
    }
    return count
  }

  // ---------- Windows ----------

  function openWindow(id) {
    if (!Windows || typeof Windows.Open !== "function") return false
    try {
      Windows.Open(id)
      return true
    } catch (error) {
      Toast.Error("Could not open window", jiraLib.sanitizeError(error))
      return false
    }
  }

  function openBoard() {
    openWindow("board")
    void sync()
  }

  // ---------- Board actions ----------

  // Inline picker (board / sprint / assignee) rendered inside the board window: the host
  // Dialog appears under the OpenCode window, and this one supports type-to-search.
  let picker = null
  let boardCatalog = null
  let assigneeFilter = ""
  {
    const storedPrefs = prefs.Get()
    if (storedPrefs && typeof storedPrefs.assigneeFilter === "string") assigneeFilter = storedPrefs.assigneeFilter
  }

  function savePrefs(patch) {
    prefs.Set({ ...(prefs.Get() || {}), ...patch })
  }

  function openPicker(options) {
    picker = {
      title: options.title,
      placeholder: options.placeholder,
      query: "",
      items: options.items || [],
      loading: Boolean(options.loading),
      error: "",
      current: options.current ?? "",
      onPick: options.onPick,
    }
    editors.pickerSearch.SetText("")
    pickerSignal.Fire()
  }

  function closePicker() {
    picker = null
    pickerSignal.Fire()
  }

  function choosePickerItem(item) {
    if (!picker) return
    const onPick = picker.onPick
    onPick(item.value)
  }

  async function openBoardPicker() {
    openWindow("board")
    openPicker({
      title: "Select board",
      placeholder: "Type to filter boards by name, project or type…",
      items: boardCatalog ? jiraLib.boardOptions(boardCatalog) : [],
      loading: !boardCatalog,
      current: data.selected ? String(data.selected.boardID) : "",
      onPick: (boardID) => void selectBoard(Number(boardID)),
    })
    if (boardCatalog) return
    try {
      const result = await rpc("boards.list")
      boardCatalog = Array.isArray(result && result.boards) ? result.boards : []
      if (picker) {
        picker.items = jiraLib.boardOptions(boardCatalog)
        picker.loading = false
        pickerSignal.Fire()
      }
    } catch (error) {
      if (picker) {
        picker.error = jiraLib.sanitizeError(error)
        picker.loading = false
        pickerSignal.Fire()
      }
    }
  }

  async function selectBoard(boardID) {
    closePicker()
    try {
      await rpc("board.select", { boardID, sprintID: null, jql: null, quickFilterIDs: [] })
      await sync()
    } catch (error) {
      Toast.Error("Board selection failed", jiraLib.sanitizeError(error))
    }
  }

  function openSprintPicker() {
    if (!Array.isArray(data.sprints) || data.sprints.length === 0) return
    openWindow("board")
    openPicker({
      title: "Sprint filter",
      placeholder: "Type to filter sprints…",
      items: [
        { value: "all", label: "All board issues", description: "" },
        ...data.sprints.map((sprint) => ({
          value: String(sprint.id),
          label: sprint.name,
          description: sprint.state || "",
        })),
      ],
      current: data.selected && data.selected.sprintID ? String(data.selected.sprintID) : "all",
      onPick: (picked) => void selectSprint(picked),
    })
  }

  async function selectSprint(picked) {
    closePicker()
    if (!data.selected) return
    try {
      await rpc("board.select", {
        boardID: data.selected.boardID,
        sprintID: picked === "all" ? null : Number(picked),
        jql: data.selected.jql ?? null,
        quickFilterIDs: data.selected.quickFilterIDs ?? [],
      })
      await sync()
    } catch (error) {
      Toast.Error("Sprint filter failed", jiraLib.sanitizeError(error))
    }
  }

  function openAssigneePicker() {
    const names = new Set()
    for (const issue of data.issues) {
      if (issue.assignee) names.add(issue.assignee)
    }
    if (assigneeFilter && assigneeFilter !== "__unassigned__") names.add(assigneeFilter)
    openPicker({
      title: "Assignee filter",
      placeholder: "Type to filter assignees…",
      items: [
        { value: "", label: "All assignees", description: "" },
        { value: "__unassigned__", label: "Unassigned", description: "" },
        ...[...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name, description: "" })),
      ],
      current: assigneeFilter,
      onPick: (value) => {
        assigneeFilter = typeof value === "string" ? value : ""
        savePrefs({ assigneeFilter })
        closePicker()
      },
    })
  }

  function filteredIssues() {
    if (!assigneeFilter) return data.issues
    if (assigneeFilter === "__unassigned__") return data.issues.filter((issue) => !issue.assignee)
    return data.issues.filter((issue) => issue.assignee === assigneeFilter)
  }

  async function applyJql() {
    if (!data.selected) return
    const jql = editors.jql.Text().trim()
    await rpc("board.select", {
      boardID: data.selected.boardID,
      sprintID: data.selected.sprintID ?? null,
      jql: jql || null,
      quickFilterIDs: data.selected.quickFilterIDs ?? [],
    })
    await sync()
  }

  async function toggleQuickFilter(filterID) {
    if (!data.selected) return
    const current = Array.isArray(data.selected.quickFilterIDs) ? data.selected.quickFilterIDs.map(String) : []
    const id = String(filterID)
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    try {
      await rpc("board.select", {
        boardID: data.selected.boardID,
        sprintID: data.selected.sprintID ?? null,
        jql: data.selected.jql ?? null,
        quickFilterIDs: next,
      })
      await sync()
    } catch (error) {
      Toast.Error("Quick filter failed", jiraLib.sanitizeError(error))
    }
  }

  async function openTask(issue) {
    taskKey = issue.key
    taskData = null
    taskError = ""
    taskLoading = true
    taskSignal.Fire()
    openWindow("task")
    try {
      taskData = await rpc("issue.get", { key: issue.key })
    } catch (error) {
      taskError = jiraLib.sanitizeError(error)
    } finally {
      taskLoading = false
      taskSignal.Fire()
    }
  }

  function browseUrl(key) {
    const base = data.conn && typeof data.conn.url === "string" ? data.conn.url.replace(/\/+$/, "") : ""
    return base ? `${base}/browse/${key}` : key
  }

  function openExternal(url) {
    try {
      if (System && typeof System.OpenExternal === "function") {
        System.OpenExternal(url)
        return
      }
    } catch {
      // Fall through to the toast hint.
    }
    Toast.Info("Open in browser", url)
  }

  function openLinkedIssue(link) {
    const onBoard = data.issues.some((issue) => issue.key === link.key)
    if (onBoard) {
      void openTask({ key: link.key, summary: link.summary || link.key })
      return
    }
    openExternal(browseUrl(link.key))
  }

  async function reloadTask() {
    if (!taskKey) {
      await sync()
      return
    }
    try {
      taskData = await rpc("issue.get", { key: taskKey })
      taskError = ""
    } catch (error) {
      taskError = jiraLib.sanitizeError(error)
    }
    taskSignal.Fire()
    await sync()
  }

  async function moveIssue(issueKey, column) {
    try {
      const issue = data.issues.find((item) => item && item.key === issueKey)
      const statusID = issue && issue.status && issue.status.id !== undefined ? String(issue.status.id) : ""
      if (statusID && Array.isArray(column.statuses) && column.statuses.some((status) => String(status.id) === statusID)) {
        return
      }
      const result = await rpc("issue.transitions", { key: issueKey })
      const candidates = jiraLib.transitionsForColumn(result && result.transitions, column)
      if (candidates.length === 0) {
        Toast.Info("No matching transition", `${issueKey} has no workflow transition into "${column.name}".`)
        return
      }
      let transition = candidates[0]
      if (candidates.length > 1) {
        const picked = await Dialog.SelectAsync({
          title: `Move ${issueKey}`,
          body: `Choose the transition into "${column.name}".`,
          options: jiraLib.transitionOptions(candidates),
        })
        if (typeof picked !== "string" || !picked) return
        transition = candidates.find((candidate) => candidate.id === picked) || transition
      }
      await transitionIssue(issueKey, transition)
    } catch (error) {
      Toast.Error("Move failed", jiraLib.sanitizeError(error))
    }
  }

  async function transitionIssue(issueKey, transition) {
    const result = await rpc("issue.transition", { key: issueKey, transitionId: transition.id })
    if (result && result.ok) {
      Toast.Success("Moved", `${issueKey} → ${transition.to && transition.to.name ? transition.to.name : transition.name}`)
      if (taskKey === issueKey) await reloadTask()
      else await sync()
      return
    }
    Toast.Error("Transition rejected", (result && result.error) || "unknown error")
  }

  function candidateDirectories() {
    const seen = new Set()
    for (const session of sessionsByID.values()) {
      const directory = typeof session.directory === "string" ? session.directory : ""
      if (directory) seen.add(directory)
    }
    return [...seen]
  }

  function openSessionTab(sessionID) {
    const session = sessionsByID.get(sessionID)
    const serverID = session && typeof session.serverId === "string" ? session.serverId : undefined
    try {
      const tab = Tabs.Open(serverID ? { server: serverID, sessionId: sessionID, focus: true } : { sessionId: sessionID, focus: true })
      if (!tab) Toast.Error("Could not open session", sessionID)
      return tab
    } catch (error) {
      Toast.Error("Could not open session", jiraLib.sanitizeError(error))
      return undefined
    }
  }

  async function createSessionForTask(issue) {
    try {
      const candidates = candidateDirectories()
      let directory = candidates[0] || ""
      if (candidates.length > 1) {
        const picked = await Dialog.SelectAsync({
          title: "Workspace folder",
          body: `Where should the new session for ${issue.key} live?`,
          options: candidates.map((value) => ({ value, label: value })),
        })
        if (!picked) return
        directory = picked
      } else if (!directory) {
        const answer = await Dialog.PromptAsync({
          title: "Workspace folder",
          body: `Absolute directory for the new session working on ${issue.key}:`,
        })
        if (typeof answer !== "string" || !answer.trim()) return
        directory = answer.trim()
      }
      const result = await rpc("session.create", { issueKey: issue.key, directory })
      if (result && result.sessionID) {
        Toast.Success("Session created", `[${issue.key}] ${issue.summary}`)
        openSessionTab(result.sessionID)
        await reloadTask()
        return
      }
      Toast.Error("Could not create session", (result && result.error) || "unknown error")
    } catch (error) {
      Toast.Error("Could not create session", jiraLib.sanitizeError(error))
    }
  }

  async function linkSessionToTask(issue) {
    try {
      refreshSessions()
      const linked = new Set([
        ...((data.sessionsByIssue && data.sessionsByIssue[issue.key]) || []).map((entry) => entry.sessionID),
        ...(taskKey === issue.key && taskData && Array.isArray(taskData.sessions) ? taskData.sessions : []).map(
          (entry) => entry.sessionID,
        ),
      ])
      const candidates = [...sessionsByID.values()].filter((session) => !linked.has(session.id))
      if (candidates.length === 0) {
        Toast.Info("Nothing to link", "No unlinked sessions are known to the app.")
        return
      }
      const picked = await Dialog.SelectAsync({
        title: "Link session",
        body: `Attach an existing session to ${issue.key}.`,
        options: candidates.map((session) => ({
          value: session.id,
          label: `${session.title || session.id}${session.directory ? ` — ${session.directory}` : ""}`,
        })),
      })
      if (typeof picked !== "string" || !picked) return
      await rpc("session.link", { issueKey: issue.key, sessionID: picked })
      Toast.Success("Linked", picked)
      await reloadTask()
    } catch (error) {
      Toast.Error("Link failed", jiraLib.sanitizeError(error))
    }
  }

  async function unlinkSession(entry) {
    const confirmed = await Dialog.ConfirmAsync({
      title: "Unlink session",
      body: `Remove the Jira link from "${entry.title || entry.sessionID}"? The session itself is kept.`,
    })
    if (!confirmed) return
    const result = await rpc("session.unlink", { sessionID: entry.sessionID })
    if (result && result.ok) {
      Toast.Success("Unlinked", entry.sessionID)
      await reloadTask()
      return
    }
    Toast.Error("Unlink failed", (result && result.error) || "unknown error")
  }

  // ---------- Settings actions ----------

  function syncSettingsEditors() {
    if (settingsSynced || settingsDirty || !data.conn || data.conn.configured !== true) return
    settingsSynced = true
    settingsDirty = false
    editors.url.SetText(data.conn.url || "")
    editors.username.SetText(data.conn.username || "")
    authModeDraft = data.conn.authMode === "pat" ? "pat" : "basic"
    sslVerifyDraft = data.conn.sslVerify !== false
  }

  async function saveConnection() {
    // An early click may race the initial sync: fetch the stored connection so the drafts
    // (URL, auth mode, TLS verification) come from it instead of the defaults.
    if ((!data.conn || data.conn.configured !== true) && !settingsDirty) {
      try {
        const fresh = await rpc("conn.get")
        if (fresh && fresh.configured === true) setData({ conn: fresh })
      } catch {
        // Fall through: the empty-URL error below explains the state.
      }
    }
    if (!settingsSynced && !settingsDirty) syncSettingsEditors()
    const url = editors.url.Text().trim()
    if (!url) {
      Toast.Error("Jira URL required", "Enter the base URL of your Jira Server/DC.")
      return
    }
    const secret = editors.secret.Text().trim()
    const cert = editors.cert.Text().trim()
    const key = editors.key.Text().trim()
    const username = editors.username.Text().trim()
    const result = await rpc("conn.set", {
      url,
      authMode: authModeDraft,
      ...(authModeDraft === "basic" && username ? { username } : {}),
      ...(authModeDraft === "basic" && secret ? { password: secret } : {}),
      ...(authModeDraft === "pat" && secret ? { token: secret } : {}),
      sslVerify: sslVerifyDraft,
      ...(cert ? { cert } : {}),
      ...(key ? { key } : {}),
    })
    if (result && result.ok) {
      Toast.Success("Connected to Jira", String(result.identity || ""))
      editors.secret.SetText("")
      settingsSynced = false
      settingsDirty = false
      await sync()
      settingsSignal.Fire()
      return
    }
    Toast.Error("Connection failed", (result && result.error) || "unknown error")
    settingsSignal.Fire()
  }

  async function clearConnection() {
    const confirmed = await Dialog.ConfirmAsync({
      title: "Forget Jira connection",
      body: "Removes the stored URL and credentials from this machine.",
    })
    if (!confirmed) return
    await rpc("conn.clear")
    settingsSynced = false
    settingsDirty = false
    editors.url.SetText("")
    editors.username.SetText("")
    editors.secret.SetText("")
    editors.cert.SetText("")
    editors.key.SetText("")
    await sync()
    settingsSignal.Fire()
  }

  // ---------- Event wiring ----------

  openRequest.Changed.Connect(() => {
    openBoard()
  })

  let changedSubscription
  try {
    changedSubscription = Server.OnEvent("rpc.jira.changed", { server: "*" })
  } catch {
    changedSubscription = Server.OnEvent("rpc.jira.changed")
  }
  changedSubscription.Connect(() => {
    void sync()
    if (taskKey) void reloadTask()
  })

  void sync()

  // ---------- Renderers ----------

  const COLUMN_WIDTH = 236
  const COLUMN_GAP = 8
  const COLUMN_PAD = 6
  const CARD_MENU_WIDTH = 240

  const TONE_ACCENT = {
    neutral: "text-weaker",
    progress: "status-warning",
    done: "status-success",
  }

  const toneAccent = (tone) => TONE_ACCENT[tone] || "text-weaker"

  function pointerPoint(event) {
    if (!event || typeof event !== "object") return null
    const x = typeof event.x === "number" && Number.isFinite(event.x) ? event.x : null
    const y = typeof event.y === "number" && Number.isFinite(event.y) ? event.y : null
    if (x === null || y === null) return null
    return { x, y }
  }

  function toggleCardExpanded(issue) {
    if (expandedIssues.has(issue.key)) expandedIssues.delete(issue.key)
    else expandedIssues.add(issue.key)
    cardUiSignal.Fire()
  }

  let cardDrag = null

  function dragColumns() {
    const columns = Array.isArray(data.columns) ? data.columns : []
    const hasOrphans = filteredIssues().some((issue) => boardLib.issueColumnIndex(issue, columns) < 0)
    return hasOrphans ? [...columns, { id: "orphans", name: "No column", tone: "neutral", statuses: [] }] : columns
  }

  function dragTargetIndex(drag, event) {
    const columns = dragColumns()
    if (!columns.length || typeof event.x !== "number" || !Number.isFinite(event.x)) return null
    const relative = drag.fromIndex * (COLUMN_WIDTH + COLUMN_GAP) + COLUMN_PAD + event.x
    const index = Math.floor(relative / (COLUMN_WIDTH + COLUMN_GAP))
    return index >= 0 && index < columns.length ? index : null
  }

  function handleGripDrag(issue, event) {
    if (!event || typeof event !== "object") return
    if (event.phase === "down") {
      let fromIndex = boardLib.issueColumnIndex(issue, data.columns)
      if (fromIndex < 0) fromIndex = Array.isArray(data.columns) ? data.columns.length : 0
      cardDrag = { issueKey: issue.key, fromIndex }
      return
    }
    if (!cardDrag || cardDrag.issueKey !== issue.key) return
    if (event.phase !== "up") {
      if (event.phase === "move") cardDrag.targetIndex = dragTargetIndex(cardDrag, event)
      return
    }
    const drag = cardDrag
    cardDrag = null
    if (event.cancelled) return
    const targetIndex = dragTargetIndex(drag, event)
    if (targetIndex === null || targetIndex === drag.fromIndex) return
    const column = dragColumns()[targetIndex]
    if (column) void moveIssue(issue.key, column)
  }

  function openCardMenu(issue, event) {
    const point = pointerPoint(event)
    cardMenu = { issueKey: issue.key, x: point ? point.x : null, y: point ? point.y : null }
    cardUiSignal.Fire()
  }

  function closeCardMenu() {
    if (!cardMenu) return
    cardMenu = null
    cardUiSignal.Fire()
  }

  function buildToolbar(view) {
    const connLabel =
      data.error
        ? `error: ${data.error}`
        : !data.conn || data.conn.configured !== true
          ? "not configured"
          : data.board
            ? jiraLib.boardLabel(data.board)
            : "no board selected"
    return ui.row(
      { key: "toolbar", gap: 8, align: "center", pad: 8, w: "full", fill: "surface-1", border: "border-weak" },
      [
        ui.text("jiraffic", { key: "brand", size: 14, weight: "semibold", color: "text-strong" }),
        ui.button({
          key: "board-button",
          text: data.board ? jiraLib.boardLabel(data.board) : "Select board…",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => void openBoardPicker()),
        }),
        Array.isArray(data.sprints) && data.sprints.length > 0
          ? ui.button({
              key: "sprint-button",
              text: data.selected && data.selected.sprintID
                ? (data.sprints.find((sprint) => sprint.id === data.selected.sprintID) || { name: "sprint" }).name
                : "All issues",
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => openSprintPicker()),
            })
          : ui.spacer({ key: "sprint-spacer", w: 0 }),
        ui.button({
          key: "assignee-button",
          text: assigneeFilter
            ? `Assignee: ${assigneeFilter === "__unassigned__" ? "Unassigned" : assigneeFilter}`
            : "Assignee: All",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => openAssigneePicker()),
        }),
        ui.spacer({ key: "gap", grow: 1 }),
        ui.text(
          data.truncated && data.total > data.issues.length
            ? `${data.issues.length} of ${data.total} issues`
            : `${data.issues.length} issues`,
          { key: "issue-count", size: 11, color: "text-weak" },
        ),
        ui.text(connLabel, {
          key: "conn-label",
          size: 11,
          color: data.error ? "status-warning" : data.conn && data.conn.lastError ? "status-warning" : "text-weak",
        }),
        ui.iconButton({
          key: "refresh",
          icon: "arrow-up",
          label: "Refresh board",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => void sync()),
        }),
        ui.iconButton({
          key: "settings",
          icon: "outline-dots",
          label: "Open Jira settings",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            if (typeof Layout.OpenSettings === "function") Layout.OpenSettings("jira")
          }),
        }),
      ],
    )
  }

  function buildQuickFilters(view) {
    const selected = new Set(
      data.selected && Array.isArray(data.selected.quickFilterIDs) ? data.selected.quickFilterIDs.map(String) : [],
    )
    return ui.row(
      { key: "quick-filters", gap: 6, align: "center", wrap: true, w: "full", px: 8, py: 4, fill: "surface-1", border: "border-weak" },
      [
        ui.text("Filters:", { key: "filters-label", size: 11, color: "text-weak" }),
        ...data.quickFilters.map((filter) => {
          const active = selected.has(String(filter.id))
          return ui.button({
            key: `qf:${filter.id}`,
            text: `${active ? "✓ " : ""}${filter.name}`,
            size: "small",
            variant: active ? "secondary" : "ghost",
            onPress: view.Handler(() => void toggleQuickFilter(filter.id)),
          })
        }),
      ],
    )
  }

  function buildCardDetails(view, issue) {
    const linked = (data.sessionsByIssue && data.sessionsByIssue[issue.key]) || []
    const rows = []
    if (linked.length === 0) {
      rows.push(ui.text("No linked sessions yet", { key: "no-sessions", size: 10, color: "text-weaker" }))
    }
    for (const entry of linked) {
      const session = sessionsByID.get(entry.sessionID)
      const running = Boolean(session && session.running)
      const title = (session && session.title) || entry.sessionID
      const state = entry.missing ? "missing" : running ? "running" : entry.archived ? "archived" : "idle"
      const meta = [session && session.directory, state].filter(Boolean).join(" · ")
      rows.push(
        ui.row(
          {
            key: `card-session-row:${issue.key}:${entry.sessionID}`,
            gap: 6,
            align: "center",
            w: "full",
            pad: 4,
            fill: "surface-1",
            hover: "surface-hover",
            radius: 6,
            onPress: view.Handler(() => openSessionTab(entry.sessionID)),
            role: "button",
            label: `Open session ${title}`,
          },
          [
            ui.icon("circle", {
              key: "dot",
              size: 8,
              color: entry.missing ? "status-warning" : running ? "status-success" : "text-weaker",
            }),
            ui.col({ key: "text", grow: 1, minW: 0, gap: 1 }, [
              ui.text(title, { key: "title", size: 11, color: "text-strong" }),
              meta ? ui.text(meta, { key: "meta", size: 10, color: "text-weaker" }) : ui.spacer({ key: "no-meta", w: 0 }),
            ]),
          ],
        ),
      )
    }
    rows.push(
      ui.row({ key: "details-actions", gap: 4, wrap: true, w: "full" }, [
        ui.button({
          key: `card-new-session:${issue.key}`,
          text: "New session",
          icon: "plus",
          size: "small",
          variant: "secondary",
          onPress: view.Handler(() => void createSessionForTask(issue)),
        }),
        ui.button({
          key: `card-link-session:${issue.key}`,
          text: "Link existing…",
          icon: "link",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => void linkSessionToTask(issue)),
        }),
      ]),
    )
    return ui.col({ key: "card-details", gap: 4, w: "full", pt: 2 }, [ui.divider({ key: "divider" }), ...rows])
  }

  function buildCard(view, issue, sessionCount) {
    const expanded = expandedIssues.has(issue.key)
    const linked = (data.sessionsByIssue && data.sessionsByIssue[issue.key]) || []
    const runningForCard = linked.filter((entry) => {
      const session = sessionsByID.get(entry.sessionID)
      return Boolean(session && session.running)
    }).length
    const accent = runningForCard > 0 ? "status-success" : "text-weaker"
    return ui.frame(
      {
        key: `card-frame:${issue.key}`,
        w: "full",
        onContextMenu: view.Handler((event) => openCardMenu(issue, event)),
      },
      [
        ui.row(
          {
            key: `card:${issue.key}`,
            gap: 0,
            w: "full",
            align: "stretch",
            fill: "surface-2",
            border: "border-weak",
            radius: 8,
            hover: "surface-hover",
            clip: true,
          },
          [
            ui.col(
              {
                key: `card-grip:${issue.key}`,
                w: 24,
                h: "full",
                shrink: false,
                fill: "surface-1",
                hover: "surface-hover",
                align: "center",
                justify: "center",
                cursor: "grab",
                role: "button",
                label: `Drag ${issue.key}`,
                help: "Drag to move between columns",
                onDrag: view.Handler((event) => handleGripDrag(issue, event)),
              },
              [ui.icon("chevron-grabber-vertical", { key: "grip-icon", size: 12, color: "text-weaker" })],
            ),
            ui.col({ key: "body", grow: 1, minW: 0, shrink: true, gap: 5, pad: 9 }, [
              ui.col(
                {
                  key: "main",
                  gap: 5,
                  w: "full",
                  onPress: view.Handler(() => void openTask(issue)),
                  role: "button",
                  label: `Open ${issue.key}`,
                },
                [
                  ui.row({ key: "head", gap: 4, align: "start", w: "full" }, [
                    ui.text(`[${issue.key}] ${issue.summary || "(no summary)"}`, {
                      key: "title",
                      grow: 1,
                      minW: 0,
                      size: 12,
                      weight: "semibold",
                      color: "text-strong",
                      wrap: true,
                    }),
                    ui.iconButton({
                      key: `card-menu:${issue.key}`,
                      icon: "outline-dots",
                      label: `Actions for ${issue.key}`,
                      size: "small",
                      variant: "ghost",
                      onPress: view.Handler(() => openCardMenu(issue)),
                    }),
                  ]),
                  ui.row({ key: "labels", gap: 4, align: "center", wrap: true, w: "full" }, [
                    ui.text(issue.type || "", { key: "type", size: 10, color: "text-weaker" }),
                    issue.assignee ? ui.text(issue.assignee, { key: "assignee", size: 10, color: "text-weak" }) : ui.spacer({ key: "no-assignee", w: 0 }),
                    ui.text(boardLib.relativeTime(issue.updated), { key: "updated", size: 10, color: "text-weaker" }),
                  ]),
                  ui.row({ key: "meta", gap: 6, align: "center", w: "full" }, [
                    ui.icon("circle", { key: "dot", size: 8, color: accent }),
                    ui.text(
                      runningForCard > 0 ? `RUNNING ${runningForCard}/${sessionCount}` : `${sessionCount} session${sessionCount === 1 ? "" : "s"}`,
                      { key: "sessions", size: 10, color: runningForCard > 0 ? "status-success" : "text-weak" },
                    ),
                    issue.priority ? ui.text(issue.priority, { key: "priority", size: 10, color: "text-weaker" }) : ui.spacer({ key: "no-priority", w: 0 }),
                  ]),
                ],
              ),
              expanded ? buildCardDetails(view, issue) : ui.spacer({ key: "no-details", h: 0 }),
              ui.button({
                key: `card-expand:${issue.key}`,
                text: expanded ? "Hide sessions" : `Show sessions (${sessionCount})`,
                icon: expanded ? "chevron-down" : "chevron-right",
                size: "small",
                variant: "ghost",
                w: "full",
                onPress: view.Handler(() => toggleCardExpanded(issue)),
              }),
            ]),
          ],
        ),
      ],
    )
  }

  function buildCardMenuOverlay(view) {
    if (!cardMenu) return null
    const issue = data.issues.find((item) => item && item.key === cardMenu.issueKey)
    if (!issue) return null
    const linked = (data.sessionsByIssue && data.sessionsByIssue[issue.key]) || []
    const items = []
    const addItem = (id, text, icon, onPress, variant = "ghost") => {
      items.push(
        ui.button({
          key: `card-menu-item:${id}`,
          text,
          ...(icon ? { icon } : {}),
          size: "small",
          variant,
          w: "full",
          onPress: view.Handler(async () => {
            closeCardMenu()
            await onPress()
          }),
        }),
      )
    }
    addItem("new-session", "New session", "plus", () => createSessionForTask(issue), "secondary")
    addItem("open-task", "Open task details", "expand", () => openTask(issue))
    addItem("open-browser", "Open in Jira", "arrow-up-right", () => openExternal(browseUrl(issue.key)))
    items.push(ui.divider({ key: "sessions-divider" }))
    items.push(
      ui.text(`Sessions (${linked.length})`, {
        key: "sessions-label",
        size: 10,
        weight: "semibold",
        color: "text-weak",
      }),
    )
    if (linked.length === 0) {
      items.push(ui.text("No linked sessions", { key: "no-linked-sessions", size: 10, color: "text-weaker" }))
    }
    for (const entry of linked) {
      const session = sessionsByID.get(entry.sessionID)
      const running = Boolean(session && session.running)
      const title = (session && session.title) || entry.sessionID
      const state = entry.missing ? "missing" : running ? "running" : entry.archived ? "archived" : "idle"
      items.push(
        ui.row({ key: `card-menu-session-row:${entry.sessionID}`, gap: 4, align: "center", w: "full" }, [
          ui.icon("circle", {
            key: "dot",
            size: 8,
            color: entry.missing ? "status-warning" : running ? "status-success" : "text-weaker",
          }),
          ui.button({
            key: `card-menu-session:${entry.sessionID}`,
            text: `${title}${state === "idle" ? "" : ` (${state})`}`,
            size: "small",
            variant: "ghost",
            grow: 1,
            onPress: view.Handler(() => {
              closeCardMenu()
              openSessionTab(entry.sessionID)
            }),
          }),
        ]),
      )
    }
    addItem("link-session", "Link existing session…", "link", () => linkSessionToTask(issue))
    const currentColumnIndex = boardLib.issueColumnIndex(issue, data.columns)
    const otherColumns = (data.columns || []).filter((_, index) => index !== currentColumnIndex)
    if (otherColumns.length > 0) {
      items.push(ui.divider({ key: "move-divider" }))
      items.push(ui.text("Move to", { key: "move-label", size: 10, weight: "semibold", color: "text-weak" }))
      items.push(
        ui.row(
          { key: "move-columns", gap: 4, wrap: true, w: "full" },
          otherColumns.map((column) =>
            ui.button({
              key: `card-menu-move:${column.id}`,
              text: column.name,
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => {
                closeCardMenu()
                void moveIssue(issue.key, column)
              }),
            }),
          ),
        ),
      )
    }
    const position = boardLib.menuPanelPosition(cardMenu, CARD_MENU_WIDTH)
    return [
      ui.box({
        key: "card-menu-scrim",
        pin: { top: 0, left: 0, right: 0, bottom: 0 },
        fill: "#00000055",
        role: "button",
        label: "Close card menu",
        onPress: view.Handler(() => closeCardMenu()),
      }),
      ui.col(
        {
          key: "card-menu-panel",
          pin: position || { top: 56, right: 16 },
          w: CARD_MENU_WIDTH,
          pad: 8,
          gap: 4,
          fill: "surface-3",
          border: "border-strong",
          radius: 9,
        },
        [
          ui.text(`[${issue.key}] ${issue.summary || ""}`, {
            key: "title",
            size: 11,
            weight: "semibold",
            color: "text-weak",
            wrap: true,
            pb: 2,
          }),
          ...items,
        ],
      ),
    ]
  }

  function buildColumn(view, column, issues, countsMap) {
    const collapsed = issues.length === 0
    return ui.col(
      {
        key: `column:${column.id}`,
        w: COLUMN_WIDTH,
        h: "full",
        shrink: false,
        gap: 6,
        pad: COLUMN_PAD,
        fill: "surface-1",
        border: "border-weak",
        radius: 8,
      },
      [
        ui.row({ key: "head", gap: 6, align: "center", w: "full", pad: 2 }, [
          ui.icon("circle", { key: "tone", size: 8, color: toneAccent(column.tone) }),
          ui.text(column.name, { key: "name", size: 12, weight: "semibold", color: "text-strong" }),
          ui.spacer({ key: "gap", grow: 1 }),
          ui.text(`${issues.length}`, { key: "count", size: 11, color: "text-weak" }),
        ]),
        ...(collapsed
          ? [ui.text("—", { key: "empty", size: 11, color: "text-weaker" })]
          : issues.map((issue) => buildCard(view, issue, countsMap.get(issue.key) || 0))),
        ui.spacer({ key: "tail", grow: 1 }),
      ],
    )
  }

  function buildPicker(view) {
    const filtered = jiraLib.filterItems(picker.items, picker.query)
    const shown = filtered.slice(0, 40)
    const children = [
      ui.text(picker.title, { key: "title", size: 13, weight: "semibold", color: "text-strong" }),
      renderTextField(
        {
          key: "picker-search",
          label: "Search",
          value: picker.query,
          placeholder: picker.placeholder,
          onSubmit: view.Handler(() => {
            const first = jiraLib.filterItems(picker.items, picker.query)[0]
            if (first) choosePickerItem(first)
          }),
        },
        editors.pickerSearch,
      ),
    ]
    if (picker.loading) {
      children.push(ui.text("Loading…", { key: "loading", size: 12, color: "text-weak" }))
    } else if (picker.error) {
      children.push(ui.text(picker.error, { key: "error", size: 12, color: "status-warning", wrap: true }))
    } else {
      for (const item of shown) {
        const active = item.value === picker.current
        children.push(
          ui.button({
            key: `pick:${item.value}`,
            text: `${active ? "✓ " : ""}${item.label}${item.description ? ` — ${item.description}` : ""}`,
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => choosePickerItem(item)),
          }),
        )
      }
      if (shown.length === 0 && picker.items.length > 0) {
        children.push(ui.text("No matches — adjust the search", { key: "nomatch", size: 12, color: "text-weak" }))
      }
      children.push(
        ui.text(
          filtered.length > shown.length
            ? `${shown.length} of ${filtered.length} — type to narrow`
            : `${filtered.length} item${filtered.length === 1 ? "" : "s"}`,
          { key: "count", size: 11, color: "text-weaker" },
        ),
      )
    }
    children.push(
      ui.row({ key: "actions", gap: 8 }, [
        ui.button({ key: "cancel", text: "Cancel", size: "small", variant: "ghost", onPress: view.Handler(() => closePicker()) }),
      ]),
    )
    return ui.col({ key: "picker", grow: 1, w: "full", align: "center", justify: "center", pad: 16 }, [
      ui.col({ key: "picker-card", w: 560, gap: 6, pad: 12, fill: "surface-2", border: "border-weak", radius: 10 }, children),
    ])
  }

  function buildBoard(view) {
    const columns = data.columns
    const issues = filteredIssues()
    const grouped = boardLib.groupIssues(issues, columns)
    const countsMap = boardLib.issueCounts(data.issues, data.counts)
    const columnChildren = columns.map((column, index) => buildColumn(view, column, grouped.lists[index] || [], countsMap))
    if (grouped.orphans.length > 0) {
      columnChildren.push(
        buildColumn(view, { id: "orphans", name: "No column", tone: "neutral", statuses: [] }, grouped.orphans, countsMap),
      )
    }
    let bodyChildren
    if (picker) {
      bodyChildren = [buildPicker(view)]
    } else if (!data.conn || data.conn.configured !== true) {
      bodyChildren = [
        ui.col({ key: "empty", grow: 1, align: "center", justify: "center", gap: 10 }, [
          ui.text("Jira is not configured", { key: "title", size: 14, weight: "semibold", color: "text-strong" }),
          ui.text("Set up the connection in Settings → Jiraffic.", { key: "hint", size: 12, color: "text-weak" }),
          ui.button({
            key: "open-settings",
            text: "Open settings",
            variant: "secondary",
            onPress: view.Handler(() => {
              if (typeof Layout.OpenSettings === "function") Layout.OpenSettings("jira")
            }),
          }),
        ]),
      ]
    } else if (data.error) {
      bodyChildren = [
        ui.col({ key: "error", grow: 1, align: "center", justify: "center", gap: 10 }, [
          ui.text("Board failed to load", { key: "title", size: 14, weight: "semibold", color: "status-warning" }),
          ui.text(data.error, { key: "detail", size: 12, color: "text-weak", wrap: true }),
          ui.row({ key: "error-actions", gap: 8 }, [
            ui.button({ key: "retry", text: "Retry", variant: "secondary", onPress: view.Handler(() => void sync()) }),
            ui.button({
              key: "error-select-board",
              text: "Select board…",
              variant: "ghost",
              onPress: view.Handler(() => void openBoardPicker()),
            }),
          ]),
        ]),
      ]
    } else if (!data.selected) {
      bodyChildren = [
        ui.col({ key: "empty-board", grow: 1, align: "center", justify: "center", gap: 10 }, [
          ui.text("No board selected", { key: "title", size: 14, weight: "semibold", color: "text-strong" }),
          ui.button({ key: "select", text: "Select board…", variant: "secondary", onPress: view.Handler(() => void openBoardPicker()) }),
        ]),
      ]
    } else {
      bodyChildren = [
        ui.box(
          {
            key: "columns-scroll",
            w: "full",
            grow: 1,
            scrollX: true,
            fill: "bg-base",
          },
          [
            ui.row(
              {
                key: "columns-row",
                gap: 8,
                align: "stretch",
                h: "full",
                px: 8,
                py: 8,
              },
              columnChildren,
            ),
          ],
        ),
      ]
    }
    const overlay = buildCardMenuOverlay(view)
    return ui.col({ key: "board-root", w: "full", h: "full", fill: "bg-base", gap: 0 }, [
      buildToolbar(view),
      ...(Array.isArray(data.quickFilters) && data.quickFilters.length > 0 ? [buildQuickFilters(view)] : []),
      ...bodyChildren,
      ...(overlay || []),
    ])
  }

  function renderBoard(view) {
    boardStore.Version()
    prefs.Version()
    syncSignal.Version()
    cardUiSignal.Version()
    pickerSignal.Version()
    return buildBoard(view)
  }

  // ---------- Task window ----------

  function buildSessionRow(view, entry) {
    const session = sessionsByID.get(entry.sessionID)
    const running = Boolean(session && session.running)
    return ui.row(
      { key: `session:${entry.sessionID}`, gap: 8, align: "center", w: "full", pad: 6, fill: "surface-2", radius: 8, border: "border-weak" },
      [
        ui.icon("circle", { key: "dot", size: 8, color: entry.missing ? "status-warning" : running ? "status-success" : "text-weaker" }),
        ui.col({ key: "text", grow: 1, minW: 0, gap: 2 }, [
          ui.text(entry.title || entry.sessionID, { key: "title", size: 12, color: "text-strong", wrap: true }),
          ui.text(
            [entry.directory, entry.missing ? "missing session" : running ? "running" : entry.archived ? "archived" : "idle"]
              .filter(Boolean)
              .join(" · "),
            { key: "meta", size: 10, color: "text-weaker" },
          ),
        ]),
        ui.iconButton({
          key: "open",
          icon: "arrow-up",
          label: "Open session",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => openSessionTab(entry.sessionID)),
        }),
        ui.iconButton({
          key: "unlink",
          icon: "outline-dots",
          label: "Unlink session",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => void unlinkSession(entry)),
        }),
      ],
    )
  }

  function buildTaskWindow(view) {
    const issue = taskData && taskData.issue
    return ui.col({ key: "task-root", w: "full", h: "full", fill: "bg-base", gap: 0 }, [
      ui.row({ key: "toolbar", gap: 8, align: "center", pad: 8, w: "full", fill: "surface-1", border: "border-weak" }, [
        ui.text(taskKey || "Jira task", { key: "brand", size: 14, weight: "semibold", color: "text-strong" }),
        ui.spacer({ key: "gap", grow: 1 }),
        ui.button({
          key: "new-session",
          text: "New session",
          size: "small",
          variant: "secondary",
          onPress: view.Handler(() => {
            if (issue) void createSessionForTask(issue)
          }),
        }),
        ui.button({
          key: "link-session",
          text: "Link session…",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            if (issue) void linkSessionToTask(issue)
          }),
        }),
        ui.iconButton({
          key: "refresh",
          icon: "arrow-up",
          label: "Reload task",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => void reloadTask()),
        }),
      ]),
      ui.col({ key: "content", w: "full", grow: 1, minH: 0, gap: 10, pad: 12, scrollY: true }, [
        taskLoading
          ? ui.text("Loading…", { key: "loading", size: 12, color: "text-weak" })
          : taskError
            ? ui.text(taskError, { key: "error", size: 12, color: "status-warning", wrap: true })
            : !issue
              ? ui.text("Select a card on the board.", { key: "hint", size: 12, color: "text-weak" })
              : [
                  ui.text(`[${issue.key}] ${issue.summary}`, { key: "title", size: 15, weight: "semibold", color: "text-strong", wrap: true }),
                  ui.row({ key: "labels", gap: 6, align: "center", wrap: true }, [
                    ui.text(issue.status.name, { key: "status", size: 11, color: "text-weak" }),
                    ui.text(issue.type, { key: "type", size: 11, color: "text-weaker" }),
                    issue.assignee ? ui.text(issue.assignee, { key: "assignee", size: 11, color: "text-weak" }) : ui.spacer({ key: "na", w: 0 }),
                    issue.priority ? ui.text(issue.priority, { key: "priority", size: 11, color: "text-weaker" }) : ui.spacer({ key: "np", w: 0 }),
                  ]),
                  Array.isArray(taskData.transitions) && taskData.transitions.length > 0
                    ? ui.row(
                        { key: "transitions", gap: 4, wrap: true },
                        taskData.transitions.map((transition) =>
                          ui.button({
                            key: `transition:${transition.id}`,
                            text: `${transition.name} →`,
                            size: "small",
                            variant: "ghost",
                            onPress: view.Handler(() => void transitionIssue(issue.key, transition)),
                          }),
                        ),
                      )
                    : ui.spacer({ key: "no-transitions", h: 0 }),
                  ...(issue.description
                    ? [
                        ui.text("Description", {
                          key: "description-title",
                          size: 13,
                          weight: "semibold",
                          color: "text-strong",
                        }),
                        typeof ui.markdown === "function"
                          ? ui.markdown({ key: "description", source: String(issue.description), size: "small" })
                          : ui.text(String(issue.description), { key: "description", size: 12, color: "text-weak", wrap: true }),
                      ]
                    : [ui.spacer({ key: "no-description", h: 0 })]),
                  ...(Array.isArray(issue.links) && issue.links.length > 0
                    ? [
                        ui.text(`Links (${issue.links.length})`, {
                          key: "links-title",
                          size: 13,
                          weight: "semibold",
                          color: "text-strong",
                        }),
                        ...issue.links.map((link) =>
                          ui.row({ key: `link:${link.key}:${link.relation}`, gap: 6, align: "center", wrap: true, w: "full" }, [
                            ui.text(`${link.relation}:`, { key: "relation", size: 11, color: "text-weaker" }),
                            ui.button({
                              key: `open-link:${link.key}`,
                              text: `${link.key}${link.summary ? ` ${link.summary}` : ""}`,
                              size: "small",
                              variant: "ghost",
                              onPress: view.Handler(() => openLinkedIssue(link)),
                            }),
                            link.status
                              ? ui.text(link.status, { key: "status", size: 10, color: "text-weak" })
                              : ui.spacer({ key: "no-status", w: 0 }),
                            data.issues.some((item) => item.key === link.key)
                              ? ui.spacer({ key: "no-browse", w: 0 })
                              : ui.iconButton({
                                  key: `browse-link:${link.key}`,
                                  icon: "arrow-up",
                                  label: `Open ${link.key} in Jira`,
                                  size: "small",
                                  variant: "ghost",
                                  onPress: view.Handler(() => openExternal(browseUrl(link.key))),
                                }),
                          ]),
                        ),
                      ]
                    : [ui.spacer({ key: "no-links", h: 0 })]),
                  ...(Array.isArray(issue.comments) && issue.comments.length > 0
                    ? [
                        ui.text(`Comments (${issue.comments.length})`, {
                          key: "comments-title",
                          size: 13,
                          weight: "semibold",
                          color: "text-strong",
                        }),
                        ...issue.comments.map((comment, index) =>
                          ui.col(
                            {
                              key: `comment:${index}`,
                              gap: 4,
                              pad: 6,
                              fill: "surface-1",
                              border: "border-weak",
                              radius: 8,
                              w: "full",
                            },
                            [
                              ui.row({ key: "head", gap: 6, align: "center" }, [
                                ui.text(comment.author, { key: "author", size: 11, weight: "semibold", color: "text-strong" }),
                                ui.text(boardLib.relativeTime(comment.created), { key: "when", size: 10, color: "text-weaker" }),
                              ]),
                              typeof ui.markdown === "function"
                                ? ui.markdown({ key: "body", source: String(comment.body), size: "small" })
                                : ui.text(String(comment.body), { key: "body", size: 11, color: "text-weak", wrap: true }),
                            ],
                          ),
                        ),
                      ]
                    : [ui.spacer({ key: "no-comments", h: 0 })]),
                  ui.text(`Sessions (${Array.isArray(taskData.sessions) ? taskData.sessions.length : 0})`, {
                    key: "sessions-title",
                    size: 13,
                    weight: "semibold",
                    color: "text-strong",
                  }),
                  ...((taskData.sessions || []).map((entry) => buildSessionRow(view, entry)) ||
                    []),
                ],
      ]),
    ])
  }

  function renderTaskWindow(view) {
    taskSignal.Version()
    syncSignal.Version()
    return buildTaskWindow(view)
  }

  // ---------- Settings page ----------

  function renderSettings(view) {
    syncSignal.Version()
    settingsSignal.Version()
    syncSettingsEditors()
    const conn = data.conn && data.conn.configured === true ? data.conn : null
    // Editor versions belong in the memo key: otherwise a cached tree never repaints the
    // field's caret/text while typing (see Editor.Version docs: "put it in a memo's version").
    const settingsVersion = [
      syncSignal.Version(),
      settingsSignal.Version(),
      conn ? conn.lastCheckedAt || 0 : 0,
      editors.url.Version(),
      editors.username.Version(),
      editors.secret.Version(),
      editors.cert.Version(),
      editors.key.Version(),
      editors.jql.Version(),
    ].join(":")
    return view.Memo("jira-settings", settingsVersion, () =>
      ui.col({ key: "jira-settings", gap: 16, pad: 4 }, [
        ui.col({ key: "conn-section", gap: 10 }, [
          ui.text("Jira connection", { key: "title", size: 13, weight: "semibold", color: "text-strong" }),
          ui.text(
            conn
              ? `${jiraLib.boardLabel(conn)} — ${conn.authMode}${conn.username ? ` as ${conn.username}` : ""} (source: ${conn.source})`
              : "Not configured. Enter a Jira Server/DC base URL and credentials; they never leave this machine.",
            { key: "status", size: 12, color: conn ? (conn.lastError ? "status-warning" : "text-weak") : "text-weak", wrap: true },
          ),
          renderTextField(
            {
              key: "url",
              label: "Jira base URL",
              value: editors.url.Text(),
              placeholder: "https://jira.example.com",
            },
            editors.url,
          ),
          ui.select({
            key: "auth-mode",
            label: "Authentication",
            value: authModeDraft,
            options: [
              { value: "basic", label: "Basic (username + password)" },
              { value: "pat", label: "Personal Access Token" },
            ],
            onChange: view.Handler((event) => {
              const picked = typeof event === "string" ? event : event && typeof event.value === "string" ? event.value : ""
              authModeDraft = picked === "pat" ? "pat" : "basic"
              settingsSignal.Fire()
            }),
          }),
          authModeDraft === "basic"
            ? renderTextField(
                {
                  key: "username",
                  label: "Username",
                  value: editors.username.Text(),
                },
                editors.username,
              )
            : ui.spacer({ key: "no-username", h: 0 }),
          renderTextField(
            {
              key: "secret",
              label: authModeDraft === "basic" ? "Password" : "Personal access token",
              value: editors.secret.Text(),
              placeholder: "Leave empty to keep the saved secret",
            },
            editors.secret,
          ),
          renderTextField(
            {
              key: "cert",
              label: "Client certificate PEM (path or content, optional for mTLS portals)",
              value: editors.cert.Text(),
              placeholder: "/path/to/client-cert.pem",
            },
            editors.cert,
          ),
          renderTextField(
            {
              key: "key",
              label: "Client key PEM (path or content)",
              value: editors.key.Text(),
              placeholder: "/path/to/client-key.pem",
            },
            editors.key,
          ),
          ui.switch({
            key: "ssl",
            checked: sslVerifyDraft,
            onChange: view.Handler((event) => {
              sslVerifyDraft = Boolean(event.checked)
              settingsSignal.Fire()
            }),
          }),
          ui.text("Verify TLS certificates (disable only for self-signed instances)", {
            key: "ssl-hint",
            size: 11,
            color: "text-weaker",
          }),
          ui.row({ key: "buttons", gap: 8 }, [
            ui.button({ key: "save", text: "Save and connect", variant: "primary", onPress: view.Handler(() => void saveConnection()) }),
            ui.button({ key: "clear", text: "Forget connection", variant: "ghost", onPress: view.Handler(() => void clearConnection()) }),
          ]),
        ]),
        ui.col({ key: "board-section", gap: 10 }, [
          ui.text("Board", { key: "title", size: 13, weight: "semibold", color: "text-strong" }),
          ui.text(data.board ? `Selected: ${jiraLib.boardLabel(data.board)}` : "No board selected.", {
            key: "selected",
            size: 12,
            color: "text-weak",
          }),
          ui.row({ key: "board-buttons", gap: 8 }, [
            ui.button({ key: "pick", text: "Select board…", variant: "secondary", onPress: view.Handler(() => void openBoardPicker()) }),
            Array.isArray(data.sprints) && data.sprints.length > 0
              ? ui.button({ key: "sprint", text: "Sprint filter…", variant: "ghost", onPress: view.Handler(() => openSprintPicker()) })
              : ui.spacer({ key: "no-sprint", w: 0 }),
          ]),
          renderTextField(
            {
              key: "jql",
              label: "Extra JQL filter (optional)",
              value: editors.jql.Text(),
              placeholder: "assignee = currentUser()",
            },
            editors.jql,
          ),
          ui.button({ key: "apply-jql", text: "Apply filter", variant: "ghost", onPress: view.Handler(() => void applyJql()) }),
        ]),
      ]),
    )
  }

  // ---------- Registration ----------

  if (Windows) {
    ctx.AddWindow({
      id: "board",
      title: "Jiraffic Board",
      width: 1280,
      height: 840,
      minWidth: 900,
      minHeight: 560,
      render: (view) => renderBoard(view),
    })
    ctx.AddWindow({
      id: "task",
      title: "Jiraffic Task",
      width: 1040,
      height: 760,
      minWidth: 860,
      minHeight: 540,
      render: (view) => renderTaskWindow(view),
    })
  }

  if (typeof ctx.AddTitlebarItem === "function") {
    ctx.AddTitlebarItem({
      id: "open",
      alwaysInTitlebar: true,
      show: () => ({ label: "Jiraffic", title: "Open Jiraffic board", icon: "layout" }),
      run: () => openBoard(),
    })
  }

  ctx.AddCommand({
    id: "open",
    title: "Open Jiraffic board",
    description: "Kanban board backed by a real Jira board",
    slash: { name: "jira" },
    run: () => openBoard(),
  })

  ctx.AddCommand({
    id: "settings",
    title: "Open Jiraffic settings",
    run: () => {
      if (typeof Layout.OpenSettings === "function") Layout.OpenSettings("jira")
    },
  })

  ctx.AddSettingsPage({
    id: "jira",
    title: "Jiraffic",
    description: "Jira connection and board selection",
    icon: "layout",
    render: (view) => renderSettings(view),
  })
})
