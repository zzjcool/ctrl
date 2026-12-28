import assert from "node:assert/strict"
import { test } from "node:test"
import { ensureElement, flatText, loadApp, reply, resetRequests, requests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const roles = await moduleOf("roles.js")
const detail = await moduleOf("roles-detail.js")
const work = await moduleOf("work.js")
const route = await moduleOf("route.js")
const timeFormat = await moduleOf("time-format.js")
const roleFocuses = await moduleOf("role-focuses.js")

const rolesState = roles.rolesState as Record<string, any>

function node(id: string): FakeElement {
  const found = ensureElement(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function text(target: FakeElement | null | undefined): string {
  return target ? flatText(target) : ""
}

function fire(target: FakeElement, type: string): void {
  const event = { type, target, preventDefault() {} }
  for (const handler of [...(target.handlers.get(type) ?? [])]) handler(event)
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settle()
  await settle()
}

function roleOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "role-1",
    name: "代码审查员",
    description: "逐行审查改动",
    workdir: "",
    systemPrompt: "只报告真实问题。",
    skills: [],
    mcpServers: [],
    extensions: [],
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  }
}

function optionsOf(): Record<string, any> {
  return { skills: [], mcpServers: [], extensions: [], errors: [] }
}

function focusItem(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "foc-1",
    title: "修复登录超时",
    summary: "排查会话过期",
    state: "doing",
    actorState: "running",
    actorStatus: "running",
    roleId: "role-1",
    roleName: "代码审查员",
    updatedAt: "2026-12-17T08:15:00.000Z",
    deliveredAt: "",
    ...overrides,
  }
}

function focusPage(items: Array<Record<string, any>>, overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    role: { id: "role-1", name: "代码审查员" },
    items,
    total: items.length,
    limit: 3,
    offset: 0,
    hasMore: false,
    ...overrides,
  }
}

function resetRoles(): void {
  rolesState.roles = []
  rolesState.loaded = false
  rolesState.loading = false
  rolesState.error = ""
  rolesState.options = null
  rolesState.optionsError = ""
  work.closeWork({ root: true })
  resetRequests()
}

function routes(handlers: Array<[string, string, (call: any) => unknown]>): void {
  respondWith((call: any) => {
    for (const [method, path, handler] of handlers) {
      if (call.init.method === method && call.path === path) return handler(call)
    }
    return reply({ error: "unexpected " + call.path }, 404)
  })
}

async function openRole(
  focusHandler: (call: any) => unknown,
  role: Record<string, any> = roleOf(),
): Promise<void> {
  resetRoles()
  rolesState.roles = [role]
  rolesState.loaded = true
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["GET", `/api/v1/roles/${role.id}`, () => reply(role)],
    ["GET", `/api/v1/roles/${role.id}/focuses?limit=3&offset=0`, focusHandler],
  ])
  await detail.openRoleDetail(role.id)
  await settleTwice()
}

function recentSection(): FakeElement {
  const found = node("roles-detail").querySelector(".role-recent") as FakeElement | null
  assert.ok(found, "the edit form has no recent focuses section")
  return found
}

test("opening an edit role puts configuration first and renders compact focus rows", async () => {
  const first = focusItem({ id: "foc-1", title: "修复登录超时", summary: "排查会话过期", state: "doing" })
  const second = focusItem({
    id: "foc/2",
    title: "补充回归测试",
    summary: "",
    state: "done",
    updatedAt: "2026-12-16T01:00:00.000Z",
    deliveredAt: "2026-12-17T09:30:00.000Z",
  })
  const third = focusItem({
    id: "foc-3",
    title: "失败的分析",
    summary: "执行失败",
    state: "failed",
    updatedAt: "2026-12-15T01:00:00.000Z",
    deliveredAt: "2026-12-16T02:00:00.000Z",
  })
  await openRole(() => reply(focusPage([first, second, third])))
  const section = recentSection()
  assert.equal(section.tagName, "SECTION")
  assert.match(text(section), /最近执行的 Focus/)
  assert.equal(text(section.querySelector(".role-recent-count")), "共 3 个")
  const body = node("roles-detail").querySelector(".role-form-body") as FakeElement
  const config = body.children[0] as FakeElement
  assert.equal(config.className, "role-config")
  assert.equal(text(config.querySelector(".role-config-title")), "角色配置")
  assert.equal(body.children[1], section)
  assert.equal(config.querySelectorAll(".role-group").length, 3)
  assert.equal(config.querySelectorAll(".role-policy-section").length, 1)
  const policySection = config.querySelector(".role-policy-section") as FakeElement
  assert.equal(policySection.dataset.roleSection, "machines")
  assert.match(text(policySection), /工作机器/)
  assert.match(text(policySection), /可用机器/)
  assert.equal(config.querySelectorAll(".role-tool-check").length, 0)
  assert.equal(config.querySelectorAll(".role-tool-approval").length, 0)
  assert.equal(config.querySelectorAll(".role-policy-mode").length, 0)
  assert.equal(config.querySelectorAll(".role-policy-tags-input").length, 0)
  assert.equal(config.querySelectorAll(".role-machine-default").length, 0)
  assert.equal(config.querySelectorAll(".role-policy-summary").length, 0)
  assert.equal(config.querySelectorAll(".role-policy-json").length, 0)
  assert.equal(text(config).includes("工具与权限"), false)
  assert.equal(body.querySelectorAll(".role-config").length, 1)
  const links = section.querySelectorAll(".role-focus-link") as FakeElement[]
  assert.equal(links.length, 3)
  assert.equal(section.querySelectorAll(".role-focus-row").length, 3)
  assert.equal(section.querySelectorAll(".role-focus-top").length, 0)
  assert.equal(section.querySelectorAll(".role-focus-id").length, 0)
  assert.equal(section.querySelectorAll(".role-recent-toggle").length, 0)
  assert.equal(links[0]?.tagName, "A")
  assert.equal(links[0]?.href, "#/focus/foc-1")
  assert.equal(links[0]?.getAttribute("href"), "#/focus/foc-1")
  assert.deepEqual(route.parseHash(String(links[0]?.href)), { page: "focus", id: "foc-1", ok: true })
  assert.equal(links[1]?.href, "#/focus/foc%2F2")
  assert.deepEqual(route.parseHash(String(links[1]?.href)), { page: "focus", id: "foc/2", ok: true })
  assert.match(text(links[0]), /修复登录超时/)
  assert.match(text(links[0]), /排查会话过期/)
  assert.match(text(links[0]), /在跑/)
  assert.equal(links[0]?.querySelectorAll(".role-focus-state").length, 1)
  const meta = links[0]?.querySelector(".role-focus-meta") as FakeElement
  assert.equal(meta.querySelector(".role-focus-state")?.textContent, "在跑")
  assert.equal(meta.querySelector(".role-focus-time")?.textContent, timeFormat.timeLabel(timeFormat.toDate(first.updatedAt)))
  assert.equal(meta.children.length, 2)
  const chip = links[0]?.querySelector(".role-focus-state") as FakeElement
  assert.equal(chip.getAttribute("data-chip"), "busy")
  assert.equal(chip.textContent, "在跑")
  const stamp = links[0]?.querySelector(".role-focus-time") as FakeElement
  assert.equal(stamp.textContent, timeFormat.timeLabel(timeFormat.toDate(first.updatedAt)))
  assert.equal(stamp.title, "")
  assert.equal(stamp.getAttribute("title"), null)
  assert.equal(links[1]?.querySelector(".role-focus-summary"), null)
  assert.match(text(links[1]), /已完成/)
  assert.equal((links[1]?.querySelector(".role-focus-state") as FakeElement).getAttribute("data-chip"), "ok")
  const doneStamp = links[1]?.querySelector(".role-focus-time") as FakeElement
  assert.equal(doneStamp.textContent, timeFormat.timeLabel(timeFormat.toDate(second.deliveredAt)))
  assert.equal(doneStamp.title, "")
  assert.equal(doneStamp.getAttribute("title"), null)
  assert.match(text(links[2]), /已失败/)
  assert.equal((links[2]?.querySelector(".role-focus-state") as FakeElement).getAttribute("data-chip"), "fail")
})

test("the first focus load shows three skeleton rows and then settles", async () => {
  resetRoles()
  rolesState.roles = [roleOf()]
  rolesState.loaded = true
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["GET", "/api/v1/roles/role-1", () => reply(roleOf())],
    ["GET", "/api/v1/roles/role-1/focuses?limit=3&offset=0", () => pending],
  ])
  await detail.openRoleDetail("role-1")
  await settle()
  const section = recentSection()
  const body = node("roles-detail").querySelector(".role-form-body") as FakeElement
  assert.equal((body.children[0] as FakeElement)?.className, "role-config")
  assert.equal(body.children[1], section)
  assert.equal(section.querySelectorAll(".role-recent-skeleton").length, 3)
  assert.ok(section.querySelectorAll(".skeleton-line").length >= 6)
  assert.equal(text(section.querySelector(".skeleton-label")), "正在读取最近 Focus")
  assert.equal(text(section.querySelector(".role-recent-count")), "共 0 个")
  release(reply(focusPage([focusItem()])))
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-recent-skeleton").length, 0)
  assert.equal(section.querySelectorAll(".role-focus-link").length, 1)
})

test("an empty focus list shows the empty state", async () => {
  await openRole(() => reply(focusPage([])))
  const section = recentSection()
  assert.match(text(section), /这个角色还没有执行过 Focus/)
  assert.equal(section.querySelectorAll(".role-focus-link").length, 0)
  assert.equal(text(section.querySelector(".role-recent-count")), "共 0 个")
  assert.equal(section.querySelector(".role-recent-error"), null)
  assert.equal(section.querySelector(".role-recent-toggle"), null)
})

test("a failed focus load shows the reason and retries into the list", async () => {
  let fail = true
  const handler = () => (fail ? reply({ error: "boom" }, 500) : reply(focusPage([focusItem()])))
  await openRole(handler)
  const section = recentSection()
  const error = section.querySelector(".role-recent-error") as FakeElement
  assert.ok(error)
  assert.equal(error.getAttribute("role"), "alert")
  assert.match(text(error), /最近 Focus 加载失败：boom/)
  const formError = node("roles-detail").querySelector(".role-form-error") as FakeElement
  assert.equal(formError.hidden, true)
  const retry = error.querySelector(".ui-retry") as FakeElement
  assert.equal(retry.tagName, "BUTTON")
  assert.equal(retry.type, "button")
  fail = false
  fire(retry, "click")
  await settleTwice()
  assert.equal(section.querySelector(".role-recent-error"), null)
  assert.equal(section.querySelectorAll(".role-focus-link").length, 1)
  assert.equal(text(section.querySelector(".role-recent-count")), "共 1 个")
})

test("default shows three recent focuses and show all loads every page before collapse restores three", async () => {
  const items = [1, 2, 3].map((index) => focusItem({ id: `foc-${index}`, title: `第 ${index} 条` }))
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  await openRole(() => reply(focusPage(items, { total: 5, hasMore: true })))
  const section = recentSection()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 3)
  assert.equal(text(section.querySelector(".role-recent-count")), "共 5 个")
  const toggle = section.querySelector(".role-recent-toggle") as FakeElement
  assert.equal(toggle.tagName, "BUTTON")
  assert.equal(toggle.type, "button")
  assert.equal(toggle.textContent, "查看全部（共 5 个）")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  const listId = toggle.getAttribute("aria-controls")
  assert.equal(listId, "role-focus-list-role-1")
  assert.equal(section.querySelector(".role-focus-list")?.id, listId)
  resetRequests()
  respondWith((call: any) => {
    if (call.init.method === "GET" && call.path === "/api/v1/roles/role-1/focuses?limit=100&offset=3") return pending
    return reply({ error: "unexpected " + call.path }, 404)
  })
  fire(toggle, "click")
  const loading = section.querySelector(".role-recent-toggle") as FakeElement
  assert.equal(loading.getAttribute("aria-expanded"), "true")
  assert.equal(loading.getAttribute("aria-busy"), "true")
  assert.equal(loading.textContent, "加载中…")
  assert.equal(loading.disabled, false)
  assert.ok(requests.some((call) => call.path === "/api/v1/roles/role-1/focuses?limit=100&offset=3"))
  release(reply(focusPage([focusItem({ id: "foc-4", title: "第 4 条" }), focusItem({ id: "foc-5", title: "第 5 条" })], { total: 5, limit: 100, offset: 3, hasMore: false })))
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 5)
  assert.match(text(section), /第 5 条/)
  const collapse = section.querySelector(".role-recent-toggle") as FakeElement
  assert.equal(collapse.textContent, "收起")
  assert.equal(collapse.getAttribute("aria-expanded"), "true")
  assert.equal(collapse.getAttribute("aria-controls"), listId)
  resetRequests()
  fire(collapse, "click")
  assert.equal(section.querySelectorAll(".role-focus-link").length, 3)
  assert.equal(section.querySelector(".role-recent-toggle")?.getAttribute("aria-expanded"), "false")
  assert.equal(section.querySelector(".role-recent-toggle")?.textContent, "查看全部（共 5 个）")
  assert.equal(requests.length, 0)
  resetRequests()
  fire(section.querySelector(".role-recent-toggle") as FakeElement, "click")
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 5)
  assert.equal(requests.length, 0)
})

test("show all continues across backend pages without dropping items", async () => {
  const first = [1, 2, 3].map((index) => focusItem({ id: `foc-${index}`, title: `第 ${index} 条` }))
  const middle = Array.from({ length: 100 }, (_, index) => focusItem({ id: `foc-mid-${index}`, title: `中间 ${index}` }))
  const last = [focusItem({ id: "foc-last-1", title: "最后一条" }), focusItem({ id: "foc-last-2", title: "最后二条" })]
  respondWith((call: any) => {
    if (call.path === "/api/v1/roles/role-1/focuses?limit=3&offset=0") return reply(focusPage(first, { total: 105, hasMore: true }))
    if (call.path === "/api/v1/roles/role-1/focuses?limit=100&offset=3") return reply(focusPage(middle, { total: 105, limit: 100, offset: 3, hasMore: true }))
    if (call.path === "/api/v1/roles/role-1/focuses?limit=100&offset=103") return reply(focusPage(last, { total: 105, limit: 100, offset: 103, hasMore: false }))
    return reply({ error: "unexpected " + call.path }, 404)
  })
  resetRoles()
  rolesState.roles = [roleOf()]
  rolesState.loaded = true
  await detail.openRoleDetail("role-1")
  await settleTwice()
  const section = recentSection()
  fire(section.querySelector(".role-recent-toggle") as FakeElement, "click")
  await settleTwice()
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 105)
  assert.match(text(section), /最后二条/)
  assert.equal(section.querySelector(".role-recent-toggle")?.textContent, "收起")
})

test("a failed show all keeps existing rows and retries the same offset", async () => {
  const first = [1, 2, 3].map((index) => focusItem({ id: `foc-${index}`, title: `第 ${index} 条` }))
  let failPage = true
  const routesForPages = (call: any) => {
    if (call.path === "/api/v1/roles/role-1/focuses?limit=3&offset=0") {
      return reply(focusPage(first, { total: 4, hasMore: true }))
    }
    if (call.path === "/api/v1/roles/role-1/focuses?limit=100&offset=3") {
      return failPage ? reply({ error: "page down" }, 500) : reply(focusPage([focusItem({ id: "foc-4", title: "第 4 条" })], { total: 4, limit: 100, offset: 3, hasMore: false }))
    }
    return reply({ error: "unexpected " + call.path }, 404)
  }
  await openRole(() => reply(focusPage(first, { total: 4, hasMore: true })))
  const section = recentSection()
  respondWith(routesForPages)
  fire(section.querySelector(".role-recent-toggle") as FakeElement, "click")
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 3)
  const error = section.querySelector(".role-recent-error") as FakeElement
  assert.match(text(error), /最近 Focus 加载失败：page down/)
  assert.equal(section.querySelector(".role-recent-toggle")?.getAttribute("aria-expanded"), "true")
  failPage = false
  fire(error.querySelector(".ui-retry") as FakeElement, "click")
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 4)
  assert.equal(section.querySelector(".role-recent-error"), null)
  assert.equal(section.querySelector(".role-recent-toggle")?.textContent, "收起")
})

test("the new role form makes no focuses request", async () => {
  resetRoles()
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["GET", "/api/v1/roles", () => reply({ roles: [] })],
  ])
  await detail.openRoleDetail("new")
  await settleTwice()
  assert.equal(node("roles-detail").querySelector(".role-recent"), null)
  assert.equal(requests.some((call) => call.path.includes("/focuses")), false)
})

test("an inactive section ignores late focus responses", async () => {
  resetRequests()
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  respondWith(() => pending)
  let active = true
  const section = roleFocuses.createRoleFocusesSection({ id: "role-1", name: "代码审查员" }, () => active)
  const body = section.querySelector(".role-recent-body") as FakeElement
  assert.equal(body.querySelectorAll(".role-recent-skeleton").length, 3)
  active = false
  release(reply(focusPage([focusItem()])))
  await settleTwice()
  assert.equal(body.querySelectorAll(".role-focus-link").length, 0)
  assert.equal(body.querySelectorAll(".role-recent-skeleton").length, 3)
})

test("role focus normalization keeps safe defaults", async () => {
  const list = roleFocuses.normalizeRoleFocusList({
    items: [{ id: "foc-1", title: "标题", state: "done" }, { title: "没有 id" }, null],
    total: 4,
    hasMore: true,
  })
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].id, "foc-1")
  assert.equal(list.items[0].summary, "")
  assert.equal(list.total, 4)
  assert.equal(list.limit, 20)
  assert.equal(list.offset, 0)
  assert.equal(list.hasMore, true)
  const empty = roleFocuses.normalizeRoleFocusList(null)
  assert.deepEqual(empty, { items: [], total: 0, limit: 20, offset: 0, hasMore: false })
})
