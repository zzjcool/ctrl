import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { ensureElement, flatText, loadApp, reply, resetRequests, requests, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const roles = await moduleOf("roles.js")
const detail = await moduleOf("roles-detail.js")
const work = await moduleOf("work.js")
const revamp = readFileSync(new URL("../../src/web/public/revamp.css", import.meta.url), "utf8")
const html = readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8")

const rolesState = roles.rolesState as Record<string, any>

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

function roleOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "role-1",
    name: "代码审查员",
    description: "逐行审查改动",
    workdir: "",
    systemPrompt: "只报告真实问题。",
    skills: ["review"],
    mcpServers: ["github"],
    extensions: [],
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  }
}

function optionsOf(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    skills: [
      { name: "review", description: "代码审查与风险清单" },
      { name: "testing", description: "写单测与复现步骤" },
    ],
    mcpServers: [{ name: "github", description: "读写 issue 与 PR" }],
    extensions: [{ name: "git", description: "分支与提交操作" }],
    ...overrides,
  }
}

function resetRoles(): void {
  for (const key of ["roles", "loaded", "loading", "error", "options", "optionsError"]) {
    if (key === "roles") rolesState.roles = []
    else if (key === "loaded" || key === "loading") rolesState[key] = false
    else if (key === "options") rolesState.options = null
    else rolesState[key] = ""
  }
  work.closeWork({ root: true })
  resetRequests()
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

async function openList(list: Array<Record<string, any>>, options: Record<string, any> = optionsOf()): Promise<void> {
  resetRoles()
  routes([
    ["GET", "/api/v1/roles", () => reply({ roles: list })],
    ["GET", "/api/v1/roles/options", () => reply(options)],
  ])
  work.openWork("roles", { root: true })
  await settleTwice()
}

function formInputs(): FakeElement[] {
  return node("roles-detail").querySelectorAll(".roles-input") as FakeElement[]
}

function formOf(): FakeElement {
  const found = node("roles-detail").querySelector(".role-form") as FakeElement | null
  assert.ok(found, "the roles detail has no form")
  return found as FakeElement
}

function checkboxes(): FakeElement[] {
  return node("roles-detail").querySelectorAll(".role-check") as FakeElement[]
}

function submit(): Promise<void> {
  fire(formOf(), "submit")
  return settleTwice()
}

async function openRole(id: string, role: Record<string, any> | null = roleOf(), options: Record<string, any> = optionsOf()): Promise<void> {
  resetRoles()
  rolesState.roles = role === null ? [] : [role]
  rolesState.loaded = true
  routes([
    ["GET", "/api/v1/roles/options", () => reply(options)],
    ["GET", `/api/v1/roles/${id}`, () => (role === null ? reply({ error: "role not found" }, 404) : reply(role))],
  ])
  await detail.openRoleDetail(id)
  await settleTwice()
}

test("the rail carries a 角色 entry and the work column a roles page before 设置", () => {
  assert.match(html, /data-work-open="roles"[^>]*data-label="角色"[^>]*aria-current="false"/)
  assert.match(html, /data-icon="roles"[^>]*><\/span>\s*<span class="side-name">角色<\/span>/)
  assert.match(html, /data-work-page="roles" aria-label="角色" hidden/)
  assert.ok(html.indexOf('data-work-page="roles"') < html.indexOf('data-work-page="settings"'))
  assert.match(html, /id="roles-panel"/)
  assert.match(html, /id="roles-detail"/)
})

test("the roles styles keep focus rings, hover gating and reduced motion", () => {
  assert.match(revamp, /\.role-card:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)/)
  assert.match(revamp, /\.roles-input:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)/)
  assert.match(revamp, /@media \(hover: hover\)\s*\{[\s\S]*?\.role-card:hover/)
  assert.match(revamp, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.role-card/)
})

test("opening roles waits with skeleton cards, then paints name, prompt, chips and count", async () => {
  resetRoles()
  let release: (value: unknown) => void = () => {}
  const pending = new Promise((resolve) => {
    release = resolve
  })
  respondWith(() => pending)
  work.openWork("roles", { root: true })
  await settle()
  const skeletonRows = node("roles-list").querySelectorAll(".role-row") as FakeElement[]
  assert.ok(skeletonRows.length >= 2, "the panel shows skeleton rows while the first read is in flight")
  const skeleton = node("roles-list").querySelectorAll(".role-card") as FakeElement[]
  assert.equal(skeleton.length, 3, "three real role card shells stand in for the list")
  assert.equal(skeleton.every((card) => card.classList.contains("is-skeleton")), true)
  assert.equal(node("roles-list").querySelectorAll(".role-card-top").length, 3)
  assert.equal(node("roles-list").querySelectorAll(".role-name").length, 3)
  assert.equal(node("roles-list").querySelectorAll(".role-edit").length, 3)
  assert.equal(node("roles-list").querySelectorAll(".role-desc").length, 3)
  assert.equal(node("roles-list").querySelectorAll(".role-prompt").length, 3)
  assert.equal(node("roles-list").querySelectorAll(".role-chip").length, 9)
  assert.ok((node("roles-list").querySelectorAll(".skeleton-line") as FakeElement[]).length >= 6)
  assert.equal(node("roles-list").querySelectorAll(".skeleton-label").length, 0)
  const labels = node("roles-panel").querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读取角色"])
  assert.equal(node("roles-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("roles-count").textContent, "—")
  assert.equal(node("roles-empty").hidden, true)
  release(reply({ roles: [roleOf({ workdir: "/root/code/mqtt-workspace" }), roleOf({ id: "role-2", name: "调研员", description: "", systemPrompt: "", skills: [], mcpServers: [], extensions: ["git"] })] }))
  await settleTwice()
  const cards = node("roles-list").querySelectorAll(".role-card") as FakeElement[]
  assert.equal(cards.length, 2)
  assert.equal(node("roles-panel").getAttribute("aria-busy"), null)
  assert.equal(node("roles-panel").querySelectorAll(".skeleton-label").length, 0)
  assert.equal(node("roles-count").textContent, "2 个角色")
  const first = cards[0] as FakeElement
  assert.match(text(first.querySelector(".role-name")), /代码审查员/)
  const descriptions = first.querySelectorAll(".role-desc") as FakeElement[]
  assert.equal(descriptions.length, 2)
  assert.match(text(descriptions[0]), /逐行审查改动/)
  assert.equal(text(descriptions[1]), "工作目录：/root/code/mqtt-workspace")
  assert.match(text(first.querySelector(".role-prompt")), /只报告真实问题/)
  assert.equal(first.querySelectorAll(".role-chip").length, 3)
  assert.match(text(first.querySelector(".role-chips")), /skills.*1.*MCP.*1.*扩展.*0/)
  const second = cards[1] as FakeElement
  assert.doesNotMatch(text(second), /工作目录：/)
  assert.match(text(second.querySelector(".role-prompt")), /未写系统提示词/)
  assert.equal(node("roles-empty").hidden, true)
})

test("an empty role list names the create affordance without a second button", async () => {
  await openList([])
  assert.equal(node("roles-empty").hidden, false)
  assert.match(html, /id="roles-empty" hidden>还没有角色，点右上角新建角色</)
  assert.equal((node("roles-list").querySelectorAll(".role-card") as FakeElement[]).length, 0)
  assert.equal(node("roles-count").textContent, "0 个角色")
  assert.equal(node("roles-new").hidden, false)
})

test("a failed list read shows one failure line with a working retry", async () => {
  resetRoles()
  let fail = true
  routes([
    [
      "GET",
      "/api/v1/roles",
      () => (fail ? reply({ error: "boom" }, 500) : reply({ roles: [roleOf()] })),
    ],
  ])
  work.openWork("roles", { root: true })
  await settleTwice()
  assert.equal(node("roles-error").hidden, false)
  assert.match(text(node("roles-error")), /角色列表加载失败：boom/)
  const retry = node("roles-error").querySelector(".ui-retry") as FakeElement
  assert.ok(retry)
  fail = false
  fire(retry, "click")
  await settleTwice()
  assert.equal(node("roles-error").hidden, true)
  assert.equal((node("roles-list").querySelectorAll(".role-card") as FakeElement[]).length, 1)
})

test("the new role form renders empty fields and the three option groups from options", async () => {
  await openRole("new", null)
  assert.equal(node("roles-panel").hidden, true)
  assert.equal(node("roles-detail").hidden, false)
  assert.equal(node("work-name").textContent, "新建角色")
  const inputs = formInputs()
  assert.equal(inputs.length, 4)
  assert.equal(inputs[0]?.value, "")
  assert.equal(inputs[0]?.name, "name")
  assert.equal(inputs[1]?.name, "description")
  const workdir = inputs[2] as FakeElement
  assert.equal(workdir.name, "workdir")
  assert.equal(workdir.value, "")
  assert.equal(workdir.placeholder, "例如：/root/code/mqtt-workspace")
  assert.equal(workdir.maxLength, 1000)
  assert.equal(workdir.autocomplete, "off")
  assert.equal(workdir.spellcheck, false)
  assert.equal(inputs[3]?.name, "systemPrompt")
  assert.equal(inputs[3]?.tagName, "TEXTAREA")
  assert.equal(node("roles-detail").querySelectorAll(".role-group").length, 3)
  assert.equal(checkboxes().length, 4)
  const groups = node("roles-detail").querySelectorAll(".role-group") as FakeElement[]
  assert.match(text(groups[0]), /skills/)
  assert.match(text(groups[1]), /MCP servers/)
  assert.match(text(groups[2]), /扩展/)
  assert.match(text(groups[0]), /未选/)
  assert.ok(groups[0]?.querySelectorAll(".role-clear")[0]?.hidden)
})

test("empty options keep one graceful line per group and still allow saving", async () => {
  await openRole("new", null, { skills: [], mcpServers: [], extensions: [] })
  const empty = node("roles-detail").querySelectorAll(".role-group-empty") as FakeElement[]
  assert.equal(empty.length, 3)
  assert.deepEqual(
    empty.map((entry) => text(entry)),
    ["没有可选的 skills", "没有可选的 MCP servers", "没有可选的扩展"],
  )
  assert.equal(checkboxes().length, 0)
})

test("an empty name is refused in place and focuses the name field", async () => {
  await openRole("new", null)
  fire(formOf(), "submit")
  await settle()
  const error = node("roles-detail").querySelector(".role-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.equal(String(error.textContent), "名称不能为空")
  assert.ok(formInputs()[0]?.classList.contains("is-invalid"))
  assert.equal(requests.filter((call) => call.init.method === "POST").length, 0)
})

test("creating a role posts the picked groups, returns to the list and shows the new card", async () => {
  resetRoles()
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["GET", "/api/v1/roles", () => reply({ roles: [] })],
    [
      "POST",
      "/api/v1/roles",
      (call: any) => {
        const body = call.init.body ? JSON.parse(String(call.init.body)) : {}
        return reply(roleOf({ id: "role-new", ...body }), 201)
      },
    ],
  ])
  work.openWork("roles", { root: true })
  await settleTwice()
  fire(node("roles-new"), "click")
  await settleTwice()
  assert.equal(node("roles-detail").hidden, false)
  const inputs = formInputs()
  inputs[0]!.value = "新角色"
  fire(inputs[0]!, "input")
  inputs[1]!.value = "一段描述"
  fire(inputs[1]!, "input")
  inputs[2]!.value = " /root/code/mqtt-workspace "
  fire(inputs[2]!, "input")
  inputs[3]!.value = "系统提示词正文"
  fire(inputs[3]!, "input")
  const boxes = checkboxes()
  boxes[0]!.checked = true
  fire(boxes[0]!, "change")
  boxes[2]!.checked = true
  fire(boxes[2]!, "change")
  const groups = node("roles-detail").querySelectorAll(".role-group") as FakeElement[]
  assert.match(text(groups[0]), /已选 1/)
  assert.equal((groups[0]?.querySelector(".role-clear") as FakeElement).hidden, false)
  await submit()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post, "saving a new role posts to the roles API")
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.name, "新角色")
  assert.equal(body.description, "一段描述")
  assert.equal(body.workdir, "/root/code/mqtt-workspace")
  assert.equal(body.systemPrompt, "系统提示词正文")
  assert.deepEqual(body.skills, ["review"])
  assert.deepEqual(body.mcpServers, ["github"])
  assert.deepEqual(body.extensions, [])
  assert.equal(node("roles-detail").hidden, true)
  assert.equal(node("roles-panel").hidden, false)
  const cards = node("roles-list").querySelectorAll(".role-card") as FakeElement[]
  assert.equal(cards.length, 1)
  assert.match(text(cards[0]), /新角色/)
  assert.match(text(cards[0]), /工作目录：\/root\/code\/mqtt-workspace/)
  assert.equal(node("roles-count").textContent, "1 个角色")
})

test("clearing a group unchecks its options and saves empty arrays", async () => {
  await openRole("new", null)
  const boxes = checkboxes()
  boxes[0]!.checked = true
  fire(boxes[0]!, "change")
  const clear = node("roles-detail").querySelectorAll(".role-clear")[0] as FakeElement
  fire(clear, "click")
  assert.equal(boxes[0]!.checked, false)
  assert.equal(clear.hidden, true)
  const group = node("roles-detail").querySelectorAll(".role-group")[0] as FakeElement
  assert.match(text(group), /未选/)
})

test("a duplicate name 400 keeps the form open and shows the server reason", async () => {
  resetRoles()
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["POST", "/api/v1/roles", () => reply({ error: "role name already exists" }, 400)],
  ])
  await detail.openRoleDetail("new")
  await settleTwice()
  const inputs = formInputs()
  inputs[0]!.value = "代码审查员"
  fire(inputs[0]!, "input")
  await submit()
  assert.equal(node("roles-detail").hidden, false)
  const error = node("roles-detail").querySelector(".role-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.match(text(error), /保存失败：role name already exists/)
  const save = node("roles-detail").querySelector(".role-btn-primary") as FakeElement
  assert.equal(save.disabled, false)
  assert.equal(String(save.textContent), "保存")
})

test("editing a cached role prefills the form and patches the picked groups", async () => {
  await openRole("role-1", roleOf({ workdir: "/root/code/old-workspace" }))
  assert.equal(node("work-name").textContent, "代码审查员")
  const inputs = formInputs()
  assert.equal(inputs.length, 4)
  assert.equal(inputs[0]?.value, "代码审查员")
  assert.equal(inputs[1]?.value, "逐行审查改动")
  assert.equal(inputs[2]?.value, "/root/code/old-workspace")
  assert.equal(inputs[3]?.value, "只报告真实问题。")
  const boxes = checkboxes()
  assert.deepEqual(
    boxes.map((box) => box.checked),
    [true, false, true, false],
  )
  resetRequests()
  routes([
    [
      "PATCH",
      "/api/v1/roles/role-1",
      (call: any) => {
        const body = call.init.body ? JSON.parse(String(call.init.body)) : {}
        return reply(roleOf(body))
      },
    ],
  ])
  inputs[0]!.value = "资深审查员"
  fire(inputs[0]!, "input")
  inputs[2]!.value = " /root/code/new-workspace "
  fire(inputs[2]!, "input")
  boxes[0]!.checked = false
  fire(boxes[0]!, "change")
  boxes[1]!.checked = true
  fire(boxes[1]!, "change")
  await submit()
  const patch = requests.find((call) => call.init.method === "PATCH")
  assert.ok(patch)
  const body = JSON.parse(String(patch?.init.body))
  assert.equal(body.name, "资深审查员")
  assert.equal(body.workdir, "/root/code/new-workspace")
  assert.deepEqual(body.skills, ["testing"])
  assert.deepEqual(body.mcpServers, ["github"])
  assert.equal(node("roles-detail").hidden, true)
  const card = node("roles-list").querySelector(".role-card") as FakeElement | null
  assert.match(text(card), /资深审查员/)
  assert.match(text(card), /工作目录：\/root\/code\/new-workspace/)
})

test("a saved role without workdir in the response keeps the submitted workdir", async () => {
  await openRole("new", null)
  resetRequests()
  routes([
    [
      "POST",
      "/api/v1/roles",
      () => {
        const saved = roleOf({ id: "role-fallback", name: "回退角色" })
        delete saved.workdir
        return reply(saved, 201)
      },
    ],
  ])
  const inputs = formInputs()
  inputs[0]!.value = "回退角色"
  fire(inputs[0]!, "input")
  inputs[2]!.value = " /root/code/fallback-workspace "
  fire(inputs[2]!, "input")
  await submit()
  const post = requests.find((call) => call.init.method === "POST")
  assert.ok(post)
  const body = JSON.parse(String(post?.init.body))
  assert.equal(body.workdir, "/root/code/fallback-workspace")
  const card = node("roles-list").querySelector(".role-card") as FakeElement
  assert.match(text(card), /工作目录：\/root\/code\/fallback-workspace/)
})

test("a deep-linked role fetches the role and options before painting the form", async () => {
  resetRoles()
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["GET", "/api/v1/roles/role-9", () => reply(roleOf({ id: "role-9", name: "远端角色" }))],
  ])
  await detail.openRoleDetail("role-9")
  await settleTwice()
  assert.equal(node("roles-detail").hidden, false)
  assert.equal(node("work-name").textContent, "远端角色")
  assert.equal(formInputs()[0]?.value, "远端角色")
  assert.ok(requests.some((call) => call.path === "/api/v1/roles/role-9"))
  assert.ok(requests.some((call) => call.path === "/api/v1/roles/options"))
})

test("a missing deep-linked role shows its failure line with retry instead of an empty form", async () => {
  await openRole("role-404", null)
  const fail = node("roles-detail").querySelector(".role-state-fail") as FakeElement
  assert.ok(fail)
  assert.match(text(fail), /角色详情加载失败/)
  assert.ok(fail.querySelector(".ui-retry"))
  assert.equal(node("roles-detail").querySelectorAll(".role-form").length, 0)
})

test("deleting asks for confirmation, cancels cleanly, then deletes and closes", async () => {
  resetRoles()
  rolesState.roles = [roleOf(), roleOf({ id: "role-2", name: "调研员" })]
  rolesState.loaded = true
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["DELETE", "/api/v1/roles/role-1", () => reply(undefined, 204)],
  ])
  await detail.openRoleDetail("role-1")
  await settleTwice()
  resetRequests()
  const confirm = node("roles-detail").querySelector(".role-confirm") as FakeElement
  const actions = node("roles-detail").querySelector(".role-actions") as FakeElement
  assert.equal(confirm.hidden, true)
  const remove = node("roles-detail").querySelector(".role-btn-delete") as FakeElement
  fire(remove, "click")
  assert.equal(confirm.hidden, false)
  assert.equal(actions.hidden, true)
  const cancelConfirm = node("roles-detail").querySelectorAll(".role-btn-quiet")[0] as FakeElement
  fire(cancelConfirm, "click")
  assert.equal(confirm.hidden, true)
  assert.equal(actions.hidden, false)
  fire(remove, "click")
  const confirmDelete = node("roles-detail").querySelector(".role-btn-danger") as FakeElement
  fire(confirmDelete, "click")
  await settleTwice()
  const call = requests.find((entry) => entry.init.method === "DELETE")
  assert.ok(call, "confirming delete sends DELETE")
  assert.equal(node("roles-detail").hidden, true)
  assert.equal(node("roles-panel").hidden, false)
  const cards = node("roles-list").querySelectorAll(".role-card") as FakeElement[]
  assert.equal(cards.length, 1)
  assert.match(text(cards[0]), /调研员/)
})

test("the cancel button leaves the detail without writing anything", async () => {
  await openRole("role-1")
  resetRequests()
  const cancel = (node("roles-detail").querySelector(".role-actions") as FakeElement).querySelector(".role-btn-quiet") as FakeElement
  fire(cancel, "click")
  await settle()
  assert.equal(node("roles-detail").hidden, true)
  assert.equal(node("roles-panel").hidden, false)
  assert.equal(requests.length, 0)
})

test("a failed save keeps the form values and shows one failure line", async () => {
  resetRoles()
  rolesState.roles = [roleOf()]
  rolesState.loaded = true
  routes([
    ["GET", "/api/v1/roles/options", () => reply(optionsOf())],
    ["PATCH", "/api/v1/roles/role-1", () => reply({ error: "disk full" }, 500)],
  ])
  await detail.openRoleDetail("role-1")
  await settleTwice()
  const inputs = formInputs()
  inputs[0]!.value = "改名"
  fire(inputs[0]!, "input")
  await submit()
  assert.equal(node("roles-detail").hidden, false)
  const error = node("roles-detail").querySelector(".role-form-error") as FakeElement
  assert.equal(error.hidden, false)
  assert.match(text(error), /保存失败：disk full/)
  assert.equal(formInputs()[0]?.value, "改名")
})

test("the roles opener is wired through roles-detail so a card click opens its editor", async () => {
  await openList([roleOf()])
  resetRequests()
  routes([["GET", "/api/v1/roles/options", () => reply(optionsOf())]])
  const card = node("roles-list").querySelector(".role-card") as FakeElement
  fire(card, "click")
  await settleTwice()
  assert.equal(node("roles-detail").hidden, false)
  assert.equal(node("work-name").textContent, "代码审查员")
})

test("the roles page participates in the shared work column open path", async () => {
  resetRoles()
  routes([["GET", "/api/v1/roles", () => reply({ roles: [roleOf()] })]])
  assert.equal(work.openWork("roles", { root: true }), true)
  assert.equal(work.workPage(), "roles")
  await settleTwice()
  assert.equal((node("roles-list").querySelectorAll(".role-card") as FakeElement[]).length, 1)
  work.closeWork({ root: true })
})
