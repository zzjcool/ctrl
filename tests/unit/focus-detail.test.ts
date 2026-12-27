import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const drawerUrl = new URL("../../src/web/public/focus-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>
const markdownUrl = new URL("../../src/web/public/markdown.js", import.meta.url).href
const markdown = (await import(markdownUrl)) as Record<string, any>
const workUrl = new URL("../../src/web/public/work.js", import.meta.url).href
const work = (await import(workUrl)) as Record<string, any>
const previewUrl = new URL("../../src/web/public/preview.js", import.meta.url).href
const preview = (await import(previewUrl)) as Record<string, any>
const previewCardUrl = new URL("../../src/web/public/deliverable-preview.js", import.meta.url).href
const previewCard = (await import(previewCardUrl)) as Record<string, any>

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

function readFinished(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return items.filter((entry) => ["done", "dropped", "failed"].includes(String(entry.state)) && entry.unread !== true)
}

function resetDoneState(): void {
  store.state.focusDoneOpen = false
  store.state.focusDoneItems = []
  store.state.focusDoneCursor = null
  store.state.focusDoneTotal = 0
  store.state.focusDoneLoaded = false
  store.state.focusDoneLoading = false
  store.state.focusDoneError = false
}

function settled(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

async function settleAsync(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await settled()
}

async function openDoneGroup(): Promise<void> {
  fire(nodes("focus-done-toggle"), "click")
  await settled()
  await settled()
}

const paint: Paint = async (items) => {
  resetDoneState()
  const finished = readFinished(items)
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: finished, total: finished.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: items.filter((entry) => entry.unread === true).length, finishedTotal: finished.length })
    return reply({ items })
  })
  const ok = await (app.refreshFocus() as Promise<boolean>)
  if (ok && finished.length > 0) await openDoneGroup()
  return ok
}

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

const FOCUS_LISTS = ["focus-wait", "focus-run", "focus-review", "focus-list", "focus-unread", "focus-done-list"]

function rows(): FakeElement[] {
  return FOCUS_LISTS.flatMap((listId) => nodes(listId).children as FakeElement[])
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
  const row = rowOf(id)
  const list = FOCUS_LISTS.map((listId) => nodes(listId)).find((entry) => (entry.children as FakeElement[]).includes(row))
  assert.ok(list, `the row ${id} sits in a focus list`)
  fire(list, "click", { target: row })
}

function body(): FakeElement {
  return nodes("focus-detail-body")
}

function text(): string {
  return String(nodes("focus-detail-text").innerHTML)
}

function buttons(holder: FakeElement, className: string): FakeElement[] {
  return holder.querySelectorAll(`.${className}`) as FakeElement[]
}

function moveButtons(): FakeElement[] {
  return buttons(body(), "focus-detail-move")
}

function moveTargets(): string[] {
  return moveButtons().map((button) => String(button.dataset.state))
}

function askInput(): FakeElement | undefined {
  return buttons(body(), "focus-detail-ask-input")[0]
}

function note(): FakeElement {
  return nodes("focus-detail-note")
}

function posts(): Array<Record<string, unknown>> {
  return requests.filter((call) => call.path.startsWith("/api/v1/focus") && call.init.method === "POST").map((call) => JSON.parse(String(call.init.body)) as Record<string, unknown>)
}

function stateOf(id: string): string {
  const pool = (store.state.focus ?? []) as Array<Record<string, unknown>>
  const found = pool.find((entry) => entry.id === id)
  return found === undefined ? "" : String(found.state)
}

const QUESTION_ID = "ask-login-1"
const ASKED_AT = "2026-12-09T09:10:00.000Z"

function questionObject(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { text: "登录页要不要改成深色？", options: ["深色", "浅色"], askedAt: ASKED_AT, status: "open", ...extra }
}

function questionRef(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: "user", id: QUESTION_ID, met: false, question: questionObject(), ...extra }
}

function answerPosts(): Array<{ path: string; body: Record<string, unknown> }> {
  return requests
    .filter((call) => call.path.startsWith("/api/v1/questions") && call.init.method === "POST")
    .map((call) => ({ path: call.path, body: JSON.parse(String(call.init.body)) as Record<string, unknown> }))
}

function readQuestionBlock(): FakeElement | null {
  return (body().querySelector(".focus-detail-questions") as FakeElement | null) ?? null
}

function prepare(): void {
  drawer.closeFocusDetail()
  resetDoneState()
  resetRequests()
  respondWith(null)
}

test("a click on a focus row opens the detail with the whole text", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  clickRow(FOCUS_ID)
  assert.equal(drawer.isFocusDetailOpen(), true, "the click opens the detail view instead of writing a state")
  assert.equal(nodes("focus-detail").hidden, false, "the detail view is in the page, not over it")
  assert.equal(nodes("focus-panel").hidden, true, "the list leaves the flow while the detail is up")
  assert.equal(String(nodes("work-name").textContent), "Focus 详情", "the phone head names the focus detail page")
  assert.match(text(), /<p class="prose">把登录页改掉<br>第二行也要看得到<\/p>/u, "the detail keeps the whole text, its newline drawn as a line break")
  assert.equal(text(), markdown.renderMarkdown(FULL_TEXT), "the detail renders with the same renderer the timeline uses")
  assert.deepEqual(posts(), [], "opening the detail writes nothing")
})

test("the detail shows the role inline beside the state badge and hides it when no role is set", async () => {
  prepare()
  await paint([baseItem({ roleId: "role-mqtt", roleName: "MQTT 专家" })])
  clickRow(FOCUS_ID)
  const agent = nodes("focus-detail-agent")
  const role = agent.querySelector(".focus-detail-role") as FakeElement | null
  assert.ok(role, "a role focus names its role in the detail header row")
  assert.equal(role.textContent, "MQTT 专家")
  assert.equal(role.dataset.roleId, "role-mqtt")
  assert.ok(agent.querySelector(".focus-agent-link"), "the agent link stays in the same row")
  prepare()
  await paint([baseItem({ roleId: "role-only", roleName: "" })])
  clickRow(FOCUS_ID)
  assert.equal(nodes("focus-detail-agent").querySelector(".focus-detail-role")?.textContent, "role-only", "an empty role name falls back to the id")
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  assert.equal(nodes("focus-detail-agent").querySelector(".focus-detail-role"), null, "a plain focus keeps no role placeholder")
})

test("the detail carries accept, why, evidence, plan, stage and checkpoint", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  const flat = flatText(nodes("focus-detail-body"))
  for (const said of ["点一下不再改状态", "在等设计稿", "旧证据", `job ${JOB_ID}`, "读现状", "改代码", "改到按钮那里", "ctrl"]) {
    assert.ok(flat.includes(said), `the detail is missing ${said}`)
  }
  const stages = buttons(body(), "focus-detail-stage")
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
  const meta = flatText(body().querySelectorAll(".focus-detail-meta")[0])
  assert.ok(meta.includes("改代码"), "the stage names the step the dispatch opened on")
  assert.ok(!/\d+\/\d+/u.test(meta), "no fraction: nothing moved this plan between dispatches")
})

test("a done focus renders its deliverable as markdown under 交付产物", async () => {
  prepare()
  const deliverable = "## 做了什么\n\n- 修了 focus 详情页\n- 产物：`src/web/public/focus-detail.js`"
  await paint([baseItem({ state: "done", deliverable })])
  clickRow(FOCUS_ID)
  const block = body().querySelectorAll(".focus-detail-deliverable")[0] as FakeElement | undefined
  assert.ok(block, "the done focus draws the deliverable block")
  assert.equal(block.classList.contains("focus-md"), true, "the deliverable reuses the markdown container")
  assert.equal(String(block.innerHTML), markdown.renderMarkdown(deliverable), "the deliverable renders with the prose renderer")
  assert.ok(flatText(body()).includes("交付产物"), "the section is labelled 交付产物")
})

test("a done focus turns an existing .previews report into a clickable preview card", async () => {
  prepare()
  previewCard.resetDeliverablePreviewCache()
  const deliverable = "只读核实报告已写入 `/root/code/ctrl/.previews/capability-preview-probe.html`（25,804 字节，自包含）"
  await paint([baseItem({ state: "done", deliverable })])
  respondWith((call) => {
    if (call.path === "/api/v1/preview?path=capability-preview-probe.html&meta=1") return reply({ exists: true, bytes: 25804 })
    if (call.path === "/api/v1/preview?path=capability-preview-probe.html") return new Promise(() => undefined)
    return reply({})
  })
  clickRow(FOCUS_ID)
  await settleAsync()
  const section = body().querySelector(".focus-detail-sections") as FakeElement
  const cards = section.querySelectorAll(".preview-card")
  assert.equal(cards.length, 1, "one existing report draws one card")
  const card = cards[0]
  assert.equal(card.getAttribute("data-preview-path"), "capability-preview-probe.html")
  assert.equal(card.getAttribute("type"), "button")
  assert.equal(card.classList.contains("focus-preview-card"), true)
  assert.ok(String(card.innerHTML).includes("capability-preview-probe.html"), "the card names the report file")
  assert.ok(String(card.innerHTML).includes("25,804 字节"), "the card carries the report size")
  assert.ok(String(card.innerHTML).includes("查看预览"), "the card invites a click")
  const wired = documentHandlersOf("click").some((handler) => handler({ target: card }) === true)
  assert.equal(wired, true, "the shared preview click handler opens the card")
  assert.equal(nodes("preview-panel").hidden, false, "the preview panel opens for the report")
  assert.ok(requests.some((call) => call.path === "/api/v1/preview?path=capability-preview-probe.html"))
  preview.closePreview()
})

test("only existing .previews reports draw cards, deduplicated in first-seen order", async () => {
  prepare()
  previewCard.resetDeliverablePreviewCache()
  const deliverable = "A `.previews/a.html`，B `/root/code/ctrl/.previews/a.html`，C `.previews/missing.html`，D preview-20261220-043724-046.html，E [B](/api/v1/preview?path=b.html)。"
  await paint([baseItem({ state: "done", deliverable })])
  respondWith((call) => {
    if (call.path === "/api/v1/preview?path=a.html&meta=1") return reply({ exists: true, bytes: 1024 })
    if (call.path === "/api/v1/preview?path=b.html&meta=1") return reply({ exists: true, bytes: 25804 })
    if (call.path === "/api/v1/preview?path=preview-20261220-043724-046.html&meta=1") return reply({ exists: true, bytes: 4096 })
    return reply({ exists: false })
  })
  clickRow(FOCUS_ID)
  await settleAsync()
  const cards = body().querySelectorAll(".preview-card")
  assert.deepEqual(
    cards.map((card) => card.getAttribute("data-preview-path")),
    ["a.html", "preview-20261220-043724-046.html", "b.html"],
  )
})

test("a done focus whose report path does not exist draws no preview card", async () => {
  prepare()
  previewCard.resetDeliverablePreviewCache()
  const deliverable = "报告已写入 /root/code/ctrl/.previews/missing-report.html（12,345 字节）"
  await paint([baseItem({ state: "done", deliverable })])
  respondWith(() => reply({ exists: false }))
  clickRow(FOCUS_ID)
  await settleAsync()
  assert.equal(body().querySelector(".focus-detail-previews"), null)
  assert.equal(body().querySelectorAll(".preview-card").length, 0)
  const block = body().querySelector(".focus-detail-deliverable") as FakeElement
  assert.ok(String(block.innerHTML).includes("missing-report.html"), "the deliverable text still names the path")
})

test("an old done focus without a deliverable says 无交付产物 and an active focus draws no block", async () => {
  prepare()
  await paint([baseItem({ state: "done" })])
  clickRow(FOCUS_ID)
  const block = body().querySelectorAll(".focus-detail-deliverable")[0] as FakeElement | undefined
  assert.ok(block, "the old done focus still gets the section")
  assert.equal(block.classList.contains("is-empty"), true)
  assert.equal(flatText(block), "无交付产物")
  prepare()
  await paint([baseItem({ state: "open" })])
  clickRow(FOCUS_ID)
  assert.equal(body().querySelectorAll(".focus-detail-deliverable").length, 0, "an active focus has no deliverable block")
})

test("a done focus puts 交付产物 first, ahead of the folded task and 目标/信息", async () => {
  prepare()
  const firstLine = "③a/③b 完成顺序与排版修复"
  const deliverable = `${firstLine}\n\n## 做了什么\n\n- 修了 focus 详情页\n- 产物：\`src/web/public/focus-detail-info.js\``
  const longText = "任务很长的一行，需要在详情里折叠起来。\n".repeat(20)
  await paint([baseItem({ state: "done", text: longText, deliverable })])
  const stored = (store.state.focus as Array<Record<string, unknown>>).find((entry) => entry.id === FOCUS_ID)
  assert.ok(stored, "the painted item is in the focus pool")
  stored.goal = "让交付产物排在最前"
  clickRow(FOCUS_ID)
  const box = body().querySelector(".focus-detail-sections") as FakeElement
  assert.ok(box, "the detail draws its sections")
  const order = (box.children as FakeElement[]).map((node) => {
    if (node.classList.contains("ui-fold")) return "任务全文"
    const heading = node.querySelector(".focus-detail-heading")
    return heading === null ? "" : String(heading.textContent)
  })
  assert.equal(order[0], "交付产物", "the deliverable section sits immediately after the header")
  assert.ok(order.indexOf("任务全文") > 0, "a long task text is folded into 任务全文")
  assert.ok(order.indexOf("目标") > 0, "the goal section is present")
  assert.ok(order.indexOf("信息") > 0, "the meta section is present")
  assert.ok(order.indexOf("交付产物") < order.indexOf("任务全文"), "the deliverable comes before the folded task text")
  assert.ok(order.indexOf("交付产物") < order.indexOf("目标"), "the deliverable comes before 目标")
  assert.ok(order.indexOf("交付产物") < order.indexOf("信息"), "the deliverable comes before 信息")
  const block = box.querySelector(".focus-detail-deliverable") as FakeElement
  assert.ok(block, "the done focus draws the deliverable block")
  assert.equal(String(block.innerHTML), markdown.renderMarkdown(deliverable), "the deliverable still renders as markdown")
  assert.equal(markdown.renderMarkdown(firstLine), `<p class="prose">${firstLine}</p>`, "③a/③b stays a paragraph instead of code or a list")
  assert.ok(String(block.innerHTML).startsWith(`<p class="prose">${firstLine}</p>`), "the deliverable opens with the paragraph line")
  assert.ok(String(block.innerHTML).includes("<h2>做了什么</h2>"), "the heading markdown still renders")
  assert.ok(String(block.innerHTML).includes("<code>src/web/public/focus-detail-info.js</code>"), "inline code still renders")
})

test("the detail deliverable turns plain paths, hashes and labels into readable markup", async () => {
  prepare()
  const deliverable = "根因：src/server/server.ts:312 的 commit 4deed14d\n改动：改了 `x`"
  await paint([baseItem({ state: "done", deliverable })])
  clickRow(FOCUS_ID)
  const block = body().querySelector(".focus-detail-deliverable") as FakeElement
  const html = String(block.innerHTML)
  assert.ok(html.includes("<strong>根因：</strong>"), "the label is bold")
  assert.ok(html.includes("<code>src/server/server.ts:312</code>"), "the path is inline code")
  assert.ok(html.includes("<code>commit 4deed14d</code>"), "the commit is inline code")
  assert.equal((html.match(/<p class="prose">/g) ?? []).length, 2, "single newlines between labelled blocks become paragraphs")
  assert.ok(html.includes("<code>x</code>"), "existing inline code is kept once")
})

test("an active focus with a long text keeps 任务全文 as the first section", async () => {
  prepare()
  const longText = "任务很长的一行，需要在详情里折叠起来。\n".repeat(20)
  await paint([baseItem({ state: "open", text: longText })])
  clickRow(FOCUS_ID)
  const box = body().querySelector(".focus-detail-sections") as FakeElement
  assert.ok(box, "the detail draws its sections")
  const first = (box.children as FakeElement[])[0]
  assert.ok(first.classList.contains("ui-fold"), "without a deliverable the fold stays first")
  assert.equal(flatText(box).includes("交付产物"), false, "an active focus still draws no deliverable section")
})

test("the stage reads as a fraction only once a relay or the finish moved it", async () => {
  prepare()
  await paint([baseItem({ relayCount: 2 })])
  clickRow(FOCUS_ID)
  const relayed = flatText(body().querySelectorAll(".focus-detail-meta")[0])
  assert.ok(relayed.includes("2/2 改代码"), "a relayed plan names its position")

  prepare()
  await paint([baseItem({ state: "done" })])
  clickRow(FOCUS_ID)
  const finished = flatText(body().querySelectorAll(".focus-detail-meta")[0])
  assert.ok(finished.includes("2/2 改代码"), "a finished plan lands on its last stage")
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
  assert.equal(stateOf(FOCUS_ID), "doing", "the row moves with the detail")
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
  assert.ok(input, "the detail asks why it is stuck")
  assert.match(flatText(nodes("focus-detail-body")), /为什么卡住/)
  const send = buttons(body(), "focus-detail-ask-send")[0]
  assert.ok(send !== undefined)
  fire(send, "click")
  await settled()
  assert.deepEqual(posts(), [], "an empty reason is refused")
  assert.equal(note().hidden, false, "the refusal says something")
  assert.equal(note().textContent, "请先填写修改内容")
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
  assert.ok(input, "the detail asks why it is stuck")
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
    resetDoneState()
    const finished = baseItem({ state })
    respondWith((call) => {
      if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: [finished], total: 1, nextCursor: null })
      return reply({ items: [finished], unreadCount: 0, finishedTotal: 1 })
    })
    assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
    await openDoneGroup()
    resetRequests()
    clickRow(FOCUS_ID)
    assert.deepEqual(moveTargets(), ["open"], `${state} has one way out`)
    assert.deepEqual(
      moveButtons().map((button) => button.textContent),
      ["重开"],
      `${state} reads as 重开`,
    )
    assert.deepEqual(posts(), [], "a finished item writes nothing until a button is pressed")
    drawer.closeFocusDetail()
  }
})

test("the back arrow exits the detail and leaves the list in the page", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  assert.equal(nodes("focus-panel").hidden, true, "the list leaves the flow while the detail is up")
  fire(nodes("work-back"), "click")
  assert.equal(drawer.isFocusDetailOpen(), false, "返回 leaves the detail")
  assert.equal(nodes("focus-detail").hidden, true, "the detail leaves the flow")
  assert.equal(nodes("focus-panel").hidden, false, "the list comes back")
  assert.equal(String(nodes("work-name").textContent), "Focus", "the head names the page again")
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
  assert.equal(drawer.isFocusDetailOpen(), true)
})

const LEDGER = {
  originSeqs: [301, 302],
  relayCount: 2,
  lease: { jobId: JOB_ID, until: "2026-12-09T10:00:00.000Z", attempt: 2 },
  revisions: [
    {
      id: "rev-1",
      seq: 401,
      kind: "append",
      status: "consumed",
      text: "补一条回归测试",
      deliveredJobId: JOB_ID,
      createdAt: "2026-12-09T09:10:00.000Z",
      consumedAt: "2026-12-09T09:20:00.000Z",
    },
    { id: "rev-2", seq: 402, kind: "redirect", status: "pending", text: "方向换成收件箱", deliveredJobId: null, createdAt: "2026-12-09T09:30:00.000Z", consumedAt: null },
  ],
}

test("the detail names the ledger: origins, lease, relays and every revision", async () => {
  prepare()
  await paint([baseItem(LEDGER)])
  clickRow(FOCUS_ID)
  const flat = flatText(body())
  assert.match(flat, /来源/u)
  assert.match(flat, /seq 301, 302/u, "the message seqs the item came from are named")
  assert.match(flat, /租约/u)
  assert.match(flat, new RegExp(`${JOB_ID} · 至 2026-12-09T10:00:00.000Z · 第 2 次`, "u"), "the lease names the worker, the expiry and the attempt")
  assert.match(flat, /接力/u)
  assert.match(flat, /2 轮/u)
  const revisions = body().querySelectorAll(".focus-detail-revision") as FakeElement[]
  assert.equal(revisions.length, 2, "one row per revision, oldest first")
  assert.equal(revisions[0].dataset.status, "consumed")
  assert.equal(revisions[0].dataset.kind, "append")
  const first = flatText(revisions[0])
  assert.match(first, /已消化/u)
  assert.match(first, /追加/u)
  assert.match(first, /seq 401/u)
  assert.match(first, new RegExp(`job ${JOB_ID}`, "u"))
  assert.match(first, /补一条回归测试/u)
  const second = flatText(revisions[1])
  assert.match(second, /待生效/u)
  assert.match(second, /改向/u)
  assert.match(second, /方向换成收件箱/u)
  assert.doesNotMatch(second, /job /u, "a revision that reached no worker names no job")
})

test("补充需求 posts the words and the mode the reader chose", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  clickRow(FOCUS_ID)
  const input = body().querySelector(".focus-detail-amend-input") as FakeElement
  assert.ok(input, "the detail offers one field for more requirements")
  assert.equal(input.getAttribute("aria-label"), "补充需求")
  input.value = "  再补一条  "
  respondWith(() => reply({ ok: true, focusId: FOCUS_ID, steered: false, revision: { id: "rev-3" } }))
  const form = input.parentElement as FakeElement
  fire(form, "submit")
  await settled()
  await settled()
  assert.deepEqual(posts(), [{ text: "再补一条", mode: "append" }], "the append path sends the trimmed words")
  assert.equal(String(input.value), "", "the field is cleared once the server took it")
})

test("改向 asks the server for a redirect instead of an append", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  clickRow(FOCUS_ID)
  const input = body().querySelector(".focus-detail-amend-input") as FakeElement
  assert.ok(input !== undefined)
  input.value = "换个方向"
  respondWith(() => reply({ ok: true, focusId: FOCUS_ID, steered: true, revision: { id: "rev-4" } }))
  const redirect = body().querySelector(".focus-detail-amend-redirect") as FakeElement
  assert.ok(redirect, "the detail offers a redirect control")
  assert.equal(redirect.tagName, "BUTTON")
  fire(redirect, "click")
  await settled()
  await settled()
  assert.deepEqual(posts(), [{ text: "换个方向", mode: "redirect" }])
})

test("an empty 补充需求 never reaches the server", async () => {
  prepare()
  await paint([baseItem()])
  resetRequests()
  clickRow(FOCUS_ID)
  const input = body().querySelector(".focus-detail-amend-input") as FakeElement
  assert.ok(input !== undefined)
  input.value = "   "
  fire(input.parentElement as FakeElement, "submit")
  await settled()
  assert.deepEqual(posts(), [], "a blank revision is not a write")
  assert.match(flatText(note()), /\S/u, "the detail says why nothing was sent")
})

test("a finished item offers no 补充需求 at all", async () => {
  prepare()
  await paint([baseItem({ state: "done" })])
  clickRow(FOCUS_ID)
  assert.equal(body().querySelector(".focus-detail-amend-input"), null, "nothing is left to add to a settled item")
  assert.doesNotMatch(flatText(body()), /补充需求/u)
})

test("a focus waiting on an answer carries the question, its options and a field", async () => {
  prepare()
  await paint([baseItem({ state: "blocked", blockedBy: [questionRef()] })])
  resetRequests()
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null, "the detail draws the question instead of sending the reader back to the conversation")
  assert.match(flatText(body()), /等你回答/u, "the block says what it is for")
  const text = block.querySelectorAll(".focus-detail-question-text")[0]
  assert.ok(text !== undefined, "the question itself has a line")
  assert.match(String(text.innerHTML), /登录页要不要改成深色/u, "the whole question is rendered with the prose renderer")
  const options = block.querySelectorAll(".focus-detail-question-option") as FakeElement[]
  assert.deepEqual(
    options.map((button) => button.textContent),
    ["深色", "浅色"],
    "one button per option",
  )
  assert.deepEqual(
    options.map((button) => button.dataset.questionId),
    [QUESTION_ID, QUESTION_ID],
    "every option names the question it answers",
  )
  const input = block.querySelectorAll(".focus-detail-reply-input")[0] as FakeElement | undefined
  assert.ok(input !== undefined, "a reader can write their own answer too")
  assert.equal(input.getAttribute("aria-label"), "回答")
  assert.deepEqual(answerPosts(), [], "drawing the question writes nothing")
})

test("an open question renders bold, inline code and lists with the prose renderer", async () => {
  prepare()
  const markdownText = "**要推吗**\n\n- 看 `main`\n- 通知大家"
  await paint([baseItem({ state: "blocked", blockedBy: [questionRef({ question: questionObject({ text: markdownText }) })] })])
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null, "the detail draws the question")
  const text = block.querySelectorAll(".focus-detail-question-text")[0]
  assert.ok(text !== undefined, "the question itself has a line")
  assert.equal(text.classList.contains("focus-md"), true, "the question uses the markdown container")
  assert.equal(String(text.innerHTML), markdown.renderMarkdown(markdownText))
  assert.ok(String(text.innerHTML).includes("<strong>要推吗</strong>"), "bold text renders as strong")
  assert.ok(String(text.innerHTML).includes("<code>main</code>"), "inline code renders as code")
  assert.ok(String(text.innerHTML).includes("<ul>"), "a list renders as a list")
})

test("a closed question renders bold, inline code and lists with the prose renderer", async () => {
  prepare()
  const markdownText = "**要推吗**\n\n- 看 `main`\n- 通知大家"
  await paint([
    baseItem({
      state: "open",
      blockedBy: [
        {
          kind: "user",
          id: QUESTION_ID,
          met: true,
          question: questionObject({ text: markdownText, status: "answered", answer: "深色" }),
        },
      ],
    }),
  ])
  clickRow(FOCUS_ID)
  const line = body().querySelector(".focus-detail-question-answered") as FakeElement | null
  assert.ok(line !== null, "the closed question keeps its answered line")
  assert.equal(line.dataset.questionId, QUESTION_ID)
  assert.equal(line.dataset.status, "answered")
  assert.ok(String(line.title).includes(markdownText), "the title keeps the raw question")
  const text = line.querySelectorAll(".focus-detail-question-text")[0]
  assert.ok(text !== undefined, "the closed question has its text line")
  assert.equal(text.classList.contains("focus-md"), true, "the closed question uses the markdown container")
  assert.equal(String(text.innerHTML), markdown.renderMarkdown(markdownText))
  assert.ok(String(text.innerHTML).includes("<strong>要推吗</strong>"), "bold text renders as strong")
  assert.ok(String(text.innerHTML).includes("<code>main</code>"), "inline code renders as code")
  assert.ok(String(text.innerHTML).includes("<ul>"), "a list renders as a list")
  const flat = flatText(line)
  assert.ok(flat.includes("已回答：深色"), `the closed line keeps its status and answer, got: ${flat}`)
})

test("an option answers the question and the block turns 已回答", async () => {
  prepare()
  await paint([baseItem({ state: "blocked", blockedBy: [questionRef()] })])
  resetRequests()
  clickRow(FOCUS_ID)
  const released = baseItem({
    state: "open",
    blockedBy: [{ kind: "user", id: QUESTION_ID, met: true, question: questionObject({ status: "answered", answer: "深色" }) }],
  })
  respondWith((call) =>
    call.path.startsWith("/api/v1/focus?view=panel") ? reply({ items: [released], finishedTotal: 0 }) : reply({ question: { id: QUESTION_ID, status: "answered" }, started: true }, 202),
  )
  const option = body().querySelectorAll(".focus-detail-question-option")[0] as FakeElement
  fire(option, "click")
  for (let round = 0; round < 4; round += 1) await settled()
  assert.deepEqual(
    answerPosts().map((call) => call.path),
    [`/api/v1/questions/${QUESTION_ID}/answer`],
    "one click is one answer",
  )
  assert.deepEqual(answerPosts()[0]?.body, { text: "深色" }, "the option text is the answer")
  assert.equal(body().querySelectorAll(".focus-detail-question-option").length, 0, "the options leave with the question")
  const said = body().querySelector(".focus-detail-question-answered") as FakeElement | null
  assert.ok(said !== null, "the block turns into an answered line instead of disappearing silently")
  assert.match(flatText(said), /已回答/u)
  assert.match(flatText(said), /深色/u)
  assert.deepEqual(moveTargets(), ["doing", "review", "blocked", "dropped"], "the state buttons still follow the released item")
})

test("a question without options answers from the field", async () => {
  prepare()
  await paint([baseItem({ state: "blocked", blockedBy: [questionRef({ question: questionObject({ text: "去哪儿吃饭？", options: [] }) })] })])
  resetRequests()
  clickRow(FOCUS_ID)
  assert.equal(body().querySelectorAll(".focus-detail-question-option").length, 0, "no options, no option buttons")
  const input = body().querySelectorAll(".focus-detail-reply-input")[0] as FakeElement
  assert.ok(input !== undefined)
  input.value = "  先别推  "
  respondWith(() => reply({ question: { id: QUESTION_ID, status: "answered" } }, 202))
  fire(input.parentElement as FakeElement, "submit")
  await settled()
  await settled()
  assert.deepEqual(
    answerPosts().map((call) => call.body),
    [{ text: "先别推" }],
    "the field sends the trimmed answer",
  )
})

test("an empty answer never reaches the server", async () => {
  prepare()
  await paint([baseItem({ state: "blocked", blockedBy: [questionRef()] })])
  resetRequests()
  clickRow(FOCUS_ID)
  const input = body().querySelectorAll(".focus-detail-reply-input")[0] as FakeElement
  assert.ok(input !== undefined)
  input.value = "   "
  fire(input.parentElement as FakeElement, "submit")
  await settled()
  assert.deepEqual(answerPosts(), [], "a blank answer is not a write")
  assert.equal(note().hidden, false)
  assert.equal(note().textContent, "请先填写回答")
})

test("a focus with no carried question draws no question block", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  assert.equal(readQuestionBlock(), null, "a job ref is not a question")
  assert.deepEqual(answerPosts(), [])
})

test("a legacy user ref stays out of the question block and a finished item never offers an answer form", async () => {
  prepare()
  await paint([baseItem({ state: "blocked", blockedBy: [{ kind: "user", id: "q-legacy", met: false }] })])
  clickRow(FOCUS_ID)
  assert.equal(readQuestionBlock(), null, "a ref with no question offers no control")
  assert.match(flatText(body()), /user q-legacy · 没满足/u)
  prepare()
  await paint([
    baseItem({
      state: "done",
      blockedBy: [],
      questions: [
        { id: "ask-done", text: "登录页要不要改成深色？", options: ["深色", "浅色"], focusId: FOCUS_ID, askedAt: ASKED_AT, status: "answered", answer: "深色", closedAt: "2026-12-09T09:30:00.000Z", closedReason: "answered" },
      ],
    }),
  ])
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null, "a done focus still tells the story of its answered question")
  assert.equal(block.querySelectorAll(".focus-detail-question-option").length, 0, "a finished item never offers an answer button")
  assert.equal(block.querySelectorAll(".focus-detail-reply-input").length, 0, "nor an answer field")
  const line = block.querySelectorAll(".focus-detail-question-answered")[0]
  assert.ok(line !== undefined)
  assert.match(flatText(line), /已回答：深色/u)
})

test("the heartbeat row appears only while the item carries a watchdog ledger", async () => {
  prepare()
  await paint([baseItem()])
  clickRow(FOCUS_ID)
  assert.doesNotMatch(flatText(body()), /心跳/u, "an item without a heartbeat draws no row")

  prepare()
  await paint([
    baseItem({
      nextCheckAt: "2026-12-09T10:20:00.000Z",
      watchdogRenewals: 2,
      watchdogNote: "仍在跑单测",
    }),
  ])
  clickRow(FOCUS_ID)
  const meta = flatText(body().querySelectorAll(".focus-detail-meta")[0])
  assert.match(meta, /心跳/u)
  assert.match(meta, /下次体检 \S+ \d{2}:\d{2}/u, "the row names the next check as a clock time")
  for (const said of ["已续 2 次", "仍在跑单测"]) {
    assert.ok(meta.includes(said), `the heartbeat row names ${said}: ${meta}`)
  }
})

function answeredObject(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ask-login-1",
    text: "部署到哪台机器？",
    options: ["staging-2", "prod-1"],
    focusId: FOCUS_ID,
    askedAt: "2026-12-09T09:10:00.000Z",
    status: "answered",
    answer: "staging-2",
    closedAt: "2026-12-09T09:30:00.000Z",
    orphan: true,
    ...extra,
  }
}

async function paintWithAnswered(answered: Array<Record<string, unknown>>, items: Array<Record<string, unknown>> = []): Promise<void> {
  resetDoneState()
  const finished = readFinished(items)
  respondWith((call) => {
    if (call.path === "/api/v1/questions") return reply({ open: [], answered, count: 0 })
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: finished, total: finished.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 0, finishedTotal: finished.length })
    return reply({ items })
  })
  const ok = await (app.refreshFocus() as Promise<boolean>)
  if (ok && finished.length > 0) await openDoneGroup()
}

function answeredRows(): FakeElement[] {
  return nodes("focus-answered-list").children as FakeElement[]
}

test("an answered question opens the same focus detail surface and carries its full record", async () => {
  prepare()
  await paintWithAnswered([answeredObject()])
  const row = answeredRows()[0]
  assert.ok(row, "the orphan fallback painted one answered row")
  assert.equal(row.className, "focus-orphan-row", "the orphan row is not dressed as a focus row")
  assert.equal(String(row.dataset.id), "ask-login-1")
  resetRequests()
  fire(nodes("focus-answered-list"), "click", { target: row })
  assert.equal(drawer.isFocusDetailOpen(), true, "a click opens the focus detail surface")
  assert.equal(nodes("focus-detail").hidden, false, "the detail is in the page, not over it")
  assert.equal(nodes("focus-panel").hidden, true, "the list leaves the flow while the detail is up")
  assert.equal(String(nodes("work-name").textContent), "Focus 详情")
  assert.equal(String(nodes("focus-detail-badge").textContent), "已回答")
  assert.equal(String(nodes("focus-detail-badge").dataset.state), "answered")
  assert.match(String(nodes("focus-detail-text").innerHTML), /部署到哪台机器/u, "the whole question is the detail text")
  const flat = flatText(body())
  for (const said of ["选项", "回答", "staging-2", "prod-1", "2026-12-09", "原 Focus", FOCUS_ID]) {
    assert.ok(flat.includes(said), `the answered detail is missing ${said}: ${flat}`)
  }
  const picked = buttons(body(), "focus-detail-option").find((option) => option.dataset.picked === "true")
  assert.equal(picked?.textContent, "staging-2", "the picked option is marked")
  assert.equal(picked?.getAttribute("aria-current"), "true", "the picked option is current for assistive tech")
  assert.equal(picked?.querySelector(".focus-detail-option-flag")?.textContent, "已选", "the picked option carries a visible 已选 flag")
  assert.equal(flat.includes("answered · 已回答"), false, "the meta row drops the repeated English status")
  assert.deepEqual(work.addressState(), { page: "focus", id: "ask-login-1", sub: null }, "the address names the answered question through the focus route")
  drawer.closeFocusDetail()
  assert.equal(nodes("focus-panel").hidden, false, "leaving the detail lands back on the list")
})

test("an address that names an answered question opens its detail on replay", async () => {
  prepare()
  await paintWithAnswered([answeredObject()])
  drawer.closeFocusDetail()
  const scope = globalThis as unknown as { location: { hash: string } }
  scope.location.hash = "#/focus/ask-login-1"
  const router = (await import(new URL("../../src/web/public/router.js", import.meta.url).href)) as Record<string, any>
  await router.applyAddress()
  assert.equal(drawer.isFocusDetailOpen(), true, "the deep link lands on the answered detail")
  assert.equal(String(nodes("focus-detail-badge").textContent), "已回答")
  assert.match(flatText(body()), /staging-2/u)
  scope.location.hash = ""
  drawer.closeFocusDetail()
})

test("a cold address for an answered question waits for the answered list and opens it", async () => {
  prepare()
  store.state.answered = []
  store.state.focusLoaded = true
  store.state.focusError = false
  respondWith((call) => {
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [answeredObject()], count: 0 })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [] })
    return reply({})
  })
  work.closeWork()
  const scope = globalThis as unknown as { location: { hash: string } }
  scope.location.hash = "#/focus/ask-login-1"
  const router = (await import(new URL("../../src/web/public/router.js", import.meta.url).href)) as Record<string, any>
  await router.applyAddress()
  assert.equal(drawer.isFocusDetailOpen(), true, "the cold link waits for the questions read before giving up")
  assert.equal(String(nodes("focus-detail-badge").textContent), "已回答")
  assert.match(flatText(body()), /staging-2/u)
  scope.location.hash = ""
  drawer.closeFocusDetail()
  work.closeWork()
})

test("an answered detail keeps the question's line breaks and markdown instead of one flattened blob", async () => {
  prepare()
  const text = "调研结论：先问一件事\n\n- `system.cpu.utilization`\n- `system.memory.usage`\n\n请拍板"
  const answer = "**走方案 B**\n\n- 暴露 /metrics\n- 供 Prometheus 抓取"
  const options = ["第一项\n第二行", "第二项"]
  await paintWithAnswered([answeredObject({ text, answer, options })])
  const row = answeredRows()[0]
  assert.ok(row, "the archive painted one answered row")
  fire(nodes("focus-answered-list"), "click", { target: row })
  const html = String(nodes("focus-detail-text").innerHTML)
  assert.equal(html, markdown.renderMarkdown(text), "the question renders with the same prose renderer as the focus detail")
  assert.ok(html.includes("<ul>"), "the question's list reaches the answered detail as a list")
  assert.ok(html.includes("<code>system.cpu.utilization</code>"), "inline code is rendered instead of shown raw")
  const reply = body().querySelectorAll(".focus-detail-answer")[0] as FakeElement
  assert.ok(String(reply.innerHTML).includes(markdown.renderMarkdown(answer)), "the answer keeps its markdown and newlines")
  const optionNodes = buttons(body(), "focus-detail-option")
  assert.equal(optionNodes[0].textContent, "第一项\n第二行", "an option keeps its own line break")
  const askNode = row.querySelectorAll(".focus-orphan-question")[0] as FakeElement
  assert.ok(!String(askNode.innerHTML).includes("<ul>"), "the orphan row stays one clamped line")
  const stored = (store.state.answered as Array<Record<string, unknown>>)[0]
  assert.equal(stored.text, text, "the archive keeps the raw question text for the detail")
  drawer.closeFocusDetail()
})

test("the pending detail paints the real slots and a deck-shaped skeleton", () => {
  drawer.openFocusDetailPending("foc-pending-shape")
  const host = nodes("focus-detail")
  assert.equal(host.getAttribute("aria-busy"), "true", "the host marks itself busy while loading")
  assert.equal(host.dataset.loading, "true")
  const labels = host.querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读取 Focus"], "one label names the wait")
  const badge = nodes("focus-detail-badge")
  assert.equal(badge.classList.contains("is-skeleton"), true, "the badge waits as a skeleton chip")
  const title = nodes("focus-detail-title")
  assert.equal(title.hidden, false, "the real title slot stays visible")
  assert.equal(title.querySelectorAll(".skeleton-line").length >= 2, true, "the title slot carries its own skeleton lines")
  const agent = nodes("focus-detail-agent")
  assert.equal(agent.querySelectorAll(".focus-detail-role").length, 1, "the role slot stays in the headline")
  assert.equal(agent.querySelectorAll(".focus-detail-agent-link").length, 1, "the agent link keeps its slot")
  const text = nodes("focus-detail-text")
  assert.equal(text.querySelectorAll(".ws-title-tall").length, 0, "the title no longer hides inside the summary")
  assert.equal(text.querySelectorAll(".skeleton-line").length >= 2, true, "the summary keeps its lines under the title")
  const top = nodes("focus-deck-top")
  assert.equal(top.querySelectorAll(".focus-deck-top").length, 1, "the topbar slot holds the real deck topbar shape")
  assert.equal(top.querySelectorAll(".focus-deck-id").length, 1, "the id chip has its place")
  const headmeta = nodes("focus-deck-headmeta")
  assert.equal(headmeta.querySelectorAll(".focus-deck-meta-item").length >= 2, true, "the headline meta keeps its items")
  const ribbon = nodes("focus-deck-ribbon")
  assert.equal(ribbon.querySelectorAll(".fd-ribbon-cell").length, 5, "the ribbon keeps all five cells")
  const body = nodes("focus-detail-body")
  assert.equal(body.querySelectorAll(".focus-detail-sections-skeleton").length, 1, "the body waits as one sections stack")
  assert.equal(body.querySelectorAll(".focus-deck").length, 1, "the body waits in the real deck frame")
  assert.equal(body.querySelectorAll(".focus-deck-tabs").length, 1, "the deck tabs stand while the data lands")
  assert.equal(body.querySelectorAll(".focus-detail-section-skeleton").length, 3, "three different sections stand in for the deck")
  assert.equal(body.querySelectorAll(".focus-detail-heading").length, 3, "each section keeps its heading line")
  const sections = body.querySelectorAll(".focus-detail-section-skeleton") as FakeElement[]
  assert.deepEqual(sections.map((section) => section.dataset.section), ["deliverable", "progress", "evidence"])
  assert.equal(body.querySelectorAll(".skeleton-line").length >= 20, true, "the section bodies keep their line shapes")
  const bottom = nodes("focus-deck-bottom")
  assert.equal(bottom.querySelectorAll(".focus-deck-bottombar").length, 1, "the narrow bottom bar has its slot")
  drawer.closeFocusDetail()
})

test("the landed detail clears the loading mark", async () => {
  prepare()
  await paint([baseItem()])
  drawer.openFocusDetailPending("foc-pending-shape")
  const host = nodes("focus-detail")
  assert.equal(host.getAttribute("aria-busy"), "true")
  clickRow(FOCUS_ID)
  assert.equal(host.getAttribute("aria-busy"), null, "the real paint drops the busy mark")
  assert.equal(host.dataset.loading, undefined, "the real paint drops the loading flag")
  assert.equal(host.querySelectorAll(".skeleton-label").length, 0, "the loading label leaves with the real content")
  drawer.closeFocusDetail()
})

test("an active focus detail merges item.questions with blockedBy and lets the ref update the answer", async () => {
  prepare()
  const questions = [
    { id: "ask-open", text: "要继续吗？", options: ["继续"], focusId: FOCUS_ID, askedAt: ASKED_AT, status: "open", answer: "", closedAt: "", closedReason: "" },
    { id: "ask-answered", text: "登录页要不要改成深色？", options: ["深色", "浅色"], focusId: FOCUS_ID, askedAt: ASKED_AT, status: "answered", answer: "旧回答", closedAt: "2026-12-09T09:20:00.000Z", closedReason: "answered" },
  ]
  await paint([
    baseItem({
      state: "blocked",
      questions,
      blockedBy: [
        questionRef({ id: "ask-open", met: false, question: questionObject({ text: "要继续吗？", options: ["继续"], status: "open" }) }),
        questionRef({ id: "ask-answered", met: true, question: questionObject({ status: "answered", answer: "深色" }) }),
      ],
    }),
  ])
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null)
  assert.match(flatText(body()), /等你回答/u, "an open question keeps the 等你回答 heading")
  assert.equal(block.querySelectorAll(".focus-detail-question").length, 1, "the open question renders its answer box once")
  const closed = block.querySelectorAll(".focus-detail-question-answered") as FakeElement[]
  assert.equal(closed.length, 1, "the answered question closes into one line")
  assert.equal(closed[0].dataset.questionId, "ask-answered")
  assert.match(flatText(closed[0] as FakeElement), /已回答：深色/u, "the blockedBy ref update wins over the older item.questions answer")
  assert.equal(flatText(closed[0] as FakeElement).includes("旧回答"), false, "the stale answer does not survive the merge")
})

test("an answered focus detail shows only the answered heading and keeps its answer line", async () => {
  prepare()
  const question = {
    id: "ask-active-done",
    text: "部署到哪台机器？",
    options: ["staging-2", "prod-1"],
    focusId: FOCUS_ID,
    askedAt: ASKED_AT,
    status: "answered",
    answer: "staging-2",
    closedAt: "2026-12-09T09:30:00.000Z",
    closedReason: "answered",
  }
  await paint([baseItem({ state: "open", blockedBy: [], questions: [question] })])
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null)
  assert.match(flatText(body()), /已回答/u)
  assert.equal(flatText(body()).includes("等你回答"), false, "nothing waits once every question is answered")
  const line = block.querySelectorAll(".focus-detail-question-answered") as FakeElement[]
  assert.equal(line.length, 1)
  assert.equal(line[0].dataset.questionId, "ask-active-done")
  assert.equal(line[0].dataset.status, "answered")
  assert.match(flatText(line[0] as FakeElement), /已回答：staging-2/u)
  assert.equal(block.querySelectorAll(".focus-detail-reply-input").length, 0)
})

test("a withdrawn question shows 已撤回 and the 问句 heading", async () => {
  prepare()
  await paint([
    baseItem({
      state: "dropped",
      blockedBy: [],
      questions: [
        {
          id: "ask-withdrawn",
          text: "要不要删掉这个面板？",
          options: [],
          focusId: FOCUS_ID,
          askedAt: ASKED_AT,
          status: "withdrawn",
          answer: "",
          closedAt: "2026-12-09T09:35:00.000Z",
          closedReason: "不再问了",
        },
      ],
    }),
  ])
  clickRow(FOCUS_ID)
  const block = readQuestionBlock()
  assert.ok(block !== null)
  assert.match(flatText(body()), /问句/u)
  assert.equal(flatText(body()).includes("等你回答"), false)
  assert.equal(flatText(body()).includes("已回答"), false)
  const line = block.querySelectorAll(".focus-detail-question-answered")[0] as FakeElement
  assert.equal(line.dataset.status, "withdrawn")
  assert.match(flatText(line), /已撤回/u)
  assert.equal(block.querySelectorAll(".focus-detail-reply-input").length, 0)
})

test("answering an item.questions question updates the stored question and closes the line", async () => {
  prepare()
  const asked = {
    id: "ask-item-only",
    text: "要不要推？",
    options: ["推", "算了"],
    focusId: FOCUS_ID,
    askedAt: ASKED_AT,
    status: "open",
    answer: "",
    closedAt: "",
    closedReason: "",
  }
  await paint([baseItem({ state: "open", blockedBy: [], questions: [asked] })])
  resetRequests()
  clickRow(FOCUS_ID)
  const option = body().querySelectorAll(".focus-detail-question-option")[0] as FakeElement
  assert.ok(option !== undefined, "the open item.questions question offers its options")
  respondWith((call) => {
    if (call.path === `/api/v1/questions/ask-item-only/answer`) return reply({ question: { id: "ask-item-only", status: "answered" } }, 202)
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({ items: [baseItem({ state: "open", blockedBy: [], questions: [{ ...asked, status: "answered", answer: "推" }] })] })
  })
  fire(option, "click")
  for (let round = 0; round < 4; round += 1) await settled()
  const stored = (store.state.focus as Array<Record<string, unknown>>).find((entry) => entry.id === FOCUS_ID)
  const storedQuestion = (stored?.questions as Array<Record<string, unknown>>)[0]
  assert.equal(storedQuestion?.status, "answered")
  assert.equal(storedQuestion?.answer, "推")
  const line = body().querySelector(".focus-detail-question-answered") as FakeElement | null
  assert.ok(line !== null, "the answered question turns into the closed line")
  assert.match(flatText(line), /已回答：推/u)
  assert.equal(body().querySelectorAll(".focus-detail-question-option").length, 0)
})

test("an owned answered question still opens its full record from the focus address", async () => {
  prepare()
  const question = answeredObject({ id: "ask-owned-deep", focusId: FOCUS_ID })
  await paintWithAnswered([question], [baseItem({ state: "done", questions: [question] })])
  assert.equal(nodes("focus-answered").hidden, true, "the owned answer does not reach the orphan fallback")
  assert.equal(nodes("focus-answered-list").children.length, 0)
  resetRequests()
  assert.equal(drawer.openFocusDetail("ask-owned-deep"), true, "the full answered list still serves the deep link")
  assert.equal(String(nodes("focus-detail-badge").textContent), "已回答")
  assert.match(flatText(body()), /staging-2/u)
  drawer.closeFocusDetail()
})
