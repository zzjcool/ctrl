import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { ensureElement, flatText, loadApp, reply, resetRequests, requests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const caps = await moduleOf("capabilities.js")
const detail = await moduleOf("capabilities-detail.js")
const roles = await moduleOf("roles.js")
const rolesDetail = await moduleOf("roles-detail.js")
const work = await moduleOf("work.js")

const capabilitiesState = caps.capabilitiesState as Record<string, any>
const rolesState = roles.rolesState as Record<string, any>
const html = readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8")
const revamp = readFileSync(new URL("../../src/web/public/revamp.css", import.meta.url), "utf8")

function node(id: string): FakeElement {
  const found = ensureElement(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function text(target: FakeElement | null | undefined): string {
  return target ? flatText(target) : ""
}

function fire(target: FakeElement, type: string, extra: Record<string, unknown> = {}): void {
  const event = { type, target, preventDefault() {}, ...extra }
  for (const handler of [...(target.handlers.get(type) ?? [])]) handler(event)
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settleTwice(): Promise<void> {
  await settle()
  await settle()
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

function resetCapabilities(): void {
  capabilitiesState.capabilities = []
  capabilitiesState.loaded = false
  capabilitiesState.loading = false
  capabilitiesState.error = ""
  capabilitiesState.warnings = []
  capabilitiesState.filter = "all"
  work.closeWork({ root: true })
  resetRequests()
}

function capOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "cap-1",
    kind: "skill",
    name: "review",
    description: "代码审查能力",
    source: { type: "upload", path: "skills/review/SKILL.md" },
    config: { content: "---\nname: review\ndescription: 代码审查\n---\n正文" },
    enabled: true,
    validation: null,
    refs: 2,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  }
}

function mcpOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return capOf({
    id: "cap-mcp",
    kind: "mcp",
    name: "github",
    description: "GitHub MCP",
    source: { type: "mcp-form" },
    config: {
      command: "npx",
      args: ["-y", "@mcp/github"],
      env: { GITHUB_TOKEN: "literal" },
      cwd: "/work",
      type: "stdio",
      exposure: "deferred",
      timeout: 30000,
    },
    refs: 1,
    ...overrides,
  })
}

async function openList(list: Array<Record<string, any>>, errors: Array<Record<string, any>> = []): Promise<void> {
  resetCapabilities()
  routes([["GET", "/api/v1/capabilities", () => reply({ capabilities: list, errors })]])
  work.openWork("capabilities", { root: true })
  await settleTwice()
}

async function openNew(): Promise<void> {
  resetCapabilities()
  routes([["GET", "/api/v1/capabilities", () => reply({ capabilities: [], errors: [] })]])
  work.openWork("capabilities", { root: true })
  await settleTwice()
  fire(node("capabilities-new"), "click")
  await settleTwice()
}

async function openEdit(capability: Record<string, any>): Promise<void> {
  resetCapabilities()
  routes([["GET", "/api/v1/capabilities", () => reply({ capabilities: [capability], errors: [] })]])
  work.openWork("capabilities", { root: true })
  await settleTwice()
  fire(node("capabilities-list").querySelector(".cap-card") as FakeElement, "click")
  await settleTwice()
}

function detailEl(): FakeElement {
  return node("capabilities-detail")
}

function inputNamed(name: string): FakeElement {
  const found = detailEl().querySelectorAll(".cap-input").find((entry) => entry.getAttribute("name") === name)
  assert.ok(found, `missing input ${name}`)
  return found as FakeElement
}

function fillInput(name: string, value: string): void {
  const input = inputNamed(name)
  input.value = value
  fire(input, "input")
}

function kindButton(kind: string): FakeElement {
  const found = detailEl().querySelectorAll(".cap-kind-btn").find((entry) => entry.dataset.capKind === kind)
  assert.ok(found, `missing kind button ${kind}`)
  return found as FakeElement
}

function transportButton(transport: string): FakeElement {
  const found = detailEl().querySelectorAll(".cap-transport-btn").find((entry) => entry.dataset.capTransport === transport)
  assert.ok(found, `missing transport button ${transport}`)
  return found as FakeElement
}

function tabOf(filter: string): FakeElement {
  const found = node("capabilities-tabs").querySelectorAll(".cap-tab").find((entry) => entry.dataset.capFilter === filter)
  assert.ok(found, `missing tab ${filter}`)
  return found as FakeElement
}

async function submitForm(): Promise<void> {
  fire(detailEl().querySelector(".cap-form") as FakeElement, "submit")
  await settleTwice()
}

function roleDetailEl(): FakeElement {
  return node("roles-detail")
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

function optionsOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    skills: [
      { name: "review", description: "代码审查", id: "sk-1", kind: "skill", enabled: true, status: "ok", source: "local-path" },
      { name: "off-skill", description: "停用技能", status: "disabled", source: "upload" },
      { name: "bad-skill", description: "坏技能", status: "error" },
      { name: "raw-skill", description: "未校验技能", enabled: true },
    ],
    mcpServers: [],
    extensions: [],
    errors: [],
    ...overrides,
  }
}

async function openRoleNew(role: Record<string, any> | null, options: Record<string, any>): Promise<void> {
  resetRoles()
  rolesState.roles = role === null ? [] : [role]
  rolesState.loaded = true
  routes([
    ["GET", "/api/v1/roles/options", () => reply(options)],
    ["GET", "/api/v1/roles", () => reply({ roles: role === null ? [] : [role] })],
    ["GET", `/api/v1/roles/${role === null ? "new" : role.id}`, () => (role === null ? reply({ error: "not found" }, 404) : reply(role))],
  ])
  await rolesDetail.openRoleDetail(role === null ? "new" : role.id)
  await settleTwice()
}

test("the rail carries a 能力 entry and the capabilities page before 设置", () => {
  assert.match(html, /data-work-open="capabilities"[^>]*data-label="能力"[^>]*aria-current="false"/)
  assert.match(html, /data-icon="capabilities"[^>]*><\/span>\s*<span class="side-name">能力<\/span>/)
  assert.match(html, /data-work-page="capabilities" aria-label="能力" hidden/)
  assert.ok(html.indexOf('data-work-page="roles"') < html.indexOf('data-work-page="capabilities"'))
  assert.ok(html.indexOf('data-work-page="capabilities"') < html.indexOf('data-work-page="settings"'))
  assert.match(html, /id="capabilities-panel"/)
  assert.match(html, /id="capabilities-detail"/)
  assert.match(html, /id="capabilities-tabs"/)
  assert.match(html, /id="capabilities-warnings"[^>]*hidden/)
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 3)
  assert.match(revamp, /\.cap-card:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)/)
  assert.match(revamp, /@media \(max-width: 919px\)[\s\S]*?\.cap-input\s*\{[^}]*min-height: 44px/)
})

test("capability list waits with three skeletons then paints count, cards, health, source, refs and warnings", async () => {
  resetCapabilities()
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  respondWith(() => pending)
  work.openWork("capabilities", { root: true })
  await settle()
  assert.equal(node("capabilities-list").querySelectorAll(".cap-row").length, 3)
  const skeletonCards = node("capabilities-list").querySelectorAll(".cap-card") as FakeElement[]
  assert.equal(skeletonCards.length, 3)
  assert.equal(skeletonCards.every((card) => card.classList.contains("is-skeleton")), true)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-card-top").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-name").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-kind").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-health").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-dot").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-health-text").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-desc").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-meta").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-source").length, 3)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-refs").length, 3)
  assert.ok(node("capabilities-list").querySelectorAll(".skeleton-line").length >= 6)
  assert.equal(node("capabilities-list").querySelectorAll(".skeleton-label").length, 0)
  const loadingLabels = node("capabilities-panel").querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(loadingLabels.map((label) => label.textContent), ["正在读取能力"])
  assert.equal(node("capabilities-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("capabilities-empty").hidden, true)
  assert.equal(node("capabilities-count").textContent, "—")
  const list = [
    capOf({ id: "cap-bad", name: "broken", kind: "mcp", validation: { ok: false, error: "bad" }, refs: 0, source: { type: "mcp-json" } }),
    capOf({ id: "cap-mcp", name: "github", kind: "mcp", validation: { ok: true, details: { tools: ["search"], toolCount: 1 } }, refs: 0, source: { type: "mcp-form" } }),
    capOf({ id: "cap-ext", name: "my-ext", kind: "extension", enabled: false, validation: { ok: true }, refs: 1, source: { type: "upload" } }),
    capOf({ id: "cap-skill", name: "review", kind: "skill", validation: null, refs: 2, source: { type: "local-path" } }),
  ]
  release(reply({ capabilities: list, errors: [{ source: "skills", message: "无法读取目录" }] }))
  await settleTwice()
  assert.equal(node("capabilities-count").textContent, "4 项能力")
  assert.equal(node("capabilities-panel").getAttribute("aria-busy"), null)
  assert.equal(node("capabilities-panel").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("capabilities-warnings").hidden, false)
  assert.match(text(node("capabilities-warnings")), /skills: 无法读取目录/)
  const cards = node("capabilities-list").querySelectorAll(".cap-card") as FakeElement[]
  assert.equal(cards.length, 4)
  const first = cards[0] as FakeElement
  assert.match(text(first.querySelector(".cap-name")), /broken/)
  assert.match(text(first.querySelector(".cap-kind")), /MCP/)
  assert.match(text(first.querySelector(".cap-health")), /异常/)
  assert.match(text(first.querySelector(".cap-meta")), /mcp\.json/)
  assert.match(text(first.querySelector(".cap-meta")), /被 0 个角色引用/)
  const second = cards[1] as FakeElement
  assert.match(text(second.querySelector(".cap-name")), /github/)
  assert.match(text(second.querySelector(".cap-kind")), /MCP/)
  assert.match(text(second.querySelector(".cap-health")), /正常/)
  assert.match(text(second.querySelector(".cap-meta")), /表单/)
  const third = cards[2] as FakeElement
  assert.match(text(third.querySelector(".cap-kind")), /扩展/)
  assert.match(text(third.querySelector(".cap-health")), /已停用/)
  assert.ok((third.querySelector(".cap-dot") as FakeElement).classList.contains("is-off"))
  const fourth = cards[3] as FakeElement
  assert.match(text(fourth.querySelector(".cap-health")), /未校验/)
  assert.match(text(fourth.querySelector(".cap-meta")), /本地目录/)
  assert.match(text(fourth.querySelector(".cap-meta")), /被 2 个角色引用/)
})

test("filter tabs show per-kind counts and filter cards locally without another request", async () => {
  await openList([capOf(), capOf({ id: "cap-mcp", name: "github", kind: "mcp" }), capOf({ id: "cap-ext", name: "ext", kind: "extension" })])
  const tabs = node("capabilities-tabs").querySelectorAll(".cap-tab") as FakeElement[]
  assert.equal(tabs.length, 4)
  assert.match(text(tabOf("all")), /全部/)
  assert.match(text(tabOf("all")), /3/)
  assert.match(text(tabOf("skill")), /Skill/)
  assert.match(text(tabOf("skill")), /1/)
  assert.match(text(tabOf("mcp")), /MCP/)
  assert.equal(tabOf("all").classList.contains("is-active"), true)
  assert.equal(tabOf("all").getAttribute("aria-pressed"), "true")
  assert.equal(tabOf("mcp").getAttribute("aria-pressed"), "false")
  const before = requests.filter((call) => call.path === "/api/v1/capabilities").length
  fire(tabOf("mcp"), "click")
  await settle()
  const cards = node("capabilities-list").querySelectorAll(".cap-card") as FakeElement[]
  assert.equal(cards.length, 1)
  assert.match(text(cards[0]), /github/)
  assert.equal(tabOf("mcp").classList.contains("is-active"), true)
  assert.equal(tabOf("mcp").getAttribute("aria-pressed"), "true")
  assert.equal(tabOf("all").getAttribute("aria-pressed"), "false")
  assert.equal(requests.filter((call) => call.path === "/api/v1/capabilities").length, before)
  fire(tabOf("extension"), "click")
  await settle()
  assert.equal(node("capabilities-list").querySelectorAll(".cap-card").length, 1)
  assert.match(text(node("capabilities-list").querySelector(".cap-card") as FakeElement), /扩展/)
})

test("an empty capability list shows the empty state and zero count", async () => {
  await openList([])
  assert.equal(node("capabilities-empty").hidden, false)
  assert.equal(node("capabilities-count").textContent, "0 项能力")
  assert.equal(node("capabilities-list").querySelectorAll(".cap-card").length, 0)
  assert.equal(node("capabilities-error").hidden, true)
})

test("a failed capability list read shows one failure line and retry reloads it", async () => {
  resetCapabilities()
  let fail = true
  routes([
    ["GET", "/api/v1/capabilities", () => (fail ? reply({ error: "boom" }, 500) : reply({ capabilities: [capOf()], errors: [] }))],
  ])
  work.openWork("capabilities", { root: true })
  await settleTwice()
  assert.equal(node("capabilities-error").hidden, false)
  assert.match(text(node("capabilities-error")), /能力列表加载失败：boom/)
  const retry = node("capabilities-error").querySelector(".ui-retry") as FakeElement
  assert.ok(retry)
  fail = false
  fire(retry, "click")
  await settleTwice()
  assert.equal(node("capabilities-error").hidden, true)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-card").length, 1)
})

test("creating a skill posts kind, name, description and content, then closes detail and paints the card", async () => {
  await openNew()
  assert.equal(detailEl().hidden, false)
  assert.equal(node("work-name").textContent, "添加能力")
  assert.equal(detailEl().querySelectorAll(".cap-kind-btn").length, 3)
  fillInput("name", "review")
  fillInput("description", "代码审查")
  fillInput("content", "---\nname: review\ndescription: 代码审查\n---\n正文")
  resetRequests()
  routes([
    [
      "POST",
      "/api/v1/capabilities",
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(capOf({ id: "cap-new", kind: "skill", name: body.name, description: body.description, config: { content: body.content }, source: { type: "upload" } }), 201)
      },
    ],
  ])
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.kind, "skill")
  assert.equal(body.name, "review")
  assert.equal(body.description, "代码审查")
  assert.equal(body.content, "---\nname: review\ndescription: 代码审查\n---\n正文")
  assert.equal(body.path, undefined)
  assert.equal(detailEl().hidden, true)
  assert.equal(node("capabilities-panel").hidden, false)
  const cards = node("capabilities-list").querySelectorAll(".cap-card") as FakeElement[]
  assert.equal(cards.length, 1)
  assert.match(text(cards[0]), /review/)
  assert.equal(node("capabilities-count").textContent, "1 项能力")
  assert.match(text(node("toast")), /能力已创建/)
})

test("an empty skill draft is refused in place and sends no request", async () => {
  await openNew()
  resetRequests()
  await submitForm()
  const error = detailEl().querySelector(".cap-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.match(text(error), /至少填一个/)
  assert.equal(requests.length, 0)
})

test("creating an MCP server from stdio fields posts config fields and source", async () => {
  await openNew()
  fire(kindButton("mcp"), "click")
  await settle()
  fillInput("name", "github")
  fillInput("description", "GitHub MCP")
  fillInput("command", "npx")
  fillInput("args", "-y\n@mcp/github")
  fillInput("env", "GITHUB_TOKEN=abc\nDEBUG=1")
  fillInput("cwd", "/work")
  const exposure = inputNamed("exposure")
  exposure.value = "hidden"
  fire(exposure, "change")
  fillInput("timeout", "30000")
  resetRequests()
  routes([
    [
      "POST",
      "/api/v1/capabilities",
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(mcpOf({ id: "cap-mcp-new", name: body.name, description: body.description, config: body.config, source: body.source }), 201)
      },
    ],
  ])
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.kind, "mcp")
  assert.equal(body.name, "github")
  assert.equal(body.source.type, "mcp-form")
  assert.equal(body.config.type, "stdio")
  assert.equal(body.config.command, "npx")
  assert.deepEqual(body.config.args, ["-y", "@mcp/github"])
  assert.deepEqual(body.config.env, { GITHUB_TOKEN: "abc", DEBUG: "1" })
  assert.equal(body.config.cwd, "/work")
  assert.equal(body.config.exposure, "hidden")
  assert.equal(body.config.timeout, 30000)
  assert.equal(detailEl().hidden, true)
})

test("switching an MCP server to HTTP posts url and colon separated headers", async () => {
  await openNew()
  fire(kindButton("mcp"), "click")
  await settle()
  fire(transportButton("http"), "click")
  await settle()
  fillInput("name", "remote")
  fillInput("url", "https://example.com/mcp")
  fillInput("headers", "Authorization: Bearer tok\nX-Trace: 42")
  resetRequests()
  routes([
    [
      "POST",
      "/api/v1/capabilities",
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(mcpOf({ id: "cap-http", name: body.name, description: body.description, config: body.config, source: body.source }), 201)
      },
    ],
  ])
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.config.type, "http")
  assert.equal(body.config.url, "https://example.com/mcp")
  assert.deepEqual(body.config.headers, { Authorization: "Bearer tok", "X-Trace": "42" })
  assert.equal(body.config.command, undefined)
})

test("pasting MCP JSON fills the form, parse failures stay in the form error row", async () => {
  await openNew()
  fire(kindButton("mcp"), "click")
  await settle()
  fire(detailEl().querySelector(".cap-json-toggle") as FakeElement, "click")
  await settle()
  const area = detailEl().querySelector(".cap-json-input") as FakeElement
  assert.ok(area)
  area.value = JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "pkg"], env: { TOKEN: "abc" } } } })
  fire(area, "input")
  fire(detailEl().querySelector(".cap-json-parse") as FakeElement, "click")
  await settle()
  assert.equal(inputNamed("name").value, "github")
  assert.equal(inputNamed("command").value, "npx")
  assert.equal(inputNamed("args").value, "-y\npkg")
  assert.equal(inputNamed("env").value, "TOKEN=abc")
  const again = detailEl().querySelector(".cap-json-input") as FakeElement
  again.value = "{bad"
  fire(again, "input")
  fire(detailEl().querySelector(".cap-json-parse") as FakeElement, "click")
  const error = detailEl().querySelector(".cap-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.match(text(error), /JSON 解析失败/)
})

test("draft validation renders success with warnings, tool count and chips, then failure errors", async () => {
  await openNew()
  fire(kindButton("mcp"), "click")
  await settle()
  fillInput("name", "github")
  fillInput("command", "npx")
  routes([
    [
      "POST",
      "/api/v1/capabilities/validate",
      () => reply({ ok: true, warnings: ["注意 x"], details: { tools: ["search", "fetch"], toolCount: 2 } }),
    ],
  ])
  fire(detailEl().querySelector(".cap-validate") as FakeElement, "click")
  await settleTwice()
  const box = detailEl().querySelector(".cap-validation") as FakeElement
  assert.match(text(box), /校验通过/)
  assert.match(text(box), /注意 x/)
  assert.match(text(box), /工具 2 个/)
  assert.equal(box.querySelectorAll(".cap-tool").length, 2)
  routes([
    [
      "POST",
      "/api/v1/capabilities/validate",
      () => reply({ ok: false, error: "command is missing", field: "config.command" }),
    ],
  ])
  fire(detailEl().querySelector(".cap-validate") as FakeElement, "click")
  await settleTwice()
  const failed = detailEl().querySelector(".cap-validation") as FakeElement
  assert.match(text(failed), /异常/)
  const alert = failed.querySelector(".cap-validation-error") as FakeElement
  assert.ok(alert)
  assert.equal(alert.getAttribute("role"), "alert")
  assert.match(text(alert), /command is missing/)
})

test("creating an extension requires the confirm checkbox and then posts path", async () => {
  await openNew()
  fire(kindButton("extension"), "click")
  await settle()
  assert.match(text(detailEl()), /扩展以 ctrl 进程权限运行，无沙箱/)
  fillInput("name", "my-ext")
  fillInput("description", "本地扩展")
  fillInput("path", "/tmp/ext.js")
  resetRequests()
  await submitForm()
  assert.equal(requests.filter((call) => call.init.method === "POST").length, 0)
  const error = detailEl().querySelector(".cap-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.equal(String(error.textContent), "请先确认扩展以 ctrl 进程权限运行，无沙箱")
  const confirmBox = detailEl().querySelector(".cap-confirm-input") as FakeElement
  assert.ok(confirmBox)
  confirmBox.checked = true
  fire(confirmBox, "change")
  routes([
    [
      "POST",
      "/api/v1/capabilities",
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(capOf({ id: "cap-ext", kind: "extension", name: body.name, description: body.description, config: { path: body.path }, source: { type: "local-path" } }), 201)
      },
    ],
  ])
  resetRequests()
  await submitForm()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.kind, "extension")
  assert.equal(body.name, "my-ext")
  assert.equal(body.path, "/tmp/ext.js")
  assert.equal(detailEl().hidden, true)
})

test("editing a cached MCP server prefills fields, revalidates deeply and toggles enabled", async () => {
  const capability = mcpOf({
    validation: null,
    config: {
      command: "npx",
      args: ["-y", "@mcp/github"],
      env: { GITHUB_TOKEN: { $secret: true, ref: "secret://cap/env/GITHUB_TOKEN", hasValue: true, hint: "••••1234" } },
      cwd: "/work",
      type: "stdio",
      exposure: "deferred",
      timeout: 30000,
    },
  })
  await openEdit(capability)
  assert.equal(node("work-name").textContent, "github")
  assert.equal(inputNamed("name").value, "github")
  assert.equal(inputNamed("command").value, "npx")
  assert.equal(inputNamed("args").value, "-y\n@mcp/github")
  assert.equal(inputNamed("env").value, "GITHUB_TOKEN=••••1234")
  assert.equal(inputNamed("cwd").value, "/work")
  assert.equal(inputNamed("timeout").value, "30000")
  assert.equal(detailEl().querySelectorAll(".cap-kind-btn").length, 0)
  assert.match(text(detailEl().querySelector(".cap-kind-readonly")), /MCP/)
  assert.match(text(detailEl().querySelector(".cap-validation")), /未校验/)
  const revalidate = detailEl().querySelector(".cap-revalidate") as FakeElement
  assert.ok(revalidate)
  resetRequests()
  routes([
    [
      "POST",
      `/api/v1/capabilities/${capability.id}/validate?deep=1`,
      () => reply({ ok: true, at: "2026-12-17T01:00:00.000Z", details: { tools: ["search", "fetch"], toolCount: 2 } }),
    ],
  ])
  fire(revalidate, "click")
  await settleTwice()
  const validationCall = requests.find((call) => call.path.includes("/validate?deep=1"))
  assert.ok(validationCall)
  assert.equal(validationCall.init.method, "POST")
  const box = detailEl().querySelector(".cap-validation") as FakeElement
  assert.match(text(box), /正常/)
  assert.equal(box.querySelectorAll(".cap-tool").length, 2)
  resetRequests()
  routes([
    [
      "PATCH",
      `/api/v1/capabilities/${capability.id}`,
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply({ ...capability, enabled: body.enabled })
      },
    ],
  ])
  const enabledButton = detailEl().querySelector(".cap-enabled") as FakeElement
  assert.equal(String(enabledButton.textContent), "停用")
  fire(enabledButton, "click")
  await settleTwice()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  assert.deepEqual(JSON.parse(String(patch?.init.body)), { enabled: false })
  assert.equal(String(enabledButton.textContent), "启用")
})

test("saving an edited MCP capability keeps masked secrets and PATCHes it", async () => {
  const mask = { $secret: true, ref: "secret://cap-mcp/env/GITHUB_TOKEN", hasValue: true, hint: "••••1234" }
  const capability = mcpOf({ config: { command: "npx", args: ["-y", "@mcp/github"], env: { GITHUB_TOKEN: mask }, type: "stdio", exposure: "deferred" } })
  await openEdit(capability)
  resetRequests()
  routes([
    [
      "PATCH",
      `/api/v1/capabilities/${capability.id}`,
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(mcpOf({ id: capability.id, name: body.name, description: body.description, config: body.config, source: body.source }))
      },
    ],
  ])
  await submitForm()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  const body = JSON.parse(String(patch?.init.body))
  assert.equal(body.kind, "mcp")
  assert.equal(body.config.command, "npx")
  assert.deepEqual(body.config.env.GITHUB_TOKEN, mask)
  assert.equal(detailEl().hidden, true)
  assert.equal(node("capabilities-panel").hidden, false)
  assert.match(text(node("toast")), /能力已保存/)
})

test("editing a masked env line sends a literal value instead of the old ref", async () => {
  const mask = { $secret: true, ref: "secret://cap-mcp/env/GITHUB_TOKEN", hasValue: true, hint: "••••1234" }
  const capability = mcpOf({ config: { command: "npx", env: { GITHUB_TOKEN: mask }, type: "stdio" } })
  await openEdit(capability)
  fillInput("env", "GITHUB_TOKEN=fresh-secret")
  resetRequests()
  routes([
    [
      "PATCH",
      `/api/v1/capabilities/${capability.id}`,
      (call: any) => {
        const body = JSON.parse(String(call.init.body))
        return reply(mcpOf({ id: capability.id, config: body.config }))
      },
    ],
  ])
  await submitForm()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  const body = JSON.parse(String(patch?.init.body))
  assert.equal(body.config.env.GITHUB_TOKEN, "fresh-secret")
})

test("deleting asks for confirmation, shows referencing roles on 409 and force deletes", async () => {
  await openEdit(capOf())
  const confirm = detailEl().querySelector(".cap-confirm") as FakeElement
  const actions = detailEl().querySelector(".cap-actions") as FakeElement
  assert.equal(confirm.hidden, true)
  assert.equal(actions.hidden, false)
  const remove = detailEl().querySelector(".cap-btn-delete") as FakeElement
  fire(remove, "click")
  assert.equal(confirm.hidden, false)
  assert.equal(actions.hidden, true)
  assert.match(text(confirm), /删除这个能力？/)
  const cancelConfirm = confirm.querySelector(".cap-btn-quiet") as FakeElement
  fire(cancelConfirm, "click")
  assert.equal(confirm.hidden, true)
  assert.equal(actions.hidden, false)
  fire(remove, "click")
  let calls = 0
  routes([
    [
      "DELETE",
      "/api/v1/capabilities/cap-1",
      (call: any) => {
        calls += 1
        return call.path.includes("force=1") ? reply(undefined, 204) : reply({ error: "referenced", roles: [{ id: "role-1", name: "代码审查员" }] }, 409)
      },
    ],
    [
      "DELETE",
      "/api/v1/capabilities/cap-1?force=1",
      (call: any) => {
        calls += 1
        return call.path.includes("force=1") ? reply(undefined, 204) : reply({ error: "referenced", roles: [{ id: "role-1", name: "代码审查员" }] }, 409)
      },
    ],
  ])
  resetRequests()
  const confirmDelete = detailEl().querySelector(".cap-btn-danger") as FakeElement
  assert.ok(confirmDelete)
  fire(confirmDelete, "click")
  await settleTwice()
  assert.equal(calls, 1)
  assert.equal(requests[0]?.init.method, "DELETE")
  assert.match(text(detailEl()), /代码审查员/)
  const force = detailEl().querySelector(".cap-force") as FakeElement
  assert.ok(force)
  assert.equal(force.hidden, false)
  resetRequests()
  fire(force, "click")
  await settleTwice()
  assert.equal(calls, 2)
  const forceCall = requests.find((call) => call.init.method === "DELETE")
  assert.ok(forceCall)
  assert.match(forceCall?.path ?? "", /\?force=1$/)
  assert.equal(detailEl().hidden, true)
  assert.equal(node("capabilities-panel").hidden, false)
  assert.equal(node("capabilities-list").querySelectorAll(".cap-card").length, 0)
  assert.equal(node("capabilities-empty").hidden, false)
  assert.match(text(node("toast")), /能力已删除/)
})

test("a failed edit save keeps the form values and shows the server reason", async () => {
  await openEdit(capOf())
  fillInput("description", "改名")
  resetRequests()
  routes([["PATCH", "/api/v1/capabilities/cap-1", () => reply({ error: "disk full", field: "config" }, 500)]])
  await submitForm()
  assert.equal(detailEl().hidden, false)
  const error = detailEl().querySelector(".cap-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.match(text(error), /保存失败：disk full/)
  assert.equal(inputNamed("description").value, "改名")
})

test("role editor options keep metadata health, source labels and option warnings", async () => {
  await openRoleNew(null, optionsOf({ errors: ["扫描 skills 失败", "扩展目录无权限"] }))
  const warn = roleDetailEl().querySelector(".role-options-warn") as FakeElement
  assert.ok(warn)
  assert.match(text(warn), /扫描 skills 失败/)
  assert.match(text(warn), /扩展目录无权限/)
  assert.equal(rolesState.options.errors.length, 2)
  assert.equal(rolesState.options.skills[0].id, "sk-1")
  assert.equal(rolesState.options.skills[0].status, "ok")
  assert.equal(rolesState.options.skills[0].source, "local-path")
  const rows = roleDetailEl().querySelectorAll(".role-option") as FakeElement[]
  assert.equal(rows.length, 4)
  assert.equal(rows[0]?.querySelectorAll(".role-option-meta").length, 1)
  assert.match(text(rows[0]?.querySelector(".role-option-meta")), /正常/)
  assert.match(text(rows[0]?.querySelector(".role-source")), /本地目录/)
  assert.ok(rows[1]?.classList.contains("is-disabled"))
  assert.match(text(rows[1]?.querySelector(".role-option-meta")), /已停用 · 不会加载/)
  assert.match(text(rows[1]?.querySelector(".role-source")), /上传/)
  assert.match(text(rows[2]?.querySelector(".role-option-meta")), /异常/)
  assert.match(text(rows[3]?.querySelector(".role-option-meta")), /未校验/)
  const disabledBox = rows[1]?.querySelector(".role-check") as FakeElement
  disabledBox.checked = true
  fire(disabledBox, "change")
  const groups = roleDetailEl().querySelectorAll(".role-group") as FakeElement[]
  assert.equal(groups.length, 3)
  assert.match(text(groups[0]), /已选 1/)
})

test("role editor marks missing selected options and clears invalid bindings", async () => {
  const role = {
    id: "role-1",
    name: "审查员",
    description: "审查",
    systemPrompt: "",
    skills: ["ghost", "review"],
    mcpServers: [],
    extensions: [],
  }
  await openRoleNew(role, optionsOf({ errors: [] }))
  assert.equal(roleDetailEl().querySelector(".role-options-warn"), null)
  const rows = roleDetailEl().querySelectorAll(".role-option") as FakeElement[]
  const missing = rows.find((row) => text(row).includes("ghost")) as FakeElement
  assert.ok(missing)
  assert.ok(missing.classList.contains("is-missing"))
  assert.match(text(missing.querySelector(".role-option-meta")), /资源不存在/)
  const groups = roleDetailEl().querySelectorAll(".role-group") as FakeElement[]
  const clearInvalid = groups[0]?.querySelector(".role-clear-invalid") as FakeElement
  assert.ok(clearInvalid)
  assert.equal(clearInvalid.hidden, false)
  assert.match(text(clearInvalid), /移除失效项/)
  const missingBox = missing.querySelector(".role-check") as FakeElement
  assert.equal(missingBox.checked, true)
  fire(clearInvalid, "click")
  assert.equal(missingBox.checked, false)
  assert.match(text(groups[0]), /已选 1/)
  assert.equal(clearInvalid.hidden, true)
})

test("old role option fixtures without metadata keep rows free of meta", async () => {
  await openRoleNew(null, {
    skills: [{ name: "review", description: "代码审查" }],
    mcpServers: [{ name: "github", description: "读写 issue" }],
    extensions: [],
  })
  assert.equal(rolesState.options.skills[0].enabled, undefined)
  assert.equal(rolesState.options.skills[0].status, undefined)
  assert.equal(rolesState.options.errors.length, 0)
  const rows = roleDetailEl().querySelectorAll(".role-option") as FakeElement[]
  assert.equal(rows.length, 2)
  assert.equal(roleDetailEl().querySelectorAll(".role-option-meta").length, 0)
  assert.equal(roleDetailEl().querySelector(".role-options-warn"), null)
})
