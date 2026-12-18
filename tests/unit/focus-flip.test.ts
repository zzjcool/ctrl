import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, isElement, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const flip = (await import(new URL("../../src/web/public/focus-flip.js", import.meta.url).href)) as Record<string, any>
const unread = (await import(new URL("../../src/web/public/focus-unread.js", import.meta.url).href)) as Record<string, any>

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const questionCss = readFileSync(path.join(webDir, "focus-question.css"), "utf8")
const flipSource = readFileSync(path.join(webDir, "focus-flip.js"), "utf8")
const focusSource = readFileSync(path.join(webDir, "focus.js"), "utf8")
const cardSource = readFileSync(path.join(webDir, "focus-card.js"), "utf8")

const scope = globalThis as unknown as Record<string, any>
const reduced = scope.window.matchMedia("(prefers-reduced-motion: reduce)") as { matches: boolean }

type Box = { left: number; top: number; width: number; height: number }

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function rowsOf(listId: string): FakeElement[] {
  return (nodes(listId).children as unknown[]).filter(isElement)
}

function resetLists(): void {
  for (const id of ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-unread", "focus-done-list", "focus-answered-list"]) {
    nodes(id).children.length = 0
  }
}

function resetDone(): void {
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
}

function focusItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-flip",
    title: "固定卡片的 id",
    text: "让状态变化时从旧位置滑过去",
    state: "doing",
    updatedAt: "2026-12-18T08:00:00.000Z",
    parent: null,
    children: [],
    jobs: [],
    ...extra,
  }
}

async function paint(items: Array<Record<string, unknown>>, done: Array<Record<string, unknown>> = []): Promise<void> {
  resetDone()
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: done, total: done.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) {
      return reply({ items, unreadCount: items.filter((item) => item.unread === true).length, finishedTotal: done.length })
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the panel painted")
}

function firstPaint(items: Array<Record<string, unknown>>, done: Array<Record<string, unknown>> = []): Promise<void> {
  resetLists()
  return paint(items, done)
}

function spyAnimate(row: FakeElement): Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }> {
  const calls: Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }> = []
  row.animate = ((frames: Array<Record<string, string>>, options: Record<string, unknown>) => {
    calls.push({ frames, options })
    return { finished: Promise.resolve(), cancel: () => undefined }
  }) as unknown as FakeElement["animate"]
  return calls
}

function sequenceRect(row: FakeElement, first: Box, second: Box): void {
  let calls = 0
  row.getBoundingClientRect = () => {
    calls += 1
    return calls === 1 ? { ...first } : { ...second }
  }
}

function fixedRect(row: FakeElement, box: Box): void {
  row.getBoundingClientRect = () => ({ ...box })
}

function box(left: number, top: number, width: number, height: number): Box {
  return { left, top, width, height }
}

function fakeNode(key: string, boxOf: () => Box, calls: Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }>): Record<string, any> {
  const node: Record<string, any> = {
    dataset: { focusId: key, id: key },
    isConnected: true,
    getBoundingClientRect: () => ({ ...boxOf() }),
    animate: (frames: Array<Record<string, string>>, options: Record<string, unknown>) => {
      calls.push({ frames, options })
      return { finished: Promise.resolve(), cancel: () => undefined }
    },
  }
  return node
}

test("a card keeps one DOM node by focusId when it moves from running to unread", async () => {
  const id = "flip-move"
  await firstPaint([focusItem({ id, state: "doing" })])
  const runRow = rowsOf("focus-run")[0] as FakeElement
  assert.equal(runRow.dataset.focusId, id, "the running card carries its stable focusId")
  const calls = spyAnimate(runRow)
  sequenceRect(runRow, box(8, 120, 320, 96), box(8, 420, 320, 96))
  await paint([
    focusItem({
      id,
      state: "done",
      unread: true,
      noticeSeq: 12,
      noticeSummary: "交付了",
      deliveredAt: "2026-12-18T08:10:00.000Z",
    }),
  ])
  const unreadRow = rowsOf("focus-unread").find((row) => row.dataset.id === id) as FakeElement
  assert.ok(unreadRow, "the delivered card lands in the unread group")
  assert.equal(unreadRow, runRow, "the same DOM node follows the focusId across groups")
  assert.equal(unreadRow.dataset.focusId, id)
  assert.equal(unreadRow.dataset.state, "done")
  assert.equal(rowsOf("focus-run").length, 0)
  const moved = calls.find((call) => String(call.frames[0]?.transform ?? "").startsWith("translate("))
  assert.ok(moved, "the reused node plays a FLIP translate from its old rect")
  assert.equal(moved.frames[0]?.transform, "translate(0px, -300px)")
  assert.equal(moved.frames[1]?.transform, "none")
  assert.equal(moved.options.fill, "backwards")
  assert.equal(moved.options.duration, 220)
  assert.match(String(moved.options.easing), /cubic-bezier/u)
})

test("reordered cards keep their nodes and each moves from its old position", async () => {
  const left = focusItem({ id: "flip-order-a", title: "甲", state: "doing" })
  const right = focusItem({ id: "flip-order-b", title: "乙", state: "doing" })
  await firstPaint([left, right])
  const [firstRow, secondRow] = rowsOf("focus-run") as [FakeElement, FakeElement]
  const firstCalls = spyAnimate(firstRow)
  const secondCalls = spyAnimate(secondRow)
  sequenceRect(firstRow, box(8, 100, 320, 80), box(8, 300, 320, 80))
  sequenceRect(secondRow, box(8, 300, 320, 80), box(8, 100, 320, 80))
  await paint([{ ...right, title: "乙改" }, left])
  const nextRows = rowsOf("focus-run")
  assert.equal(nextRows[0], secondRow, "the reordered first card is the same node")
  assert.equal(nextRows[1], firstRow, "the reordered second card is the same node")
  assert.equal(firstRow.querySelector(".focus-title")?.textContent, "甲", "unchanged content stays on the node")
  assert.equal(secondRow.querySelector(".focus-title")?.textContent, "乙改", "changed content patches the same node")
  assert.equal(firstCalls[0]?.frames[0]?.transform, "translate(0px, -200px)")
  assert.equal(secondCalls[0]?.frames[0]?.transform, "translate(0px, 200px)")
})

test("a poll with the same card position does not trigger any movement", async () => {
  const id = "flip-still"
  await firstPaint([focusItem({ id, state: "doing" })])
  const row = rowsOf("focus-run")[0] as FakeElement
  const calls = spyAnimate(row)
  fixedRect(row, box(8, 100, 320, 80))
  await paint([focusItem({ id, state: "doing" })])
  assert.equal(rowsOf("focus-run")[0], row, "the unchanged card keeps its node")
  assert.equal(calls.length, 0, "no animation runs when the rect did not move")
})

test("prefers-reduced-motion skips the FLIP movement", async () => {
  const id = "flip-reduced"
  await firstPaint([focusItem({ id, state: "doing" })])
  const row = rowsOf("focus-run")[0] as FakeElement
  const calls = spyAnimate(row)
  sequenceRect(row, box(8, 100, 320, 80), box(8, 360, 320, 80))
  reduced.matches = true
  try {
    await paint([
      focusItem({
        id,
        state: "done",
        unread: true,
        noticeSeq: 4,
        deliveredAt: "2026-12-18T08:20:00.000Z",
      }),
    ])
  } finally {
    reduced.matches = false
  }
  assert.equal(rowsOf("focus-unread")[0], row, "reduced motion still reuses the node")
  assert.equal(calls.length, 0, "reduced motion skips the WAAPI flight")
})

test("acking an unread card removes it for good without flying it back", async () => {
  const id = "flip-ack"
  const delivered = focusItem({
    id,
    state: "done",
    unread: true,
    noticeSeq: 8,
    noticeSummary: "已经交付",
    deliveredAt: "2026-12-18T08:30:00.000Z",
  })
  await firstPaint([delivered])
  const row = rowsOf("focus-unread")[0] as FakeElement
  const calls = spyAnimate(row)
  sequenceRect(row, box(8, 100, 320, 80), box(8, 500, 320, 80))
  assert.equal(unread.beginFocusAck(id), true, "the local ack ledger records the click")
  const stale = focusItem({
    id,
    state: "done",
    unread: true,
    noticeSeq: 8,
    noticeSummary: "已经交付",
    deliveredAt: "2026-12-18T08:30:00.000Z",
  })
  await paint([stale])
  assert.equal(rowsOf("focus-unread").length, 0, "a stale unread poll never brings the card back")
  assert.equal(rowsOf("focus-list").length, 0)
  assert.equal(calls.length, 0, "no FLIP animation resurrects the acked card")
})

test("the WAAPI flip moves only transform and never fades a card fill", () => {
  const rule = /\.focus-item\[data-card="large"\]\s*\{([^}]*)\}/u.exec(questionCss)?.[1] ?? ""
  assert.match(rule, /background:\s*var\(--card-bg\)/u, "the large card paints its fill from the first frame")
  assert.doesNotMatch(rule, /animation:/u, "the card shell still has no CSS entrance animation")
  assert.doesNotMatch(flipSource, /opacity/u, "the FLIP script never animates opacity")
  assert.match(focusSource, /row\.dataset\.focusId/u)
  assert.match(cardSource, /row\.dataset\.focusId/u)
})

test("capture and play compute a FLIP from old to new coordinates", () => {
  let current = box(10, 100, 300, 80)
  const calls: Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }> = []
  const node = fakeNode("flip-pure", () => current, calls)
  const list = { children: [node] }
  const before = flip.captureFocusRects({ focusRun: list })
  current = box(10, 420, 300, 80)
  flip.playFocusFlip(before, { focusRun: list })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.frames[0]?.transform, "translate(0px, -320px)")
  assert.equal(calls[0]?.frames[1]?.transform, "none")
  current = box(10, 420, 300, 80)
  flip.playFocusFlip(flip.captureFocusRects({ focusRun: list }), { focusRun: list })
  assert.equal(calls.length, 1, "a same-position play stays still")
})

test("a newly seen card gets a transform-only entry and no opacity fade", () => {
  let current = box(10, 40, 300, 80)
  const calls: Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }> = []
  const node = fakeNode("flip-entry", () => current, calls)
  const list = { children: [node] }
  flip.playFocusFlip(new Map(), { focusRun: list })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.frames[0]?.transform, "scale(0.985)")
  assert.equal(calls[0]?.frames[1]?.transform, "none")
  assert.equal(JSON.stringify(calls[0]?.frames).includes("opacity"), false)
})

test("reduced motion also skips the pure play step", () => {
  let current = box(10, 100, 300, 80)
  const calls: Array<{ frames: Array<Record<string, string>>; options: Record<string, unknown> }> = []
  const node = fakeNode("flip-reduced-pure", () => current, calls)
  const list = { children: [node] }
  const before = flip.captureFocusRects({ focusRun: list })
  current = box(10, 300, 300, 80)
  reduced.matches = true
  try {
    flip.playFocusFlip(before, { focusRun: list })
    flip.playFocusFlip(new Map(), { focusRun: { children: [fakeNode("flip-reduced-entry", () => current, calls)] } })
  } finally {
    reduced.matches = false
  }
  assert.equal(calls.length, 0)
})
