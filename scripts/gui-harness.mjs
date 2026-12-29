// Executes gui/init.js against stubbed host APIs and renders every view/overlay with fake data.
// Catches ReferenceErrors and runtime bugs in the desktop GUI half without launching Rune.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const guiDir = join(dirname(dirname(fileURLToPath(import.meta.url))), "gui")
const realRequire = createRequire(guiDir + "/init.js")

const captured = { windows: {}, commands: [], settings: {}, titlebar: [] }
const errors = []

function record(label, fn) {
  try {
    const result = fn()
    if (result && typeof result.then === "function") {
      return result.catch((error) => {
        errors.push(`${label}: ${error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error}`)
      })
    }
  } catch (error) {
    errors.push(`${label}: ${error && error.stack ? error.stack.split("\n").slice(0, 4).join(" | ") : error}`)
  }
}

const uiStub = new Proxy(
  {},
  {
    get: (_target, prop) => (...args) => ({ ui: String(prop), args }),
  },
)

const sandbox = {
  module: { exports: undefined },
  exports: {},
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Date,
  Math,
  JSON,
  Promise,
  URL,
  Map,
  Set,
  require: (spec) => {
    if (spec === "@opencode/plugin") return { defineWindow: (cb) => cb, defineApp: (cb) => cb }
    if (spec === "@opencode/ui") return uiStub
    return realRequire(spec)
  },
}
const code = readFileSync(guiDir + "/init.js", "utf8")
vm.runInNewContext(code, sandbox, { filename: "init.js" })
const setup = sandbox.module.exports
if (typeof setup !== "function") {
  console.error("setup is not a function:", typeof setup)
  process.exit(1)
}

const ISSUES = [
  { key: "X-1", summary: "Проверка карточки", status: { id: "1", name: "Open", categoryKey: "new" }, assignee: "Алиса", type: "Task", priority: "High", labels: [], updated: "2026-12-28T10:00:00.000+0000", subtaskCount: 0 },
  { key: "X-2", summary: "Вторая", status: { id: "3", name: "In Progress", categoryKey: "indeterminate" }, assignee: null, type: "Bug", priority: null, labels: [], updated: "2026-12-27T10:00:00.000+0000", subtaskCount: 1 },
]

function rpcResponse(method) {
  if (method === "conn.get") return { configured: true, url: "https://jira.example.com", authMode: "pat", hasClientCert: true, source: "storage", site: "jira.example.com", sslVerify: true }
  if (method === "board.get") {
    return {
      board: { id: 1, name: "Demo Board", type: "kanban" },
      columns: [
        { name: "To Do", statuses: [{ id: "1", name: "Open", categoryKey: "new", categoryName: "To Do" }] },
        { name: "Dev", statuses: [{ id: "3", name: "In Progress", categoryKey: "indeterminate", categoryName: "In Progress" }] },
      ],
      sprints: [],
      selected: { boardID: 1, sprintID: null, jql: null },
    }
  }
  if (method === "board.issues") {
    return { issues: ISSUES, counts: { "X-1": 2, "X-2": 0 }, sessionsByIssue: { "X-1": [{ sessionID: "ses_a" }], "X-2": [] }, selected: { boardID: 1, sprintID: null, jql: null }, total: 7245, truncated: true }
  }
  if (method === "boards.list") return { boards: [{ id: 1, name: "Demo Board", projectKey: "DEMO", type: "kanban" }, { id: 2, name: "Аврора", projectKey: "AUR", type: "scrum" }] }
  if (method === "issue.get") {
    return {
      issue: {
        ...ISSUES[0],
        comments: [{ author: "Bob", created: "2026-12-28T09:00:00.000+0000", body: "**Looks good**, ship it" }],
        links: [
          { relation: "blocks", key: "X-2", summary: "Вторая", status: "In Progress", categoryKey: "indeterminate" },
          { relation: "relates to", key: "EXT-9", summary: "Внешняя задача", status: "Open" },
        ],
      },
      transitions: [{ id: "11", name: "Start", to: { id: "3", name: "In Progress", categoryKey: "indeterminate" }, hasScreen: false }],
      sessions: [{ sessionID: "ses_a", title: "[X-1] Проверка карточки", directory: "/tmp/demo", archived: false, createdAt: 1 }],
    }
  }
  if (method === "issue.transitions") return { transitions: [{ id: "11", name: "Start", to: { id: "3", name: "In Progress", categoryKey: "indeterminate" }, hasScreen: false }] }
  return { ok: true }
}

const signal = () => ({ Fire: () => {}, Version: () => 0, Connect: () => {} })
const createdEditors = []
const rpcCalls = []
const editor = () => {
  let text = ""
  const changed = []
  const submitted = []
  const ed = {
    Text: () => text,
    SetText: (value) => {
      text = String(value ?? "")
      for (const fn of changed) fn(text)
    },
    Version: () => text.length,
    Changed: { Connect: (fn) => changed.push(fn) },
    Submitted: { Connect: (fn) => submitted.push(fn) },
    Focus: () => {},
    Blur: () => {},
    _type: (value) => {
      text = String(value)
      for (const fn of changed) fn(text)
    },
  }
  createdEditors.push(ed)
  return ed
}
const ctx = {
  GetService: (name) => {
    if (name === "Store") return { Value: (_key, initial) => ({ Get: () => initial, Set: () => {}, Version: () => 0, Changed: { Connect: () => {} } }) }
    if (name === "Server") {
      return {
        RpcAsync: async (_rpcID, method, input) => {
          rpcCalls.push({ method, input })
          return { json: { output: rpcResponse(method) } }
        },
        OnEvent: () => ({ Connect: () => {} }),
      }
    }
    if (name === "Sessions") return { List: () => [{ id: "ses_a", title: "Session A", running: true, directory: "/tmp/demo", serverId: "local" }], Changed: { Connect: () => {} } }
    if (name === "Dialog") return { SelectAsync: async () => null, ConfirmAsync: async () => true, PromptAsync: async () => "" }
    if (name === "Toast") return { Success: () => {}, Error: () => {}, Info: () => {} }
    if (name === "Tabs") return { Open: () => "tab1" }
    if (name === "Layout") return { OpenSettings: () => {} }
    if (name === "Windows") return { Open: () => {}, Close: () => {} }
    return {}
  },
  CreateSignal: signal,
  CreateEditor: editor,
  AddWindow: (spec) => captured.windows[spec.id] = spec,
  AddCommand: (spec) => captured.commands.push(spec),
  AddSettingsPage: (spec) => captured.settings[spec.id] = spec,
  AddTitlebarItem: (spec) => captured.titlebar.push(spec),
  AddMenubarItem: () => {},
  AddPanel: () => {},
  AddSlot: () => {},
}

await setup(ctx)
await new Promise((resolve) => setTimeout(resolve, 100))

const memoLog = []
const memoCache = new Map()
const fakeView = {
  Handler: (fn) => fn,
  Memo: (key, version, factory) => {
    memoLog.push({ key, version })
    const cacheKey = `${key}::${version}`
    if (!memoCache.has(cacheKey)) memoCache.set(cacheKey, factory())
    return memoCache.get(cacheKey)
  },
  Version: () => 0,
}

function lastMemoVersion(key) {
  for (let i = memoLog.length - 1; i >= 0; i -= 1) {
    if (memoLog[i].key === key) return memoLog[i].version
  }
  return ""
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return
  visit(node)
  if (Array.isArray(node)) for (const item of node) walk(item, visit)
  else for (const value of Object.values(node)) walk(value, visit)
}

function findPress(node, key) {
  let found
  walk(node, (current) => {
    if (!found && current && current.ui === "button" && current.args && current.args[0] && current.args[0].key === key) {
      found = current.args[0].onPress
    }
  })
  return found
}

record("renderBoard (initial)", () => {
  const tree = captured.windows.board.render(fakeView)
  const pressBoard = findPress(tree, "board-button")
  record("openBoardPicker via button", () => pressBoard && pressBoard())
  record("renderBoard (picker open)", () => captured.windows.board.render(fakeView))
  record("renderBoard (settings open?)", () => captured.settings.jira.render(fakeView))
  // Re-render after the async boards.list resolves.
  return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
    const pickerTree = captured.windows.board.render(fakeView)
    const pressCancel = findPress(pickerTree, "cancel")
    record("close picker", () => pressCancel && pressCancel())
    record("renderBoard (after cancel)", () => captured.windows.board.render(fakeView))
    record("settings render again", () => captured.settings.jira.render(fakeView))
    record("assignee picker", () => {
      const tree2 = captured.windows.board.render(fakeView)
      const pressAssignee = findPress(tree2, "assignee-button")
      if (pressAssignee) pressAssignee()
      const pickerTree = captured.windows.board.render(fakeView)
      const pressItem = findPress(pickerTree, "pick:Алиса")
      if (pressItem) pressItem()
      const after = captured.windows.board.render(fakeView)
      const label = captured.windows.board.render(fakeView)
      let text = ""
      walk(label, (node) => {
        if (node && node.ui === "button" && node.args && node.args[0] && node.args[0].key === "assignee-button") text = node.args[0].text
      })
      if (!text.includes("Алиса")) throw new Error(`assignee filter did not stick: ${text}`)
      void after
    })
    record("task window", () => {
      const tree3 = captured.windows.board.render(fakeView)
      let cardPress
      walk(tree3, (current) => {
        if (!cardPress && current && current.ui === "col" && current.args && current.args[0] && String(current.args[0].label || "").startsWith("Open X-1")) {
          cardPress = current.args[0].onPress
        }
      })
      if (cardPress) cardPress()
      return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
        captured.windows.task.render(fakeView)
      })
    })
  })
})

record("task window actions", () => {
  return new Promise((resolve) => setTimeout(resolve, 80)).then(async () => {
    const press = (tree, key) => {
      let fn
      walk(tree, (node) => {
        if (!fn && node && (node.ui === "button" || node.ui === "iconButton") && node.args && node.args[0] && node.args[0].key === key) {
          fn = node.args[0].onPress
        }
      })
      if (fn) return fn()
    }
    let tree = captured.windows.task.render(fakeView)
    press(tree, "new-session")
    press(tree, "link-session")
    press(tree, "open-link:X-2")
    press(tree, "browse-link:EXT-9")
    await new Promise((r) => setTimeout(r, 40))
    tree = captured.windows.task.render(fakeView)
    press(tree, "transition:11")
    press(tree, "unlink")
    await new Promise((r) => setTimeout(r, 40))
    captured.windows.task.render(fakeView)
  })
})

record("board drag drop", () => {
  const tree = captured.windows.board.render(fakeView)
  let down
  let drop
  walk(tree, (node) => {
    if (node && node.ui === "row" && node.args && node.args[0] && node.args[0].key === "card:X-1" && !down) down = node.args[0].onMouseDown
    if (node && node.ui === "col" && node.args && node.args[0] && node.args[0].key === "column:dev" && !drop) drop = node.args[0].onMouseDrop
  })
  if (down) down()
  if (drop) drop()
  return new Promise((r) => setTimeout(r, 80)).then(() => captured.windows.board.render(fakeView))
})

record("settings edit + save flow", () => {
  captured.settings.jira.render(fakeView)
  const versionBefore = lastMemoVersion("jira-settings")
  const urlEditor = createdEditors[0]
  if (!urlEditor || !urlEditor.Text().includes("jira.example.com")) {
    throw new Error("settings url not prefilled from conn: " + (urlEditor && urlEditor.Text()))
  }
  urlEditor._type("https://typed.example.com/jira")
  const treeAfterType = captured.settings.jira.render(fakeView)
  const versionAfter = lastMemoVersion("jira-settings")
  if (versionBefore === versionAfter) {
    throw new Error("memo version does not include editor state — caret would not repaint")
  }
  if (treeAfterType === undefined) throw new Error("settings render returned nothing")
  captured.settings.jira.render(fakeView)
  if (urlEditor.Text() !== "https://typed.example.com/jira") {
    throw new Error("url edit overwritten by re-render: " + urlEditor.Text())
  }
  const tree = captured.settings.jira.render(fakeView)
  let savePress
  let jqlPress
  walk(tree, (node) => {
    if (!node || node.ui !== "button" || !node.args || !node.args[0]) return
    if (node.args[0].key === "save") savePress = node.args[0].onPress
    if (node.args[0].key === "apply-jql") jqlPress = node.args[0].onPress
  })
  if (!savePress) throw new Error("save button missing")
  savePress()
  if (jqlPress) jqlPress()
  return new Promise((resolve) => setTimeout(resolve, 60)).then(() => {
    const call = rpcCalls.filter((entry) => entry.method === "conn.set").pop()
    if (!call) throw new Error("conn.set was not called")
    if (call.input.url !== "https://typed.example.com/jira") throw new Error("saved url mismatch: " + call.input.url)
    if ("token" in call.input) throw new Error("empty token must be omitted, got keys: " + Object.keys(call.input).join(","))
    if ("password" in call.input) throw new Error("empty password must be omitted")
    if (call.input.authMode !== "pat") throw new Error("auth mode lost: " + call.input.authMode)
  })
})

// Wait for everything above (async chains).
await new Promise((resolve) => setTimeout(resolve, 400))

record("titlebar show()", () => {
  for (const item of captured.titlebar) {
    const view = item.show()
    if (!view || !view.label) throw new Error("titlebar show() returned empty view")
  }
})
record("commands run()", () => {
  for (const command of captured.commands) if (typeof command.run === "function" && command.id === "open") command.run()
})

if (errors.length > 0) {
  console.error(`HARNESS FAILURES (${errors.length}):`)
  for (const error of errors) console.error(" -", error)
  process.exit(1)
}
console.log(
  `HARNESS OK — windows=[${Object.keys(captured.windows).join(",")}] commands=${captured.commands.length} settings=[${Object.keys(captured.settings).join(",")}] titlebar=${captured.titlebar.length}`,
)
