import assert from "node:assert/strict"
import { test } from "node:test"
import {
  element,
  flatText,
  flushTimers,
  loadApp,
  reply,
  requests,
  resetRequests,
  resetTimers,
  resetWrites,
  respondWith,
  watchLog,
  watchWrites,
  type FakeElement,
} from "./app-module.ts"

const app = await loadApp()
const stageModule = (await import(new URL("../../src/web/public/focus-stage.js", import.meta.url).href)) as Record<string, any>
const infoModule = (await import(new URL("../../src/web/public/focus-detail-info.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>

const FOCUS_ID = "foc-stage-replay"
const STAGES = ["复现重播", "幂等修复", "验证上线"]
const OLD_NOW = "2026-12-20T01:00:00.000Z"
const NEW_NOW = "2026-12-20T01:05:00.000Z"

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) {
    handler({ target: node, preventDefault: () => undefined, stopPropagation: () => undefined, ...event })
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleAsync(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await settle()
}

function findAll(node: FakeElement, className: string): FakeElement[] {
  const hits: FakeElement[] = []
  if (node.className.split(" ").includes(className)) hits.push(node)
  for (const child of node.children as FakeElement[]) {
    if (!child || typeof child.className !== "string") continue
    hits.push(...findAll(child, className))
  }
  return hits
}

function find(node: FakeElement, className: string): FakeElement | undefined {
  return findAll(node, className)[0]
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    title: "stage 重播",
    text: "检查轮询是否重播动画",
    state: "doing",
    updatedAt: OLD_NOW,
    actorState: "active",
    actorStatus: "running",
    stages: STAGES,
    stageCurrent: STAGES[0],
    stageSummary: "初始摘要",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    ...extra,
  }
}

function eventView(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...item(), goal: "## 目标\n\n- 修复重播", usage: { steps: 2, promptTokens: 1000, completionTokens: 100, cachedTokens: 0 }, model: "test-model", messages: [], activity: [], ...extra }
}

function eventGets(): number {
  return requests.filter((call) => call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)).length
}

class FakeEventSource {
  static open: FakeEventSource[] = []
  url: string
  closed = false
  handlers = new Map<string, Array<(event: Record<string, unknown>) => void>>()
  constructor(url: string) {
    this.url = url
    FakeEventSource.open.push(this)
  }
  addEventListener(type: string, handler: (event: Record<string, unknown>) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }
  emit(type: string, data: string): void {
    for (const handler of this.handlers.get(type) ?? []) handler({ data })
  }
  close(): void {
    this.closed = true
  }
}

async function openDetail(view: Record<string, unknown> = eventView(), items: Array<Record<string, unknown>> = [item()]): Promise<FakeEventSource> {
  drawer.closeFocusDetail()
  resetRequests()
  FakeEventSource.open = []
  const scope = globalThis as unknown as Record<string, any>
  scope.window.EventSource = FakeEventSource
  store.state.focus = items.map((entry) => ({ ...entry }))
  store.state.focusLoaded = true
  store.state.focusError = false
  respondWith((call) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) return reply(view)
    if (call.path.startsWith("/api/v1/focus")) return reply({ items })
    if (call.path.startsWith("/api/v1/questions")) return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  await (app.refreshFocus() as Promise<boolean>)
  resetRequests()
  const listIds = ["focus-wait", "focus-run", "focus-review", "focus-list", "focus-unread"]
  const list = listIds.map((id) => nodes(id)).find((entry) => (entry.children as FakeElement[]).some((child) => child.dataset.id === FOCUS_ID))
  assert.ok(list, "focus row exists")
  const row = (list.children as FakeElement[]).find((entry) => entry.dataset.id === FOCUS_ID) as FakeElement
  assert.ok(row, "focus row found")
  fire(list, "click", { target: row })
  await settleAsync()
  const source = FakeEventSource.open.at(-1)
  assert.ok(source, "detail stream opened")
  return source
}

test("detailData keeps newer source fields and does not roll back to a stale view", () => {
  const source = item({
    updatedAt: NEW_NOW,
    stages: ["新一", "新二"],
    stageCurrent: "新二",
    stageSummary: "新摘要",
    goal: "新目标",
    deliverable: "新交付",
    checks: [],
    evidence: [],
    actorStatus: "running",
  })
  const stale = eventView({
    updatedAt: OLD_NOW,
    stages: ["旧一", "旧二"],
    stageCurrent: "旧一",
    stageSummary: "旧摘要",
    goal: "旧目标",
    deliverable: "旧交付",
    checks: [{ kind: "command", label: "旧检查", run: "old" }],
    evidence: ["旧证据"],
    actorState: "done",
    actorStatus: "hibernated",
  })
  const merged = infoModule.detailData(source, stale) as Record<string, any>
  assert.deepEqual(merged.stages, ["新一", "新二"])
  assert.equal(merged.stageCurrent, "新二")
  assert.equal(merged.stageSummary, "新摘要")
  assert.equal(merged.goal, "新目标")
  assert.equal(merged.deliverable, "新交付")
  assert.deepEqual(merged.checks, [])
  assert.deepEqual(merged.evidence, [])
  assert.equal(merged.actorState, "active")
  assert.equal(merged.actorStatus, "running")
  const sameTime = infoModule.detailData(item(), eventView({ stages: ["视图一", "视图二"], stageCurrent: "视图二" })) as Record<string, any>
  assert.deepEqual(sameTime.stages, ["视图一", "视图二"])
  assert.equal(sameTime.stageCurrent, "视图二")
})

test("stage enter animation clears data-enter after the peek window", () => {
  resetTimers()
  const wrap = stageModule.focusStageEl(item()) as FakeElement
  assert.equal(wrap.dataset.enter, "1")
  flushTimers(1100)
  assert.equal(wrap.dataset.enter, undefined)
})

test("identical detail polling performs no header writes and keeps the stage node and tooltip", async () => {
  const source = await openDetail()
  const body = nodes("focus-detail-body")
  const box = body.querySelector(".focus-detail-sections") as FakeElement
  const sections = (box.children as FakeElement[]).slice()
  const progress = box.querySelector(".focus-detail-progress") as FakeElement
  const stage = box.querySelector(".focus-stage") as FakeElement
  const stagesBox = stage.parentElement as FakeElement
  const segs = findAll(stage, "focus-stage-seg")
  fire(segs[0], "click", { target: segs[0] })
  assert.equal(segs[0].classList.contains("is-tip"), true)
  watchWrites("focus-detail-badge", ["textContent", "className", "hidden"])
  watchWrites("focus-detail-title", ["textContent", "className", "hidden", "innerHTML"])
  resetWrites()
  const before = eventGets()
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "same" }))
  await settleAsync()
  assert.equal(eventGets(), before + 1)
  assert.deepEqual(watchLog(), [], "identical data leaves the header untouched")
  assert.deepEqual((box.children as FakeElement[]).slice(), sections, "section nodes stay in place")
  assert.equal(box.querySelector(".focus-detail-progress"), progress)
  assert.equal(box.querySelector(".focus-stage"), stage)
  assert.equal(stage.parentElement, stagesBox)
  assert.equal(segs[0].classList.contains("is-tip"), true, "open tooltip survives an unchanged poll")
  drawer.closeFocusDetail()
})

test("progress patch updates summary and meta while preserving the live stage bar", async () => {
  const source = await openDetail()
  const body = nodes("focus-detail-body")
  const box = body.querySelector(".focus-detail-sections") as FakeElement
  const progress = box.querySelector(".focus-detail-progress") as FakeElement
  const stage = box.querySelector(".focus-stage") as FakeElement
  const stagesBox = stage.parentElement as FakeElement
  const segs = findAll(stage, "focus-stage-seg")
  fire(segs[0], "click", { target: segs[0] })
  flushTimers(1100)
  assert.equal(stage.dataset.enter, undefined)
  respondWith((call) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) {
      return reply(eventView({ stageSummary: "更新后的摘要", usage: { steps: 4, promptTokens: 2000, completionTokens: 300, cachedTokens: 0 } }))
    }
    return reply({})
  })
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "summary" }))
  await settleAsync()
  assert.equal(box.querySelector(".focus-detail-progress"), progress, "progress section is patched in place")
  assert.equal(box.querySelector(".focus-stage"), stage, "stage bar node is reused")
  assert.equal(stage.parentElement, stagesBox, "stage bar is not moved out of its parent")
  assert.equal(stage.dataset.enter, undefined, "summary update does not replay stage enter")
  const summary = progress.querySelector(".focus-detail-stage-summary") as FakeElement | null
  assert.ok(summary && String(summary.innerHTML).includes("更新后的摘要"))
  assert.ok(flatText(box).includes("2.3k Token"))
  assert.equal(segs[0].classList.contains("is-tip"), true, "tooltip remains open while summary patches")
  drawer.closeFocusDetail()
})

test("a real stage change draws one new animated bar and later identical polls stay quiet", async () => {
  const source = await openDetail()
  const body = nodes("focus-detail-body")
  const oldStage = body.querySelector(".focus-stage") as FakeElement
  flushTimers(1100)
  assert.equal(oldStage.dataset.enter, undefined)
  respondWith((call) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) {
      return reply(eventView({ stageCurrent: STAGES[1], stageSummary: "进入第二步", updatedAt: NEW_NOW }))
    }
    return reply({})
  })
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "advance" }))
  await settleAsync()
  const changed = body.querySelector(".focus-stage") as FakeElement
  assert.notEqual(changed, oldStage, "stage advance draws a new bar")
  assert.equal(changed.dataset.enter, "1")
  assert.equal(findAll(changed, "focus-stage-seg")[1].classList.contains("is-peek"), true)
  assert.equal(body.querySelector(".focus-detail-stage-status")?.classList.contains("is-roll"), true)
  assert.ok(flatText(body).includes("33%"))
  const newNow = changed.parentElement?.querySelector(".focus-stage-name")?.textContent
  assert.equal(newNow, STAGES[1])
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "same-after-advance" }))
  await settleAsync()
  assert.equal(body.querySelector(".focus-stage"), changed, "same-stage poll keeps the new bar")
  flushTimers(1100)
  assert.equal(changed.dataset.enter, undefined, "the advance animation clears after one shot")
  drawer.closeFocusDetail()
})

test("bursty SSE frames coalesce into one in-flight request and apply the latest follow-up", async () => {
  const source = await openDetail()
  const pending: Array<{ resolve: (payload: Record<string, unknown>) => void }> = []
  respondWith((call) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) {
      return new Promise((resolve) => pending.push({ resolve: () => resolve(reply(eventView({ goal: "## 最新目标\n\n- 已同步" }))) }))
    }
    return reply({})
  })
  const before = eventGets()
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "one" }))
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "two" }))
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "three" }))
  await settleAsync()
  assert.equal(eventGets(), before + 1, "burst frames share one in-flight request")
  assert.equal(pending.length, 1)
  pending[0].resolve({})
  await settleAsync()
  assert.equal(eventGets(), before + 2, "queued frames trigger exactly one follow-up request")
  assert.equal(pending.length, 2)
  pending[1].resolve({})
  await settleAsync()
  assert.equal(eventGets(), before + 2, "no extra request after the follow-up settles")
  const blocks = nodes("focus-detail-body").querySelectorAll(".focus-md") as FakeElement[]
  assert.ok(blocks.some((node) => String(node.innerHTML).includes("最新目标")))
  drawer.closeFocusDetail()
  assert.equal(source.closed, true)
})

test("a late response after closing the detail is ignored", async () => {
  const source = await openDetail()
  const pending: Array<{ resolve: (payload: Record<string, unknown>) => void }> = []
  respondWith((call) => {
    if (call.init.method === "GET" && call.path.startsWith(`/api/v1/focus/${FOCUS_ID}/events`)) {
      return new Promise((resolve) => pending.push({ resolve: () => resolve(reply(eventView({ goal: "## 关闭后迟到\n\n- 不应写入" }))) }))
    }
    return reply({})
  })
  source.emit("focus.update", JSON.stringify({ id: FOCUS_ID, kind: "late" }))
  await settleAsync()
  assert.equal(pending.length, 1)
  drawer.closeFocusDetail()
  assert.equal(source.closed, true)
  pending[0].resolve({})
  await settleAsync()
  assert.equal(nodes("focus-detail").hidden, true)
  const blocks = nodes("focus-detail-body").querySelectorAll(".focus-md") as FakeElement[]
  assert.equal(blocks.some((node) => String(node.innerHTML).includes("关闭后迟到")), false)
})
