import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { appSources, moduleText } from "../unit/app-source.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workStyles = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

interface FakeNode {
  tagName: string
  className: string
  textContent: string
  children: FakeNode[]
  parent: FakeNode | null
  dataset: Record<string, string>
  attributes: Record<string, string>
  hidden: boolean
  value: string
  placeholder: string
  type: string
  min: string
  max: string
  listeners: Map<string, Array<(event: unknown) => void>>
  innerHTML: string
  classList: {
    add: (name: string) => void
    remove: (name: string) => void
    toggle: (name: string, force?: boolean) => boolean
    contains: (name: string) => boolean
  }
  append: (...nodes: FakeNode[]) => void
  appendChild: (node: FakeNode) => FakeNode
  replaceChildren: (...nodes: FakeNode[]) => void
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  addEventListener: (type: string, handler: (event: unknown) => void) => void
  dispatch: (type: string, event?: Record<string, unknown>) => void
}

function makeNode(tagName: string): FakeNode {
  const node: FakeNode = {
    tagName: tagName.toUpperCase(),
    className: "",
    textContent: "",
    children: [],
    parent: null,
    dataset: {},
    attributes: {},
    hidden: false,
    value: "",
    placeholder: "",
    type: "",
    min: "",
    max: "",
    listeners: new Map(),
    innerHTML: "",
    classList: {
      add: (name) => {
        node.className = [...new Set([...node.className.split(" ").filter(Boolean), name])].join(" ")
      },
      remove: (name) => {
        node.className = node.className.split(" ").filter((token) => token !== name).join(" ")
      },
      toggle: (name, force) => {
        const has = node.className.split(" ").includes(name)
        const want = force === undefined ? !has : force
        if (want) node.classList.add(name)
        else node.classList.remove(name)
        return want
      },
      contains: (name) => node.className.split(" ").includes(name),
    },
    append: (...nodes) => {
      for (const child of nodes) node.appendChild(child)
    },
    appendChild: (child) => {
      child.parent = node
      node.children.push(child)
      return child
    },
    replaceChildren: (...nodes) => {
      node.children = []
      for (const child of nodes) node.appendChild(child)
    },
    setAttribute: (name, value) => {
      node.attributes[name] = String(value)
    },
    getAttribute: (name) => (node.attributes[name] === undefined ? null : node.attributes[name]),
    addEventListener: (type, handler) => {
      const list = node.listeners.get(type) ?? []
      list.push(handler)
      node.listeners.set(type, list)
    },
    dispatch: (type, event) => {
      for (const handler of [...(node.listeners.get(type) ?? [])]) handler({ type, target: node, ...(event ?? {}) })
    },
  }
  return node
}

const fakeDocument = {
  createElement: (tagName: string) => makeNode(tagName),
}

function iconStub(name: string, className?: string): string {
  return `<span class="icon${className === undefined ? "" : ` ${className}`}" aria-hidden="true"><svg data-icon="${name}"></svg></span>`
}

function walk(root: FakeNode, match: (node: FakeNode) => boolean, found: FakeNode[] = []): FakeNode[] {
  if (match(root)) found.push(root)
  for (const child of root.children) walk(child, match, found)
  return found
}

function hasClass(node: FakeNode, name: string): boolean {
  return node.className.split(" ").includes(name)
}

function textOf(node: FakeNode): string {
  return `${node.textContent}${node.children.map(textOf).join("")}`
}

type SettingView = {
  key: string
  group: string
  block: string
  tier: string
  kind: string
  value: unknown
  fallback: unknown
  label: string
  notes: string
  overridden: boolean
  restartRequired?: boolean
  valueUnknown?: boolean
  min?: number
  max?: number
  unit?: string
  options?: string[]
}

type SettingsApi = {
  openSettingsPage: () => void
  renderSettings: () => void
  saveSetting: (key: string) => Promise<void>
  resetSetting: (key: string) => Promise<void>
  settingsPageOpen?: () => void
}

const slice = (marker: string, until: string) => sliceFrom(appJs, marker, until)
const settingsSlice = (marker: string, until: string) => sliceFrom(moduleText("settings.js"), marker, until)
const constantsSource = [
  slice('const SETTINGS_API = "/api/v1/settings"', "const UPLOAD_API"),
  settingsSlice("const SETTING_BLOCKS = [", "function readSetting(raw)"),
].join("\n")
const settingsSource = [
  settingsSlice("function readSetting(raw)", "\nexport {"),
  slice("function openSettingsPage(", "const BOOT_REVEAL_FALLBACK_MS"),
].join("\n")
const helperSource = [
  slice("function el(tag, className, text)", "function setBusy(button, busy)"),
  slice("function setBusy(button, busy)", "function oneLine"),
  slice("function retryButton(onRetry)", "function fill(node, rows)"),
  slice("function messageOf(error)", "async function request"),
  slice("async function request(fullPath, options)", "function api(path, options)"),
].join("\n")

type Reply = { status: number; body: unknown }

type Call = { url: string; method: string; body: string }

type Panel = {
  els: Record<string, FakeNode>
  state: Record<string, unknown>
  calls: Call[]
  queue: Reply[]
  opened: string[]
  storage: FakeStorage
  api: SettingsApi
}

type FakeStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

function fakeStorage(): FakeStorage {
  const data = new Map<string, string>()
  return {
    getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
    setItem: (key, value) => {
      data.set(key, String(value))
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

function panel(storage: FakeStorage = fakeStorage()): Panel {
  const els: Record<string, FakeNode> = {
    settingsTools: makeNode("div"),
    settingsError: makeNode("p"),
    settingsClamped: makeNode("p"),
    settingsBody: makeNode("div"),
  }
  const state: Record<string, unknown> = {
    drawerOpen: false,
    proposalDetailOpen: false,
    settings: [],
    settingsLoaded: false,
    settingsAdvanced: false,
    settingsDrafts: {},
    settingsNotesOpen: {},
    settingsError: "",
    settingsClamped: [],
    settingsBusy: false,
  }
  const calls: Call[] = []
  const queue: Reply[] = []
  const opened: string[] = []
  const fetchStub = async (url: string, init: { method?: string; body?: string }) => {
    calls.push({
      url: String(url),
      method: String(init.method ?? "GET"),
      body: init.body === undefined ? "" : String(init.body),
    })
    const reply = queue.shift()
    if (reply === undefined) throw new Error(`unexpected fetch: ${url}`)
    const text = JSON.stringify(reply.body)
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => text }
  }
  const body = [
    constantsSource,
    helperSource,
    settingsSource,
    "return { openSettingsPage, renderSettings, saveSetting, resetSetting, settingsPageOpen }",
  ].join("\n")
  const factory = new Function("els", "state", "document", "fetch", "window", "iconMarkup", "openWork", body) as (
    els: Record<string, FakeNode>,
    state: Record<string, unknown>,
    document: unknown,
    fetch: unknown,
    window: unknown,
    iconMarkup: (name: string, className?: string) => string,
    openWork: (name: string) => boolean,
  ) => SettingsApi
  let inner: SettingsApi | null = null
  const api = factory(els, state, fakeDocument, fetchStub, { localStorage: storage }, iconStub, (name: string) => {
    opened.push(name)
    if (name === "settings") inner?.settingsPageOpen?.()
    return true
  })
  inner = api
  return { els, state, calls, queue, storage, opened, api }
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function rows(body: FakeNode): FakeNode[] {
  return walk(body, (node) => hasClass(node, "setting-row"))
}

function shownNode(node: FakeNode): boolean {
  let current: FakeNode | null = node
  while (current !== null) {
    if (current.hidden) return false
    current = current.parent
  }
  return true
}

function shownRows(body: FakeNode): FakeNode[] {
  return rows(body).filter(shownNode)
}

function blocksOf(body: FakeNode): FakeNode[] {
  return walk(body, (node) => hasClass(node, "settings-group") && shownNode(node))
}

function advancedToggleOf(view: Panel): FakeNode {
  const found = walk(view.els.settingsTools, (node) => hasClass(node, "settings-advanced"))
  assert.equal(found.length, 1, "the page needs exactly one advanced switch")
  return found[0]
}

function blockCounts(body: FakeNode): Array<[string, string]> {
  return blocksOf(body).map((section) => {
    const count = walk(section, (node) => hasClass(node, "settings-group-count"))
    assert.equal(count.length, 1, `block ${section.dataset.block} needs one count`)
    return [String(section.dataset.block), count[0].textContent]
  })
}

function rowFor(body: FakeNode, key: string): FakeNode {
  const found = rows(body).find((node) => node.dataset.key === key)
  assert.ok(found !== undefined, `no row rendered for ${key}`)
  return found
}

function controlOf(row: FakeNode): FakeNode {
  const found = walk(row, (node) => node.tagName === "INPUT" || node.tagName === "SELECT")
  assert.ok(found.length > 0, "row has no control")
  return found[0]
}

function saveButtonOf(row: FakeNode): FakeNode {
  const found = walk(row, (node) => hasClass(node, "btn-setting-save"))
  assert.ok(found.length === 1, "row has no save button")
  return found[0]
}

function resetButtonOf(row: FakeNode): FakeNode {
  const found = walk(row, (node) => hasClass(node, "btn-setting-reset"))
  assert.ok(found.length === 1, "row has no reset button")
  return found[0]
}

let fixture: { running: RunningServer; root: string; workspace: string }
let payload: { settings: SettingView[] }

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers:
          encoded === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(encoded) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, json })
        })
      },
    )
    req.on("error", reject)
    if (encoded !== undefined) req.write(encoded)
    req.end()
  })
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-ui-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-settings-ui-work-"))
  const running = await startServer({
    root,
    agent: "settings-ui",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
  fixture = { running, root, workspace }
  const reply = await request(running.port, "GET", "/api/settings")
  assert.equal(reply.status, 200)
  payload = reply.json as { settings: SettingView[] }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

test("the page renders every setting the API describes, in fixed functional blocks", async () => {
  assert.equal(payload.settings.length, 53, `API returned ${payload.settings.length} settings`)
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const rendered = rows(view.els.settingsBody)
  assert.equal(rendered.length, 53, `the page rendered ${rendered.length} rows`)
  assert.deepEqual(
    rendered.map((row) => row.dataset.key).sort(),
    payload.settings.map((setting) => setting.key).slice().sort(),
    "every setting must render exactly once",
  )

  const sections = walk(view.els.settingsBody, (node) => hasClass(node, "settings-group"))
  assert.deepEqual(
    sections.map((section) => section.dataset.block),
    ["model", "memory", "jobs", "automation", "observe", "appearance"],
    "the blocks must render in a fixed order",
  )

  const byBlock = new Map<string, string[]>()
  for (const row of rendered) {
    const block = String(row.dataset.block)
    const list = byBlock.get(block) ?? []
    list.push(row.dataset.key)
    byBlock.set(block, list)
  }
  for (const section of sections) {
    const block = String(section.dataset.block)
    const expected = payload.settings.filter((setting) => setting.block === block).map((setting) => setting.key)
    assert.ok(expected.length > 0, `block ${block} owns no setting`)
    assert.deepEqual(byBlock.get(block), expected, `block ${block} must own its rows in API order`)
    assert.equal(rows(section).length, expected.length, `block ${block} rendered the wrong row count`)
  }
  assert.equal(byBlock.size, sections.length, "no row may escape its block")
  const observeSection = sections.find((section) => section.dataset.block === "observe")
  assert.ok(observeSection !== undefined, "the observe block must render")
  assert.equal(textOf(walk(observeSection, (node) => hasClass(node, "settings-group-name"))[0]), "观测与告警")

  for (const setting of payload.settings) {
    const row = rowFor(view.els.settingsBody, setting.key)
    assert.ok(textOf(row).includes(setting.label), `row ${setting.key} is missing its API label`)
    assert.ok(textOf(row).includes(setting.notes.slice(0, 20)), `row ${setting.key} is missing its API notes`)
    assert.ok(
      textOf(row).includes(`默认 ${setting.fallback}`),
      `row ${setting.key} is missing its fallback`,
    )
    assert.equal(controlOf(row).value, String(setting.value), `row ${setting.key} shows the wrong value`)
  }

  assert.deepEqual(view.opened, ["settings"], "the row opens the settings page of the work column, and nothing else")
})

test("advanced settings stay hidden until the switch is on", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()

  const basic = payload.settings.filter((setting) => setting.tier === "basic").map((setting) => setting.key)
  const advanced = payload.settings.filter((setting) => setting.tier === "advanced").map((setting) => setting.key)
  assert.ok(basic.length > 0, "the basic tier must not be empty")
  assert.ok(advanced.length > 0, "the advanced tier must not be empty")

  const toggle = advancedToggleOf(view)
  assert.equal(toggle.getAttribute("aria-pressed"), "false")
  assert.match(textOf(toggle), /显示高级配置/)
  assert.equal(toggle.getAttribute("aria-controls"), "settings-body")
  assert.equal(html.includes('id="settings-tools"'), true, "the page needs a slot for the switch outside the scrolling list")

  assert.deepEqual(
    shownRows(view.els.settingsBody).map((row) => row.dataset.key).sort(),
    basic.slice().sort(),
    "only the basic tier is visible by default",
  )
  for (const key of advanced) assert.equal(rowFor(view.els.settingsBody, key).hidden, true, `${key} must start hidden`)
  assert.deepEqual(
    blocksOf(view.els.settingsBody).map((section) => section.dataset.block),
    ["model", "memory", "jobs", "observe", "appearance"],
    "a block with only advanced rows stays collapsed; observe and appearance are open because their rows are basic",
  )
  assert.deepEqual(
    blockCounts(view.els.settingsBody),
    ["model", "memory", "jobs", "observe", "appearance"].map((block) => [block, String(payload.settings.filter((setting) => setting.block === block && setting.tier === "basic").length)]),
    "a block must count only the rows it shows",
  )
  assert.equal(
    textOf(toggle),
    `${basic.length} 项 · 显示高级配置`,
    "the folded page reports the count it shows instead of the unseen remainder",
  )
  assert.equal(
    textOf(toggle).includes("/"),
    false,
    "the folded page must not print a total denominator",
  )

  toggle.dispatch("click")
  assert.equal(toggle.getAttribute("aria-pressed"), "true")
  assert.match(textOf(toggle), /隐藏高级配置/)
  assert.equal(shownRows(view.els.settingsBody).length, 53, "the switch must reveal every advanced row")
  assert.deepEqual(
    blocksOf(view.els.settingsBody).map((section) => section.dataset.block),
    ["model", "memory", "jobs", "automation", "observe", "appearance"],
  )
  assert.deepEqual(
    blockCounts(view.els.settingsBody),
    ["model", "memory", "jobs", "automation", "observe", "appearance"].map((block) => [block, String(payload.settings.filter((setting) => setting.block === block).length)]),
    "an open block must count every row it owns",
  )
  assert.equal(
    textOf(toggle),
    `${payload.settings.length} 项 · 隐藏高级配置`,
    "the open page keeps the whole count",
  )
})

test("the advanced switch survives a reload", async () => {
  const storage = fakeStorage()
  const first = panel(storage)
  first.queue.push({ status: 200, body: payload })
  first.api.openSettingsPage()
  await settle()
  advancedToggleOf(first).dispatch("click")
  assert.equal(storage.getItem("ctrl-settings-advanced"), "1", "the switch must be stored")

  const second = panel(storage)
  second.queue.push({ status: 200, body: payload })
  second.api.openSettingsPage()
  await settle()
  assert.equal(advancedToggleOf(second).getAttribute("aria-pressed"), "true", "a reload must keep the switch on")
  assert.equal(shownRows(second.els.settingsBody).length, 53)
})

test("a stored value the whitelist no longer offers stays visible and is called out", async () => {
  const stale = "workbuddy/retired-model"
  const view = panel()
  view.queue.push({
    status: 200,
    body: {
      settings: payload.settings.map((setting) =>
        setting.key === "turnModel" ? { ...setting, value: stale, overridden: true, valueUnknown: true } : setting,
      ),
    },
  })
  view.api.openSettingsPage()
  await settle()

  const row = rowFor(view.els.settingsBody, "turnModel")
  const select = controlOf(row)
  assert.equal(select.value, stale, "the dropdown must select the stored value, not the first option")
  const staleOption = select.children.find((node) => node.value === stale)
  assert.ok(staleOption !== undefined, "the dropdown must keep the stored value as a selectable option")
  assert.ok(textOf(staleOption).includes("当前值已不可用"), "the stale option must say it is unavailable")
  assert.ok(textOf(row).includes("当前值已不可用"), "the row must flag the stale value")
  assert.deepEqual(
    select.children.map((node) => node.value),
    [...(payload.settings.find((setting) => setting.key === "turnModel")?.options ?? []), stale],
    "the whitelist options must stay and the stale value is added last",
  )

  const current = payload.settings.find((setting) => setting.key === "turnModel")
  assert.ok(current !== undefined)
  assert.equal((current.options ?? []).includes(stale), false, "the whitelist itself must not grow")
})

test("editing an int and saving posts the exact values body", async () => {
  const target = "focusMaxConcurrent"
  const perRow = payload.settings.find((setting) => setting.key === target)
  assert.ok(perRow !== undefined, "the API must describe focusMaxConcurrent")

  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const row = rowFor(view.els.settingsBody, target)
  const input = controlOf(row)
  assert.equal(input.type, "number")
  assert.equal(saveButtonOf(row).hidden, true, "an untouched row must not show a save button")

  input.value = "7"
  input.dispatch("input")
  assert.equal(saveButtonOf(row).hidden, false, "a dirty row must show a save button")

  const saved = payload.settings.map((setting) => (setting.key === target ? { ...setting, value: 7 } : setting))
  view.queue.push({ status: 200, body: { settings: saved, clamped: [] } })
  saveButtonOf(row).dispatch("click")
  await settle()

  const post = view.calls.filter((call) => call.method === "POST")
  assert.equal(post.length, 1, "one click must send one POST")
  assert.equal(post[0].url, "/api/v1/settings")
  assert.equal(post[0].body, JSON.stringify({ values: { [target]: 7 } }))
  assert.equal(controlOf(rowFor(view.els.settingsBody, target)).value, "7", "the response must update the panel")
  assert.equal(saveButtonOf(rowFor(view.els.settingsBody, target)).hidden, true, "a clean row hides save again")
})

test("every int row takes its floor and ceiling from the API instead of a local copy", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")
  for (const setting of payload.settings.filter((row) => row.kind === "int")) {
    const input = controlOf(rowFor(view.els.settingsBody, setting.key))
    assert.deepEqual([input.min, input.max], [String(setting.min), String(setting.max)], `${setting.key} must take both ends of its range from the API`)
    assert.deepEqual([input.getAttribute("min"), input.getAttribute("max")], [String(setting.min), String(setting.max)], `${setting.key} must set the min and max attributes too`)
  }
})

test("a 400 shows the server error at the top of the panel", async () => {
  const target = "focusMaxConcurrent"
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const row = rowFor(view.els.settingsBody, target)
  controlOf(row).value = "99"
  controlOf(row).dispatch("input")
  view.queue.push({ status: 400, body: { error: "focusMaxConcurrent must be between 1 and 999" } })
  saveButtonOf(row).dispatch("click")
  await settle()

  assert.equal(view.els.settingsError.hidden, false, "the error line must be visible")
  assert.match(textOf(view.els.settingsError), /focusMaxConcurrent must be between 1 and 999/)
  assert.match(html, /<p class="panel-note is-fail" id="settings-error"[^>]*role="alert"[^>]*hidden>/)
})

test("a network failure says retry instead of staying silent", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const row = rowFor(view.els.settingsBody, "focusMaxConcurrent")
  controlOf(row).value = "4"
  controlOf(row).dispatch("input")
  view.queue.push({ status: 470, body: { error: "boom" } })
  saveButtonOf(row).dispatch("click")
  await settle()

  assert.equal(view.els.settingsError.hidden, false)
  assert.match(textOf(view.els.settingsError), /保存失败，请重试/)
})

test("reset to default asks the API for one key and shows the fallback value", async () => {
  const target = "focusMaxConcurrent"
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const overridden = payload.settings.map((setting) => (setting.key === target ? { ...setting, value: 7 } : setting))
  view.queue.push({ status: 200, body: { settings: overridden, clamped: [] } })
  await view.api.saveSetting(target)
  await settle()
  assert.equal(controlOf(rowFor(view.els.settingsBody, target)).value, "7")

  const before = view.calls.length
  const reset = payload.settings.find((setting) => setting.key === target)
  assert.ok(reset !== undefined)
  view.queue.push({ status: 200, body: { settings: [{ ...reset, value: reset.fallback }] } })
  resetButtonOf(rowFor(view.els.settingsBody, target)).dispatch("click")
  await settle()

  const del = view.calls.slice(before).filter((call) => call.method === "DELETE")
  assert.equal(del.length, 1, "reset must send one DELETE")
  assert.equal(del[0].url, `/api/v1/settings?key=${target}`)

  const row = rowFor(view.els.settingsBody, target)
  assert.equal(controlOf(row).value, String(reset.fallback), "the input must show the fallback")
  assert.ok(textOf(row).includes(`默认 ${reset.fallback}`), "the fallback line stays visible")
})

test("the settings code hardcodes no key and no blurb of its own", () => {
  for (const setting of payload.settings) {
    assert.equal(
      settingsSource.includes(setting.key),
      false,
      `${setting.key} must come from /api/v1/settings, not from app.js`,
    )
    assert.equal(
      settingsSource.includes(setting.label),
      false,
      `the label ${setting.label} must come from /api/v1/settings`,
    )
  }
  assert.equal(settingsSource.includes("notes"), true, "notes must be read from the payload")
  assert.equal(settingsSource.includes("fallback"), true, "fallback must be read from the payload")
})

function mediaBlock(query: string): string {
  const open = styles.indexOf(`@media ${query} {`)
  assert.ok(open >= 0, `styles.css has no ${query} block`)
  const start = styles.indexOf("{", open) + 1
  let depth = 1
  let index = start
  while (index < styles.length && depth > 0) {
    if (styles[index] === "{") depth += 1
    else if (styles[index] === "}") depth -= 1
    index += 1
  }
  assert.ok(depth === 0, `@media ${query} never closes`)
  return styles.slice(start, index - 1)
}

test("a touch host reaches the row actions at 44 or more, and only the drawn box stays quiet", () => {
  const reach = [".btn-setting-save", ".btn-setting-reset", ".setting-more", ".settings-group-fold"]
  for (const selector of reach) {
    const drawn = lengthPx(declarationsOf(selector, withoutMedia(styles)).get("min-height") ?? "0")
    const parts = (declarationsOf(`${selector}::after`, withoutMedia(styles)).get("inset") ?? "0").trim().split(/\s+/).map(lengthPx)
    const top = parts[0] ?? 0
    const bottom = parts.length >= 3 ? (parts[2] ?? top) : top
    const target = drawn + Math.abs(top) + Math.abs(bottom)
    assert.ok(target >= 44, `${selector} offers a ${target}px tall target; a touch screen needs 44`)
    assert.ok(drawn <= 24, `${selector} draws ${drawn}px; a taller box would equal the 44px band it sits in and stop being the quieter of the two`)
  }
  assert.match(mediaBlock("(max-width: 620px)"), /\.setting-input,[\s\S]*?min-height: 44px/)
  assert.match(mediaBlock("(max-width: 900px)"), /\.btn-setting-save,[\s\S]*?\.settings-group-fold \{/, "a tablet held upright is a touch screen, so the 900px block still lays the actions out")
  for (const query of ["(max-width: 900px)", "(max-width: 620px)"]) {
    const block = mediaBlock(query)
    for (const selector of reach) {
      assert.doesNotMatch(block, new RegExp(`\\${selector}::after[\\s\\S]*?inset:`), `${query} must not shrink ${selector}'s reach band below the 47px the base draws`)
    }
  }
})

function declarationsOf(selector: string, source: string = styles): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim())
    if (!selectors.includes(selector)) continue
    for (const chunk of match[2].split(";")) {
      const colon = chunk.indexOf(":")
      if (colon <= 0) continue
      found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
    }
  }
  return found
}

function withoutMedia(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    const at = source.indexOf("@media", index)
    if (at < 0) {
      out += source.slice(index)
      break
    }
    out += source.slice(index, at)
    let depth = 0
    let cursor = source.indexOf("{", at)
    while (cursor < source.length) {
      if (source[cursor] === "{") depth += 1
      else if (source[cursor] === "}") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
}

function baseDeclarations(selector: string): Map<string, string> {
  return declarationsOf(selector, withoutMedia(styles))
}

function mediaBodies(query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of styles.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < styles.length && depth > 0) {
      if (styles[index] === "{") depth += 1
      else if (styles[index] === "}") depth -= 1
      index += 1
    }
    out += styles.slice(start, index - 1)
  }
  return out
}

function narrowDeclarations(selector: string, query = "(max-width: 620px)"): Map<string, string> {
  return declarationsOf(selector, mediaBodies(query))
}


function tokenPx(name: string): number {
  const match = new RegExp(`\\${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(styles)
  assert.ok(match !== null, `styles.css must declare ${name}`)
  return Number(match[1])
}

function lengthPx(value: string): number {
  if (value.trim() === "0") return 0
  const token = /var\((--[a-z0-9-]+)\)/.exec(value)
  if (token !== null) return tokenPx(token[1])
  const literal = /(-?\d+(?:\.\d+)?)px/.exec(value)
  assert.ok(literal !== null, `not a length: ${value}`)
  return Number(literal[1])
}

function minHeightOf(selector: string): number {
  const declared = declarationsOf(selector).get("min-height")
  assert.ok(declared !== undefined, `${selector} must declare a floor height`)
  return lengthPx(declared)
}

test("a setting row keeps the label beside its control on a wide host and stacks them on a narrow one", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  for (const row of rows(view.els.settingsBody)) {
    assert.deepEqual(
      row.children.map((child) => child.className),
      ["setting-main", "setting-bar", "setting-notes-wrap"],
      `row ${row.dataset.key} must stack exactly label+control, actions, notes`,
    )
    const main = row.children[0]
    assert.deepEqual(
      main.children.map((child) => child.className),
      ["setting-head", "setting-control"],
      `row ${row.dataset.key} must keep the label line above the control line`,
    )
    assert.equal(
      walk(main, (node) => node.tagName === "INPUT" || node.tagName === "SELECT").length,
      1,
      `row ${row.dataset.key} must place its control under its label`,
    )
    const bar = row.children[1]
    assert.deepEqual(
      walk(bar, (node) => node.tagName === "BUTTON").map((node) => node.className),
      ["btn-setting-save", "btn-setting-reset"],
      `row ${row.dataset.key} must carry one action bar`,
    )
    const meta = walk(bar, (node) => hasClass(node, "setting-meta"))
    assert.equal(meta.length, 0, `row ${row.dataset.key} must not keep a standalone meta line in the action bar`)
    const save = saveButtonOf(row)
    const reset = resetButtonOf(row)
    assert.equal(save.parent, bar, `save escaped the action bar of ${row.dataset.key}`)
    assert.equal(reset.parent, bar, `reset escaped the action bar of ${row.dataset.key}`)
    const head = walk(row, (node) => hasClass(node, "setting-head"))
    assert.equal(head.length, 1, `row ${row.dataset.key} needs one label line`)
    const more = walk(row, (node) => hasClass(node, "setting-more"))
    assert.equal(more.length, 1, `row ${row.dataset.key} needs one 说明 mark`)
    assert.equal(more[0]?.parent, head[0], `说明 must ride the label line of ${row.dataset.key}, not the action band`)
    const label = walk(head[0], (node) => hasClass(node, "setting-label"))
    assert.deepEqual([label.length, label[0]?.parent === head[0], label[0]?.tagName], [1, true, "BUTTON"], `row ${row.dataset.key} needs one keyboard label trigger on the label line`)
    const tooltipMeta = walk(row.children[2], (node) => hasClass(node, "setting-notes-meta"))
    assert.equal(tooltipMeta.length, 1, `row ${row.dataset.key} keeps its bounds and default inside the tooltip`)
    for (const node of walk(tooltipMeta[0], (inner) => hasClass(inner, "setting-bounds") || hasClass(inner, "setting-badge"))) {
      assert.equal(node.parent, tooltipMeta[0], `${node.className} must share the tooltip summary of ${row.dataset.key}`)
    }
  }

  const main = baseDeclarations(".setting-main")
  assert.equal(
    main.get("grid-template-columns"),
    "200px minmax(0, 1fr)",
    "the page keeps two tracks with one shared 200px label column, so the control starts on the same x in every row",
  )
  assert.equal(main.get("align-items"), "center", "the control is centred against the label that shares its line")
  const stacked = narrowDeclarations(".setting-main")
  assert.equal(stacked.get("grid-template-columns"), "minmax(0, 1fr)", "a phone has one track, so the control starts under its label")
  assert.equal(stacked.get("align-items"), "start", "stacked lines align to the top, not against each other")
  const sheet = narrowDeclarations(".settings-body .setting-main", "(max-width: 900px)")
  assert.equal(sheet.get("grid-template-columns"), "minmax(0, 1fr)", "the sheet sets one track too, because a select's widest option beside the label collapsed that column to 0px")
})

test("no plain text line repeats the value the control already shows", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  assert.equal(
    walk(view.els.settingsBody, (node) => hasClass(node, "setting-values") || hasClass(node, "setting-value")).length,
    0,
    "a row must not print a standalone value line next to the control that shows it",
  )

  const enums = payload.settings.filter((setting) => setting.kind === "enum" && Array.isArray(setting.options))
  assert.ok(enums.length > 0, "the payload must expose at least one select")
  for (const setting of enums) {
    const row = rowFor(view.els.settingsBody, setting.key)
    const select = controlOf(row)
    const chosen = select.children.find((node) => node.value === select.value)
    assert.ok(chosen !== undefined, `row ${setting.key} lost its selected option`)
    const chosenText = textOf(chosen).trim()
    const strays = walk(
      row,
      (node) =>
        node !== select &&
        walk(select, (inner) => inner === node).length === 0 &&
        !hasClass(node, "setting-default") &&
        textOf(node).trim() === chosenText,
    )
    assert.deepEqual(
      strays.map((node) => node.className),
      [],
      `row ${setting.key} repeats "${chosenText}" outside the select`,
    )
  }
})

test("a clean row hides the save button and reserves no band for it", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const row = rowFor(view.els.settingsBody, "turnModel")
  const save = saveButtonOf(row)
  assert.equal(save.hidden, true, "an untouched row must not offer a save button")

  const bar = row.children[1]
  assert.equal(hasClass(bar, "setting-bar"), true)
  assert.equal(
    row.children.filter((child) => walk(child, (node) => node === save).length > 0).length,
    1,
    "the save button lives in one band only",
  )
  assert.match(
    styles,
    /\.setting-bar \[hidden\] \{\s*display: none;\s*\}/,
    "a hidden action must not keep its box, so the bar never carries an empty 44px slot",
  )

  controlOf(row).value = "workbuddy/deepseek-v4.1-flash"
  controlOf(row).dispatch("change")
  assert.equal(save.hidden, false, "editing the row brings the save button back")
})

test("a settings row budgets 128px on a phone", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const visible = shownRows(view.els.settingsBody)
  assert.equal(visible.length, 53, "the whole table must be measured")
  for (const row of visible) {
    assert.deepEqual(
      row.children.map((child) => child.className),
      ["setting-main", "setting-bar", "setting-notes-wrap"],
      `row ${row.dataset.key} must not add a fourth stacked band`,
    )
  }

  const padding = (declarationsOf(".setting-row").get("padding") ?? "").trim().split(/\s+/)
  assert.equal(padding.length, 2, "the row padding must stay a two value shorthand")
  const paddingBlock = 2 * lengthPx(padding[0] ?? "0")
  const gap = lengthPx(declarationsOf(".setting-row").get("gap") ?? "0")
  const head = baseDeclarations(".setting-main .setting-head")
  const labelLine = Math.round(lengthPx(head.get("font-size") ?? "14px") * Number(head.get("line-height") ?? "1"))
  const mainGap = lengthPx(baseDeclarations(".setting-main").get("gap") ?? "0")
  const controlBand = Math.max(44, Number(minHeightOf(".setting-input")))
  const actionBand = Math.max(44, lengthPx(baseDeclarations(".setting-bar").get("min-height") ?? "0"))
  const metaBand = Math.max(minHeightOf(".btn-setting-save"), minHeightOf(".setting-more"), minHeightOf(".btn-setting-reset"))
  const budget = paddingBlock + labelLine + mainGap + controlBand + actionBand + gap + 1

  assert.ok(
    budget <= 128,
    `a row budgets ${budget}px at 390 (2x${paddingBlock / 2} padding + ${labelLine} label line + ${mainGap} gap + ${controlBand} control + ${actionBand} action band + 1 hairline) — the ceiling is 128`,
  )
  assert.ok(metaBand >= 24, "the inline row actions still owe a 24px box")
  assert.ok(metaBand < actionBand, "the drawn action box stays quieter than the band it sits in")
  assert.ok(actionBand >= 44, "the action band owes a 44px touch target even though its boxes draw 24px")
  assert.ok(controlBand >= 44, "the control still owes a 44px touch target")
})

test("说明 opens the note as a layer over the row, and folds it again", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()

  const row = rowFor(view.els.settingsBody, "turnModel")
  const more = walk(row, (node) => hasClass(node, "setting-more"))
  assert.equal(more.length, 1, "the row needs one 说明 mark")
  const wrap = row.children[2]
  assert.equal(hasClass(wrap, "setting-notes-wrap"), true)
  assert.equal(wrap.hidden, true, "the note starts shut")
  assert.equal(textOf(more[0]), "", "the mark draws no word of its own")
  assert.equal(more[0].getAttribute("aria-label"), "说明", "its accessible name is the word the icon stands in for")
  assert.equal(more[0].getAttribute("aria-describedby"), wrap.getAttribute("id"), "and it describes the note it opens")
  assert.match(more[0].innerHTML, /data-icon="help"/, "the mark is the vendored icon")
  assert.equal(more[0].getAttribute("aria-expanded"), "false")

  more[0].dispatch("click")
  assert.equal(wrap.hidden, false, "说明 must open the note")
  assert.equal(more[0].getAttribute("aria-expanded"), "true")
  const notes = walk(wrap, (node) => hasClass(node, "setting-notes"))
  assert.equal(notes.length, 1)
  assert.ok(textOf(wrap).includes("model"), "the opened note must be the API's own text")

  more[0].dispatch("click")
  assert.equal(wrap.hidden, true, "a second click folds it again")
  assert.equal(more[0].getAttribute("aria-expanded"), "false")
})

test("说明 rides the label line, while bounds, default and chips live inside the tooltip in one order", async () => {
  const marked = {
    settings: payload.settings.map((setting) =>
      setting.key === "maxSearchChars" ? { ...setting, overridden: true } : setting,
    ),
  }
  const view = panel()
  view.queue.push({ status: 200, body: marked })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const row = rowFor(view.els.settingsBody, "maxSearchChars")
  assert.equal(walk(row.children[1], (node) => hasClass(node, "setting-meta")).length, 0, "the action bar carries no meta line")
  const wrap = row.children[2]
  assert.equal(hasClass(wrap, "setting-notes-wrap"), true)
  const meta = walk(wrap, (node) => hasClass(node, "setting-notes-meta"))
  assert.equal(meta.length, 1, "the row needs exactly one tooltip summary line")
  const line = meta[0]
  assert.deepEqual(
    line.children.map((child) => child.className),
    ["setting-bounds", "setting-default", "setting-badge"],
    "bounds+unit, default and the 已改 chip share the tooltip summary, and the order is fixed",
  )
  assert.match(textOf(line.children[0] ?? line), /200 – 1000000 字符/, "the range carries its unit")
  assert.match(textOf(line.children[1] ?? line), /默认/, "the default keeps its word")
  assert.equal(textOf(line.children[2] ?? line), "已改", "the chip keeps its own text")
  assert.equal(walk(line, (node) => node.tagName === "BUTTON").length, 0, "the tooltip summary carries no control")
  const head = walk(row, (node) => hasClass(node, "setting-head"))
  assert.equal(head.length, 1, "the row needs exactly one label line")
  assert.deepEqual(head[0].children.map((child) => child.className), ["setting-label", "setting-badge", "setting-more"], "the label, its 已改 chip and its 说明 mark share the label line, and the order is fixed")
  assert.equal(textOf(head[0].children[1] ?? head[0]), "已改", "已改 stays visible beside the label")
  assert.equal(walk(row.children[1] ?? row, (node) => hasClass(node, "setting-notes-meta")).length, 0, "the tooltip summary lives in the layer, not in the action bar")
  assert.equal(/\.setting-notes-meta[^{}]*\{[^{}]*(?:order|flex-direction)\s*:/.test(styles), false, "nothing may reorder the tooltip summary, so 390 and 1280 read the same")
  assert.equal(declarationsOf(".setting-notes-meta").get("flex-direction"), undefined, "the summary wraps left to right at every width")
})

test("the rows take the work column's own width instead of a box of their own", () => {
  assert.equal(declarationsOf(".settings-box").size, 0, "the drawer's box left with the drawer")
  assert.match(workStyles, /\.page\.has-work \{\n {2}--work: 440px;\n\}/, "设置 is one page of the 440px work column, so its rows are as wide as that track")
  const body = declarationsOf(".settings-body")
  assert.equal(body.get("min-width"), "0", "the rows shrink to the column instead of pushing it wider")
  assert.equal(
    declarationsOf('.work-page[data-work-page="settings"] .settings-body', workStyles).get("overflow"),
    "visible",
    "the page body scrolls the rows; the rows keep no scroll box of their own",
  )
})

const OFF_DEFAULT_KEYS = ["turnModel", "sdkMaxTokens", "maxSearchChars", "jobTimeoutMinutes", "heartbeatMaxPerDay", "stallMinutes", "theme"]

function offDefaultValue(setting: SettingView): unknown {
  if (setting.kind === "enum" && Array.isArray(setting.options)) {
    const pick = setting.options.find((option) => option !== String(setting.fallback))
    return pick === undefined ? setting.fallback : pick
  }
  if (setting.kind === "int") {
    const min = typeof setting.min === "number" ? setting.min : 0
    const max = typeof setting.max === "number" ? setting.max : Number.MAX_SAFE_INTEGER
    const base = Number(setting.fallback)
    const up = Number.isFinite(base) ? base + 1 : min
    return up <= max ? up : Math.max(min, base - 1)
  }
  return `${setting.fallback}-x`
}

function offDefaultPayload(): { settings: SettingView[] } {
  return {
    settings: payload.settings.map((setting) =>
      OFF_DEFAULT_KEYS.includes(setting.key) ? { ...setting, value: offDefaultValue(setting) } : setting,
    ),
  }
}

test("恢复默认 reaches the screen only on the rows whose value is off its default, a touch screen too", async () => {
  const body = offDefaultPayload()
  const view = panel()
  view.queue.push({ status: 200, body })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const offDefault = body.settings.filter((setting) => String(setting.value) !== String(setting.fallback))
  assert.equal(offDefault.length, OFF_DEFAULT_KEYS.length, "the fixture must land every chosen key off its default")
  const shown = shownRows(view.els.settingsBody)
  assert.equal(shown.length, 53, "the whole table must be measured")

  const offered = shown.filter((row) => resetButtonOf(row).hidden === false)
  assert.deepEqual(
    offered.map((row) => String(row.dataset.key)).sort(),
    offDefault.map((setting) => setting.key).sort(),
    "恢复默认 belongs to exactly the rows whose value is not the default",
  )
  assert.ok(
    offered.length < 12,
    `the table offers ${offered.length} reset buttons for 53 rows; a value driven reset cannot be offered everywhere`,
  )

  const idle = shown
    .map((row) => resetButtonOf(row))
    .filter((reset) => reset.classList.contains("is-idle"))
  assert.deepEqual(idle, [], "no clean row carries the fade that only a hover can undo")
})

test("every row anchors its actions to one right edge, so 恢复默认 shares an x and 保存 cannot push it", async () => {
  const view = panel()
  view.queue.push({ status: 200, body: offDefaultPayload() })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  for (const row of shownRows(view.els.settingsBody)) {
    const bar = row.children[1]
    assert.equal(hasClass(bar, "setting-bar"), true, `row ${row.dataset.key} lost its action bar`)
    assert.deepEqual(
      bar.children.map((child) => child.className),
      ["btn-setting-save", "btn-setting-reset"],
      `row ${row.dataset.key} must keep one fixed action order`,
    )
    assert.equal(bar.children[1], resetButtonOf(row), `恢复默认 must be the rightmost box in ${row.dataset.key}`)
  }

  const widths = shownRows(view.els.settingsBody).map((row) => row.children[1].children.length)
  assert.deepEqual([...new Set(widths)], [2], "every row keeps the same two action boxes on its action line, hidden or not")
  for (const row of shownRows(view.els.settingsBody)) assert.equal(row.children[1].hidden, saveButtonOf(row).hidden && resetButtonOf(row).hidden, `row ${row.dataset.key} folds its empty action band`)
})

test("a settings group folds from its title and remembers the fold", async () => {
  const storage = fakeStorage()
  const view = panel(storage)
  view.queue.push({ status: 200, body: payload })
  view.api.openSettingsPage()
  await settle()
  advancedToggleOf(view).dispatch("click")

  const model = view.els.settingsBody.children[0]
  assert.equal(model.dataset.block, "model")
  const title = model.children[0]
  const toggle = title.children.find((child) => child.dataset.toggle === "1")
  assert.ok(toggle !== undefined, "the group title carries one fold control")
  assert.equal(textOf(toggle), "收起")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  const modelRows = rows(model)
  assert.equal(modelRows.length, 10, "the first block owns ten rows")

  toggle.dispatch("click")
  assert.equal(textOf(toggle), "展开")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  for (const row of modelRows) assert.equal(row.hidden, true, `${row.dataset.key} must fold away`)
  assert.equal(shownRows(view.els.settingsBody).length, 43, "the other blocks keep their rows")
  assert.equal(storage.getItem("ctrl-settings-folds"), "model")
  assert.equal(textOf(title.children[1]), "10", "a folded group still counts the rows it owns")

  const second = panel(storage)
  second.queue.push({ status: 200, body: payload })
  second.api.openSettingsPage()
  await settle()
  assert.equal(advancedToggleOf(second).getAttribute("aria-pressed"), "true", "the tier switch is still on after a reload")
  const again = second.els.settingsBody.children[0].children[0].children.find((child) => child.dataset.toggle === "1")
  assert.ok(again !== undefined)
  assert.equal(again.getAttribute("aria-expanded"), "false", "the fold survives a reload")
  assert.equal(shownRows(second.els.settingsBody).length, 43)

  again.dispatch("click")
  assert.equal(shownRows(second.els.settingsBody).length, 53)
  assert.equal(storage.getItem("ctrl-settings-folds"), null, "an unfolded rail keeps no fold state")
})
