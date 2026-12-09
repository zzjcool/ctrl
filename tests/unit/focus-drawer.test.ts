import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const drawerUrl = new URL("../../src/web/public/focus-drawer.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const JOB_ID = "20261209T030231Z-8f2cc9"
const FOCUS_ID = "foc-login"
const FULL_TEXT = "把登录页改掉\n第二行也要看得到"

interface Paint {
  (items: Array<Record<string, unknown>>): Promise<boolean>
}

function baseItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    text: FULL_TEXT,
    title: "改登录页",
    state: "open",
    updatedAt: "2026-12-09T09:00:00.000Z",
    parent: null,
    children: [],
    accept: "点一下不再改状态",
    why: "在等设计稿",
    evidence: ["旧证据", { kind: "job", id: JOB_ID }],
    plan: [
      { id: "read", title: "读现状" },
      { id: "fix", title: "改代码" },
    ],
    stage: "fix",
    checkpoint: "改到按钮那里",
    blockedBy: [{ kind: "job", id: JOB_ID, met: false }],
    jobs: [{ id: JOB_ID, state: "running", task: "跑一个 job" }],
    repo: "ctrl",
    ...extra,
  }
}

const paint: Paint = async (items) => {
  respondWith((call) => (call.path.startsWith("/api/focus?state=done,dropped") ? reply({ items: [] }) : reply({ items })))
  return await (app.refreshFocus() as Promise<boolean>)
}

function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function rows(): FakeElement[] {
  return nodes("focus-list").children as FakeElement[]
}

function rowOf(id: string): FakeElement {
  const found = rows().find((row) => row.dataset.id === id)
  assert.ok(found, `the panel did not draw the row for ${id}`)
  return found as FakeElement
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, ...event })
}

function clickRow(id: string): void {
  fire(nodes("focus-list"), "click", { target: rowOf(id) })
}

function body(): FakeElement {
  return nodes("focus-drawer-body")
}

function text(): string {
  return String(nodes("focus-drawer-text").textContent)
}

function buttons(holder: FakeElement, className: string): FakeElement[] {
  return holder.querySelectorAll(`.${className}`) as FakeElement[]
}

function moveButtons(): FakeElement[] {
  return buttons(body(), "focus-drawer-move")
}

function moveTargets(): string[] {
  return moveButtons().map((button) => String(button.dataset.state))
}

function askInput(): FakeElement | undefined {
  return buttons(body(), "focus-drawer-ask-input")[0]
}

function note(): FakeElement {
  return nodes("focus-drawer-note")
}

function posts(): Array<Record<string, unknown>> {
  return requests.filter((call) => call.path.startsWith("/api/focus") && call.init.method === "POST").map((call) => JSON.parse(String(call.init.body)) as Record<string, unknown>)
}

function stateOf(id: string): string {
  const pool = (store.state.focus ?? []) as Array<Record<string, unknown>>
  const found = pool.find((entry) => entry.id === id)
  return found === undefined ? "" : String(found.state)
}

function prepare(): void {
  drawer.closeFocusDrawer()
  resetRequests()
  respondWith(null)
}

test("a click on a focus row opens the drawer with the whole text", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  clickRow(FOCUS_ID)
  assert.equal(drawer.isFocusDrawerOpen(), true, "the click opens the detail drawer instead of writing a state")
  assert.equal(nodes("focus-drawer").hidden, false, "the drawer surface is on screen")
  assert.equal(text(), FULL_TEXT, "the drawer shows the full text, newline included")
  assert.equal(String(nodes("focus-drawer-title").textContent), FOCUS_ID)
  assert.deepEqual(posts(), [], "opening the drawer writes nothing")
})

test("the drawer carries accept, why, evidence, plan, stage and checkpoint", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  const flat = flatText(nodes("focus-drawer-body"))
  for (const said of ["点一下不再改状态", "在等设计稿", "旧证据", `job ${JOB_ID}`, "读现状", "改代码", "改到按钮那里", "ctrl"]) {
    assert.ok(flat.includes(said), `the drawer is missing ${said}`)
  }
  const stages = buttons(body(), "focus-drawer-stage")
  assert.deepEqual(
    stages.map((stage) => stage.dataset.stage),
    ["read", "fix"],
    "the plan is drawn stage by stage",
  )
  assert.deepEqual(
    stages.filter((stage) => stage.dataset.now === "1").map((stage) => stage.dataset.stage),
    ["fix"],
    "the stage the item is on is marked",
  )
  const meta = flatText(body().querySelectorAll(".focus-drawer-meta")[0])
  assert.ok(meta.includes("2/2 改代码"), "the stage is also readable as 2/2")
})

test("the state buttons never offer the state the item is already in", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  const targets = moveTargets()
  assert.deepEqual(targets, ["doing", "review", "blocked", "dropped"], "only the moves the server allows are offered")
  assert.equal(targets.includes("open"), false, "an item cannot be moved to the state it is in")
  assert.deepEqual(posts(), [], "drawing the buttons writes nothing")
})

test("a state button posts FOCUS_API and moves the item", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  respondWith(() => reply({ item: baseItem({ state: "doing" }) }))
  clickRow(FOCUS_ID)
  const doing = moveButtons().find((button) => button.dataset.state === "doing")
  assert.ok(doing, "the doing button is there")
  fire(doing as FakeElement, "click")
  await settled()
  const sent = posts()
  assert.equal(sent.length, 1, "the button posts once")
  assert.deepEqual(sent[0], { id: FOCUS_ID, state: "doing" }, "the body names the id and the clicked state")
  assert.equal(stateOf(FOCUS_ID), "doing", "the row moves with the drawer")
  assert.deepEqual(moveTargets(), ["review", "blocked", "open", "dropped"], "the buttons follow the new state")
})

test("blocked asks for a reason first and refuses an empty one", async () => {
  prepare()
  await paint([baseItem({ why: undefined })])
  resetRequests()
  clickRow(FOCUS_ID)
  const blocked = moveButtons().find((button) => button.dataset.state === "blocked")
  assert.ok(blocked, "the blocked button is there")
  fire(blocked as FakeElement, "click")
  await settled()
  assert.deepEqual(posts(), [], "a blocked move without a reason never reaches the server")
  const input = askInput()
  assert.ok(input, "the drawer asks why it is stuck")
  assert.match(flatText(nodes("focus-drawer-body")), /为什么卡住/)
  const send = buttons(body(), "focus-drawer-ask-send")[0]
  assert.ok(send !== undefined)
  fire(send, "click")
  await settled()
  assert.deepEqual(posts(), [], "an empty reason is refused")
  assert.equal(note().hidden, false, "the refusal says something")
  assert.equal(note().textContent, "先写一句再改")
  input.value = "在等设计稿"
  respondWith(() => reply({ item: baseItem({ state: "blocked", why: "在等设计稿" }) }))
  fire(send, "click")
  await settled()
  assert.deepEqual(posts(), [{ id: FOCUS_ID, state: "blocked", why: "在等设计稿" }], "the reason travels as why")
})

test("an IME Enter in the ask input does not confirm the move, the next plain Enter does", async () => {
  prepare()
  await paint([baseItem({ why: undefined })])
  resetRequests()
  clickRow(FOCUS_ID)
  const blocked = moveButtons().find((button) => button.dataset.state === "blocked")
  assert.ok(blocked, "the blocked button is there")
  fire(blocked as FakeElement, "click")
  await settled()
  const input = askInput()
  assert.ok(input, "the drawer asks why it is stuck")
  input.value = "在等设计稿"
  respondWith(() => reply({ item: baseItem({ state: "blocked", why: "在等设计稿" }) }))
  fire(input, "keydown", { key: "Enter", keyCode: 229, isComposing: true })
  await settled()
  assert.deepEqual(posts(), [], "the Enter that confirms a candidate is not a confirmation")
  fire(input, "keydown", { key: "Enter", keyCode: 13, isComposing: false })
  await settled()
  assert.deepEqual(posts(), [{ id: FOCUS_ID, state: "blocked", why: "在等设计稿" }], "the next real Enter confirms the move")
})

test("a finished item only offers 重开", async () => {
  prepare()
  for (const state of ["done", "dropped"]) {
    respondWith((call) =>
      call.path.startsWith("/api/focus?state=done,dropped") ? reply({ items: [baseItem({ state })] }) : reply({ items: [] }),
    )
    assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
    resetRequests()
    clickRow(FOCUS_ID)
    assert.deepEqual(moveTargets(), ["open"], `${state} has one way out`)
    assert.deepEqual(
      moveButtons().map((button) => button.textContent),
      ["重开"],
      `${state} reads as 重开`,
    )
    assert.deepEqual(posts(), [], "a finished item writes nothing until a button is pressed")
    drawer.closeFocusDrawer()
  }
})

test("a click on a focus row no longer changes its state", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  assert.equal(stateOf(FOCUS_ID), "open")
  clickRow(FOCUS_ID)
  await settled()
  assert.equal(stateOf(FOCUS_ID), "open", "the row is a way in, not a state machine")
  assert.deepEqual(posts(), [], "a click on the row is not a write")
  assert.equal(drawer.isFocusDrawerOpen(), true)
})
