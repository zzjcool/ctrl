import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { element, flatText, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const stageModule = (await import(new URL("../../src/web/public/focus-stage.js", import.meta.url).href)) as Record<string, any>
const cardModule = (await import(new URL("../../src/web/public/focus-card.js", import.meta.url).href)) as Record<string, any>
const readModule = (await import(new URL("../../src/web/public/focus-read.js", import.meta.url).href)) as Record<string, any>
const infoModule = (await import(new URL("../../src/web/public/focus-detail-info.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/focus-detail.js", import.meta.url).href)) as Record<string, any>

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function findAllIn(node: FakeElement, className: string): FakeElement[] {
  const hits: FakeElement[] = []
  if (node.className.split(" ").includes(className)) hits.push(node)
  for (const child of node.children) {
    if (!child || typeof child !== "object") continue
    if (typeof (child as FakeElement).className !== "string") continue
    hits.push(...findAllIn(child as FakeElement, className))
  }
  return hits
}

function findIn(node: FakeElement, className: string): FakeElement | undefined {
  return findAllIn(node, className)[0]
}

function fire(node: FakeElement, type = "click"): void {
  for (const handler of ((node as any).handlers.get(type) ?? []) as Array<(event: unknown) => void>) {
    handler({ target: node, stopPropagation: () => undefined, preventDefault: () => undefined })
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settle()
  await settle()
}

function focusItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-stage",
    text: "按阶段推进",
    title: "阶段展示",
    state: "open",
    updatedAt: "2026-12-15T07:10:24.638Z",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    ...extra,
  }
}

function focusItemForCard(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "foc-stage-card",
    text: "按阶段推进",
    title: "阶段展示",
    state: "open",
    updatedAt: "2026-12-15T07:10:24.638Z",
    parent: null,
    children: [],
    blockedBy: [],
    jobs: [],
    ...extra,
  }
}

function clickRow(id: string): void {
  const list = nodes("focus-list")
  const row = (list.children as FakeElement[]).find((entry) => entry.dataset.id === id)
  assert.ok(row, `the panel drew row ${id}`)
  for (const handler of [...(list.handlers.get("click") ?? [])]) handler({ target: row, preventDefault: () => undefined })
}

async function openDetail(items: Array<Record<string, unknown>>, view: Record<string, unknown> = {}): Promise<void> {
  drawer.closeFocusDetail()
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.includes("/events")) return reply(view)
    if (call.path.startsWith("/api/v1/focus")) return reply({ items })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  resetRequests()
  clickRow(String(items[0]?.id ?? ""))
  await settleTwice()
}

test("readStageNames trims strings, drops invalid entries and keeps order", () => {
  const readStageNames = stageModule.readStageNames as (value: unknown) => string[]
  assert.equal(typeof readStageNames, "function")
  assert.deepEqual(readStageNames([" 规划 ", "", 3, null, "实现", "  "]), ["规划", "实现"])
  assert.deepEqual(readStageNames("规划"), [])
  assert.deepEqual(readStageNames([{ name: "规划" }, "  "]), [])
})

test("active stage percent counts only finished stages while terminal states stay at 100", () => {
  for (const state of ["open", "queued", "doing", "blocked", "review"]) {
    const one = stageModule.focusStageInfo({ state, stages: ["调研"], stageCurrent: "调研" })
    assert.equal(one.percent, 0, `${state} on its first stage is not started`)
    assert.equal(one.name, "调研")
    assert.equal(one.finished, false)
    const two = stageModule.focusStageInfo({ state, stages: ["调研", "实现"], stageCurrent: "实现" })
    assert.equal(two.percent, 50, `${state} on its last of two stages is half done`)
    assert.equal(two.name, "实现")
    const three = stageModule.focusStageInfo({ state, stages: ["调研", "实现", "验收"], stageCurrent: "验收" })
    assert.equal(three.percent, 67, `${state} on its last of three stages never reaches 100`)
    assert.notEqual(three.percent, 100)
    assert.equal(three.key, "调研/实现/验收#2#now")
    assert.equal(cardModule.focusCardStageInfo({ state, stages: ["调研", "实现", "验收"], stageCurrent: "验收" }).percent, three.percent)
  }
  for (const state of ["done", "dropped", "failed"]) {
    const terminal = stageModule.focusStageInfo({ state, stages: ["调研", "实现", "验收"], stageCurrent: "调研" })
    assert.equal(terminal.percent, 100, `${state} is terminal and complete`)
    assert.equal(terminal.finished, true)
    assert.equal(terminal.name, "验收")
    assert.equal(terminal.key, "调研/实现/验收#0#done")
    assert.equal(cardModule.focusCardStageInfo({ state, stages: ["调研", "实现", "验收"], stageCurrent: "调研" }).percent, 100)
  }
  const item = focusItem({ state: "doing", stages: ["调研", "实现", "验收"], stageCurrent: "验收" })
  const cardStage = stageModule.focusStageEl(item) as FakeElement
  assert.equal(cardStage.dataset.percent, "67%")
  const segs = findAllIn(cardStage, "focus-stage-seg")
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "done", "now"])
  assert.equal(segs[2]?.classList.contains("is-now"), true)
  assert.equal(segs[2]?.classList.contains("is-done"), false, "the active segment is not painted as a full done segment")
  const detail = infoModule.paintProgress(item) as FakeElement
  const detailBar = findIn(detail, "focus-stage") as FakeElement
  assert.equal(detailBar.dataset.percent, cardStage.dataset.percent)
  assert.equal(flatText(findIn(detail, "focus-stage-pct") as FakeElement), "67%")
  const firstItem = focusItem({ state: "open", stages: ["调研", "实现"], stageCurrent: "调研" })
  const firstDetail = infoModule.paintProgress(firstItem) as FakeElement
  const firstBar = findIn(firstDetail, "focus-stage") as FakeElement
  assert.equal(firstBar.dataset.percent, "0%")
  assert.equal(flatText(findIn(firstDetail, "focus-stage-pct") as FakeElement), "0%")
})

test("readFocus parses stages and stageCurrent only when non-empty", () => {
  const items = readModule.readFocus({
    items: [
      focusItem({ stages: [" 规划 ", "实现", "", 4, "  "], stageCurrent: " 实现 " }),
      focusItem({ id: "foc-plain" }),
      focusItem({ id: "foc-empty", stages: ["", 2], stageCurrent: "  " }),
    ],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const [full, plain, empty] = items
  assert.ok(full && plain && empty)
  assert.deepEqual(full.stages, ["规划", "实现"])
  assert.equal(full.stageCurrent, "实现")
  assert.equal(Object.hasOwn(plain, "stages"), false)
  assert.equal(Object.hasOwn(plain, "stageCurrent"), false)
  assert.equal(Object.hasOwn(empty, "stages"), false)
  assert.equal(Object.hasOwn(empty, "stageCurrent"), false)
})

test("the focus card paints one segment per stage with done, now and future states", () => {
  const items = readModule.readFocus({
    items: [focusItem({ stages: ["规划", "实现", "验收", "收尾"], stageCurrent: "实现" })],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const wrap = stageModule.focusStageEl(items[0]) as FakeElement
  assert.equal(wrap.className, "focus-stage")
  assert.equal(wrap.dataset.percent, "25%")
  assert.equal(wrap.dataset.enter, "1")
  assert.equal(findIn(wrap, "focus-stage-line"), undefined)
  assert.equal(findIn(wrap, "focus-stage-chip"), undefined)
  assert.equal(findIn(wrap, "focus-stage-toggle"), undefined)
  assert.equal(findIn(wrap, "focus-stage-list"), undefined)
  const segs = findAllIn(wrap, "focus-stage-seg")
  assert.equal(segs.length, 4)
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "now", "future", "future"])
  assert.deepEqual(segs.map((seg) => seg.dataset.stage), ["规划", "实现", "验收", "收尾"])
  assert.deepEqual(
    segs.map((seg) => findIn(seg, "focus-seg-tip")?.textContent),
    ["规划 · 已完成", "实现 · 进行中", "验收 · 未开始", "收尾 · 未开始"],
  )
  assert.deepEqual(
    segs.map((seg) => seg.getAttribute("aria-label")),
    ["规划 · 已完成", "实现 · 进行中", "验收 · 未开始", "收尾 · 未开始"],
  )
  assert.equal(segs[1]?.classList.contains("is-peek"), true)
  assert.ok(findIn(segs[1] as FakeElement, "focus-seg-sweep"))
  assert.equal(findIn(segs[0] as FakeElement, "focus-seg-sweep"), undefined)
  assert.equal(findIn(segs[2] as FakeElement, "focus-seg-sweep"), undefined)
  assert.ok(findIn(segs[0] as FakeElement, "focus-seg-fill"))
  fire(segs[2] as FakeElement)
  assert.equal(segs[2]?.classList.contains("is-tip"), true)
  fire(segs[0] as FakeElement)
  assert.equal(segs[2]?.classList.contains("is-tip"), false)
  assert.equal(segs[0]?.classList.contains("is-tip"), true)
})

test("a finished card paints every segment done and keeps the stage without a percent", () => {
  const items = readModule.readFocus({
    items: [focusItem({ state: "done", stages: ["调研", "实现", "验收"], stageCurrent: "实现" })],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const wrap = stageModule.focusStageEl(items[0]) as FakeElement
  assert.equal(wrap.dataset.percent, "100%")
  const segs = findAllIn(wrap, "focus-stage-seg")
  assert.equal(segs.length, 3, "a finished card keeps its segmented stage strip")
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "done", "done"])
  assert.deepEqual(
    segs.map((seg) => findIn(seg, "focus-seg-tip")?.textContent),
    ["调研 · 已完成", "实现 · 已完成", "验收 · 已完成"],
  )
  assert.deepEqual(
    segs.map((seg) => seg.getAttribute("aria-label")),
    ["调研 · 已完成", "实现 · 已完成", "验收 · 已完成"],
  )
  assert.equal(findIn(wrap, "focus-seg-sweep"), undefined)
  assert.ok(findIn(segs[2] as FakeElement, "focus-seg-fill"))
  fire(segs[1] as FakeElement)
  assert.equal(segs[1]?.classList.contains("is-tip"), true, "a finished segment keeps the tap tooltip")
  const summary = cardModule.focusCardBandEl(items[0]) as FakeElement
  assert.equal(findIn(summary, "focus-stage-name")?.textContent, "验收")
  assert.equal(findIn(summary, "focus-stage-pct"), undefined, "a finished card hides the percentage")
  assert.equal(flatText(summary).includes("100%"), false)
  for (const state of ["dropped", "failed"]) {
    const raw = focusItemForCard({ state, stages: ["调研", "实现"], stageCurrent: "调研" })
    const finishedWrap = stageModule.focusStageEl(raw) as FakeElement
    const finishedSegs = findAllIn(finishedWrap, "focus-stage-seg")
    assert.equal(finishedSegs.length, 2)
    assert.deepEqual(finishedSegs.map((seg) => seg.dataset.state), ["done", "done"])
    assert.deepEqual(
      finishedSegs.map((seg) => findIn(seg, "focus-seg-tip")?.textContent),
      ["调研 · 已完成", "实现 · 已完成"],
    )
    const band = cardModule.focusCardBandEl(raw) as FakeElement
    assert.equal(findIn(band, "focus-stage-name")?.textContent, "实现")
    assert.equal(findIn(band, "focus-stage-pct"), undefined)
  }
  for (const state of ["done", "dropped", "failed"]) {
    const legacy = focusItemForCard({ state })
    assert.equal(findAllIn(stageModule.focusStageEl(legacy) as FakeElement, "focus-stage-seg").length, 0, "a legacy finished card draws no segmented strip")
    assert.equal(findIn(cardModule.focusCardBandEl(legacy) as FakeElement, "focus-stage-summary"), undefined)
  }
})

test("the rendered focus card paints bound stages and hides them for legacy items", async () => {
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
  const allItems = [
    focusItem({ id: "foc-card-staged", state: "doing", stages: ["调研", "实现", "验收"], stageCurrent: "实现" }),
    focusItem({ id: "foc-card-plain", title: "旧 focus" }),
    focusItem({
      id: "foc-card-wait",
      title: "等你确认",
      state: "blocked",
      stages: ["调研", "验收"],
      stageCurrent: "验收",
      blockedBy: [{ kind: "user", id: "q-1", met: false, question: { text: "继续吗？", options: ["继续"], askedAt: "2026-12-15T07:10:24.638Z", status: "open" } }],
    }),
  ]
  const doneItems = [
    focusItem({ id: "foc-card-done", state: "done", stages: ["调研", "实现", "验收"], stageCurrent: "实现" }),
    focusItem({ id: "foc-card-failed", state: "failed", stages: ["调研", "实现"], stageCurrent: "调研" }),
  ]
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.includes("/events")) return reply({})
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: doneItems, total: doneItems.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: allItems, finishedTotal: doneItems.length })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  fire(nodes("focus-done-toggle"))
  await settleTwice()
  const run = nodes("focus-run")
  const list = nodes("focus-list")
  const stagedRow = (run.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-staged")
  const plainRow = (list.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-plain")
  assert.ok(stagedRow && plainRow)
  const staged = findAllIn(stagedRow, "focus-stage-seg")
  assert.equal(staged.length, 3)
  assert.deepEqual(staged.map((seg) => seg.dataset.state), ["done", "now", "future"])
  assert.equal(findIn(stagedRow, "focus-stage-name")?.textContent, "实现")
  assert.equal(flatText(findIn(stagedRow, "focus-stage-pct") as FakeElement), "33%")
  assert.equal(findAllIn(plainRow, "focus-stage-seg").length, 0)
  assert.equal(findIn(plainRow, "focus-stage-fill"), undefined)
  assert.equal(findIn(plainRow, "focus-stage-summary"), undefined)
  const wait = nodes("focus-wait")
  const waitRow = (wait.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-wait")
  assert.ok(waitRow)
  const waitSegs = findAllIn(waitRow, "focus-stage-seg")
  assert.deepEqual(waitSegs.map((seg) => seg.dataset.state), ["done", "now"])
  assert.equal(findIn(waitRow, "focus-stage-name")?.textContent, "验收")
  assert.equal(flatText(findIn(waitRow, "focus-stage-pct") as FakeElement), "50%")
  const doneRows = nodes("focus-done-list").children as FakeElement[]
  const doneRow = doneRows.find((entry) => entry.dataset.id === "foc-card-done")
  const failedRow = doneRows.find((entry) => entry.dataset.id === "foc-card-failed")
  assert.ok(doneRow && failedRow)
  const doneSegs = findAllIn(doneRow, "focus-stage-seg")
  assert.equal(doneSegs.length, 3)
  assert.deepEqual(doneSegs.map((seg) => seg.dataset.state), ["done", "done", "done"])
  assert.equal(findIn(doneSegs[2] as FakeElement, "focus-seg-tip")?.textContent, "验收 · 已完成")
  assert.equal(findIn(doneRow, "focus-stage-name")?.textContent, "验收")
  assert.equal(findIn(doneRow, "focus-stage-pct"), undefined)
  const failedSegs = findAllIn(failedRow, "focus-stage-seg")
  assert.equal(failedSegs.length, 2)
  assert.deepEqual(failedSegs.map((seg) => seg.dataset.state), ["done", "done"])
  assert.equal(findIn(failedRow, "focus-stage-pct"), undefined)
})

test("missing stageCurrent starts on the first stage and empty items draw nothing", () => {
  const items = readModule.readFocus({
    items: [
      focusItem({ stages: ["规划", "实现", "验收", "收尾"] }),
      focusItem({ id: "foc-unknown", stages: ["规划", "实现"], stageCurrent: "不存在" }),
    ],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const first = stageModule.focusStageEl(items[0]) as FakeElement
  assert.equal(first.dataset.percent, "0%")
  assert.deepEqual(findAllIn(first, "focus-stage-seg").map((seg) => seg.dataset.state), ["now", "future", "future", "future"])
  const unknown = stageModule.focusStageEl(items[1]) as FakeElement
  assert.equal(unknown.dataset.percent, "0%")
  assert.deepEqual(findAllIn(unknown, "focus-stage-seg").map((seg) => seg.dataset.state), ["now", "future"])
  for (const emptyItem of [null, {}, { stages: [] }, { stages: ["", 2] }]) {
    const empty = stageModule.focusStageEl(emptyItem) as FakeElement
    assert.equal(empty.className, "focus-stage")
    assert.equal(empty.children.length, 0)
  }
})

test("a legacy plan keeps its fold and fraction rendering", () => {
  const items = readModule.readFocus({
    items: [
      focusItem({
        state: "doing",
        relayCount: 2,
        plan: [
          { id: "read", title: "读现状" },
          { id: "collect", title: "收集证据" },
          { id: "fix", title: "改代码" },
        ],
        stage: "collect",
      }),
    ],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const item = items[0]
  assert.ok(item)
  assert.equal(item.stage, "collect")
  const wrap = stageModule.focusStageEl(item) as FakeElement
  assert.equal(findIn(wrap, "focus-stage-chip")?.textContent, "2/3 收集证据")
  assert.equal(findIn(wrap, "focus-stage-fill")?.style.width, "67%")
  assert.equal(findIn(wrap, "focus-stage-toggle")?.textContent, "计划")
  const rows = findIn(wrap, "focus-stage-list")
  assert.ok(rows)
  assert.deepEqual((rows.children as FakeElement[]).map((row) => String(row.textContent)), ["读现状", "收集证据", "改代码"])
  assert.deepEqual(
    (rows.children as FakeElement[]).map((row) => row.className),
    ["focus-stage-row", "focus-stage-row is-now", "focus-stage-row"],
  )
  assert.equal((rows.children as FakeElement[])[1]?.dataset.stage, "collect")
})

test("detailData merges stages and stageCurrent from source, view and view.item", () => {
  const source = { id: "foc-data", text: "任务", state: "open", stages: ["规划", "实现"], stageCurrent: "规划" }
  const fromSource = infoModule.detailData(source, {}) as Record<string, unknown>
  assert.deepEqual(fromSource.stages, ["规划", "实现"])
  assert.equal(fromSource.stageCurrent, "规划")
  const fromView = infoModule.detailData(source, { stages: ["规划", "验收"], stageCurrent: "验收" }) as Record<string, unknown>
  assert.deepEqual(fromView.stages, ["规划", "验收"])
  assert.equal(fromView.stageCurrent, "验收")
  const fromItem = infoModule.detailData(source, { item: { stages: ["规划", "实现", "收尾"], stageCurrent: "收尾" } }) as Record<string, unknown>
  assert.deepEqual(fromItem.stages, ["规划", "实现", "收尾"])
  assert.equal(fromItem.stageCurrent, "收尾")
  const keptSource = infoModule.detailData(source, { stages: [], stageCurrent: "" }) as Record<string, unknown>
  assert.deepEqual(keptSource.stages, ["规划", "实现"])
  assert.equal(keptSource.stageCurrent, "规划")
})

test("the detail page paints every stage with done, now and future states", async () => {
  await openDetail([
    focusItem({
      id: "foc-stage-detail",
      stages: ["规划", "实现", "验收", "收尾"],
      stageCurrent: "实现",
      plan: [{ id: "legacy", title: "旧计划" }],
      stage: "legacy",
      stageSummary: "正在实现阶段",
    }),
  ])
  const body = nodes("focus-detail-body")
  assert.equal(findIn(body, "focus-stage-fill"), undefined, "the old bare track is replaced by the shared segmented bar")
  const stages = findIn(body, "focus-detail-stages") as FakeElement
  assert.ok(stages)
  assert.equal(findIn(stages, "focus-detail-plan"), undefined, "the separate stage pill row is gone")
  assert.equal(findIn(stages, "focus-detail-stage"), undefined, "stages are no longer listed beside the bar")
  const bar = findIn(stages, "focus-stage") as FakeElement
  assert.ok(bar)
  assert.equal(bar.dataset.percent, "25%")
  assert.equal(bar.classList.contains("has-labels"), true, "the detail bar carries persistent labels")
  const segs = findAllIn(bar, "focus-stage-seg")
  assert.equal(segs.length, 4)
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "now", "future", "future"])
  assert.deepEqual(
    segs.map((seg) => findIn(seg as FakeElement, "focus-seg-tip")?.textContent),
    ["规划 · 已完成", "实现 · 进行中", "验收 · 未开始", "收尾 · 未开始"],
  )
  assert.deepEqual(
    segs.map((seg) => findIn(seg as FakeElement, "focus-seg-label")?.textContent),
    ["规划", "实现", "验收", "收尾"],
    "every segment carries its stage name underneath",
  )
  assert.deepEqual(
    segs.map((seg) => findIn(seg as FakeElement, "focus-seg-label")?.getAttribute("title")),
    [null, null, null, null],
    "stage labels carry no native title",
  )
  assert.ok(findIn(segs[1] as FakeElement, "focus-seg-sweep"))
  assert.equal(findIn(segs[2] as FakeElement, "focus-seg-sweep"), undefined)
  fire(segs[2] as FakeElement)
  assert.equal(segs[2]?.classList.contains("is-tip"), true, "tapping a detail segment opens its tooltip")
  const pct = findIn(stages, "focus-stage-pct") as FakeElement
  assert.equal(flatText(pct), "25%")
  assert.equal(findIn(stages, "focus-detail-stage-status")?.classList.contains("is-roll"), false, "first paint draws no roll")
  const meta = findIn(body, "focus-detail-meta")
  assert.ok(meta)
  const metaText = flatText(meta)
  assert.ok(metaText.includes("阶段"))
  assert.ok(metaText.includes("2/4 实现"))
  const summary = findIn(body, "focus-detail-stage-summary")
  assert.ok(summary)
  assert.ok(String(summary.innerHTML).includes("正在实现阶段"))
  assert.equal(flatText(body).includes("旧计划"), false)
})

test("a detail without stages draws no new stage block and keeps the old meta line", async () => {
  await openDetail([
    focusItem({
      id: "foc-stage-plain",
      stageSummary: "只有摘要",
      plan: [
        { id: "read", title: "读现状" },
        { id: "fix", title: "改代码" },
      ],
      stage: "fix",
    }),
  ])
  const body = nodes("focus-detail-body")
  assert.equal(findIn(body, "focus-detail-stages"), undefined)
  assert.equal(findIn(body, "focus-stage-fill"), undefined)
  assert.equal(findIn(body, "focus-seg-label"), undefined, "a legacy focus shows no persistent stage labels")
  const rows = findAllIn(body, "focus-detail-stage")
  assert.deepEqual(rows.map((row) => String(row.textContent)), ["读现状", "改代码"])
  assert.equal(rows[1]?.dataset.now, "1")
  assert.equal(rows[0]?.dataset.state, undefined)
  assert.equal(rows[1]?.dataset.state, undefined)
  const summary = findIn(body, "focus-detail-stage-summary")
  assert.ok(summary)
  assert.ok(String(summary.innerHTML).includes("只有摘要"))
  const meta = findIn(body, "focus-detail-meta")
  assert.ok(meta)
  const metaText = flatText(meta)
  assert.ok(metaText.includes("改代码"))
  assert.equal(/\d+\/\d+/u.test(metaText), false)
})

test("card and detail share the same segmented stage renderer and state model", () => {
  const item = focusItem({ state: "doing", stages: ["规划", "实现", "验收"], stageCurrent: "实现" })
  const cardStage = stageModule.focusStageEl(item) as FakeElement
  const detailStage = infoModule.paintProgress(item) as FakeElement
  const detailBar = findIn(detailStage, "focus-stage") as FakeElement
  assert.ok(detailBar, "the detail embeds the shared .focus-stage node")
  assert.equal(cardStage.classList.contains("has-labels"), false, "the card stays compact without labels")
  assert.equal(findIn(cardStage, "focus-seg-label"), undefined)
  assert.equal(detailBar.classList.contains("has-labels"), true)
  assert.equal(detailBar.dataset.percent, cardStage.dataset.percent)
  assert.equal(detailBar.dataset.stage, cardStage.dataset.stage)
  const cardSegs = findAllIn(cardStage, "focus-stage-seg")
  const detailSegs = findAllIn(detailBar, "focus-stage-seg")
  assert.equal(detailSegs.length, cardSegs.length)
  assert.deepEqual(
    detailSegs.map((seg) => [seg.dataset.state, seg.dataset.stage, seg.className]),
    cardSegs.map((seg) => [seg.dataset.state, seg.dataset.stage, seg.className]),
  )
  assert.deepEqual(
    detailSegs.map((seg) => findIn(seg as FakeElement, "focus-seg-tip")?.textContent),
    cardSegs.map((seg) => findIn(seg as FakeElement, "focus-seg-tip")?.textContent),
  )
  assert.equal(cardModule.focusCardStageInfo(item).percent, stageModule.focusStageInfo(item).percent)
  assert.deepEqual(stageModule.focusStageInfo(item).names, ["规划", "实现", "验收"])
})

test("a detail's finished stages land all done and a stage change replays the fill and peek", () => {
  const done = infoModule.paintProgress({ state: "done", stages: ["调研", "实现", "验收"], stageCurrent: "实现" }) as FakeElement
  const doneBar = findIn(done, "focus-stage") as FakeElement
  assert.equal(doneBar.dataset.percent, "100%")
  const doneSegs = findAllIn(doneBar, "focus-stage-seg")
  assert.deepEqual(doneSegs.map((seg) => seg.dataset.state), ["done", "done", "done"])
  assert.equal(findIn(doneBar, "focus-seg-sweep"), undefined, "a finished bar stops sweeping")
  assert.equal(findIn(done, "focus-stage-pct"), undefined, "a finished detail hides its percent")
  assert.equal(findIn(done, "focus-stage-name")?.textContent, "验收")
  assert.deepEqual(
    doneSegs.map((seg) => findIn(seg as FakeElement, "focus-seg-label")?.textContent),
    ["调研", "实现", "验收"],
    "a finished detail keeps every stage name under its segment",
  )
  const live = focusItem({ state: "doing", stages: ["规划", "实现", "验收"], stageCurrent: "验收" })
  const prev = { stage: "规划/实现/验收#1#now", percent: "33%" }
  const changed = infoModule.paintProgress(live, { prev, rolling: true }) as FakeElement
  const changedBar = findIn(changed, "focus-stage") as FakeElement
  assert.equal(changedBar.dataset.enter, "1")
  assert.equal(findAllIn(changedBar, "focus-stage-seg")[2]?.classList.contains("is-peek"), true)
  assert.equal(findIn(changed, "focus-detail-stage-status")?.classList.contains("is-roll"), true)
  const ghost = findIn(changed, "focus-percent-ghost")
  assert.equal(ghost?.textContent, "33%")
  assert.equal(findIn(changed, "focus-percent-value")?.textContent, "67%")
  const sameKey = stageModule.focusStageInfo(live).key
  const steady = infoModule.paintProgress(live, { prev: { stage: sameKey, percent: "67%" } }) as FakeElement
  const steadyBar = findIn(steady, "focus-stage") as FakeElement
  assert.equal(steadyBar.dataset.enter, undefined, "an unchanged repaint stays quiet")
  assert.equal(findAllIn(steadyBar, "focus-stage-seg").some((seg) => seg.classList.contains("is-peek")), false)
  assert.equal(findIn(steady, "focus-percent-ghost"), undefined)
})

test("a detail repaint with the same stage keeps the live stage bar and its tooltip", () => {
  const item = focusItem({ id: "foc-reuse", state: "doing", stages: ["规划", "实现", "验收"], stageCurrent: "实现" })
  const first = infoModule.paintProgress(item) as FakeElement
  const bar = findIn(first, "focus-stage") as FakeElement
  const segs = findAllIn(bar, "focus-stage-seg")
  fire(segs[1] as FakeElement)
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  const same = infoModule.paintProgress(item, { prev: { stage: bar.dataset.stage, percent: "33%" }, stageBar: bar }) as FakeElement
  assert.equal(findIn(same, "focus-stage"), bar, "an unchanged stage bar keeps its exact node")
  assert.equal(segs[1]?.classList.contains("is-tip"), true, "the tapped tooltip survives the repaint")
  const moved = infoModule.paintProgress(focusItem({ id: "foc-reuse", state: "doing", stages: ["规划", "实现", "验收"], stageCurrent: "验收" }), { prev: { stage: bar.dataset.stage, percent: "33%" }, stageBar: bar }) as FakeElement
  const movedBar = findIn(moved, "focus-stage") as FakeElement
  assert.notEqual(movedBar, bar, "a real stage change draws the new stage bar")
  assert.equal(movedBar.dataset.enter, "1")
})

test("the detail worker list folds with a rotating chevron and keeps its rows in the DOM", () => {
  const item = focusItem({
    id: "foc-workers-fold",
    state: "doing",
    jobs: [
      { id: "20261216T030000Z-work1", state: "running", task: "做第一件事" },
      { id: "20261216T030000Z-work2", state: "exited", task: "做第二件事", code: 0 },
    ],
  })
  const section = infoModule.paintWorkers(item) as FakeElement
  assert.ok(section)
  assert.equal(findIn(section, "focus-detail-heading")?.textContent, "worker agent · 2 个")
  assert.equal(findAllIn(section, "focus-worker-row").length, 2)
  const toggle = findIn(section, "focus-detail-workers-toggle") as FakeElement
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(section.getAttribute("data-disclosure-open"), "true")
  assert.equal(section.dataset.enter, "0")
  fire(toggle)
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(section.getAttribute("data-disclosure-open"), "false")
  assert.equal(findAllIn(section, "focus-worker-row").length, 2, "the folded rows stay in the DOM for the grid fold")
  const again = infoModule.paintWorkers(item) as FakeElement
  assert.notEqual(again.getAttribute("data-disclosure-open"), "true", "the reader's fold survives a repaint")
  const againToggle = findIn(again, "focus-detail-workers-toggle") as FakeElement
  assert.equal(againToggle.getAttribute("aria-expanded"), "false")
  fire(againToggle)
  assert.equal(again.getAttribute("data-disclosure-open"), "true")
  assert.equal(again.dataset.enter, "1", "reopening replays the row arrival")
})

test("the detail styles reuse the stage bar language, focus ring and reduced motion switch", () => {
  const sheet = readFileSync(new URL("../../src/web/public/focus-question.css", import.meta.url), "utf8")
  assert.doesNotMatch(sheet, /gradient\s*\(/u)
  assert.match(sheet, /\.focus-detail-view \{[^}]*gap: var\(--space-4\)/u)
  assert.match(sheet, /\.focus-detail-badge \{[^}]*border-radius: var\(--radius-lg\)/u)
  assert.match(sheet, /\.focus-detail-badge\[data-state="doing"\]::before[\s\S]*?animation: job-pulse var\(--motion-pulse\) ease-in-out infinite/u)
  assert.match(sheet, /\.focus-detail-workers-panel \{[^}]*grid-template-rows: 0fr/u)
  assert.match(sheet, /\.focus-detail-workers-panel \{[^}]*transition: opacity var\(--motion-base\) var\(--ease-out\), transform var\(--motion-base\) var\(--ease-out\);/u)
  assert.equal(/transition:[^;]*grid-template-rows/.test(sheet), false, "focus panels never animate grid rows")
  assert.match(sheet, /\.focus-detail-view \{[^}]*contain: layout paint;/u)
  assert.match(sheet, /\.focus-detail-workers\[data-disclosure-open="true"\] \.focus-detail-workers-panel[\s\S]*?grid-template-rows: 1fr/u)
  assert.match(sheet, /\.focus-detail-workers\[data-disclosure-open="true"\] \.focus-detail-workers-chev[\s\S]*?transform: rotate\(180deg\)/u)
  assert.match(sheet, /\.focus-detail-fold > summary::after/u)
  assert.match(sheet, /\.focus-detail-view button:focus-visible[\s\S]*?outline: 2px solid var\(--accent\)[\s\S]*?outline-offset: 2px/u)
  assert.match(sheet, /\.focus-detail-amend-send,[\s\S]*?text-underline-offset: 4px/u)
  assert.match(sheet, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.focus-detail-view \*[\s\S]*?animation: none !important[\s\S]*?transition: none !important/u)
  assert.match(sheet, /\.focus-stage\.has-labels \{[^}]*padding-bottom: var\(--space-5\)/u)
  assert.match(sheet, /\.focus-seg-label \{[^}]*overflow: hidden[^}]*white-space: nowrap[^}]*text-overflow: ellipsis/su)
  assert.match(sheet, /\.focus-stage-seg\.is-done \.focus-seg-label \{[^}]*color: var\(--fg-body\)/u)
  assert.match(sheet, /\.focus-detail-view \.focus-detail-progress \.focus-stage\.has-labels \{[^}]*padding-bottom: var\(--space-5\)/u)
  assert.match(sheet, /\.focus-stage-seg\.is-now \.focus-seg-label \{[^}]*color: var\(--accent\)[^}]*font-weight: var\(--weight-semibold\)/u)
  assert.doesNotMatch(sheet, /\.focus-detail-stages \.focus-detail-plan/u, "the staged pill list styles are removed")
  assert.match(sheet, /\.focus-stage-seg\.is-done \.focus-seg-fill,\s*\.focus-stage-seg\.is-now \.focus-seg-fill \{\s*transform: scaleX\(1\);\s*\}/u)
})

test("the stage tooltip stays a tooltip, is described by its segment and toggles on a second tap", () => {
  const item = focusItem({ id: "foc-stage-tip", state: "doing", stages: ["规划", "实现", "验收"], stageCurrent: "实现" })
  const wrap = stageModule.focusStageEl(item) as FakeElement
  const segs = findAllIn(wrap, "focus-stage-seg")
  assert.equal(findIn(wrap, "focus-stage-detail"), undefined, "the card draws no inline stage list panel")
  assert.equal(findIn(wrap, "focus-stage-name-row"), undefined, "the card keeps only per-segment tooltips")
  const tip = findIn(segs[1] as FakeElement, "focus-seg-tip") as FakeElement
  assert.equal(tip.getAttribute("role"), "tooltip")
  assert.ok(tip.id.length > 0)
  assert.equal(tip.textContent, "实现 · 进行中")
  assert.equal(segs[1]?.getAttribute("aria-describedby"), tip.id)
  assert.equal(segs[1]?.getAttribute("aria-label"), "实现 · 进行中")
  fire(segs[1] as FakeElement)
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  fire(segs[2] as FakeElement)
  assert.equal(segs[1]?.classList.contains("is-tip"), false)
  assert.equal(segs[2]?.classList.contains("is-tip"), true)
  fire(segs[2] as FakeElement)
  assert.equal(segs[2]?.classList.contains("is-tip"), false, "tapping the open segment closes its tooltip")
  assert.equal(segs[2]?.classList.contains("is-tip-off"), true, "the closed segment suppresses the sticky hover state")
  fire(segs[2] as FakeElement)
  assert.equal(segs[2]?.classList.contains("is-tip"), true, "a third tap reopens the same tooltip")
  assert.equal(segs[2]?.classList.contains("is-tip-off"), false)
  const refreshed = stageModule.focusStageEl(item) as FakeElement
  const refreshedSeg = findAllIn(refreshed, "focus-stage-seg")[2] as FakeElement
  assert.equal(refreshedSeg.classList.contains("is-tip"), false, "the repainted card starts closed")
  fire(refreshedSeg)
  assert.equal(refreshedSeg.classList.contains("is-tip"), true, "the repainted card can open its tooltip again")
  assert.equal(segs[2]?.classList.contains("is-tip"), false, "opening on the repainted card closes the previous tooltip")
})

test("a stage tap closes any open tooltip on another card and keeps one tooltip at a time", () => {
  const itemA = focusItem({ id: "foc-stage-tip-a", state: "doing", stages: ["甲一", "甲二", "甲三"], stageCurrent: "甲二" })
  const itemB = focusItem({ id: "foc-stage-tip-b", state: "doing", stages: ["乙一", "乙二", "乙三"], stageCurrent: "乙二" })
  const a = stageModule.focusStageEl(itemA) as FakeElement
  const b = stageModule.focusStageEl(itemB) as FakeElement
  const aSegs = findAllIn(a, "focus-stage-seg")
  const bSegs = findAllIn(b, "focus-stage-seg")
  fire(aSegs[1] as FakeElement)
  assert.equal(aSegs[1]?.classList.contains("is-tip"), true)
  fire(bSegs[2] as FakeElement)
  assert.equal(bSegs[2]?.classList.contains("is-tip"), true)
  assert.equal(aSegs[1]?.classList.contains("is-tip"), false, "tapping card B closes card A's tooltip")
  fire(aSegs[0] as FakeElement)
  assert.equal(aSegs[0]?.classList.contains("is-tip"), true)
  assert.equal(bSegs[2]?.classList.contains("is-tip"), false, "tapping another stage keeps only one tooltip open")
  stageModule.closeStageTips()
  assert.equal(aSegs[0]?.classList.contains("is-tip"), false, "the global close helper closes the tracked tooltip")
})

test("the transient peek state animates the track without showing a tooltip", () => {
  const agent = readFileSync(new URL("../../src/web/public/focus-agent.css", import.meta.url), "utf8")
  const sheet = readFileSync(new URL("../../src/web/public/focus-question.css", import.meta.url), "utf8")
  assert.doesNotMatch(agent, /\.is-peek\s+\.focus-seg-tip/u)
  assert.doesNotMatch(sheet, /\.is-peek\s+\.focus-seg-tip/u)
})

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const match = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^{}]*)\\}`, "u").exec(source)
  assert.ok(match, `${selector} has no rule`)
  return String(match[1])
}

function makeStageVisible(wrap: FakeElement): FakeElement[] {
  wrap.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, right: 310, top: 10, bottom: 34, width: 300, height: 24, toJSON: () => ({}) })
  const segs = findAllIn(wrap, "focus-stage-seg")
  for (const seg of segs) {
    seg.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, right: 70, top: 10, bottom: 34, width: 60, height: 24, toJSON: () => ({}) })
    const tip = findIn(seg, "focus-seg-tip")
    if (tip) {
      tip.getBoundingClientRect = () => ({ x: 10, y: 0, left: 10, right: 130, top: 0, bottom: 32, width: 120, height: 32, toJSON: () => ({}) })
      tip.offsetWidth = 120
    }
  }
  return segs
}

function resetAuto(): void {
  stageModule.resetStageAutoTips()
  stageModule.configureStageAutoTip({ durationMs: 3200, fadeMs: 220 })
  stageModule.installStageAutoTipFakeClock(0)
}

test("the auto stage tooltip uses the shared floating tooltip with a fade and reduced-motion override", () => {
  const agent = readFileSync(new URL("../../src/web/public/focus-agent.css", import.meta.url), "utf8")
  assert.doesNotMatch(agent, /\.focus-seg-current/u, "the card has no permanent inline current-stage label")
  const base = ruleBody(agent, ".focus-stage .focus-seg-tip")
  assert.match(base, /max-width: min\(304px, calc\(100vw - 48px\)\)/)
  assert.match(base, /white-space: normal/)
  assert.match(base, /overflow-wrap: anywhere/)
  assert.doesNotMatch(base, /text-overflow: ellipsis/)
  assert.match(agent, /\.focus-stage \.focus-stage-seg\.is-tip\.is-auto-out \.focus-seg-tip \{[^}]*opacity: 0;[^}]*transition: opacity var\(--motion-base\)/s)
  assert.match(agent, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.is-tip\.is-auto-out \.focus-seg-tip \{\s*transition: none;/)
})

test("an initial running card auto-shows the complete current stage name once, fades after the timer and stays quiet for the same state", () => {
  resetAuto()
  const item = focusItem({ id: "foc-auto-initial", state: "doing", stages: ["复现查口径", "查历史根因"], stageCurrent: "复现查口径" })
  const wrap = stageModule.focusStageEl(item) as FakeElement
  assert.equal(findAllIn(wrap, "focus-seg-current").length, 0)
  const segs = makeStageVisible(wrap)
  stageModule.flushStageAutoTips()
  assert.equal(segs[0]?.classList.contains("is-tip"), true, "the current segment auto-opens on first render")
  assert.equal(findIn(segs[0] as FakeElement, "focus-seg-tip")?.textContent, "复现查口径 · 进行中")
  assert.equal(stageModule.stageAutoTipState().active.stage, "复现查口径")
  assert.equal(stageModule.stageAutoTipState().active.phase, "show")
  stageModule.advanceStageAutoTipClock(1000)
  assert.equal(stageModule.stageAutoTipState().active.phase, "show")
  stageModule.advanceStageAutoTipClock(2199)
  assert.equal(stageModule.stageAutoTipState().active.phase, "show", "just before 3200ms the tooltip is still held")
  stageModule.advanceStageAutoTipClock(1)
  assert.equal(stageModule.stageAutoTipState().active.phase, "fade")
  assert.equal(segs[0]?.classList.contains("is-auto-out"), true)
  assert.equal(segs[0]?.classList.contains("is-tip"), true)
  stageModule.advanceStageAutoTipClock(219)
  assert.equal(stageModule.stageAutoTipState().active?.phase, "fade")
  stageModule.advanceStageAutoTipClock(1)
  assert.equal(stageModule.stageAutoTipState().active, null)
  assert.equal(segs[0]?.classList.contains("is-tip"), false)
  assert.equal(segs[0]?.classList.contains("is-auto-out"), false)
  assert.equal(segs[0]?.classList.contains("is-tip-off"), true)
  const same = stageModule.focusStageEl(item) as FakeElement
  const sameSegs = makeStageVisible(same)
  stageModule.flushStageAutoTips()
  assert.equal(stageModule.stageAutoTipState().active, null, "unchanged polling repaint does not replay the auto tooltip")
  assert.equal(sameSegs[0]?.classList.contains("is-tip"), false)
})

test("a stage change or queued-to-running transition replays the new current stage name while finished cards stay quiet", () => {
  resetAuto()
  const first = focusItem({ id: "foc-auto-change", state: "doing", stages: ["复现查口径", "查历史根因"], stageCurrent: "复现查口径" })
  const firstWrap = stageModule.focusStageEl(first) as FakeElement
  const firstSegs = makeStageVisible(firstWrap)
  stageModule.flushStageAutoTips()
  assert.equal(firstSegs[0]?.classList.contains("is-tip"), true)
  stageModule.advanceStageAutoTipClock(3200)
  stageModule.advanceStageAutoTipClock(220)
  const changed = { ...first, stageCurrent: "查历史根因" }
  const changedWrap = stageModule.focusStageEl(changed) as FakeElement
  const changedSegs = makeStageVisible(changedWrap)
  stageModule.flushStageAutoTips()
  assert.equal(changedSegs[1]?.classList.contains("is-tip"), true, "a new stage index/name auto-opens again")
  assert.equal(findIn(changedSegs[1] as FakeElement, "focus-seg-tip")?.textContent, "查历史根因 · 进行中")
  assert.equal(stageModule.stageAutoTipState().active.stage, "查历史根因")
  stageModule.advanceStageAutoTipClock(3420)
  const resetQueued = focusItem({ id: "foc-auto-queued", state: "queued", stages: ["规划", "实现"], stageCurrent: "规划" })
  const queuedWrap = stageModule.focusStageEl(resetQueued) as FakeElement
  makeStageVisible(queuedWrap)
  stageModule.flushStageAutoTips()
  assert.equal(stageModule.stageAutoTipState().active, null, "queued cards do not auto-open")
  const running = { ...resetQueued, state: "doing" }
  const runningWrap = stageModule.focusStageEl(running) as FakeElement
  const runningSegs = makeStageVisible(runningWrap)
  stageModule.flushStageAutoTips()
  assert.equal(runningSegs[0]?.classList.contains("is-tip"), true, "queued to running auto-opens the current stage")
  stageModule.advanceStageAutoTipClock(3420)
  const done = focusItem({ id: "foc-auto-done", state: "done", stages: ["规划", "实现"], stageCurrent: "实现" })
  const doneWrap = stageModule.focusStageEl(done) as FakeElement
  const doneSegs = makeStageVisible(doneWrap)
  stageModule.flushStageAutoTips()
  assert.equal(stageModule.stageAutoTipState().active, null, "finished cards never auto-open")
  assert.equal(doneSegs.some((seg) => seg.classList.contains("is-tip")), false)
})

test("multiple running cards queue one at a time and user clicks interrupt or promote the auto tooltip", () => {
  resetAuto()
  const itemA = focusItem({ id: "foc-auto-a", state: "doing", stages: ["甲一", "甲二"], stageCurrent: "甲一" })
  const itemB = focusItem({ id: "foc-auto-b", state: "doing", stages: ["乙一", "乙二"], stageCurrent: "乙二" })
  const wrapA = stageModule.focusStageEl(itemA) as FakeElement
  const wrapB = stageModule.focusStageEl(itemB) as FakeElement
  const segsA = makeStageVisible(wrapA)
  const segsB = makeStageVisible(wrapB)
  stageModule.flushStageAutoTips()
  assert.equal(segsA[0]?.classList.contains("is-tip"), true)
  assert.equal(segsB[1]?.classList.contains("is-tip"), false, "a second running card never overlaps the first")
  assert.equal([...segsA, ...segsB].filter((seg) => seg.classList.contains("is-tip")).length, 1)
  stageModule.advanceStageAutoTipClock(3420)
  assert.equal(segsA[0]?.classList.contains("is-tip"), false)
  assert.equal(segsB[1]?.classList.contains("is-tip"), true, "the queued card gets its turn after the first fades")
  assert.equal([...segsA, ...segsB].filter((seg) => seg.classList.contains("is-tip")).length, 1)
  fire(segsB[1] as FakeElement)
  assert.equal(stageModule.stageAutoTipState().active, null, "clicking the auto-shown segment turns it into a user-held tooltip")
  assert.equal(segsB[1]?.classList.contains("is-tip"), true)
  assert.equal(segsB[1]?.classList.contains("is-auto-out"), false)
  stageModule.advanceStageAutoTipClock(10000)
  assert.equal(segsB[1]?.classList.contains("is-tip"), true, "a clicked tooltip ignores the auto timer")
  stageModule.closeStageTips()
  assert.equal(segsB[1]?.classList.contains("is-tip"), false)
  resetAuto()
  const card = focusItem({ id: "foc-auto-click", state: "doing", stages: ["一", "二", "三"], stageCurrent: "一" })
  const wrap = stageModule.focusStageEl(card) as FakeElement
  const segs = makeStageVisible(wrap)
  stageModule.flushStageAutoTips()
  assert.equal(segs[0]?.classList.contains("is-tip"), true)
  fire(segs[2] as FakeElement)
  assert.equal(stageModule.stageAutoTipState().active, null)
  assert.equal(segs[0]?.classList.contains("is-tip"), false, "clicking another segment immediately replaces the auto tooltip")
  assert.equal(segs[2]?.classList.contains("is-tip"), true)
  stageModule.advanceStageAutoTipClock(10000)
  assert.equal(segs[2]?.classList.contains("is-tip"), true)
})

test("prefers-reduced-motion hides the auto tooltip immediately without the fade class", () => {
  resetAuto()
  const win = (globalThis as unknown as { window: { matchMedia: (query: string) => unknown } }).window
  const original = win.matchMedia
  win.matchMedia = (query: string) => (query.includes("prefers-reduced-motion") ? { matches: true } : original(query))
  try {
    const item = focusItem({ id: "foc-auto-reduced", state: "doing", stages: ["复现查口径", "报告"], stageCurrent: "复现查口径" })
    const wrap = stageModule.focusStageEl(item) as FakeElement
    const segs = makeStageVisible(wrap)
    stageModule.flushStageAutoTips()
    assert.equal(segs[0]?.classList.contains("is-tip"), true)
    assert.equal(segs[0]?.classList.contains("is-auto-out"), false)
    stageModule.advanceStageAutoTipClock(3200)
    assert.equal(stageModule.stageAutoTipState().active, null)
    assert.equal(segs[0]?.classList.contains("is-tip"), false)
    assert.equal(segs[0]?.classList.contains("is-auto-out"), false)
  } finally {
    win.matchMedia = original
  }
})

test("long Chinese stage names stay whole in every tooltip copy and the auto current tip", () => {
  resetAuto()
  const stages = ["复现查口径", "查历史根因", "修复计数一致", "验证上线7333", "报告"]
  const item = focusItem({ id: "foc-full-name", state: "doing", stages, stageCurrent: stages[0] })
  const wrap = stageModule.focusStageEl(item) as FakeElement
  const segs = makeStageVisible(wrap)
  stageModule.flushStageAutoTips()
  const words = ["进行中", "未开始", "未开始", "未开始", "未开始"]
  for (let index = 0; index < stages.length; index += 1) {
    assert.equal(findIn(segs[index] as FakeElement, "focus-seg-tip")?.textContent, `${stages[index]} · ${words[index]}`)
    assert.equal((segs[index] as FakeElement).getAttribute("aria-label"), `${stages[index]} · ${words[index]}`)
  }
  assert.equal(segs[0]?.classList.contains("is-tip"), true)
  assert.equal(findIn(segs[0] as FakeElement, "focus-seg-tip")?.textContent, "复现查口径 · 进行中")
  assert.notEqual(findIn(segs[0] as FakeElement, "focus-seg-tip")?.textContent, "查口径 · 进行中")
  assert.equal(stageModule.stageAutoTipState().active.stage, "复现查口径")
})

test("auto tooltip hold and fade durations are configurable and reset restores the defaults", () => {
  resetAuto()
  const configured = stageModule.configureStageAutoTip({ durationMs: 3600, fadeMs: 150 })
  assert.equal(configured.durationMs, 3600)
  assert.equal(configured.fadeMs, 150)
  resetAuto()
  assert.equal(stageModule.configureStageAutoTip({ durationMs: 0, fadeMs: -1 }).durationMs, 3200)
  assert.equal(stageModule.stageAutoTipState().fadeMs, 220)
})
