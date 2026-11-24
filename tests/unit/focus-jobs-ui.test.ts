import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

class FakeEl {
  readonly tagName: string
  className = ""
  textContent = ""
  type = ""
  title = ""
  hidden = false
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()
  scrolled = false
  focused = false

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  append(...nodes: FakeEl[]): void {
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  click(): void {
    for (const handler of this.listeners.get("click") ?? []) {
      handler({ stopPropagation() {}, preventDefault() {} })
    }
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  querySelector(selector: string): FakeEl | null {
    const match = /\[data-id="(.+)"\]$/.exec(selector)
    const wanted = match?.[1]
    const found = this.find((node) => (wanted === undefined ? false : node.dataset.id === wanted))
    return found ?? null
  }

  scrollIntoView(): void {
    this.scrolled = true
  }

  focus(): void {
    this.focused = true
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

function focusCardSandbox(): { focusItemEl: (item: unknown) => FakeEl } {
  const source = [
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    functionSource("focusJobsEl"),
    functionSource("isFocusFinished"),
    functionSource("focusItemEl"),
    "return { focusItemEl }",
  ].join("\n\n")
  const build = new Function("document", "FOCUS_NEXT", "FOCUS_FINISHED", "WORKER_TASK_CHARS", source) as (
    document: unknown,
    next: Record<string, string>,
    finished: Record<string, string>,
    chars: number,
  ) => { focusItemEl: (item: unknown) => FakeEl }
  return build(fakeDocument, { open: "doing" }, { done: "已完成", dropped: "已放弃" }, 60)
}

const JOB_ID = "20261124T100000Z-aaaaaa"

test("a focus card with a job says 1 个 job and expands into a clickable job row", () => {
  const card = focusCardSandbox().focusItemEl({
    id: "foc-linked",
    text: "把 job 挂上来",
    state: "open",
    jobs: [{ id: JOB_ID, state: "exited", task: "did the work" }],
  })
  const count = card.find((node) => node.className === "focus-jobs-count")
  assert.ok(count !== undefined, "the card needs the job count")
  assert.equal(count.textContent, "1 个 job")
  const list = card.find((node) => node.className === "focus-job-list")
  assert.ok(list !== undefined)
  assert.equal(list.hidden, true, "the job list starts folded")
  count.click()
  assert.equal(list.hidden, false, "clicking the count expands the job list")
  const row = card.find((node) => node.className === "focus-job-row")
  assert.ok(row !== undefined, "the list needs one row per job")
  assert.equal(row.dataset.jobId, JOB_ID)
  assert.deepEqual(
    row.children.map((child) => child.className),
    ["focus-job-id is-mono", "focus-job-state", "focus-job-task"],
  )
  assert.equal(row.children[0]?.className, "focus-job-id is-mono")
  assert.equal(row.children[1]?.textContent, "exited")
  assert.equal(row.children[2]?.textContent, "did the work")
})

test("a focus card without jobs says 未关联 and has no clickable rows", () => {
  const card = focusCardSandbox().focusItemEl({ id: "foc-alone", text: "还没有 job", state: "open", jobs: [] })
  const count = card.find((node) => node.className.startsWith("focus-jobs-count"))
  assert.ok(count !== undefined)
  assert.equal(count.className, "focus-jobs-count is-empty")
  assert.equal(count.textContent, "未关联")
  assert.equal(card.find((node) => node.className === "focus-job-row"), undefined)
})

function drawerSandbox(): {
  openJobDrawer: (id: string, returnTo?: { kind: string; id: string }) => void
  backToFocus: () => void
  els: Record<string, any>
  calls: { panels: boolean[]; refreshes: number }
} {
  const byId = new Map<string, FakeEl>()
  for (const id of [
    "job-drawer",
    "job-drawer-backdrop",
    "job-drawer-close",
    "job-drawer-title",
    "job-drawer-badge",
    "job-drawer-task",
    "job-drawer-focus",
    "job-drawer-meta",
    "job-drawer-lines",
    "job-drawer-hint",
    "job-drawer-log",
  ]) {
    byId.set(id, new FakeEl("div"))
  }
  const focusList = new FakeEl("ul")
  const focusRow = new FakeEl("li")
  focusRow.dataset.id = "foc-linked"
  focusList.appendChild(focusRow)
  const document = {
    getElementById(id: string) {
      return byId.get(id) ?? null
    },
  }
  const calls = { panels: [] as boolean[], refreshes: 0 }
  const els = { focusList }
  const source = [
    'let drawerJobId = ""',
    "let drawerTimer = 0",
    "let drawerReturn = null",
    functionSource("drawerEls"),
    functionSource("showDrawerFocus"),
    functionSource("closeJobDrawer"),
    functionSource("openJobDrawer"),
    functionSource("backToFocus"),
    "return { openJobDrawer, backToFocus }",
  ].join("\n\n")
  const build = new Function("document", "window", "els", "refreshJobDrawer", "refreshFocus", "setPanelOpen", source) as (
    document: unknown,
    window: unknown,
    els: unknown,
    refreshJobDrawer: () => void,
    refreshFocus: () => void,
    setPanelOpen: (open: boolean) => void,
  ) => { openJobDrawer: (id: string, returnTo?: { kind: string; id: string }) => void; backToFocus: () => void }
  const built = build(
    document,
    { clearTimeout() {}, setTimeout() {} },
    els,
    () => {
      calls.refreshes += 1
    },
    () => {},
    (open: boolean) => {
      calls.panels.push(open)
    },
  )
  return { ...built, els: { ...els, byId, focusRow }, calls }
}

test("opening a job from a focus card shows which focus it belongs to", () => {
  const sandbox = drawerSandbox()
  const root = sandbox.els.byId.get("job-drawer") as FakeEl
  const badge = sandbox.els.byId.get("job-drawer-focus") as FakeEl
  root.hidden = true
  sandbox.openJobDrawer(JOB_ID, { kind: "focus", id: "foc-linked" })
  assert.equal(root.hidden, false)
  assert.equal(badge.hidden, false)
  assert.equal(badge.textContent, "属于 focus foc-linked")
  assert.equal(sandbox.calls.refreshes, 1, "the drawer fetches the job detail")
})

test("the drawer's focus pill jumps back to the focus panel", () => {
  const sandbox = drawerSandbox()
  const root = sandbox.els.byId.get("job-drawer") as FakeEl
  root.hidden = true
  sandbox.openJobDrawer(JOB_ID, { kind: "focus", id: "foc-linked" })
  sandbox.backToFocus()
  assert.deepEqual(sandbox.calls.panels, [true], "the panel is opened, not toggled")
  assert.equal(root.hidden, true, "the drawer closes on the way back")
  assert.equal((sandbox.els.focusRow as FakeEl).scrolled, true, "the focus row is brought into view")
  assert.equal((sandbox.els.focusRow as FakeEl).focused, true)
})

test("a job opened without a focus return shows no focus pill", () => {
  const sandbox = drawerSandbox()
  const badge = sandbox.els.byId.get("job-drawer-focus") as FakeEl
  sandbox.openJobDrawer(JOB_ID)
  assert.equal(badge.hidden, true)
  assert.equal(badge.textContent, "")
})

test("the global job click delegation remembers the focus card that opened it", () => {
  assert.match(appJs, /const holder = target\.closest\("\[data-job-id\]"\)/)
  assert.match(appJs, /const focusRow = holder\.closest\("li\.focus-item"\)/)
  assert.match(appJs, /openJobDrawer\(id, focusId \? \{ kind: "focus", id: focusId \} : undefined\)/)
})

test("the drawer markup carries the focus pill the code fills in", () => {
  assert.match(html, /id="job-drawer-focus"/)
  assert.match(html, /class="job-drawer-focus"/)
})
