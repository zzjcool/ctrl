import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { ensureElement, flatText, loadApp, reply, resetRequests, resetTimers, requests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> => import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const triggers = await moduleOf("triggers.js")
const work = await moduleOf("work.js")
const route = await moduleOf("route.js")
const html = readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8")
const css = readFileSync(new URL("../../src/web/public/triggers.css", import.meta.url), "utf8")
const triggersState = triggers.triggersState as Record<string, any>

function node(id: string): FakeElement {
  const found = ensureElement(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function text(target: FakeElement | null | undefined): string {
  return target ? flatText(target) : ""
}

function fire(target: FakeElement, type: string, extra: Record<string, unknown> = {}): void {
  const event = { type, target, preventDefault() {}, stopPropagation() {}, ...extra }
  for (const handler of [...(target.handlers.get(type) ?? [])]) handler(event)
}

function settle(steps = 4): Promise<void> {
  return new Promise((resolve) => {
    let left = steps
    const step = () => {
      left -= 1
      if (left <= 0) resolve()
      else setImmediate(step)
    }
    setImmediate(step)
  })
}

function routes(handlers: Array<[string, string, (call: any) => unknown]>, fallback?: (call: any) => unknown): void {
  respondWith((call: any) => {
    for (const [method, path, handler] of handlers) {
      if (call.init.method === method && call.path === path) return handler(call)
    }
    if (fallback) return fallback(call)
    return reply({ error: "unexpected " + call.path }, 404)
  })
}

function bodyOf(call: any): Record<string, any> {
  return JSON.parse(String(call.init.body))
}

function triggerOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "trg-1",
    name: "每日巡检",
    kind: "cron",
    expr: "@daily",
    timezone: "Asia/Shanghai",
    timezoneInherited: true,
    enabled: true,
    template: { title: "每日巡检焦点", goal: "检查当天状态并汇报", stages: ["检查", "汇总"], checks: [], deployRequired: false, tokenBudget: 5000, maxSteps: 10 },
    overlap: "skip",
    catchUp: "skip",
    graceMs: null,
    maxRunsPerDay: null,
    notifyFailures: true,
    nextRunAt: "2026-12-31T00:00:00.000Z",
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    failureStreak: 0,
    createdBy: "human",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    ...overrides,
  }
}

function runOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "run-1",
    triggerId: "trg-1",
    scheduledFor: "2026-12-31T00:00:00.000Z",
    claimedAt: "2026-12-31T00:00:00.000Z",
    finishedAt: "2026-12-31T00:00:01.200Z",
    durationMs: 1200,
    status: "created",
    focusId: "foc-1",
    skipReason: null,
    error: null,
    manual: false,
    ...overrides,
  }
}

function previewReply(runs: string[], timezone = "Asia/Shanghai"): Record<string, unknown> {
  return { timezone, expr: "@daily", nextRuns: runs }
}

function resetTriggers(): void {
  triggersState.items = []
  triggersState.loaded = false
  triggersState.loading = false
  triggersState.error = ""
  const detailHost = node("triggers-detail")
  detailHost.hidden = true
  detailHost.replaceChildren()
  work.closeWork({ root: true })
  resetRequests()
  resetTimers()
}

async function openList(items: Array<Record<string, any>>, fallback?: (call: any) => unknown): Promise<void> {
  resetTriggers()
  routes([["GET", "/api/v1/triggers", () => reply({ items })]], fallback)
  work.openWork("triggers", { root: true })
  await settle()
}

async function openEdit(item: Record<string, any>, runs: Array<Record<string, any>> = [], extraRoutes: Array<[string, string, (call: any) => unknown]> = []): Promise<void> {
  resetTriggers()
  routes([
    ["GET", "/api/v1/triggers", () => reply({ items: [item] })],
    ["GET", `/api/v1/triggers/${item.id}`, () => reply({ item, runs })],
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z", "2027-01-01T01:00:00.000Z", "2027-01-02T01:00:00.000Z"]))],
    ...extraRoutes,
  ])
  work.openWork("triggers", { root: true })
  await settle()
  fire(node("triggers-list").querySelector(".trig-card-main") as FakeElement, "click")
  await settle()
}

function detailEl(): FakeElement {
  return node("triggers-detail")
}

function inputNamed(name: string): FakeElement {
  const found = detailEl().querySelectorAll(".trig-input").find((entry) => entry.getAttribute("name") === name)
  assert.ok(found, `missing input ${name}`)
  return found as FakeElement
}

function setInput(name: string, value: string): void {
  const input = inputNamed(name)
  input.value = value
  fire(input, "input")
}

function setSelect(name: string, value: string): void {
  const select = inputNamed(name)
  select.value = value
  fire(select, "change")
}

function kindButton(kind: string): FakeElement {
  const found = detailEl().querySelectorAll(".trig-kind-btn").find((entry) => entry.dataset.triggerKind === kind)
  assert.ok(found, `missing kind button ${kind}`)
  return found as FakeElement
}

function formEl(): FakeElement {
  return detailEl().querySelector(".trig-form") as FakeElement
}

async function submitForm(): Promise<void> {
  fire(formEl(), "submit")
  await settle()
}

function fillValidForm(): void {
  setInput("name", "每日巡检")
  setInput("expr", "0 9 * * *")
  setInput("title", "每日巡检焦点")
  setInput("goal", "检查当天状态并汇报")
  setInput("stages", "检查, 汇总")
}

test("the rail carries a 触发器 entry, table page and route wiring", () => {
  assert.match(html, /data-work-open="triggers"[^>]*data-label="触发器"[^>]*aria-current="false"/)
  assert.match(html, /data-work-open="triggers"[^>]*>\s*<span class="icon" data-icon="clock"/)
  assert.match(html, /<link rel="stylesheet" href="\/triggers\.css" \/>/)
  assert.match(html, /data-work-page="triggers" aria-label="触发器" hidden/)
  for (const id of ["triggers-panel", "triggers-detail", "triggers-list", "triggers-empty", "triggers-error", "triggers-new", "triggers-refresh", "triggers-empty-new", "triggers-run-result"]) {
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.ok(html.indexOf('data-work-page="capabilities"') < html.indexOf('data-work-page="triggers"'))
  assert.ok(html.indexOf('data-work-page="triggers"') < html.indexOf('data-work-page="settings"'))
  assert.equal(route.routePages().includes("triggers"), true)
  assert.deepEqual(route.parseHash("#/triggers"), { page: "triggers", id: null, ok: true })
  assert.equal(work.WORK_NAMES.includes("triggers"), true)
  assert.match(css, /\.trig-card-main:focus-visible/)
  assert.match(css, /@media \(max-width: 919px\)[\s\S]*?\.trig-btn,[\s\S]*?min-height: 44px/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
})

test("loading skeleton shares the real card structure and count before the list paints", async () => {
  resetTriggers()
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  respondWith(() => pending)
  work.openWork("triggers", { root: true })
  await settle(1)
  const list = node("triggers-list")
  assert.equal(list.querySelectorAll(".trig-row").length, 3)
  const cards = list.querySelectorAll(".trig-card") as FakeElement[]
  assert.equal(cards.length, 3)
  assert.equal(cards.every((card) => card.classList.contains("is-skeleton")), true)
  for (const className of [".trig-card-main", ".trig-card-top", ".trig-name", ".trig-kind", ".trig-state", ".trig-desc", ".trig-schedule", ".trig-expr", ".trig-schedule-text", ".trig-meta", ".trig-meta-item", ".trig-actions", ".trig-btn"]) {
    assert.ok(list.querySelectorAll(className).length >= 3, `skeleton missing ${className}`)
  }
  assert.ok(list.querySelectorAll(".skeleton-line").length >= 15)
  assert.equal(list.querySelectorAll(".skeleton-label").length, 0)
  const labels = node("triggers-panel").querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读取触发器"])
  assert.equal(node("triggers-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("triggers-empty").hidden, true)
  assert.equal(node("triggers-count").textContent, "—")
  const items = [
    triggerOf({ id: "trg-fail", name: "每日巡检", lastStatus: "failed", lastError: "boom", lastRunAt: "2026-12-30T00:00:00.000Z", failureStreak: 2, nextRunAt: "2026-12-31T00:00:00.000Z" }),
    triggerOf({ id: "trg-every", name: "轮询", kind: "every", expr: "every 15m", timezone: "UTC", timezoneInherited: false, enabled: false, nextRunAt: null, lastStatus: "created", lastRunAt: "2026-12-30T01:00:00.000Z", template: { title: "轮询焦点", goal: "查看队列", stages: ["检查", "汇报"], checks: [], deployRequired: false } }),
  ]
  release(reply({ items }))
  await settle(6)
  assert.equal(node("triggers-count").textContent, "2 个触发器")
  assert.equal(node("triggers-panel").getAttribute("aria-busy"), null)
  assert.equal(node("triggers-panel").querySelectorAll(".skeleton-label").length, 0)
  const cardsAfter = list.querySelectorAll(".trig-card") as FakeElement[]
  assert.equal(cardsAfter.length, 2)
  const first = cardsAfter[0] as FakeElement
  assert.match(text(first.querySelector(".trig-name")), /每日巡检/)
  assert.match(text(first.querySelector(".trig-kind")), /cron/)
  assert.match(text(first.querySelector(".trig-state")), /已启用/)
  assert.match(text(first.querySelector(".trig-desc")), /每日巡检焦点/)
  assert.match(text(first.querySelector(".trig-desc")), /2 阶段/)
  assert.match(text(first.querySelector(".trig-schedule")), /@daily/)
  assert.match(text(first.querySelector(".trig-schedule")), /每天 00:00/)
  assert.match(text(first.querySelector(".trig-meta")), /Asia\/Shanghai（继承）/)
  assert.match(text(first.querySelector(".trig-meta")), /下次：2026-12-31 08:00:00/)
  assert.match(text(first.querySelector(".trig-meta")), /上次：失败 · 2026-12-30 08:00:00 · 连续失败 2/)
  assert.match(text(first.querySelector(".trig-error")), /错误：boom/)
  assert.equal(text(first.querySelector(".trig-toggle")), "暂停")
  const second = cardsAfter[1] as FakeElement
  assert.match(text(second.querySelector(".trig-name")), /轮询/)
  assert.match(text(second.querySelector(".trig-kind")), /every/)
  assert.match(text(second.querySelector(".trig-state")), /已暂停/)
  assert.match(text(second.querySelector(".trig-schedule")), /每 15 分钟/)
  assert.match(text(second.querySelector(".trig-meta")), /时区：UTC/)
  assert.match(text(second.querySelector(".trig-meta")), /下次：无/)
  assert.match(text(second.querySelector(".trig-meta")), /上次：已创建 Focus/)
  assert.equal(text(second.querySelector(".trig-toggle")), "启用")
})

test("empty state offers a new button and the refresh button refetches", async () => {
  await openList([])
  assert.equal(node("triggers-empty").hidden, false)
  assert.match(html, /id="triggers-empty"[^>]*>[\s\S]*?还没有触发器/)
  assert.equal(node("triggers-count").textContent, "0 个触发器")
  assert.equal(node("triggers-error").hidden, true)
  fire(node("triggers-empty-new"), "click")
  await settle()
  assert.equal(detailEl().hidden, false)
  assert.equal(node("work-name").textContent, "新建触发器")
  assert.equal(detailEl().querySelectorAll(".trig-kind-btn").length, 3)
  assert.equal(detailEl().querySelectorAll(".trig-section").length, 3)
  assert.match(text(detailEl().querySelector(".trig-preview-note")), /填好表达式/)
  resetTriggers()
  routes([
    ["GET", "/api/v1/triggers", () => reply({ items: [] })],
  ])
  work.openWork("triggers", { root: true })
  await settle()
  routes([
    ["GET", "/api/v1/triggers", () => reply({ items: [triggerOf()] })],
  ])
  resetRequests()
  fire(node("triggers-refresh"), "click")
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/triggers" && call.init.method === "GET").length, 1)
  assert.equal(node("triggers-count").textContent, "1 个触发器")
  assert.equal(node("triggers-list").querySelectorAll(".trig-card").length, 1)
})

test("a failed list read shows a retry line and retry reloads the list", async () => {
  resetTriggers()
  let fail = true
  routes([
    ["GET", "/api/v1/triggers", () => (fail ? reply({ error: "boom" }, 500) : reply({ items: [triggerOf()] }))],
  ])
  work.openWork("triggers", { root: true })
  await settle()
  assert.equal(node("triggers-error").hidden, false)
  assert.match(text(node("triggers-error")), /触发器列表加载失败：boom/)
  assert.equal(node("triggers-list").querySelectorAll(".trig-card").length, 0)
  const retry = node("triggers-error").querySelector(".ui-retry") as FakeElement
  assert.ok(retry)
  fail = false
  fire(retry, "click")
  await settle()
  assert.equal(node("triggers-error").hidden, true)
  assert.equal(node("triggers-list").querySelectorAll(".trig-card").length, 1)
})

async function openNewForm(): Promise<void> {
  await openList([])
  fire(node("triggers-new"), "click")
  await settle()
  assert.equal(detailEl().hidden, false)
  assert.equal(node("work-name").textContent, "新建触发器")
}

test("new trigger validation and kind switching", async () => {
  await openNewForm()
  const names = ["name", "expr", "timezone", "title", "goal", "stages", "role", "repo", "cwd", "token_budget", "max_steps", "overlap", "catch_up", "grace_ms", "max_runs_per_day"]
  for (const name of names) inputNamed(name)
  const notify = detailEl().querySelectorAll(".trig-check-input").find((entry) => entry.getAttribute("name") === "notify_failures") as FakeElement
  assert.ok(notify)
  assert.equal(notify.checked, true)
  assert.equal(inputNamed("grace_ms").disabled, true)
  await submitForm()
  assert.match(text(detailEl().querySelector(".trig-form-error")), /名称不能为空/)
  assert.equal(requests.filter((call) => call.init.method === "POST").length, 0)
  assert.equal(inputNamed("name").classList.contains("is-invalid"), true)
  fillValidForm()
  setInput("expr", "")
  await submitForm()
  assert.match(text(detailEl().querySelector(".trig-form-error")), /表达式不能为空/)
  setInput("expr", "0 9 * * *")
  setInput("timezone", "Mars/Clock")
  await submitForm()
  assert.match(text(detailEl().querySelector(".trig-form-error")), /无效时区：Mars\/Clock/)
  setInput("timezone", "")
  setInput("stages", "只有一段")
  await submitForm()
  assert.match(text(detailEl().querySelector(".trig-form-error")), /阶段需要 2–6 个/)
  setInput("stages", "检查, 汇总")
  fire(kindButton("every"), "click")
  await settle()
  assert.equal(kindButton("every").getAttribute("aria-pressed"), "true")
  assert.match(inputNamed("expr").placeholder, /every 15m/)
  assert.equal(detailEl().querySelectorAll(".trig-preset").length, 3)
  fire(kindButton("cron"), "click")
  await settle()
  assert.equal(kindButton("cron").getAttribute("aria-pressed"), "true")
})

test("new trigger preview and save send the contract payload", async () => {
  await openNewForm()
  fillValidForm()
  setInput("expr", "0 9 * * *")
  const previewBodies: Array<Record<string, any>> = []
  routes([
    ["POST", "/api/v1/triggers/preview", (call: any) => {
      previewBodies.push(bodyOf(call))
      return reply(previewReply(["2026-12-31T01:00:00.000Z", "2027-01-01T01:00:00.000Z", "2027-01-02T01:00:00.000Z"]))
    }],
  ])
  fire(detailEl().querySelector(".trig-preview-btn") as FakeElement, "click")
  await settle()
  assert.equal(previewBodies.length, 1)
  assert.deepEqual(previewBodies[0], { kind: "cron", expr: "0 9 * * *", count: 3 })
  assert.equal(detailEl().querySelectorAll(".trig-preview-item").length, 3)
  assert.match(text(detailEl().querySelector(".trig-preview-tz")), /Asia\/Shanghai/)
  assert.match(text(detailEl().querySelector(".trig-tz")), /Asia\/Shanghai（继承全局）/)
  assert.match(text(detailEl().querySelector(".trig-preview-item")), /2026-12-31 09:00:00/)
  setInput("timezone", "UTC")
  fire(detailEl().querySelector(".trig-preview-btn") as FakeElement, "click")
  await settle()
  assert.equal(previewBodies[1].timezone, "UTC")
  assert.match(text(detailEl().querySelector(".trig-preview-item")), /2026-12-31 01:00:00/)
  setInput("timezone", "")
  setSelect("catch_up", "once_within")
  await settle()
  assert.equal(inputNamed("grace_ms").disabled, false)
  setInput("grace_ms", "5000")
  setInput("max_runs_per_day", "3")
  setInput("token_budget", "5000")
  setInput("max_steps", "10")
  setInput("repo", "/repo")
  setInput("cwd", "/work")
  const notifyNow = detailEl().querySelectorAll(".trig-check-input").find((entry) => entry.getAttribute("name") === "notify_failures") as FakeElement
  notifyNow.checked = false
  fire(notifyNow, "change")
  resetRequests()
  routes([
    ["POST", "/api/v1/triggers", (call: any) => {
      const body = bodyOf(call)
      return reply({ item: triggerOf({ id: "trg-new", name: body.name, kind: body.kind, expr: body.expr, template: body.template, overlap: body.overlap, catchUp: body.catchUp, graceMs: body.graceMs, maxRunsPerDay: body.maxRunsPerDay, notifyFailures: body.notifyFailures, timezone: "Asia/Shanghai", timezoneInherited: true }) }, 201)
    }],
  ])
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  assert.deepEqual(bodyOf(post as any), {
    name: "每日巡检", kind: "cron", expr: "0 9 * * *", timezone: "",
    template: { title: "每日巡检焦点", goal: "检查当天状态并汇报", stages: ["检查", "汇总"], checks: [], deployRequired: false, repo: "/repo", cwd: "/work", tokenBudget: 5000, maxSteps: 10 },
    overlap: "skip", catchUp: "once_within", graceMs: 5000, maxRunsPerDay: 3, notifyFailures: false, enabled: true,
  })
  assert.equal(detailEl().hidden, true)
  assert.equal(node("triggers-list").querySelectorAll(".trig-card").length, 1)
  assert.match(text(node("triggers-list").querySelector(".trig-name")), /每日巡检/)
  assert.equal(node("work-name").textContent, "触发器")
  assert.match(text(node("toast")), /触发器已创建/)
})

test("editing loads detail and runs, previews, and PATCHes preserved template extras without enabled", async () => {
  const item = triggerOf({
    id: "trg-edit",
    name: "每日巡检",
    timezone: "UTC",
    timezoneInherited: false,
    template: { title: "每日巡检焦点", goal: "检查当天状态并汇报", stages: ["检查", "汇总"], role: "reviewer", checks: [{ kind: "command", command: "npm test" }], deployRequired: true, tokenBudget: 5000, maxSteps: 10 },
  })
  const runs = [runOf({ id: "run-a", triggerId: "trg-edit", status: "created", focusId: "foc-9" })]
  await openEdit(item, runs)
  assert.equal(node("work-name").textContent, "每日巡检")
  assert.equal(inputNamed("name").value, "每日巡检")
  assert.equal(inputNamed("expr").value, "@daily")
  assert.equal(inputNamed("timezone").value, "UTC")
  assert.equal(inputNamed("stages").value, "检查, 汇总")
  assert.equal(inputNamed("role").value, "reviewer")
  assert.equal(inputNamed("token_budget").value, "5000")
  assert.equal(inputNamed("max_steps").value, "10")
  assert.match(text(detailEl().querySelector(".trig-tz")), /有效时区：UTC/)
  assert.equal(detailEl().querySelectorAll(".trig-preview-item").length, 3)
  const historyRows = detailEl().querySelectorAll(".trig-run") as FakeElement[]
  assert.equal(historyRows.length, 1)
  assert.match(text(historyRows[0]), /已创建 Focus/)
  assert.match(text(historyRows[0]), /耗时 1.2s/)
  const focusLink = historyRows[0].querySelector(".trig-focus-link") as FakeElement
  assert.ok(focusLink)
  assert.match(String(focusLink.getAttribute("href")), /#\/focus\/foc-9\/agent/)
  setInput("name", "每日巡检（改）")
  setInput("timezone", "")
  setSelect("catch_up", "once_within")
  setInput("grace_ms", "1000")
  resetRequests()
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"]))],
    ["PATCH", "/api/v1/triggers/trg-edit", (call: any) => {
      const body = bodyOf(call)
      return reply({ item: { ...item, name: body.name, timezone: "Asia/Shanghai", timezoneInherited: true, template: body.template, catchUp: body.catchUp, graceMs: body.graceMs } })
    }],
  ])
  await submitForm()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  const body = bodyOf(patch)
  assert.equal(body.name, "每日巡检（改）")
  assert.equal(body.timezone, "")
  assert.equal(body.enabled, undefined)
  assert.deepEqual(body.template.checks, [{ kind: "command", command: "npm test" }])
  assert.equal(body.template.deployRequired, true)
  assert.equal(body.template.role, "reviewer")
  assert.equal(body.catchUp, "once_within")
  assert.equal(body.graceMs, 1000)
  assert.equal(detailEl().hidden, true)
  assert.match(text(node("triggers-list").querySelector(".trig-name")), /每日巡检（改）/)
  assert.match(text(node("triggers-list").querySelector(".trig-meta")), /Asia\/Shanghai（继承）/)
  assert.match(text(node("toast")), /触发器已保存/)
})

test("pause, resume and run now update the card and show the Focus link", async () => {
  await openList([triggerOf()])
  routes([
    ["POST", "/api/v1/triggers/trg-1/pause", () => reply({ item: triggerOf({ enabled: false }) })],
    ["POST", "/api/v1/triggers/trg-1/resume", () => reply({ item: triggerOf({ enabled: true }) })],
    ["POST", "/api/v1/triggers/trg-1/run", (call: any) => {
      const n = requests.filter((entry) => entry.path.endsWith("/run")).length
      if (n === 1) return reply({ outcome: "created", item: triggerOf({ lastStatus: "created", lastRunAt: "2026-12-31T00:00:01.000Z" }), run: runOf({ id: "run-new", status: "created", focusId: "foc-new", manual: true, durationMs: 1200 }) })
      return reply({ outcome: "skipped", item: triggerOf({ lastStatus: "skipped", lastRunAt: "2026-12-31T00:00:02.000Z" }), run: runOf({ id: "run-skip", status: "skipped", focusId: null, skipReason: "overlap", manual: true, durationMs: 3 }) })
    }],
  ])
  resetRequests()
  fire(node("triggers-list").querySelector(".trig-toggle") as FakeElement, "click")
  await settle()
  assert.equal(requests[0]?.path, "/api/v1/triggers/trg-1/pause")
  assert.deepEqual(bodyOf(requests[0]), {})
  assert.match(text(node("triggers-list").querySelector(".trig-state")), /已暂停/)
  assert.equal(text(node("triggers-list").querySelector(".trig-toggle")), "启用")
  fire(node("triggers-list").querySelector(".trig-toggle") as FakeElement, "click")
  await settle()
  assert.equal(requests[1]?.path, "/api/v1/triggers/trg-1/resume")
  assert.match(text(node("triggers-list").querySelector(".trig-state")), /已启用/)
  fire(node("triggers-list").querySelector(".trig-run") as FakeElement, "click")
  await settle()
  const result = node("triggers-run-result")
  assert.equal(result.hidden, false)
  assert.match(text(result), /试跑结果：已创建 Focus/)
  const link = result.querySelector(".trig-focus-link") as FakeElement
  assert.ok(link)
  assert.equal(link.dataset.focusId, "foc-new")
  assert.match(String(link.getAttribute("href")), /#\/focus\/foc-new\/agent/)
  assert.match(text(node("triggers-list").querySelector(".trig-meta")), /上次：已创建 Focus/)
  fire(node("triggers-list").querySelector(".trig-run") as FakeElement, "click")
  await settle()
  assert.match(text(node("triggers-run-result")), /试跑结果：已跳过：已有运行中的 Focus/)
  assert.equal(node("triggers-run-result").querySelectorAll(".trig-focus-link").length, 0)
})

test("detail history shows status, duration, Focus links and skip/error reasons", async () => {
  const item = triggerOf({ id: "trg-hist" })
  const runs = [
    runOf({ id: "run-created", triggerId: "trg-hist", status: "created", focusId: "foc-h1", durationMs: 1200, manual: true }),
    runOf({ id: "run-skip", triggerId: "trg-hist", status: "skipped", focusId: null, skipReason: "daily_limit", durationMs: 2 }),
    runOf({ id: "run-fail", triggerId: "trg-hist", status: "failed", focusId: null, error: "openFocus boom", durationMs: 30 }),
    runOf({ id: "run-missed", triggerId: "trg-hist", status: "missed", focusId: null, skipReason: "missed", durationMs: 1 }),
  ]
  await openEdit(item, runs)
  const rows = detailEl().querySelectorAll(".trig-run") as FakeElement[]
  assert.equal(rows.length, 4)
  assert.match(text(rows[0]), /已创建 Focus/)
  assert.match(text(rows[0]), /手动/)
  assert.match(text(rows[0]), /计划 2026-12-31 08:00:00/)
  assert.match(text(rows[0]), /耗时 1.2s/)
  const link = rows[0].querySelector(".trig-focus-link") as FakeElement
  assert.ok(link)
  assert.equal(link.dataset.focusId, "foc-h1")
  assert.match(text(rows[1]), /已跳过/)
  assert.match(text(rows[1]), /跳过原因：达到每日上限/)
  assert.match(text(rows[2]), /失败/)
  assert.match(text(rows[2]), /错误：openFocus boom/)
  assert.match(text(rows[3]), /已错过/)
  assert.match(text(rows[3]), /跳过原因：错过计划时间/)
})

test("detail actions toggle, run and prepend a run to history", async () => {
  const item = triggerOf({ id: "trg-act" })
  await openEdit(item, [runOf({ id: "run-old", triggerId: "trg-act" })])
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"]))],
    ["POST", "/api/v1/triggers/trg-act/pause", () => reply({ item: triggerOf({ id: "trg-act", enabled: false }) })],
    ["POST", "/api/v1/triggers/trg-act/resume", () => reply({ item: triggerOf({ id: "trg-act", enabled: true }) })],
    ["POST", "/api/v1/triggers/trg-act/run", () => reply({ outcome: "created", item: triggerOf({ id: "trg-act", lastStatus: "created" }), run: runOf({ id: "run-live", triggerId: "trg-act", status: "created", focusId: "foc-live", manual: true }) })],
  ])
  const toggle = detailEl().querySelector(".trig-toggle-detail") as FakeElement
  fire(toggle, "click")
  await settle()
  assert.equal(text(toggle), "启用")
  fire(toggle, "click")
  await settle()
  assert.equal(text(toggle), "暂停")
  resetRequests()
  fire(detailEl().querySelector(".trig-run-detail") as FakeElement, "click")
  await settle()
  const result = detailEl().querySelector(".trig-run-result") as FakeElement
  assert.equal(result.hidden, false)
  assert.match(text(result), /已创建 Focus/)
  const resultLink = result.querySelector(".trig-focus-link") as FakeElement
  assert.ok(resultLink)
  assert.equal(resultLink.dataset.focusId, "foc-live")
  const rows = detailEl().querySelectorAll(".trig-run") as FakeElement[]
  assert.equal(rows.length, 2)
  assert.match(text(rows[0]), /已创建 Focus/)
  assert.equal(rows[0].dataset.runId, "run-live")
})

test("delete asks for confirmation with cascade wording and removes the trigger after confirm", async () => {
  const item = triggerOf({ id: "trg-del" })
  await openEdit(item, [runOf({ triggerId: "trg-del" })])
  const confirm = detailEl().querySelector(".trig-confirm") as FakeElement
  const actions = detailEl().querySelector(".trig-actions") as FakeElement
  assert.equal(confirm.hidden, true)
  assert.equal(actions.hidden, false)
  fire(detailEl().querySelector(".trig-delete") as FakeElement, "click")
  assert.equal(confirm.hidden, false)
  assert.equal(actions.hidden, true)
  const confirmText = text(confirm)
  assert.match(confirmText, /级联删除运行历史/)
  assert.match(confirmText, /已创建的 Focus 不会被取消/)
  fire(confirm.querySelector(".trig-confirm-cancel") as FakeElement, "click")
  assert.equal(confirm.hidden, true)
  assert.equal(actions.hidden, false)
  fire(detailEl().querySelector(".trig-delete") as FakeElement, "click")
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"]))],
    ["DELETE", "/api/v1/triggers/trg-del", () => reply({ deleted: true, id: "trg-del" })],
  ])
  resetRequests()
  fire(confirm.querySelector(".trig-confirm-delete") as FakeElement, "click")
  await settle()
  const del = requests.find((call) => call.init.method === "DELETE")
  assert.ok(del)
  assert.equal(del?.path, "/api/v1/triggers/trg-del")
  assert.equal(detailEl().hidden, true)
  assert.equal(node("triggers-empty").hidden, false)
  assert.equal(node("triggers-list").querySelectorAll(".trig-card").length, 0)
})

test("save failure keeps the form values and shows the server reason", async () => {
  await openList([])
  fire(node("triggers-new"), "click")
  await settle()
  fillValidForm()
  setInput("timezone", "UTC")
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"], "UTC"))],
    ["POST", "/api/v1/triggers", () => reply({ error: "role not found: ghost" }, 400)],
  ])
  await submitForm()
  assert.equal(detailEl().hidden, false)
  assert.match(text(detailEl().querySelector(".trig-form-error")), /创建失败：role not found: ghost/)
  assert.equal(inputNamed("name").value, "每日巡检")
  assert.equal(inputNamed("timezone").value, "UTC")
})

test("precheck fields load, edit, clear and render precheck skip history", async () => {
  const item = triggerOf({
    id: "trg-precheck",
    template: {
      title: "每日巡检焦点", goal: "检查当天状态并汇报", stages: ["检查", "汇总"], checks: [], deployRequired: false,
      precheck: { command: "test -f /tmp/done || exit 10", timeoutMs: 2500, onError: "fail" },
    },
  })
  const runs = [
    runOf({ id: "run-precheck-skip", triggerId: "trg-precheck", status: "skipped", focusId: null, skipReason: "precheck: already done", durationMs: 320 }),
    runOf({ id: "run-precheck-fail", triggerId: "trg-precheck", status: "failed", focusId: null, error: "precheck failed: exit 2: nope", durationMs: 90 }),
  ]
  await openEdit(item, runs)
  assert.equal(inputNamed("precheck_command").value, "test -f /tmp/done || exit 10")
  assert.equal(inputNamed("precheck_timeout_ms").value, "2500")
  assert.equal(inputNamed("precheck_on_error").value, "fail")
  const rows = detailEl().querySelectorAll(".trig-run") as FakeElement[]
  assert.match(text(rows[0]), /前置检查跳过：already done/)
  assert.match(text(rows[1]), /precheck failed: exit 2: nope/)
  setInput("precheck_command", "")
  setInput("precheck_timeout_ms", "")
  setSelect("precheck_on_error", "run")
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"]))],
    ["PATCH", "/api/v1/triggers/trg-precheck", (call: any) => {
      const body = bodyOf(call)
      return reply({ item: { ...item, template: body.template } })
    }],
  ])
  resetRequests()
  await submitForm()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  const body = bodyOf(patch)
  assert.equal(body.template.precheck, null)
  assert.equal(detailEl().hidden, true)
})

test("new trigger form validates and submits precheck configuration", async () => {
  await openList([])
  fire(node("triggers-new"), "click")
  await settle()
  fillValidForm()
  setInput("precheck_command", "echo ok")
  setInput("precheck_timeout_ms", "5000")
  setSelect("precheck_on_error", "fail")
  routes([
    ["POST", "/api/v1/triggers/preview", () => reply(previewReply(["2026-12-31T01:00:00.000Z"]))],
    ["POST", "/api/v1/triggers", (call: any) => {
      const body = bodyOf(call)
      return reply({ item: triggerOf({ id: "trg-precheck-new", name: body.name, template: body.template }) }, 201)
    }],
  ])
  resetRequests()
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST" && call.path === "/api/v1/triggers")
  assert.ok(post)
  assert.deepEqual(bodyOf(post).template.precheck, { command: "echo ok", timeoutMs: 5000, onError: "fail" })
})

test("new trigger form rejects out-of-range precheck timeout before submit", async () => {
  await openList([])
  fire(node("triggers-new"), "click")
  await settle()
  fillValidForm()
  setInput("precheck_command", "true")
  setInput("precheck_timeout_ms", "50")
  await submitForm()
  assert.match(text(detailEl().querySelector(".trig-form-error")), /100–120000/)
  assert.equal(inputNamed("precheck_timeout_ms").classList.contains("is-invalid"), true)
  assert.equal(requests.filter((call) => call.init.method === "POST" && call.path === "/api/v1/triggers").length, 0)
})
