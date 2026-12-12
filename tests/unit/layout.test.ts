import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  BREAKPOINTS,
  ESCAPE_ORDER,
  back,
  canPreempt,
  close,
  createView,
  detailOpen,
  detailSpec,
  detailsOf,
  ensureSheetOpen,
  enterDetail,
  enterPage,
  levelOf,
  layersOf,
  mountPhone,
  nextEscapeTarget,
  pageOpen,
  pageSpec,
  pages,
  phonePlacement,
  registerDetail,
  registerPage,
  sheetOpen,
  surfacesFor,
} from "../../src/web/public/layout.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const source = readFileSync(path.join(repoRoot, "src/web/public/layout.js"), "utf8")

test("escape order is derived from the level containment, detail first", () => {
  assert.deepEqual(ESCAPE_ORDER, ["detail", "work", "panel"])
  assert.equal(nextEscapeTarget({ detail: true, work: true, panel: true }), "detail")
  assert.equal(nextEscapeTarget({ work: true, panel: true }), "work")
  assert.equal(nextEscapeTarget({ panel: true }), "panel")
  assert.equal(nextEscapeTarget({}), null)
  assert.equal(nextEscapeTarget(undefined), null)
  assert.equal(levelOf(createView({ panel: true, page: "focus", detail: "f-1" })), "detail")
  assert.equal(levelOf(createView({ panel: true, page: "focus" })), "work")
  assert.equal(levelOf(createView({ panel: true })), "panel")
  assert.equal(levelOf(createView()), null)
})

test("surfaces land by width at the two phone breaks", () => {
  assert.equal(BREAKPOINTS.phone, 919)
  assert.equal(BREAKPOINTS.sheet, 900)
  assert.deepEqual(surfacesFor(390), {
    phone: true,
    autoOpenSheet: true,
    rail: "sheet",
    work: "in-sheet",
    sheet: true,
  })
  assert.equal(surfacesFor(900).phone, true)
  assert.equal(surfacesFor(900).autoOpenSheet, true)
  assert.equal(surfacesFor(901).phone, true)
  assert.equal(surfacesFor(901).autoOpenSheet, false)
  assert.equal(surfacesFor(919).phone, true)
  assert.equal(surfacesFor(920).phone, false)
  assert.equal(surfacesFor(920).rail, "column")
  assert.equal(surfacesFor(920).work, "column")
  assert.equal(surfacesFor(920).sheet, false)
  assert.equal(surfacesFor(1720).autoOpenSheet, false)
})

test("a new page is one registration, and its details stay on that page", () => {
  const order = ["focus", "worker", "changes", "memory", "observe", "settings"]
  const titles: Record<string, string> = {
    focus: "focus",
    worker: "worker",
    changes: "变更",
    memory: "记忆",
    observe: "观测",
    settings: "设置",
  }
  for (const name of order) assert.notEqual(registerPage(name, { title: titles[name] }), null)
  assert.deepEqual(pages(), order)
  assert.equal(pageSpec("focus")?.title, "focus")
  assert.equal(pageSpec("changes")?.title, "变更")
  assert.equal(pageSpec("missing"), null)
  assert.equal(registerPage(""), null)
  assert.equal(registerPage("   "), null)

  assert.notEqual(registerDetail("focus", "focus", { list: "focus-panel", host: "focus-detail" }), null)
  assert.notEqual(registerDetail("worker", "job", { list: "worker-panel", host: "job-detail" }), null)
  assert.notEqual(registerDetail("changes", "proposal", { list: "proposal-panel", host: "proposal-detail" }), null)
  assert.notEqual(registerDetail("changes", "timeline", { list: "proposal-panel", host: "timeline-detail" }), null)
  assert.deepEqual(detailsOf("changes"), ["proposal", "timeline"])
  assert.deepEqual(detailsOf("focus"), ["focus"])
  assert.equal(detailSpec("timeline")?.host, "timeline-detail")
  assert.equal(detailSpec("missing"), null)
  assert.equal(registerDetail("missing", "x"), null)
})

test("enter, back and close move one level at a time without mutating the view", () => {
  const menu = createView()
  assert.equal(pageOpen(menu), false)
  assert.equal(detailOpen(menu), false)
  assert.equal(sheetOpen(menu), false)

  const page = enterPage(menu, "focus")
  assert.deepEqual(page, { panel: false, page: "focus", detail: null })
  assert.equal(levelOf(page), "work")
  assert.equal(menu.page, null)

  const detail = enterDetail(page, "f-1")
  assert.deepEqual(detail, { panel: false, page: "focus", detail: "f-1" })
  assert.equal(levelOf(detail), "detail")
  assert.equal(nextEscapeTarget(layersOf(detail)), "detail")

  assert.equal(levelOf(enterPage(detail, "focus")), "detail")
  assert.equal(levelOf(enterPage(detail, "worker")), "work")

  const list = back(detail)
  assert.equal(levelOf(list), "work")
  assert.equal(list.detail, null)
  const rail = back(list)
  assert.equal(levelOf(rail), null)
  assert.deepEqual(back(rail), rail)

  const sheet = createView({ panel: true, page: "focus" })
  assert.equal(levelOf(sheet), "work")
  assert.deepEqual(close(createView({ panel: true, page: "focus", detail: "f-1" })), {
    panel: true,
    page: "focus",
    detail: null,
  })
  assert.deepEqual(close(sheet), { panel: true, page: null, detail: null })
  assert.deepEqual(close(createView({ panel: true })), { panel: false, page: null, detail: null })
  assert.deepEqual(close(createView()), { panel: false, page: null, detail: null })
})

test("only the phone mount and the auto sheet live in the placement plan", () => {
  assert.equal(mountPhone({ phone: true }), true)
  assert.equal(mountPhone({ phone: false }), false)
  assert.equal(mountPhone({ work: "in-sheet" }), true)
  assert.equal(mountPhone({ work: "column" }), false)
  assert.equal(mountPhone(null), false)
  assert.equal(ensureSheetOpen({ autoOpenSheet: true }, createView()), true)
  assert.equal(ensureSheetOpen({ autoOpenSheet: true }, createView({ panel: true })), false)
  assert.equal(ensureSheetOpen({ autoOpenSheet: false }, createView()), false)
  assert.deepEqual(phonePlacement({ phone: true, autoOpenSheet: true }, createView()), { mount: true, openSheet: true })
  assert.deepEqual(phonePlacement({ phone: true, autoOpenSheet: true }, createView({ panel: true })), {
    mount: true,
    openSheet: false,
  })
  assert.deepEqual(phonePlacement({ phone: false, autoOpenSheet: false }, createView()), { mount: false, openSheet: false })
})

test("auth is the only surface allowed to preempt the navigation surface", () => {
  assert.equal(canPreempt("auth"), true)
  for (const kind of ["preview", "user", "job", "proposal", "work", "sheet", "", null, undefined]) {
    assert.equal(canPreempt(kind), false)
  }
})

test("layout.js is a pure module with no imports and no ambient surface", () => {
  assert.doesNotMatch(source, /\bdocument\b|\bwindow\b|\bglobalThis\b/)
  assert.doesNotMatch(source, /^import\s/m)
  assert.doesNotMatch(source, /createElement|addEventListener|querySelector|classList/)
})
