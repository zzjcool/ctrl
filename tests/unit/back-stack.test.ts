import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { documentHandlersOf, element, ensureElement, fakeElement, loadApp, reply, respondWith, type FakeElement } from "./app-module.ts"
import { moduleSlice, moduleText, webDir } from "./app-source.ts"

const FOCUS_ID = "foc-back-1"
const JOB_ID = "job-back-1"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const jobDrawer = (await import(new URL("../../src/web/public/job-detail.js", import.meta.url).href)) as Record<string, any>
const router = (await import(new URL("../../src/web/public/router.js", import.meta.url).href)) as Record<string, any>
const work = (await import(new URL("../../src/web/public/work.js", import.meta.url).href)) as Record<string, any>
const appModule = (await import(new URL("../../src/web/public/app.js", import.meta.url).href)) as Record<string, any>

interface Entry {
  state: Record<string, unknown> | null
  hash: string
}

type Handler = (event?: unknown) => void

const entries: Entry[] = [{ state: null, hash: "" }]
let cursor = 0
const listeners = new Map<string, Handler[]>()

const scope = globalThis as unknown as Record<string, any>
const win = scope.window as Record<string, any>
const loc = scope.location as { hash: string; href: string; replace?: (url: unknown) => void }
const base = "http://127.0.0.1/"

;(loc as Record<string, unknown>).replace = (url: unknown): void => {
  entries[cursor] = { state: entries[cursor].state, hash: hashOf(url) }
  syncLocation()
}

function hashOf(url: unknown): string {
  const text = String(url ?? "")
  const at = text.indexOf("#")
  return at < 0 ? "" : text.slice(at)
}

function syncLocation(): void {
  loc.hash = entries[cursor].hash
  loc.href = `${base}${entries[cursor].hash}`
}

function dispatch(type: string): void {
  for (const handler of [...(listeners.get(type) ?? [])]) handler({ type })
}

const fakeHistory = {
  get state() {
    return entries[cursor].state
  },
  get length() {
    return entries.length
  },
  pushState(state: Record<string, unknown> | null, _title: string, url: string): void {
    entries.splice(cursor + 1)
    entries.push({ state: state ?? null, hash: hashOf(url) })
    cursor = entries.length - 1
    syncLocation()
  },
  replaceState(state: Record<string, unknown> | null, _title: string, url: string): void {
    entries[cursor] = { state: state ?? null, hash: hashOf(url) }
    syncLocation()
  },
  back(): void {
    if (cursor <= 0) return
    cursor -= 1
    syncLocation()
    dispatch("popstate")
    dispatch("hashchange")
  },
  forward(): void {
    if (cursor >= entries.length - 1) return
    cursor += 1
    syncLocation()
    dispatch("popstate")
    dispatch("hashchange")
  },
  scrollRestoration: "manual",
}

scope.history = fakeHistory
win.history = fakeHistory
win.addEventListener = (type: string, handler: Handler): void => {
  const list = listeners.get(type) ?? []
  list.push(handler)
  listeners.set(type, list)
}
router.wireAddress()

function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settled()
  await settled()
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined })
}

function pressBack(): void {
  fire(nodes("work-back"), "click")
}

function focusItem(id: string): Record<string, unknown> {
  return {
    id,
    text: "返回上一页",
    title: "返回上一页",
    state: "open",
    updatedAt: "2026-12-15T03:00:00.000Z",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    revisions: [],
    actorState: "active",
    actorStatus: "idle",
    repo: "ctrl",
  }
}

function serveFocus(items: Array<Record<string, unknown>>): void {
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus")) return reply({ items })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    if (call.path.startsWith("/api/v1/jobs/")) return reply({ job: { id: JOB_ID, state: "running", task: "干点活" }, log: "", lines: 0 })
    return reply({})
  })
}

function coldStart(hash: string, depth: number | null): void {
  work.closeWork()
  drawer.closeFocusDetail()
  jobDrawer.closeJobDetail()
  entries.splice(0, entries.length, { state: depth === null ? null : { depth }, hash })
  cursor = 0
  syncLocation()
}

function entryDepth(at: number): number {
  const state = entries[at].state
  const value = state === null ? null : state.depth
  return typeof value === "number" ? value : -1
}

const RAIL_PAGES = ["focus", "memory", "observe", "settings"]

function railRows(): { rows: Record<string, FakeElement>; restore: () => void } {
  const rows: Record<string, FakeElement> = {}
  for (const name of RAIL_PAGES) {
    const row = fakeElement(`rail-${name}`, "button")
    row.dataset.workOpen = name
    row.setAttribute("aria-current", "false")
    rows[name] = row
  }
  const doc = (globalThis as Record<string, any>).document
  const original = doc.querySelectorAll
  doc.querySelectorAll = (selector: string) => (selector === "[data-work-open]" ? Object.values(rows) : [])
  appModule.wireWorkEntries()
  return {
    rows,
    restore: () => {
      doc.querySelectorAll = original
    },
  }
}

test("a cold deep link steps up to its list with the cold entry replaced, then leaves to the menu", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart(`#/focus/${FOCUS_ID}`, null)
  await router.applyAddress()
  assert.equal(drawer.isFocusDetailOpen(), true, "the cold link opens the detail")
  assert.equal(entries.length, 1, "a cold boot stands on one history entry")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus", "with nothing behind it the detail steps up to its list")
  assert.equal(drawer.isFocusDetailOpen(), false)
  assert.equal(nodes("focus-panel").hidden, false)
  assert.equal(entries.length, 1, "the step up replaces the cold entry instead of growing a stack")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "", "the list itself leaves to the menu")
  assert.equal(nodes("work").hidden, true)
  assert.equal(work.workOpen(), false)
  assert.equal(entries.length, 1, "no fallback press ever pushes a new entry")
})

test("a focus card opened from the memory page comes back to the memory page", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/memory", 0)
  await router.applyAddress()
  assert.equal(String(nodes("work-name").textContent), "记忆")
  work.openFocusRow(FOCUS_ID)
  await settleTwice()
  assert.equal(loc.hash, "#/focus", "the card opens the focus page")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/memory", "返回 lands on the page the card was clicked from")
  assert.deepEqual(work.addressState(), { page: "memory", id: null, sub: null })
  assert.equal(String(nodes("work-name").textContent), "记忆")
  assert.equal(entries.length, 2, "the stack is [memory, focus]")
  assert.equal(cursor, 0, "back stepped to the memory entry instead of pushing one")
})

test("a path two levels deep steps back one page per press", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/memory", 0)
  await router.applyAddress()
  work.openFocusRow(FOCUS_ID)
  drawer.openFocusDetail(FOCUS_ID)
  await settleTwice()
  assert.equal(loc.hash, `#/focus/${FOCUS_ID}`)
  assert.equal(entries.length, 3, "memory, focus, focus detail are three entries")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  assert.equal(drawer.isFocusDetailOpen(), false, "the first press leaves the detail")
  assert.equal(nodes("focus-panel").hidden, false)
  assert.equal(cursor, 1)
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/memory")
  assert.equal(String(nodes("work-name").textContent), "记忆")
  assert.equal(cursor, 0)
  assert.equal(entries.length, 3, "walking back never adds entries")
})

test("a focus agent conversation opened from the list comes back to the list", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/focus", 0)
  await router.applyAddress()
  const link = { dataset: { focusId: FOCUS_ID } }
  const event = {
    target: { closest: (selector: string) => (selector === ".focus-agent-link" ? link : null) },
    stopPropagation: () => undefined,
    preventDefault: () => undefined,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    button: 0,
  }
  for (const handler of documentHandlersOf("click")) handler(event)
  await settleTwice()
  assert.equal(loc.hash, `#/focus/${FOCUS_ID}/agent`, "the 对话 link opens the agent conversation address")
  assert.deepEqual(work.addressState(), { page: "focus", id: FOCUS_ID, sub: "agent" })
  assert.equal(nodes("focus-agent").hidden, false)
  assert.equal(entries.length, 2)
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus", "返回 lands back on the focus list")
  assert.deepEqual(work.addressState(), { page: "focus", id: null, sub: null })
  assert.equal(work.detailPage(), "")
  assert.equal(nodes("focus-panel").hidden, false)
  assert.equal(nodes("focus-agent").hidden, true)
  assert.equal(cursor, 0)
})

test("a native anchor step with no stamped state is adopted as one page and still walks back", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/focus", 0)
  await router.applyAddress()
  entries.splice(cursor + 1)
  entries.push({ state: null, hash: `#/focus/${FOCUS_ID}/agent` })
  cursor = entries.length - 1
  syncLocation()
  dispatch("hashchange")
  await settleTwice()
  assert.equal(work.addressState().sub, "agent", "the native hash change lands on the agent conversation")
  assert.equal(entryDepth(cursor), 1, "the arriving entry sits one step past the list")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  assert.equal(cursor, 0)
})

test("forward walks the same stack the back button left behind", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/memory", 0)
  await router.applyAddress()
  work.openFocusRow(FOCUS_ID)
  await settleTwice()
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/memory")
  fakeHistory.forward()
  await settleTwice()
  assert.equal(loc.hash, "#/focus", "a forward press replays the entry back took you off")
  assert.deepEqual(work.addressState(), { page: "focus", id: null, sub: null })
  assert.equal(cursor, 1)
})

test("a direct job address opens the job page and replaying it adds nothing", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart(`#/job/${JOB_ID}`, 0)
  await router.applyAddress()
  assert.equal(nodes("work").hidden, false)
  assert.equal(String(nodes("work-name").textContent), JOB_ID)
  assert.deepEqual(work.addressState(), { page: "job", id: JOB_ID, sub: null })
  assert.equal(loc.hash, `#/job/${JOB_ID}`)
  assert.equal(entries.length, 1)
  await router.applyAddress()
  assert.equal(entries.length, 1, "the same address never grows the stack")
  assert.equal(cursor, 0)
})

test("an old agent or worker link redirects to the focus list and leaves no dirty entry", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  for (const old of ["#/worker", `#/agent/${JOB_ID}`, "#/agent"]) {
    coldStart(old, 0)
    await router.applyAddress()
    assert.equal(loc.hash, "#/focus", `the old ${old} hash is replaced in place`)
    assert.equal(entries.length, 1, "the redirect never pushes a second entry")
    assert.equal(entries[0].hash, "#/focus", "the one entry now carries the focus address")
    assert.equal(entryDepth(0), 0, "the entry keeps its depth stamp")
    assert.equal(String(nodes("work-name").textContent), "focus")
    assert.deepEqual(work.addressState(), { page: "focus", id: null, sub: null })
    pressBack()
    await settleTwice()
    assert.equal(loc.hash, "", "back from the redirected page leaves to the menu")
    assert.equal(entries.length, 1, "no old entry trails the stack")
  }
})

test("an old worker link revisited at depth keeps that depth instead of inflating it", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/worker", 2)
  await router.applyAddress()
  assert.equal(loc.hash, "#/focus")
  assert.equal(entryDepth(0), 2, "the arriving depth survives the redirect")
  assert.equal(entries.length, 1)
  assert.equal(cursor, 0)
})

test("opening a job from the focus list writes the job address and back returns to focus", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("#/focus", 0)
  await router.applyAddress()
  assert.equal(nodes("focus-panel").hidden, false)
  jobDrawer.openJobDetail(JOB_ID)
  await settleTwice()
  assert.equal(loc.hash, `#/job/${JOB_ID}`, "the worker row writes the job address")
  assert.deepEqual(work.addressState(), { page: "job", id: JOB_ID, sub: null })
  assert.equal(entries.length, 2)
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  assert.equal(nodes("focus-panel").hidden, false)
  assert.equal(cursor, 0)
})

test("the back button walks history at every width, with no width branch of its own", () => {
  const back = moduleSlice("work.js", "function canStepBack()", "function ensureWired()")
  assert.match(back, /history\.back\(\)/, "back is the browser history")
  assert.doesNotMatch(back, /matchMedia|innerWidth|media\(|PHONE_QUERY/, "phone and desktop share the one walk")
  const ladder = moduleSlice("work.js", "function backUp()", "function backOut()")
  assert.match(ladder, /addressReplace = true/, "the cold fallback replaces its entry")
  assert.match(ladder, /if \(closeDetail\(\)\) return/, "the cold fallback leaves a detail first")
  assert.match(ladder, /closeWork\(\)/, "then leaves the page to the menu")
  assert.match(moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress("), /adoptHistory\(\)/, "every replay adopts the entry it stands on")
  assert.ok(store.state.auth.locked === false, "the replay runs unlocked")
})

test("switching pages from the rail resets the stack, so back leaves straight to the menu", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  work.openWork("focus", { root: true })
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  assert.equal(entries.length, 1, "the rail replaces the entry it stands on")
  assert.equal(entryDepth(0), 0, "a rail page is a fresh root")
  work.openWork("memory", { root: true })
  await settleTwice()
  assert.equal(loc.hash, "#/memory")
  assert.equal(String(nodes("work-name").textContent), "记忆")
  assert.equal(entries.length, 1, "a second rail switch still stands on one root entry")
  assert.equal(entryDepth(0), 0)
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "", "back from a rail-opened page lands on the menu, not on the page before")
  assert.equal(nodes("work").hidden, true)
  assert.equal(work.workOpen(), false)
  assert.equal(entries.length, 1, "leaving to the menu never grows the stack")
})

test("a rail switch keeps the ladder below it and still bottoms out at the menu", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  work.openWork("focus", { root: true })
  await settleTwice()
  work.openWork("memory", { root: true })
  await settleTwice()
  assert.equal(loc.hash, "#/memory")
  work.openFocusRow(FOCUS_ID)
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  drawer.openFocusDetail(FOCUS_ID)
  await settleTwice()
  assert.equal(loc.hash, `#/focus/${FOCUS_ID}`)
  assert.equal(entries.length, 3, "the rail root plus the card and detail steps")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/focus")
  assert.equal(drawer.isFocusDetailOpen(), false, "the first press leaves the detail")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "#/memory", "the card still returns to the memory page it opened from")
  assert.equal(String(nodes("work-name").textContent), "记忆")
  pressBack()
  await settleTwice()
  assert.equal(loc.hash, "", "the rail root bottoms out at the menu")
  assert.equal(work.workOpen(), false)
  assert.equal(entries.length, 3, "the bottom exits to the menu without growing the stack")
})

test("a second click on the open rail row collapses the page and clears its address", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  const rail = railRows()
  try {
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(loc.hash, "#/focus", "the first click opens its page")
    assert.equal(nodes("work").hidden, false)
    assert.equal(rail.rows.focus.getAttribute("aria-current"), "page")
    assert.equal(entries.length, 1)
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(loc.hash, "", "collapsing the page clears the page address")
    assert.equal(nodes("work").hidden, true)
    assert.equal(work.workOpen(), false)
    assert.equal(work.addressState().page, "")
    assert.equal(rail.rows.focus.getAttribute("aria-current"), "false")
    assert.equal(entries.length, 1, "collapsing replaces the root entry instead of growing the stack")
    assert.equal(entryDepth(0), 0, "the menu is a fresh root")
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(loc.hash, "#/focus", "a third click opens the page again")
    assert.equal(nodes("work").hidden, false)
    assert.equal(entries.length, 1)
  } finally {
    rail.restore()
  }
})

test("the rail still switches pages and each open row collapses only its own page", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  const rail = railRows()
  try {
    fire(rail.rows.focus, "click")
    await settleTwice()
    fire(rail.rows.memory, "click")
    await settleTwice()
    assert.equal(loc.hash, "#/memory")
    assert.equal(String(nodes("work-name").textContent), "记忆")
    assert.equal(rail.rows.memory.getAttribute("aria-current"), "page")
    assert.equal(rail.rows.focus.getAttribute("aria-current"), "false")
    assert.equal(entries.length, 1, "switching pages still replaces the root entry")
    fire(rail.rows.memory, "click")
    await settleTwice()
    assert.equal(loc.hash, "")
    assert.equal(work.workOpen(), false)
    assert.equal(entries.length, 1)
    pressBack()
    await settleTwice()
    assert.equal(loc.hash, "", "the entry below the collapsed menu is still the menu")
    assert.equal(work.workOpen(), false)
  } finally {
    rail.restore()
  }
})

test("collapsing an open row closes its detail and leaves no stale entry behind", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  const rail = railRows()
  try {
    fire(rail.rows.focus, "click")
    await settleTwice()
    drawer.openFocusDetail(FOCUS_ID)
    await settleTwice()
    assert.equal(loc.hash, `#/focus/${FOCUS_ID}`)
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(drawer.isFocusDetailOpen(), false)
    assert.equal(work.workOpen(), false)
    assert.equal(loc.hash, "")
    assert.equal(entries.length, 2, "collapsing replaces the detail entry and pushes nothing new")
    assert.equal(entries[1].hash, "", "the entry it stands on now carries the menu address")
    assert.equal(entryDepth(1), 0)
  } finally {
    rail.restore()
  }
})

test("on a phone the open row returns the drawer to its menu", async () => {
  serveFocus([focusItem(FOCUS_ID)])
  await (app.refreshFocus() as Promise<boolean>)
  coldStart("", 0)
  await router.applyAddress()
  const aside = nodes("aside")
  const scroll = fakeElement("phone-scroll")
  scroll.className = "aside-scroll"
  aside.appendChild(scroll)
  const workNode = ensureElement("work")
  const body = nodes("body")
  const phone = win.matchMedia("(max-width: 919px)")
  phone.matches = true
  body.classList.add("panel-open")
  const rail = railRows()
  try {
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(aside.dataset.view, "work", "the page parks inside the drawer")
    assert.equal(workNode.hidden, false)
    assert.equal(loc.hash, "#/focus")
    fire(rail.rows.focus, "click")
    await settleTwice()
    assert.equal(aside.dataset.view, undefined, "the drawer shows its menu again")
    assert.equal(workNode.hidden, true)
    assert.equal(body.classList.contains("panel-open"), true, "the drawer stays open on its menu")
    assert.equal(loc.hash, "")
    assert.equal(rail.rows.focus.getAttribute("aria-current"), "false")
    assert.equal(entries.length, 1)
    assert.equal(entryDepth(0), 0)
  } finally {
    phone.matches = false
    body.classList.remove("panel-open")
    rail.restore()
    aside.children = aside.children.filter((child) => child !== scroll)
    scroll.children = scroll.children.filter((child) => child !== workNode)
    workNode.parentElement = null
  }
})

test("the back button shows no 返回菜单 hint, only a neutral accessible name", () => {
  const html = readFileSync(path.join(webDir, "index.html"), "utf8")
  const workSource = moduleText("work.js")
  const backHtml = /<button[^>]*id="work-back"[^>]*>/.exec(html)?.[0] ?? ""
  assert.match(backHtml, /aria-label="返回"/, "the back control keeps a neutral name for assistive tech")
  assert.doesNotMatch(backHtml, /title=/, "it carries no hover tooltip")
  assert.doesNotMatch(html + workSource, /返回菜单|返回列表/, "no label claims a fixed destination")
  assert.doesNotMatch(workSource, /\.title\s*=/, "work.js never writes a tooltip onto the back button")
})
