import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workCss = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const numberOfSource = sliceFrom("function numberOf(value) {", "const pad2")
const headSource = sliceFrom("function updateHead", "function updateEmpty")

const countTextLine = (/const countText = [^\n]+/.exec(appJs) ?? [""])[0]
assert.ok(countTextLine.startsWith("const countText"), "app.js needs the shared counter guard that updateHead calls")

const resumeTitleSource = (/const RESUME_TITLE = \{[^}]*\}/.exec(appJs) ?? [""])[0]
assert.ok(resumeTitleSource.startsWith("const RESUME_TITLE"), "updateHead reads RESUME_TITLE")

function names(value: string): string[] {
  return value.split(/\s+/).filter((name) => name !== "")
}

function elsMap(): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of appJs.matchAll(/(\w+): document\.getElementById\("([^"]+)"\)/g)) found.set(match[1], match[2])
  assert.ok(found.size > 100, "app.js still reaches the page through one els map")
  return found
}

function tagOf(id: string): string {
  const at = html.indexOf(`id="${id}"`)
  assert.ok(at > 0, `index.html has no #${id}`)
  const open = html.lastIndexOf("<", at)
  const close = html.indexOf(">", at)
  assert.ok(open >= 0 && close > at, `#${id} sits inside one tag`)
  return html.slice(open, close)
}

function sourceClasses(id: string): string[] {
  const found = /class="([^"]*)"/.exec(tagOf(id))
  return found === null ? [] : names(found[1])
}

function systemIds(): string[] {
  const start = html.indexOf('<section class="settings-system"')
  const end = html.indexOf("</section>", start)
  assert.ok(start >= 0 && end > start, "index.html ships one system block")
  return [...html.slice(start, end).matchAll(/id="([^"]+)"/g)].map((match) => match[1])
}

function systemRows(): { id: string; key: string }[] {
  const system = new Set(systemIds())
  const rows: { id: string; key: string }[] = []
  for (const [key, id] of elsMap()) {
    if (!system.has(id)) continue
    if (!sourceClasses(id).includes("side-row")) continue
    rows.push({ id, key })
  }
  return rows.sort((left, right) => left.key.localeCompare(right.key))
}

type Stub = {
  className: string
  textContent: string
  title: string
  hidden: boolean
  classList: { toggle: (name: string, force: boolean) => void }
}

function element(classes: string[]): Stub {
  const held = new Set(classes)
  return {
    textContent: "",
    title: "",
    hidden: false,
    classList: {
      toggle(name: string, force: boolean) {
        if (force) held.add(name)
        else held.delete(name)
      },
    },
    get className() {
      return [...held].join(" ")
    },
    set className(value: string) {
      held.clear()
      for (const name of names(value)) held.add(name)
    },
  }
}

type HeadState = {
  name: string
  loaded: boolean
  eventCount: number
  workerCount: number
  workersLoaded: boolean
  workersMax: number | null
  devMode: boolean
  selfEdit: null
  proposalOpen: number | null
  scheduler: null
  lastActivity: string
  resumePoint: null
  memoryCount: number
  windowChars: number
  windowStart: number
}

function render(devMode: boolean): Record<string, Stub> {
  const els: Record<string, Stub> = {}
  for (const [key, id] of elsMap()) els[key] = element(sourceClasses(id))
  const state: HeadState = {
    name: "ctrl",
    loaded: true,
    eventCount: 7,
    workerCount: 0,
    workersLoaded: true,
    workersMax: null,
    devMode,
    selfEdit: null,
    proposalOpen: null,
    scheduler: null,
    lastActivity: "",
    resumePoint: null,
    memoryCount: 3,
    windowChars: 100,
    windowStart: 0,
  }
  const page = { title: "" }
  const factory = new Function(
    "els",
    "state",
    "document",
    "resumeKind",
    "timeAgo",
    "absoluteTime",
    `${numberOfSource}\n${countTextLine}\n${resumeTitleSource}\n${headSource}\nreturn { updateHead }`,
  ) as (
    els: Record<string, Stub>,
    state: HeadState,
    document: { title: string },
    resumeKind: () => string,
    timeAgo: (when: string) => string,
    absoluteTime: (when: string) => string,
  ) => { updateHead: () => void }
  factory(els, state, page, () => "", (when) => when, (when) => when).updateHead()
  return els
}

test("the dev row keeps the footer classes index.html gives it, off and on", () => {
  for (const devMode of [false, true]) {
    const els = render(devMode)
    const drawn = names(els.devModeToggle.className)
    assert.ok(drawn.includes("side-row"), `dev mode ${devMode ? "on" : "off"} lost the row's footer class`)
    assert.ok(drawn.includes("side-dev"), `dev mode ${devMode ? "on" : "off"} lost the row's own class`)
    assert.equal(drawn.includes("is-on"), devMode, "the row carries the on state exactly when the switch is on")
    assert.equal(drawn.includes("status-item"), false, "the bar's chip classes never reach the footer row")
    assert.equal(drawn.includes("status-switch"), false, "the bar's chip classes never reach the footer row")
    assert.equal(els.devModeValue.textContent, devMode ? "开" : "关", "the row still reads its state")
  }
})

test("the system block draws as many side-row rows at runtime as its markup declares", () => {
  const declared = systemRows()
  assert.equal(declared.length, 2, "dev · 自治 are the system block's two rows")
  const keys = elsMap()
  const foot = new Set(systemIds())
  for (const devMode of [false, true]) {
    const els = render(devMode)
    const drawn = Object.keys(els)
      .filter((key) => foot.has(keys.get(key) ?? ""))
      .filter((key) => names(els[key].className).includes("side-row"))
      .sort((left, right) => left.localeCompare(right))
    assert.deepEqual(
      drawn,
      declared.map((row) => row.key),
      `the running page drew ${drawn.length} system rows with dev mode ${devMode ? "on" : "off"}`,
    )
  }
})

test("no system row takes a whole className, so the classes the markup ships survive", () => {
  const rows = systemRows()
  assert.equal(rows.length, 2, "app.js still reaches both system rows")
  const rowKeys = new Set(rows.map((row) => row.key))
  for (const match of appJs.matchAll(/els\.(\w+)\.className\s*=/g)) {
    assert.equal(rowKeys.has(match[1]), false, `els.${match[1]}.className overwrites the classes index.html gives that row`)
  }
  for (const match of appJs.matchAll(/els\.(\w+)\.setAttribute\(\s*"class"/g)) {
    assert.equal(rowKeys.has(match[1]), false, `els.${match[1]} takes a whole class attribute and drops the row's classes`)
  }
})

test("the on state the row now carries is the one work.css draws", () => {
  assert.match(workCss, /\.settings-system \.side-row\s*\{/, "the system row shape hangs off the markup's own class")
  assert.match(workCss, /\.settings-system \.side-dev\.is-on\s*\{/, "the dev row's on state hangs off side-dev")
  assert.equal(styles.includes(".aside-foot"), false, "the rail footer's rules left with the footer")
})
