import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const stageModule = (await import(new URL("../../src/web/public/focus-stage.js", import.meta.url).href)) as Record<string, any>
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

test("the focus card paints the new stage fraction and progress bar", () => {
  const items = readModule.readFocus({
    items: [focusItem({ stages: ["规划", "实现", "验收", "收尾"], stageCurrent: "实现" })],
  }) as Array<Record<string, unknown>> | null
  assert.ok(items !== null)
  const wrap = stageModule.focusStageEl(items[0]) as FakeElement
  assert.equal(wrap.className, "focus-stage")
  assert.ok(findIn(wrap, "focus-stage-line"))
  const chip = findIn(wrap, "focus-stage-chip")
  assert.equal(chip?.textContent, "阶段 2/4 · 实现")
  assert.equal(chip?.getAttribute("data-chip"), "busy")
  assert.equal(findIn(wrap, "focus-stage-toggle"), undefined)
  assert.equal(findIn(wrap, "focus-stage-list"), undefined)
  assert.equal(findIn(wrap, "focus-stage-fill")?.style.width, "50%")
})

test("the rendered focus card paints bound stages and hides them for legacy items", async () => {
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.includes("/events")) return reply({})
    if (call.path.startsWith("/api/v1/focus")) {
      return reply({
        items: [
          focusItem({ id: "foc-card-staged", stages: ["调研", "实现", "验收"], stageCurrent: "实现" }),
          focusItem({ id: "foc-card-plain", title: "旧 focus" }),
          focusItem({
            id: "foc-card-wait",
            title: "等你确认",
            state: "blocked",
            stages: ["调研", "验收"],
            stageCurrent: "验收",
            blockedBy: [{ kind: "user", id: "q-1", met: false, question: { text: "继续吗？", options: ["继续"], askedAt: "2026-12-15T07:10:24.638Z", status: "open" } }],
          }),
        ],
      })
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const list = nodes("focus-list")
  const stagedRow = (list.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-staged")
  const plainRow = (list.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-plain")
  assert.ok(stagedRow && plainRow)
  const staged = findAllIn(stagedRow, "focus-stage-chip")
  assert.equal(staged[0]?.textContent, "阶段 2/3 · 实现")
  assert.equal(findIn(stagedRow, "focus-stage-fill")?.style.width, "67%")
  assert.equal(findAllIn(plainRow, "focus-stage-chip").length, 0)
  assert.equal(findIn(plainRow, "focus-stage-fill"), undefined)
  const wait = nodes("focus-wait")
  const waitRow = (wait.children as FakeElement[]).find((entry) => entry.dataset.id === "foc-card-wait")
  assert.ok(waitRow)
  assert.equal(findIn(waitRow, "focus-stage-chip")?.textContent, "阶段 2/2 · 验收")
  assert.equal(findIn(waitRow, "focus-stage-fill")?.style.width, "100%")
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
  assert.equal(findIn(first, "focus-stage-chip")?.textContent, "阶段 1/4 · 规划")
  assert.equal(findIn(first, "focus-stage-fill")?.style.width, "25%")
  const unknown = stageModule.focusStageEl(items[1]) as FakeElement
  assert.equal(findIn(unknown, "focus-stage-chip")?.textContent, "阶段 1/2 · 规划")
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
  const rows = findAllIn(body, "focus-detail-stage")
  assert.deepEqual(rows.map((row) => String(row.textContent)), ["规划", "实现", "验收", "收尾"])
  assert.deepEqual(rows.map((row) => row.dataset.state), ["done", "now", "future", "future"])
  assert.equal(rows[0]?.classList.contains("is-done"), true)
  assert.equal(rows[1]?.classList.contains("is-now"), true)
  assert.equal(rows[1]?.dataset.now, "1")
  assert.equal(rows[2]?.dataset.now, undefined)
  assert.equal(findIn(body, "focus-stage-fill")?.style.width, "50%")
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
