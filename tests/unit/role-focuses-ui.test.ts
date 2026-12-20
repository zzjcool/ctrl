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
    limit: 20,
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
    ["GET", `/api/v1/roles/${role.id}/focuses?limit=20&offset=0`, focusHandler],
  ])
  await detail.openRoleDetail(role.id)
  await settleTwice()
}

function recentSection(): FakeElement {
  const found = node("roles-detail").querySelector(".role-recent") as FakeElement | null
  assert.ok(found, "the edit form has no recent focuses section")
  return found
}

test("opening an edit role renders focus rows with labels, summaries, times and links", async () => {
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
  assert.equal(body.children[0], section)
  const links = section.querySelectorAll(".role-focus-link") as FakeElement[]
  assert.equal(links.length, 3)
  assert.equal(links[0]?.tagName, "A")
  assert.equal(links[0]?.href, "#/focus/foc-1")
  assert.equal(links[0]?.getAttribute("href"), "#/focus/foc-1")
  assert.deepEqual(route.parseHash(String(links[0]?.href)), { page: "focus", id: "foc-1", ok: true })
  assert.equal(links[1]?.href, "#/focus/foc%2F2")
  assert.deepEqual(route.parseHash(String(links[1]?.href)), { page: "focus", id: "foc/2", ok: true })
  assert.match(text(links[0]), /修复登录超时/)
  assert.match(text(links[0]), /排查会话过期/)
  assert.match(text(links[0]), /在跑/)
  assert.match(text(links[0]), /foc-1/)
  const chip = links[0]?.querySelector(".role-focus-state") as FakeElement
  assert.equal(chip.getAttribute("data-chip"), "busy")
  assert.equal(chip.textContent, "在跑")
  const stamp = links[0]?.querySelector(".role-focus-time") as FakeElement
  assert.equal(stamp.textContent, timeFormat.timeLabel(timeFormat.toDate(first.updatedAt)))
  assert.equal(stamp.title, timeFormat.absoluteTime(first.updatedAt))
  assert.equal(stamp.getAttribute("title"), timeFormat.absoluteTime(first.updatedAt))
  assert.equal(links[1]?.querySelector(".role-focus-summary"), null)
  assert.match(text(links[1]), /已完成/)
  assert.equal((links[1]?.querySelector(".role-focus-state") as FakeElement).getAttribute("data-chip"), "ok")
  const doneStamp = links[1]?.querySelector(".role-focus-time") as FakeElement
  assert.equal(doneStamp.textContent, timeFormat.timeLabel(timeFormat.toDate(second.deliveredAt)))
  assert.equal(doneStamp.title, timeFormat.absoluteTime(second.deliveredAt))
  assert.match(text(links[2]), /已失败/)
  assert.equal((links[2]?.querySelector(".role-focus-state") as FakeElement).getAttribute("data-chip"), "fail")
})

test("the first focus load shows two skeleton rows and then settles", async () => {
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
    ["GET", "/api/v1/roles/role-1/focuses?limit=20&offset=0", () => pending],
  ])
  await detail.openRoleDetail("role-1")
  await settle()
  const section = recentSection()
  assert.equal(section.querySelectorAll(".role-recent-skeleton").length, 2)
  assert.ok(section.querySelectorAll(".skeleton-line").length >= 2)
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
  assert.equal(section.querySelector(".role-recent-more"), null)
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

test("load more appends the next offset and hides once exhausted", async () => {
  const first = focusItem({ id: "foc-1", title: "第一条" })
  const second = focusItem({ id: "foc-2", title: "第二条", state: "done", deliveredAt: "2026-12-17T09:30:00.000Z" })
  const third = focusItem({ id: "foc-3", title: "第三条", state: "failed" })
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  await openRole(() => reply(focusPage([first, second], { total: 3, hasMore: true })))
  const section = recentSection()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 2)
  const more = section.querySelector(".role-recent-more") as FakeElement
  assert.equal(more.tagName, "BUTTON")
  assert.equal(more.type, "button")
  assert.equal(more.textContent, "加载更多（还有 1 个）")
  resetRequests()
  respondWith((call: any) => {
    if (call.init.method === "GET" && call.path === "/api/v1/roles/role-1/focuses?limit=20&offset=2") return pending
    return reply({ error: "unexpected " + call.path }, 404)
  })
  fire(more, "click")
  const loading = section.querySelector(".role-recent-more") as FakeElement
  assert.equal(loading.disabled, true)
  assert.equal(loading.textContent, "加载中…")
  assert.ok(requests.some((call) => call.path === "/api/v1/roles/role-1/focuses?limit=20&offset=2"))
  release(reply(focusPage([third], { total: 3, offset: 2, hasMore: false })))
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 3)
  assert.match(text(section), /第三条/)
  assert.equal(section.querySelector(".role-recent-more"), null)
})

test("a failed next page keeps existing rows and retries the same offset", async () => {
  const first = focusItem({ id: "foc-1", title: "第一条" })
  const second = focusItem({ id: "foc-2", title: "第二条" })
  let failPage = true
  const routesForPages = (call: any) => {
    if (call.path === "/api/v1/roles/role-1/focuses?limit=20&offset=0") {
      return reply(focusPage([first, second], { total: 3, hasMore: true }))
    }
    if (call.path === "/api/v1/roles/role-1/focuses?limit=20&offset=2") {
      return failPage ? reply({ error: "page down" }, 500) : reply(focusPage([second], { total: 3, offset: 2 }))
    }
    return reply({ error: "unexpected " + call.path }, 404)
  }
  await openRole(() => reply(focusPage([first, second], { total: 3, hasMore: true })))
  const section = recentSection()
  respondWith(routesForPages)
  const more = section.querySelector(".role-recent-more") as FakeElement
  fire(more, "click")
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 2)
  const error = section.querySelector(".role-recent-error") as FakeElement
  assert.match(text(error), /最近 Focus 加载失败：page down/)
  failPage = false
  fire(error.querySelector(".ui-retry") as FakeElement, "click")
  await settleTwice()
  assert.equal(section.querySelectorAll(".role-focus-link").length, 3)
  assert.equal(section.querySelector(".role-recent-error"), null)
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
  assert.equal(body.querySelectorAll(".role-recent-skeleton").length, 2)
  active = false
  release(reply(focusPage([focusItem()])))
  await settleTwice()
  assert.equal(body.querySelectorAll(".role-focus-link").length, 0)
  assert.equal(body.querySelectorAll(".role-recent-skeleton").length, 2)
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
