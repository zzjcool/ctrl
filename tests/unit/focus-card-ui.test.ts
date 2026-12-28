import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { documentHandlersOf, element, isElement, loadApp, reply, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const sheet = readFileSync(path.join(repoRoot, "src/web/public/focus-question.css"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const palettes = readFileSync(path.join(repoRoot, "src/web/public/palettes.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

const LONG_TEXT = [
  "## 背景",
  "",
  "用户原话：",
  "",
  "> 我记得 focus 之前说要改成卡片的样式，好像没有改，请你叫人改一下，先给我一个预览我看看，并且把长路径 /root/code/ctrl/.previews/focus-cards-preview.html 也带上",
  "",
  "## 现象",
  "",
  "1. 在跑分组还是一行一行的小字，长标题被压成两行，摘要只剩两行。",
  "2. 待复核分组看不出哪条要读。",
].join("\n")

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function childElements(node: FakeElement): FakeElement[] {
  return (node.children as unknown[]).filter(isElement)
}

function findAllIn(node: FakeElement, className: string): FakeElement[] {
  const hits: FakeElement[] = []
  if (node.className.split(" ").includes(className)) hits.push(node)
  for (const child of childElements(node)) hits.push(...findAllIn(child, className))
  return hits
}

function findIn(node: FakeElement, className: string): FakeElement | undefined {
  return findAllIn(node, className)[0]
}

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const match = new RegExp(`${escaped} \\{([^}]*)\\}`, "u").exec(css)
  assert.ok(match !== null, `${selector} has no rule`)
  return String(match[1])
}

function fire(node: FakeElement, type: string, event: Record<string, unknown> = {}): void {
  for (const handler of [...(node.handlers.get(type) ?? [])]) handler({ target: node, preventDefault: () => undefined, ...event })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function readDone(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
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

async function openDone(): Promise<void> {
  fire(nodes("focus-done-toggle"), "click")
  await settle()
  await settle()
}

async function paint(items: Array<Record<string, unknown>>, answered: Array<Record<string, unknown>> = []): Promise<void> {
  resetDoneState()
  delete store.state.answeredLoaded
  for (const id of ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-unread", "focus-done-list", "focus-answered-list"]) {
    nodes(id).children.length = 0
  }
  const done = readDone(items)
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=finished")) return reply({ items: done, total: done.length, nextCursor: null })
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 0, finishedTotal: done.length })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered, count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true, "the panel painted")
}

function focusItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-card",
    title: "focus 列表改卡片样式",
    text: "把在跑分组画成大卡片",
    state: "doing",
    updatedAt: "2026-12-15T07:10:24.638Z",
    parent: null,
    children: [],
    jobs: [],
    ...extra,
  }
}

function answeredQuestion(id: string, question: string, answer: string): Record<string, unknown> {
  return {
    id,
    text: question,
    answer,
    options: [],
    askedAt: "2026-12-15T06:40:00.000Z",
    status: "answered",
    closedAt: "2026-12-15T06:48:10.078Z",
    focusId: "",
  }
}

function cardOf(listId: string): FakeElement {
  const rows = findAllIn(nodes(listId), "focus-item")
  assert.equal(rows.length > 0, true, `#${listId} painted no focus card`)
  return rows[0] as FakeElement
}

test("the running group paints the large card with head, summary and band", async () => {
  await paint([focusItem()])
  const row = cardOf("focus-run")
  assert.equal(row.className, "focus-item", "the card keeps the focus row shell")
  assert.equal(row.dataset.card, "large", "the sheet styles this row as the large card")
  assert.equal(row.dataset.id, "foc-card")
  assert.equal(row.dataset.state, "doing")
  assert.equal(row.tabIndex, 0, "the whole card stays keyboard reachable")
  assert.equal(findIn(row, "focus-dot"), undefined, "the chip carries the state mark now")
  const head = findIn(row, "focus-head")
  assert.ok(head !== undefined, "the card head holds the title on its own row")
  assert.equal(findIn(head, "focus-title")?.textContent, "focus 列表改卡片样式")
  assert.equal(findIn(head, "focus-head-tags"), undefined, "no tag group shares the title row")
  assert.equal(findIn(head, "focus-state"), undefined, "no state chip sits in the head")
  const tags = findIn(row, "focus-head-tags")
  assert.ok(tags !== undefined, "the role and state chips sit in one tag group at the card foot")
  const chip = findIn(tags as FakeElement, "focus-state")
  assert.equal(chip?.textContent, "在跑")
  assert.equal(chip?.getAttribute("data-chip"), "busy", "the running chip keeps the busy tone")
  assert.equal(chip?.className, "focus-state is-running")
  assert.equal(chip?.tagName, "SPAN")
  assert.equal(chip?.tabIndex, 0, "the state chip joins the tab order")
  assert.equal(chip?.getAttribute("role"), "button", "the state chip is a button for clicking or tapping stats")
  assert.match(String(chip?.getAttribute("aria-label")), /查看实时数据/u)
  assert.equal(findIn(head, "focus-title")?.tabIndex, 0, "the title itself is keyboard focusable for its own tooltip")
  assert.equal(findIn(row, "focus-text")?.textContent, "把在跑分组画成大卡片")
  const band = findIn(row, "focus-band")
  assert.ok(band !== undefined, "the hairline band closes the card")
  const children = childElements(row)
  const tagsAt = children.indexOf(tags as FakeElement)
  const bandAt = children.indexOf(band)
  assert.ok(tagsAt >= 0 && bandAt > tagsAt, "the tag row sits before the band")
  const stamp = findIn(band, "focus-time")
  assert.match(String(stamp?.textContent), /\d{2}:\d{2}/u, "the band names when the focus last moved")
  assert.equal(stamp?.title, "", "the stamp carries no native title")
  const link = findIn(band, "focus-agent-link")
  assert.equal(link?.tagName, "A", "the chat entry is a real link")
  assert.equal(link?.getAttribute("href") ?? (link as unknown as { href?: string })?.href, "#/focus/foc-card/agent")
  assert.equal(link?.dataset.focusId, "foc-card")
  const open = findIn(band, "focus-detail-open")
  assert.equal(open?.tagName, "BUTTON")
  assert.equal(open?.textContent, "详情")
  assert.equal(open?.type, "button")
})

test("a role focus paints its role chip inline before the state chip and no-role cards draw none", async () => {
  await paint([focusItem({ id: "foc-role", roleId: "role-1", roleName: "MQTT 专家" })])
  const row = cardOf("focus-run")
  const head = findIn(row, "focus-head") as FakeElement
  assert.ok(head !== undefined)
  assert.equal(findIn(head, "focus-head-tags"), undefined, "the head carries no tags")
  const tags = findIn(row, "focus-head-tags")
  assert.ok(tags !== undefined, "the role and state chips share one inline tag group before the band")
  const children = childElements(row)
  const tagsAt = children.indexOf(tags as FakeElement)
  const bandAt = children.indexOf(findIn(row, "focus-band") as FakeElement)
  assert.ok(tagsAt >= 0 && bandAt > tagsAt, "the tag row sits before the band")
  const role = findIn(tags as FakeElement, "focus-role")
  assert.equal(role?.textContent, "MQTT 专家")
  assert.equal(role?.dataset.roleId, "role-1")
  assert.equal(role?.title, "", "the role chip carries no native title")
  assert.equal(findIn(tags as FakeElement, "focus-state")?.textContent, "在跑", "the state chip stays in the same row")
  await paint([focusItem({ id: "foc-plain" })])
  const plain = cardOf("focus-run")
  assert.equal(findIn(plain, "focus-role"), undefined, "a focus without a role draws no placeholder chip")
  assert.ok(findIn(plain, "focus-head-tags") !== undefined)
  assert.equal(findIn(findIn(plain, "focus-head") as FakeElement, "focus-head-tags"), undefined, "the plain card also keeps tags out of its head")
  await paint([focusItem({ id: "foc-fallback", roleId: "role-9", roleName: "   " })])
  assert.equal(findIn(cardOf("focus-run"), "focus-role")?.textContent, "role-9", "an empty role name falls back to the role id")
})

test("the ordinary open card carries the role and state chips in its tag row before the band", async () => {
  await paint([focusItem({ id: "foc-open-role", state: "open", title: "普通一条", text: "还没轮到的列表行", roleId: "role-2", roleName: "审查员" })])
  const row = cardOf("focus-list")
  assert.equal(row.dataset.card, "large", "open shares the large card shell")
  const role = findIn(row, "focus-role")
  assert.equal(role?.textContent, "审查员")
  const head = findIn(row, "focus-head") as FakeElement
  assert.ok(head !== undefined)
  assert.equal(findIn(head, "focus-head-tags"), undefined, "no tag group shares the title row")
  const tags = findIn(row, "focus-head-tags")
  assert.ok(tags !== undefined, "the role and state chips share the card's tag row")
  assert.equal(findIn(tags as FakeElement, "focus-state")?.textContent, "待做")
  const band = findIn(row, "focus-band")
  assert.ok(band !== undefined)
  const children = childElements(row)
  const tagsAt = children.indexOf(tags as FakeElement)
  const bandAt = children.indexOf(band)
  assert.ok(tagsAt >= 0 && bandAt > tagsAt, "the tag row sits before the band")
})

test("the review group paints the same card with the warn chip", async () => {
  await paint([focusItem({ id: "foc-review", state: "review", title: "核对卡片间距", text: "按 4px 网格逐项量" })])
  const row = cardOf("focus-review")
  assert.equal(row.dataset.card, "large")
  const chip = findIn(row, "focus-state")
  assert.equal(chip?.textContent, "待复核")
  assert.equal(chip?.getAttribute("data-chip"), "warn", "review keeps its warn tone")
  assert.equal(chip?.className, "focus-state")
})

test("every focus state paints the same large card instead of a bare row", async () => {
  const states = [
    ["open", "待做"],
    ["waiting", "等待中"],
    ["queued", "排队中"],
    ["doing", "在跑"],
    ["blocked", "等你处理"],
    ["review", "待复核"],
    ["done", "已完成"],
    ["dropped", "已放弃"],
    ["failed", "已失败"],
  ]
  await paint(states.map(([state]) => focusItem({ id: `foc-${state}`, state, title: `${state} 标题`, text: `${state} 正文`, unread: false })))
  await openDone()
  const cards = ["focus-list", "focus-wait", "focus-run", "focus-queued", "focus-review", "focus-done-list"].flatMap((id) => findAllIn(nodes(id), "focus-item"))
  for (const [state, label] of states) {
    const row = cards.find((entry) => entry.dataset.id === `foc-${state}`)
    assert.ok(row !== undefined, `${state} paints a card`)
    assert.equal(row.dataset.card, "large", `${state} uses the large card shell`)
    assert.equal(row.dataset.state, state)
    assert.ok(findIn(row, "focus-head") !== undefined, `${state} keeps the head`)
    assert.equal(findIn(row, "focus-title")?.textContent, `${state} 标题`, `${state} keeps the title`)
    assert.equal(findIn(row, "focus-state")?.textContent, label, `${state} labels its chip`)
    assert.ok(findIn(row, "focus-band") !== undefined, `${state} keeps the band`)
    assert.equal(findIn(row, "focus-agent-link")?.textContent, "对话", `${state} keeps the chat link`)
    assert.equal(findIn(row, "focus-detail-open")?.textContent, "详情", `${state} keeps the detail action`)
    assert.equal(findIn(row, "focus-body"), undefined, `${state} no longer paints the bare row body`)
    assert.equal(findIn(row, "focus-dot"), undefined, `${state} no longer paints the bare row dot`)
  }
})

test("a long focus keeps its whole summary for the browser and the sheet clamps it", async () => {
  await paint([focusItem({ id: "foc-long", text: LONG_TEXT })])
  const row = cardOf("focus-run")
  assert.equal(findIn(row, "focus-title")?.textContent, "focus 列表改卡片样式")
  const summary = findIn(row, "focus-text")
  assert.ok(summary !== undefined, "the card draws a summary")
  assert.equal(summary.tabIndex, 0, "the summary itself is keyboard focusable for its own tooltip")
  const body = String(summary.textContent)
  assert.equal(body.includes("我记得 focus 之前说要改成卡片的样式"), true, "the first sentence of the body reaches the card")
  assert.equal(body.includes("/root/code/ctrl/.previews/focus-cards-preview.html"), true, "a long path stays in the summary")
  assert.equal(body.includes("## 背景"), false, "markdown headings do not eat the three lines")
  assert.equal(body.includes("用户原话："), false, "a bare label line is not the summary")
  assert.equal(summary.title, "", "the clamped summary leaves the whole text to the merged tooltip")
  const title = ruleBody(sheet, '.focus-item[data-card="large"] .focus-title')
  assert.match(title, /font-size: var\(--text-body\)/)
  assert.match(title, /font-weight: var\(--weight-bold\)/)
  assert.match(title, /-webkit-line-clamp: 1/)
  assert.match(title, /line-height: 1.5/)
  assert.match(title, /overflow: hidden/)
  const text = ruleBody(sheet, '.focus-item[data-card="large"] .focus-text')
  assert.match(text, /font-size: var\(--text-micro\)/, "the summary steps down to the micro rung")
  assert.match(text, /-webkit-line-clamp: 2/, "the summary clamps to two lines")
  assert.match(text, /-webkit-box-orient: vertical/)
  assert.match(text, /display: -webkit-box/)
  assert.match(text, /overflow-wrap: anywhere/, "long paths wrap instead of pushing the card wide")
})

test("a focus with nothing to add draws no summary line", async () => {
  await paint([focusItem({ id: "foc-bare", title: "只有标题", text: "只有标题" })])
  const row = cardOf("focus-run")
  assert.equal(findIn(row, "focus-title")?.textContent, "只有标题")
  assert.equal(findIn(row, "focus-text"), undefined, "the repeated line is not drawn twice")
  assert.ok(findIn(row, "focus-band") !== undefined, "the band still closes the card")
})

test("a headless focus names itself from its first line and the delivery summary wins", async () => {
  await paint([
    focusItem({ id: "foc-line", title: undefined, text: "没有标题的这一条\n它的正文第一段" }),
    focusItem({ id: "foc-noticed", title: "带通知摘要", text: "正文第一段", noticeSummary: "交付完成：三处都改好了" }),
  ])
  const rows = findAllIn(nodes("focus-run"), "focus-item")
  const line = rows.find((row) => row.dataset.id === "foc-line")
  assert.ok(line !== undefined)
  assert.equal(findIn(line, "focus-title")?.textContent, "没有标题的这一条", "the first line becomes the heading")
  assert.equal(findIn(line, "focus-text")?.textContent, "它的正文第一段", "the body starts under the heading")
  const noticed = rows.find((row) => row.dataset.id === "foc-noticed")
  assert.ok(noticed !== undefined)
  assert.equal(findIn(noticed, "focus-text")?.textContent, "交付完成：三处都改好了", "the notice summary is the summary when there is one")
})

test("an orphan answered question paints the compact fallback row instead of a focus card", async () => {
  await paint([], [answeredQuestion("ask-1", "部署到哪台机器？", "staging-2")])
  const box = nodes("focus-answered")
  assert.equal(box.hidden, false, "an orphan answered question keeps its fallback entry")
  assert.equal(String(nodes("focus-answered-toggle").textContent), "未归属问句 1 条")
  const row = nodes("focus-answered-list").children[0] as FakeElement
  assert.equal(row.className, "focus-orphan-row", "the orphan row does not reuse the focus card shell")
  assert.equal(findIn(row, "focus-item"), undefined, "the orphan never looks like a focus row")
  assert.equal(findIn(row, "focus-state"), undefined, "the orphan carries no state chip")
  assert.equal(row.dataset.questionId, "ask-1")
  assert.equal(row.tabIndex, 0)
  assert.equal(findIn(row, "focus-orphan-question")?.textContent, "部署到哪台机器？")
  assert.equal(findIn(row, "focus-orphan-answer")?.textContent, "staging-2")
  const band = findIn(row, "focus-orphan-head")
  assert.ok(band !== undefined)
  assert.match(String(findIn(row, "focus-orphan-time")?.textContent), /\d{2}:\d{2}/u)
  assert.equal(findIn(row, "focus-agent-link"), undefined, "a closed question has no chat to open")
  assert.equal(findIn(row, "focus-orphan-open")?.textContent, "详情")
})

test("twenty orphan answered questions fold behind the toggle and unfold in one click", async () => {
  const answered = Array.from({ length: 20 }, (_, index) => answeredQuestion(`ask-${index}`, `问句 ${index}`, `回答 ${index}`))
  await paint([], answered)
  const box = nodes("focus-answered")
  const toggle = nodes("focus-answered-toggle")
  const list = nodes("focus-answered-list")
  assert.equal(box.hidden, false)
  assert.equal(toggle.textContent, "未归属问句 20 条")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(list.hidden, true, "the fallback starts folded")
  assert.equal(findAllIn(list, "focus-orphan-row").length, 20, "all twenty questions are in the fallback")
  assert.equal(findAllIn(list, "focus-item").length, 0, "none of them become focus rows")
  fire(toggle, "click")
  assert.equal(list.hidden, false, "one click unfolds twenty orphan rows")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
})

test("an answered question owned by a done focus stays on the card and hides the fallback", async () => {
  const question = {
    id: "ask-done",
    text: "要不要一起发版？",
    options: ["发", "不发"],
    focusId: "foc-done",
    askedAt: "2026-12-15T06:40:00.000Z",
    status: "answered",
    answer: "发",
    closedAt: "2026-12-15T06:48:10.078Z",
    closedReason: "answered",
  }
  const done = focusItem({ id: "foc-done", state: "done", unread: false, updatedAt: "2026-12-15T07:10:24.638Z", questions: [question] })
  await paint([done], [question])
  await openDone()
  assert.equal(nodes("focus-answered").hidden, true, "an owned answer never grows the orphan fallback")
  assert.equal(nodes("focus-answered-list").children.length, 0, "no separate answered group is painted")
  const rows = findAllIn(nodes("focus-done-list"), "focus-item")
  assert.equal(rows.length, 1)
  const card = rows[0] as FakeElement
  const block = findIn(card, "focus-card-answered")
  assert.ok(block !== undefined, "the done card carries its answered question")
  assert.equal(findIn(block, "focus-card-answered-label")?.textContent, "已回答")
  const answerRows = findAllIn(block, "focus-card-answered-row")
  assert.equal(answerRows.length, 1)
  assert.equal(findIn(answerRows[0] as FakeElement, "focus-card-answered-question")?.textContent, "要不要一起发版？")
  assert.equal(findIn(answerRows[0] as FakeElement, "focus-card-answered-answer")?.textContent, "发")
  const children = (card.children as FakeElement[]).filter(isElement)
  const blockAt = children.indexOf(block as FakeElement)
  const bandAt = children.indexOf(findIn(card, "focus-band") as FakeElement)
  assert.ok(blockAt >= 0 && bandAt > blockAt, "the answered block sits before the band")
})

test("an active focus card lists every answered question once, preferring item.questions", async () => {
  const item = focusItem({
    id: "foc-active",
    state: "doing",
    questions: [
      { id: "ask-1", text: "部署到哪台机器？", options: [], focusId: "foc-active", askedAt: "2026-12-15T06:40:00.000Z", status: "answered", answer: "staging-2", closedAt: "2026-12-15T06:48:00.000Z", closedReason: "answered" },
      { id: "ask-2", text: "要通知谁？", options: [], focusId: "foc-active", askedAt: "2026-12-15T06:41:00.000Z", status: "answered", answer: "通知值班", closedAt: "2026-12-15T06:49:00.000Z", closedReason: "answered" },
      { id: "ask-withdrawn", text: "撤回的问题", options: [], focusId: "foc-active", askedAt: "2026-12-15T06:42:00.000Z", status: "withdrawn", answer: "", closedAt: "2026-12-15T06:50:00.000Z", closedReason: "withdrawn" },
    ],
    blockedBy: [
      { kind: "user", id: "ask-1", met: true, question: { text: "旧问句", options: [], askedAt: "2026-12-15T06:40:00.000Z", status: "answered", answer: "旧回答" } },
      { kind: "user", id: "ask-3", met: true, question: { text: "只在 ref 里的回答", options: [], askedAt: "2026-12-15T06:43:00.000Z", status: "answered", answer: "ref 答案" } },
    ],
  })
  await paint([item])
  const card = cardOf("focus-run")
  const block = findIn(card, "focus-card-answered")
  assert.ok(block !== undefined, "an active card also carries its answered block")
  const rows = findAllIn(block, "focus-card-answered-row")
  assert.deepEqual(rows.map((row) => row.dataset.questionId), ["ask-1", "ask-2", "ask-3"], "all answered questions show, deduped and without withdrawn")
  assert.equal(findIn(rows[0] as FakeElement, "focus-card-answered-question")?.textContent, "部署到哪台机器？", "item.questions wins over the older ref text")
  assert.equal(findIn(rows[0] as FakeElement, "focus-card-answered-answer")?.textContent, "staging-2", "item.questions wins over the older ref answer")
  assert.equal(findIn(rows[2] as FakeElement, "focus-card-answered-answer")?.textContent, "ref 答案")
  assert.equal(findIn(card, "focus-orphan-row"), undefined, "the card does not become an orphan row")
})

test("an answered block folds by default and toggles the full question and answer on click", async () => {
  const question = "自动验收已连续失败 2 次，需要你确认下一步：验收未通过五项全绿命令超时，请告诉我先修哪一项再继续推进"
  const answer = "继续推进，不要停在 blocked。\n1. 先看清失败用例\n2. 再逐项重跑，直到五项全绿再合并上线。"
  const answered = { id: "ask-fold", text: question, answer, options: [], askedAt: "2026-12-15T06:40:00.000Z", status: "answered", closedAt: "2026-12-15T06:48:00.000Z", closedReason: "answered", focusId: "foc-fold" }
  await paint([focusItem({ id: "foc-fold", state: "doing", questions: [answered] })])
  const row = findAllIn(findIn(cardOf("focus-run"), "focus-card-answered") as FakeElement, "focus-card-answered-row")[0]
  assert.ok(row !== undefined)
  const toggle = findIn(row, "focus-card-answered-toggle")
  assert.ok(toggle !== undefined, "the summary row is a real button")
  assert.equal(toggle.tagName, "BUTTON")
  assert.equal(toggle.type, "button")
  assert.equal(toggle.getAttribute("aria-expanded"), "false", "the block starts folded")
  assert.equal(findIn(row, "focus-card-answered-label")?.textContent, "已回答")
  assert.equal(findIn(row, "focus-card-answered-question")?.textContent, question)
  assert.equal(findIn(row, "focus-card-answered-question")?.title, "", "the question carries no native title")
  assert.equal(findIn(row, "focus-card-answered-chev")?.getAttribute("aria-hidden"), "true")
  const detail = findIn(row, "focus-card-answered-detail")
  assert.ok(detail !== undefined)
  assert.equal(detail.hidden, true, "full detail starts hidden")
  assert.equal(findIn(detail, "focus-card-answered-full")?.textContent, question, "the full question is never lost")
  assert.equal(findIn(detail, "focus-card-answered-answer")?.textContent, answer, "the full answer is never lost")
  let stopped = 0
  fire(toggle, "click", { stopPropagation: () => (stopped += 1) })
  assert.equal(stopped, 1, "the toggle stops the card click from opening detail")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(detail.hidden, false, "one click expands the full question and answer")
  fire(toggle, "click", { stopPropagation: () => (stopped += 1) })
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(detail.hidden, true, "a second click folds it again")
})

test("the answered detail animates open and close, reverses mid-flight, and cuts under reduced motion", async () => {
  const answered = { id: "ask-motion", text: "展开过渡问句", answer: "回答过渡内容", options: [], askedAt: "2026-12-15T06:40:00.000Z", status: "answered", closedAt: "2026-12-15T06:48:00.000Z", closedReason: "answered", focusId: "foc-motion" }
  await paint([focusItem({ id: "foc-motion", state: "doing", questions: [answered] })])
  const row = findAllIn(findIn(cardOf("focus-run"), "focus-card-answered") as FakeElement, "focus-card-answered-row")[0] as FakeElement
  const toggle = findIn(row, "focus-card-answered-toggle") as FakeElement
  const detail = findIn(row, "focus-card-answered-detail") as FakeElement
  const clip = findIn(detail, "focus-card-answered-detail-clip")
  assert.ok(clip !== undefined, "the height track wraps one clipping layer")
  const inner = findIn(clip, "focus-card-answered-detail-inner")
  assert.ok(inner !== undefined, "the padded inner layer sits inside the clip")
  assert.equal(detail.className, "focus-card-answered-detail")
  assert.equal(detail.hidden, true)
  const scope = globalThis as unknown as { getComputedStyle: unknown; matchMedia: (query: string) => { matches: boolean } }
  const originalStyle = scope.getComputedStyle
  const motion = scope.matchMedia("(prefers-reduced-motion: reduce)")
  scope.getComputedStyle = (node: { className?: string }) => ({
    transitionDuration: node === detail ? "0.12s" : "0s",
    getPropertyValue: (property: string) => (property === "transition-duration" && node === detail ? "0.12s" : ""),
  })
  motion.matches = false
  resetTimers()
  try {
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(toggle.getAttribute("aria-expanded"), "true")
    assert.equal(detail.hidden, false)
    assert.equal(detail.className.includes("is-open"), true)
    assert.equal(detail.inert, false)
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(toggle.getAttribute("aria-expanded"), "false")
    assert.equal(detail.className, "focus-card-answered-detail")
    assert.equal(detail.hidden, false, "the detail stays painted while its close transition runs")
    assert.equal(detail.inert, true)
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(detail.className.includes("is-open"), true, "a mid-flight click reverses the close")
    assert.equal(detail.hidden, false)
    tick(320)
    assert.equal(detail.hidden, false, "an interrupted close is cancelled once reopened")
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(detail.hidden, false)
    fire(detail, "transitionend", { target: detail, propertyName: "opacity" })
    assert.equal(detail.hidden, true, "transitionend settles the close without waiting for the fallback")
    fire(toggle, "click", { stopPropagation: () => undefined })
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(detail.hidden, false)
    tick(260)
    assert.equal(detail.hidden, true, "the fallback timer settles the close when no transitionend arrives")
    motion.matches = true
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(detail.hidden, false)
    assert.equal(detail.className.includes("is-open"), true)
    fire(toggle, "click", { stopPropagation: () => undefined })
    assert.equal(detail.hidden, true, "reduced motion closes in the same task")
  } finally {
    motion.matches = false
    scope.getComputedStyle = originalStyle
    resetTimers()
  }
})

test("the answered detail fold, opacity, and chevron transitions use the motion tokens", () => {
  const detail = ruleBody(sheet, ".focus-card-answered-detail")
  assert.match(detail, /grid-template-rows: 0fr/)
  assert.match(detail, /opacity: 0/)
  assert.match(detail, /transition: opacity var\(--motion-fast\) var\(--ease-out\)/)
  assert.equal(detail.includes("grid-template-rows var"), false, "the fold never animates its grid rows")
  const open = ruleBody(sheet, ".focus-card-answered-detail.is-open")
  assert.match(open, /grid-template-rows: 1fr/)
  assert.match(open, /opacity: 1/)
  assert.match(open, /transition: opacity var\(--motion-base\) var\(--ease-out\)/)
  assert.equal(open.includes("grid-template-rows var"), false, "opening never animates its grid rows")
  assert.match(ruleBody(sheet, ".focus-card-answered-detail[hidden]"), /display: none/)
  const clip = ruleBody(sheet, ".focus-card-answered-detail-clip")
  assert.match(clip, /overflow: hidden/)
  assert.match(clip, /min-height: 0/)
  const inner = ruleBody(sheet, ".focus-card-answered-detail-inner")
  assert.match(inner, /padding: var\(--space-2\) 0 var\(--space-1\) var\(--space-3\)/)
  assert.match(inner, /opacity: 0/)
  assert.equal(inner.includes("filter"), false, "the inner layer fades without a blur filter")
  assert.match(inner, /transform: translateY\(-4px\)/)
  assert.match(inner, /transition: opacity var\(--motion-fast\) var\(--ease-out\), transform var\(--motion-fast\) var\(--ease-out\)/)
  const innerOpen = ruleBody(sheet, ".focus-card-answered-detail.is-open .focus-card-answered-detail-inner")
  assert.match(innerOpen, /opacity: 1/)
  assert.equal(innerOpen.includes("filter"), false, "the open inner layer carries no blur filter")
  assert.match(innerOpen, /transform: none/)
  assert.match(innerOpen, /transition: opacity var\(--motion-base\) var\(--ease-out\), transform var\(--motion-base\) var\(--ease-out\)/)
  const chevron = ruleBody(sheet, ".focus-card-answered-chev")
  assert.match(chevron, /transition: transform var\(--motion-fast\) var\(--ease-out\), color var\(--motion-fast\) var\(--ease-out\)/)
  const chevronOpen = ruleBody(sheet, '.focus-card-answered-toggle[aria-expanded="true"] .focus-card-answered-chev')
  assert.match(chevronOpen, /transform: rotate\(180deg\)/)
  assert.match(chevronOpen, /color: var\(--fg\)/)
  assert.match(chevronOpen, /transition-duration: var\(--motion-base\)/)
  assert.match(sheet, /\.focus-item\[data-card="large"\] \*,[\s\S]*?transition: none !important/)
})

test("answered rows use quiet color emphasis instead of a hover highlight", () => {
  const toggle = ruleBody(sheet, ".focus-card-answered-toggle")
  assert.match(toggle, /background: transparent/, "the answered row itself stays unfilled")
  assert.doesNotMatch(toggle, /transition:[^;]*background/, "the answered row never animates a hover background")
  assert.match(sheet, /\.focus-card-answered-toggle:hover \.focus-card-answered-label \{\s*color: var\(--fg-muted\);\s*\}/)
  assert.match(sheet, /\.focus-card-answered-toggle:hover \.focus-card-answered-question,\s*\.focus-card-answered-toggle:hover \.focus-card-answered-chev \{\s*color: var\(--fg\);\s*\}/)
  assert.doesNotMatch(sheet, /\.focus-card-answered-toggle:hover\s*\{[^}]*background/u, "hover paints no row highlight")
  assert.doesNotMatch(sheet, /\.focus-card-answered-toggle:hover[^}]*box-shadow/u, "hover never casts a shadow")
  assert.doesNotMatch(sheet, /\.focus-card-answered-toggle:hover[^}]*transform/u, "hover never shifts the row")
  const focus = ruleBody(sheet, ".focus-card-answered-toggle:focus-visible")
  assert.match(focus, /outline: 2px solid var\(--accent\)/)
  assert.match(focus, /outline-offset: 2px/)
  assert.match(sheet, /\.focus-card-answered-toggle:focus-visible \.focus-card-answered-question,\s*\.focus-card-answered-toggle:focus-visible \.focus-card-answered-chev,\s*\.focus-card-answered-toggle:active \.focus-card-answered-question,\s*\.focus-card-answered-toggle:active \.focus-card-answered-chev \{\s*color: var\(--fg\);\s*\}/)
  assert.match(ruleBody(sheet, ".focus-card-answered-label"), /transition: color var\(--motion-fast\) var\(--ease-out\)/)
  assert.match(ruleBody(sheet, ".focus-card-answered-question"), /transition: color var\(--motion-fast\) var\(--ease-out\)/)
  assert.doesNotMatch(sheet, /gradient\s*\(/u)
})

test("an expanded answered row stays open across a poll repaint", async () => {
  const answered = { id: "ask-stay", text: "要不要继续？", answer: "继续", options: [], askedAt: "2026-12-15T06:40:00.000Z", status: "answered", closedAt: "2026-12-15T06:48:00.000Z", closedReason: "answered", focusId: "foc-stay" }
  const item = focusItem({ id: "foc-stay", state: "doing", questions: [answered] })
  await paint([item])
  const first = findIn(cardOf("focus-run"), "focus-card-answered-toggle") as FakeElement
  fire(first, "click", { stopPropagation: () => undefined })
  assert.equal(first.getAttribute("aria-expanded"), "true")
  await paint([item])
  const again = findIn(cardOf("focus-run"), "focus-card-answered-toggle") as FakeElement
  assert.equal(again.getAttribute("aria-expanded"), "true", "manual expansion survives the next panel paint")
  assert.equal(findIn(cardOf("focus-run"), "focus-card-answered-detail")?.hidden, false)
  fire(again, "click", { stopPropagation: () => undefined })
  assert.equal(again.getAttribute("aria-expanded"), "false", "and can still fold back")
})

test("the orphan fallback is the last block after the done list", () => {
  const at = (needle: string): number => {
    const index = html.indexOf(needle)
    assert.ok(index >= 0, `index.html lost ${needle}`)
    return index
  }
  assert.ok(at('id="focus-done-list"') < at('id="focus-answered"'), "the orphan fallback sits after the done list")
  assert.match(html, /id="focus-answered"[^>]*aria-label="未归属问句"/u)
  assert.match(html, /id="focus-answered-toggle"[^>]*>未归属问句 0 条</u)
})

test("the whole card and its 详情 entry both open the focus detail", async () => {
  await paint([focusItem()])
  const row = cardOf("focus-run")
  const open = findIn(row, "focus-detail-open")
  assert.ok(open !== undefined)
  fire(nodes("focus-run"), "click", { target: open })
  await settle()
  assert.equal(nodes("focus-detail").hidden, false, "the 详情 entry opens the focus detail")
  assert.equal(nodes("focus-panel").hidden, true, "the list leaves the flow while the detail is up")
  assert.equal(String(nodes("focus-detail-badge").textContent), "在跑")
})

test("the card's chat link takes the click before the card opens the detail", async () => {
  await paint([focusItem()])
  const link = findIn(cardOf("focus-run"), "focus-agent-link")
  assert.ok(link !== undefined)
  let prevented = 0
  let stopped = 0
  for (const handler of documentHandlersOf("click")) {
    handler({ target: link, button: 0, preventDefault: () => (prevented += 1), stopPropagation: () => (stopped += 1) })
  }
  await settle()
  assert.equal(prevented, 1, "the link handler takes the click instead of navigating")
  assert.equal(stopped, 1, "the card's own detail handler never sees this click")
  assert.equal(nodes("focus-agent").hidden, false, "the chat link opens the agent conversation")
  assert.equal(nodes("focus-detail").hidden, true, "the detail is not stacked underneath")
})

test("the card footer keeps its height stable across stage name lengths", () => {
  const band = ruleBody(sheet, ".focus-band")
  assert.match(band, /flex-wrap: nowrap/, "a long stage name never wraps the footer actions")
  assert.match(ruleBody(sheet, ".focus-actions"), /flex: 0 0 auto/, "the action group keeps its width")
  assert.match(ruleBody(sheet, ".focus-actions"), /flex-wrap: nowrap/, "the action buttons stay on one line")
  assert.match(ruleBody(sheet, ".focus-time"), /flex: 0 0 auto/, "the timestamp never collapses")
  const summary = ruleBody(sheet, ".focus-stage-summary")
  assert.match(summary, /flex: 0 1 auto/, "the stage summary absorbs the leftover width")
  assert.match(summary, /min-width: 0/)
  const stageName = ruleBody(sheet, ".focus-stage-name")
  assert.match(stageName, /min-width: 0/, "the stage name can shrink inside the band")
  assert.match(stageName, /overflow: hidden/)
  assert.match(stageName, /white-space: nowrap/)
  assert.match(stageName, /text-overflow: ellipsis/, "an overlong stage name is ellipsized, not wrapped")
  assert.match(ruleBody(sheet, ".focus-stage-pct"), /flex: 0 0 auto/, "the percent never shrinks")
  assert.match(
    sheet,
    /@media \(max-width: 900px\) \{\s*\.focus-detail-open,[\s\S]*?\.focus-item:not\(\.notice-card\) \.focus-band \{\s*align-items: center;\s*gap: 0 var\(--space-2\);\s*min-height: 28px;\s*\}/u,
    "phone cards keep their meta line and actions on one compact row",
  )
  assert.match(
    ruleBody(sheet, '.focus-item[data-card="large"]'),
    /padding: var\(--space-4\)/u,
    "the card keeps the same 16px inset on every side on phones",
  )
  assert.doesNotMatch(sheet, /\.focus-band[^{]*\{[^}]*grid-row:\s*2/u, "phone actions never drop onto a second footer row")
  assert.doesNotMatch(sheet, /\.focus-band[^{]*\{[^}]*grid-column:\s*1 \/ -1/u, "phone actions never span a separate row")
  assert.match(
    sheet,
    /\.focus-item:not\(\.notice-card\) \.focus-band > \.focus-actions \{\s*margin-left: auto;/u,
    "phone actions sit at the end of the meta row",
  )
  assert.doesNotMatch(
    sheet,
    /\.focus-item\[data-card="large"\]:last-child \{\s*padding-bottom:/u,
    "the phone card no longer trims its bottom padding on the last child",
  )
  assert.match(
    sheet,
    /\.focus-detail-open,\s*\.focus-unread-ack,\s*\.focus-unread-jump \{\s*display: inline-flex;\s*align-items: center;\s*justify-content: center;\s*min-width: 44px;\s*min-height: 44px;\s*margin-top: -8px;\s*margin-bottom: -8px;/u,
    "phone text actions keep a 44px tap target without growing the meta row",
  )
  assert.match(
    sheet,
    /\.focus-item\[data-card="large"\] \.focus-actions \.focus-agent-link \{\s*min-width: 44px;\s*min-height: 44px;\s*margin-top: -8px;\s*margin-bottom: -8px;/u,
    "the phone chat link keeps a 44px touch target without growing the meta row",
  )
})

test("the card geometry follows the worker card language", () => {
  const card = ruleBody(sheet, '.focus-item[data-card="large"]')
  assert.match(card, /padding: var\(--space-4\)/, "the card spends a balanced 16px inset")
  assert.match(card, /gap: var\(--space-2\)/, "card blocks keep an 8px rhythm")
  assert.match(
    sheet,
    /@media \(max-width: 900px\) \{[\s\S]*?\.focus-workers-strip \{\s*position: relative;\s*height: 28px;\s*min-height: 28px;\s*\}[\s\S]*?\.focus-workers-strip::after \{\s*content: "";\s*position: absolute;\s*inset: -8px 0;\s*\}/u,
    "the phone worker strip keeps a 44px touch target around its 28px rail",
  )
  assert.match(card, /border: 0/, "the card shell drops the border and relies on its fill")
  assert.doesNotMatch(card, /border:\s*1px/, "no hairline outlines the card")
  assert.match(card, /border-radius: var\(--radius-lg\)/)
  assert.match(card, /background: var\(--card-bg\)/, "the card face carries the card fill token")
  assert.match(card, /transition: background var\(--motion-fast\) var\(--ease-out\)/)
  assert.doesNotMatch(card, /transition:[^;]*(?:transform|box-shadow)/, "the card hover never lifts or casts a shadow")
  assert.match(sheet, /@media \(hover: hover\)[\s\S]*?\.focus-item\[data-card="large"\]:hover[\s\S]*?background: var\(--card-bg-hover\)/)
  assert.doesNotMatch(sheet, /\.focus-item\[data-card="large"\]:hover\s*\{[^}]*transform/)
  assert.doesNotMatch(sheet, /\.focus-item\[data-card="large"\]:hover\s*\{[^}]*box-shadow/)
  assert.match(ruleBody(sheet, '.focus-head'), /grid-template-columns: minmax\(0, 1fr\) auto/)
  assert.match(ruleBody(sheet, '.focus-head'), /gap: var\(--space-3\)/)
  assert.match(
    ruleBody(sheet, '.focus-item[data-card="large"]:not(.notice-card) .focus-head'),
    /grid-template-columns: minmax\(0, 1fr\)/,
    "the large card gives the title its own head row",
  )
  const headTags = ruleBody(sheet, '.focus-item[data-card="large"] .focus-head-tags')
  assert.match(headTags, /display: flex/)
  assert.match(headTags, /flex-wrap: wrap/, "the foot tags wrap instead of cramping the card")
  const band = ruleBody(sheet, ".focus-band")
  assert.match(band, /border-top: 0/)
  assert.match(band, /padding-top: 0/)
  assert.match(band, /min-height: 24px/)
  assert.match(band, /font-family: var\(--font-mono\)/)
  assert.match(ruleBody(sheet, ".focus-wait,\n.focus-run,\n.focus-review,\n.focus-unread,\n.focus-answered-list,\n.focus-list"), /gap: var\(--space-3\)/, "cards sit 12px apart")
  assert.match(ruleBody(sheet, ".focus-card-answered"), /display: grid/)
  assert.match(ruleBody(sheet, ".focus-card-answered"), /border-top: 1px solid var\(--line\)/)
  assert.match(ruleBody(sheet, ".focus-orphan-row"), /border-radius: var\(--radius-sm\)/)
  assert.match(ruleBody(sheet, ".focus-orphan-row"), /padding: var\(--space-2\) var\(--space-3\)/)
  assert.match(ruleBody(sheet, '.focus-item[data-card="large"].is-chain-child'), /margin-left: var\(--space-4\)/, "a child card is indented, not boxed in a box")
  const chip = ruleBody(sheet, '.focus-item[data-card="large"] .focus-state')
  assert.match(chip, /height: 24px/)
  assert.match(chip, /padding: 0 var\(--space-2\)/)
  assert.match(chip, /border: 1px solid var\(--line\)/)
  assert.match(chip, /border-radius: var\(--radius-lg\)/)
  assert.match(chip, /font-size: var\(--text-micro\)/)
  assert.match(chip, /transition: opacity var\(--motion-fast\) var\(--ease-out\), transform var\(--motion-fast\) var\(--ease-out\)/, "the state chip owns its fade motion")
  const chipGone = ruleBody(sheet, '.focus-item[data-card="large"] .focus-state.is-gone')
  assert.match(chipGone, /opacity: 0/)
  assert.match(chipGone, /transform: scale\(0\.6\)/)
  assert.match(ruleBody(sheet, '.focus-item[data-card="large"] .focus-state.is-running'), /color: var\(--accent\)/)
  assert.match(ruleBody(sheet, '.focus-item[data-card="large"] .focus-state[data-chip="warn"]::before'), /background: var\(--warn\)/)
  assert.match(ruleBody(sheet, '.focus-item[data-card="large"] .focus-state[data-chip="ok"]::before'), /background: var\(--ok\)/)
  assert.doesNotMatch(sheet, /\.focus-unread-flag\b/u, "the separate unread flag rule is gone")
  assert.match(ruleBody(sheet, ".focus-stage-seg"), /height: 24px/)
  assert.match(ruleBody(sheet, ".focus-seg-track"), /height: 4px/)
  assert.match(ruleBody(sheet, ".focus-seg-track"), /background: var\(--line-strong\)/, "the pending track stays visible on the card fill")
  assert.match(ruleBody(sheet, ".focus-seg-fill"), /background: var\(--accent\)/, "the done and current fill keeps the accent")
  assert.match(ruleBody(sheet, ".focus-seg-fill"), /transform: scaleX\(0\)/)
  assert.match(sheet, /\.focus-stage-seg\.is-done \.focus-seg-fill,\s*\.focus-stage-seg\.is-now \.focus-seg-fill \{\s*transform: scaleX\(1\);\s*\}/)
  assert.doesNotMatch(sheet, /gradient\s*\(/u, "the focus card uses solid fills, never a gradient")
  assert.match(sheet, /background: color-mix\(in srgb, var\(--on-accent\) 55%, transparent\)/)
  assert.match(ruleBody(sheet, ".focus-seg-tip"), /background: var\(--fg\)/)
  assert.match(ruleBody(sheet, ".focus-seg-tip"), /color: var\(--surface\)/)
  assert.match(sheet, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(ruleBody(sheet, ".focus-workers-panel"), /grid-template-rows: 0fr/)
  assert.match(ruleBody(sheet, ".focus-workers-panel"), /transition: opacity var\(--motion-base\) var\(--ease-out\), transform var\(--motion-base\) var\(--ease-out\)/)
  assert.match(sheet, /\.focus-workers\[data-open="1"\] \.focus-workers-panel[\s\S]*?grid-template-rows: 1fr/)
  assert.match(ruleBody(sheet, ".focus-workers-strip"), /height: 32px/)
  assert.match(ruleBody(sheet, ".focus-worker-row"), /min-height: 32px/)
})

test("every focus card list shares the 12px track and headers clear their cards", () => {
  assert.match(ruleBody(sheet, ".focus-wait,\n.focus-run,\n.focus-review,\n.focus-unread,\n.focus-answered-list,\n.focus-list"), /gap: var\(--space-3\)/, "all card tracks use the 12px gap")
  assert.match(ruleBody(sheet, ".focus-queued"), /gap: var\(--space-3\)/, "the queued track uses the same 12px gap")
  assert.match(ruleBody(sheet, ".focus-done-list"), /gap: var\(--space-3\)/, "the done track uses the same 12px gap")
  assert.match(ruleBody(sheet, ".focus-review"), /gap: var\(--space-3\)/, "the later review rule does not collapse the track")
  assert.match(sheet, /(?:^|\n)\.focus-list \{[^}]*margin-top: var\(--space-3\)/u, "the headless open list clears the group above")
  const heads = "#focus-panel > .focus-wait-head,\n#focus-panel > .focus-run-head,\n#focus-panel > .focus-queued-head,\n#focus-panel > .focus-review-head,\n#focus-panel > .focus-unread-head,\n#focus-panel > .focus-done-head"
  assert.match(ruleBody(sheet, heads), /margin: var\(--space-3\) 0 var\(--space-2\)/, "group headings keep 12px above and 8px below")
})

test("the card fill tokens live in :root and step off the page ground", () => {
  const light = /(?:^|\n):root \{([\s\S]*?)\n\}/u.exec(styles)?.[1] ?? ""
  const token = (block: string, name: string): string => new RegExp(`${name}:\\s*([^;]+);`, "u").exec(block)?.[1] ?? ""
  const lightCard = token(light, "--card-bg")
  const lightHover = token(light, "--card-bg-hover")
  assert.ok(lightCard !== "", "the light root declares the card fill")
  assert.ok(lightHover !== "", "the light root declares the hover fill")
  assert.notEqual(lightCard, token(light, "--bg"), "the card does not repaint the desktop page ground")
  assert.notEqual(lightCard, token(light, "--surface-soft"), "the card also steps off the phone page ground")
  assert.notEqual(lightHover, lightCard, "hover deepens the card fill")
  const darkBlocks = [...styles.matchAll(/:root(?:\[data-theme="dark"\]|:not\(\[data-theme="light"\]\))\s*\{([^}]*)\}/gu)].map((match) => match[1] ?? "")
  assert.equal(darkBlocks.length, 2, "both dark token blocks are present")
  for (const block of darkBlocks) {
    const darkCard = token(block, "--card-bg")
    assert.ok(darkCard !== "", "the dark root declares the card fill")
    assert.notEqual(darkCard, token(block, "--surface-soft"), "the dark card steps off the phone page ground")
    assert.notEqual(token(block, "--card-bg-hover"), darkCard, "hover deepens the dark card fill")
  }
  assert.equal((palettes.match(/--card-bg:/gu) ?? []).length, 9, "every palette token block names the card fill")
  assert.equal((palettes.match(/--card-bg-hover:/gu) ?? []).length, 9, "every palette token block names the hover fill")
})

test("the card footer names the stage percent, rolls changes and keeps actions in one group", async () => {
  await paint([focusItem({ id: "foc-roll", state: "review", stages: ["规划", "实现", "验收", "收尾"], stageCurrent: "实现" })])
  const first = cardOf("focus-review")
  assert.equal(findIn(first, "focus-stage-name")?.textContent, "实现")
  assert.equal(findAllIn(first, "focus-percent-ghost").length, 0)
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) {
      return reply({
        items: [focusItem({ id: "foc-roll", state: "doing", stages: ["规划", "实现", "验收", "收尾"], stageCurrent: "验收" })],
        unreadCount: 0,
      })
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const row = cardOf("focus-run")
  assert.equal(row.dataset.roll, "1", "a state change rolls the card pieces in")
  assert.equal(row.dataset.percent, "50%")
  assert.equal(findIn(row, "focus-stage-name")?.textContent, "验收")
  const wrap = findIn(row, "focus-percent")
  assert.ok(wrap !== undefined)
  assert.equal(wrap.className, "focus-percent is-roll")
  assert.equal(findIn(wrap, "focus-percent-value")?.textContent, "50%")
  assert.equal(findIn(wrap, "focus-percent-ghost")?.textContent, "25%")
  const acts = findIn(row, "focus-actions")
  assert.ok(acts !== undefined)
  assert.equal(findIn(acts, "focus-agent-link")?.textContent, "对话")
  assert.equal(findIn(acts, "focus-detail-open")?.textContent, "详情")
})

test("a live state roll clears after animation and never sticks on the next refresh", async () => {
  const item = (state: string) => focusItem({ id: "foc-roll-clear", state, stages: ["规划", "实现", "验证"], stageCurrent: "实现" })
  await paint([item("review")])
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item("doing")], unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const row = cardOf("focus-run")
  assert.equal(row.dataset.roll, "1")
  const stage = findIn(row, "focus-stage")
  assert.ok(stage !== undefined)
  for (const handler of documentHandlersOf("animationend")) handler({ animationName: "focus-roll", target: stage })
  assert.equal(row.dataset.roll, undefined, "animationend clears the one-shot roll flag")
  row.dataset.roll = "1"
  const segs = findAllIn(row, "focus-stage-seg")
  fire(segs[1] as FakeElement, "click")
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [item("doing")], unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const again = cardOf("focus-run")
  assert.equal(again, row, "the settled card keeps its node")
  assert.equal(again.dataset.roll, undefined, "a later refresh clears any stale roll flag")
  assert.equal(segs[1]?.classList.contains("is-tip"), true, "clearing the stale flag keeps the open tooltip")
})

test("list card stage style keeps tooltips unclipped and roll fill from sticking", () => {
  const stage = ruleBody(sheet, '.focus-item[data-card="large"] .focus-stage')
  assert.match(stage, /overflow:\s*visible/, "list card stage never clips its floating tooltip")
  const roll = /\.focus-item\[data-card="large"\]\[data-roll="1"\] \.focus-stage,[\s\S]*?\{([^}]*)\}/u.exec(sheet)
  assert.ok(roll !== null, "the card roll rule exists")
  assert.match(String(roll[1]), /animation: focus-roll var\(--motion-slow\) var\(--ease-out\) backwards;/)
})

test("a live card whose stages arrive on a later refresh fills them in place", async () => {
  await paint([focusItem({ id: "foc-late-stage", state: "doing" })])
  const row = cardOf("focus-run")
  assert.equal(findAllIn(row, "focus-stage-seg").length, 0)
  assert.equal(findIn(row, "focus-stage-name"), undefined)
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) {
      return reply({ items: [focusItem({ id: "foc-late-stage", state: "doing", stages: ["调研", "实现", "验收"], stageCurrent: "实现" })], unreadCount: 0 })
    }
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const again = cardOf("focus-run")
  assert.equal(again, row, "the late stage data updates the existing card node")
  const segs = findAllIn(again, "focus-stage-seg")
  assert.deepEqual(segs.map((seg) => seg.dataset.stage), ["调研", "实现", "验收"])
  assert.equal(findIn(again, "focus-stage-name")?.textContent, "实现")
  assert.equal(findIn(again, "focus-percent-value")?.textContent, "33%")
  fire(segs[1] as FakeElement, "click")
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  assert.equal(segs[1]?.querySelector(".focus-seg-tip")?.textContent, "实现 · 进行中")
})

test("a refresh with unchanged data keeps the exact card DOM, sweep node and open tooltip", async () => {
  const items = [focusItem({ id: "foc-keep", state: "doing", stages: ["规划", "实现", "验证"], stageCurrent: "实现" })]
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const row = cardOf("focus-run")
  const sweep = findIn(row, "focus-seg-sweep")
  const seg = findIn(row, "focus-stage-seg") as FakeElement
  assert.ok(seg !== undefined && sweep !== undefined)
  fire(seg, "click")
  assert.equal(seg.classList.contains("is-tip"), true, "the tapped stage keeps its tooltip")
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const again = cardOf("focus-run")
  assert.equal(again, row, "the unchanged card node is reused, not rebuilt")
  assert.equal(findIn(again, "focus-seg-sweep"), sweep, "the sweep animation keeps its running element")
  assert.equal(seg.classList.contains("is-tip"), true, "a poll refresh does not drop the tooltip")
})

test("a finished card keeps its filled stage strip and tooltip across refreshes without a percent", async () => {
  const done = focusItem({ id: "foc-done-keep", state: "done", unread: true, noticeSeq: 7, stages: ["规划", "实现", "验收"], stageCurrent: "实现" })
  await paint([done])
  const row = cardOf("focus-unread")
  const segs = findAllIn(row, "focus-stage-seg")
  assert.equal(segs.length, 3)
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "done", "done"])
  assert.equal(findIn(segs[2] as FakeElement, "focus-seg-tip")?.textContent, "验收 · 已完成")
  const band = findIn(row, "focus-band") as FakeElement
  assert.equal(findIn(band, "focus-stage-name")?.textContent, "验收")
  assert.equal(findIn(band, "focus-stage-name")?.title, "", "the stage name carries no native title")
  assert.equal(findIn(band, "focus-stage-pct"), undefined)
  assert.equal(String(row.textContent).includes("100%"), false)
  fire(segs[1] as FakeElement, "click")
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [done], unreadCount: 1 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const again = cardOf("focus-unread")
  assert.equal(again, row, "the unchanged finished card node is reused")
  assert.equal(findIn(again, "focus-stage-seg"), segs[0], "the finished stage strip keeps its node")
  assert.equal(segs[1]?.classList.contains("is-tip"), true, "a poll refresh keeps the finished tooltip")
})

test("a list repaint with changed stage data closes the open tooltip", async () => {
  const items = [focusItem({ id: "foc-repaint", state: "doing", stages: ["规划", "实现", "验证"], stageCurrent: "实现" })]
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const row = cardOf("focus-run")
  const segs = findAllIn(row, "focus-stage-seg") as FakeElement[]
  fire(segs[1] as FakeElement, "click")
  assert.equal(segs[1]?.classList.contains("is-tip"), true)
  const changed = [focusItem({ id: "foc-repaint", state: "doing", stages: ["规划", "实现", "验证"], stageCurrent: "验证" })]
  resetRequests()
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: changed, unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const again = cardOf("focus-run")
  assert.equal(segs[1]?.classList.contains("is-tip"), false, "a real list repaint closes the previous tooltip")
  assert.equal(findAllIn(again, "focus-stage-seg").some((seg) => seg.classList.contains("is-tip")), false, "the repainted card starts closed")
})

test("active cards count only finished stages while terminal cards keep 100 percent state", async () => {
  await paint([
    focusItem({ id: "foc-pct-one", state: "doing", stages: ["调研"], stageCurrent: "调研" }),
    focusItem({ id: "foc-pct-two", state: "doing", stages: ["调研", "实现"], stageCurrent: "实现" }),
    focusItem({ id: "foc-pct-three", state: "doing", stages: ["调研", "实现", "验收"], stageCurrent: "验收" }),
  ])
  const rows = findAllIn(nodes("focus-run"), "focus-item")
  const rowOf = (id: string): FakeElement => {
    const row = rows.find((entry) => entry.dataset.id === id)
    assert.ok(row, `the card painted ${id}`)
    return row
  }
  const one = rowOf("foc-pct-one")
  assert.equal(one.dataset.percent, "0%")
  assert.equal(findIn(one, "focus-stage-name")?.textContent, "调研")
  assert.equal(findIn(one, "focus-percent-value")?.textContent, "0%")
  const two = rowOf("foc-pct-two")
  assert.equal(two.dataset.percent, "50%")
  assert.equal(findIn(two, "focus-stage-name")?.textContent, "实现")
  assert.equal(findIn(two, "focus-percent-value")?.textContent, "50%", "the last of two active stages is half done, not 100%")
  const three = rowOf("foc-pct-three")
  assert.equal(three.dataset.percent, "67%")
  assert.equal(findIn(three, "focus-stage-name")?.textContent, "验收")
  assert.equal(findIn(three, "focus-percent-value")?.textContent, "67%", "the last of three active stages never reaches 100%")
  const segs = findAllIn(three, "focus-stage-seg")
  assert.deepEqual(segs.map((seg) => seg.dataset.state), ["done", "done", "now"])
  assert.equal(segs[2]?.classList.contains("is-now"), true)
  assert.equal(segs[2]?.classList.contains("is-done"), false)
  await paint([
    focusItem({ id: "foc-pct-done", state: "done", stages: ["调研", "实现"], stageCurrent: "调研" }),
    focusItem({ id: "foc-pct-dropped", state: "dropped", stages: ["调研", "实现"], stageCurrent: "调研" }),
    focusItem({ id: "foc-pct-failed", state: "failed", stages: ["调研", "实现"], stageCurrent: "调研" }),
  ])
  await openDone()
  const doneRows = findAllIn(nodes("focus-done-list"), "focus-item")
  for (const id of ["foc-pct-done", "foc-pct-dropped", "foc-pct-failed"]) {
    const row = doneRows.find((entry) => entry.dataset.id === id)
    assert.ok(row, `the finished list painted ${id}`)
    assert.equal(row.dataset.percent, "100%")
    assert.equal(findIn(row, "focus-stage-name")?.textContent, "实现")
    assert.equal(findIn(row, "focus-stage-pct"), undefined)
    assert.deepEqual(findAllIn(row, "focus-stage-seg").map((seg) => seg.dataset.state), ["done", "done"])
  }
})

test("the percent roll only appears when the number actually changes", async () => {
  const item = (stageCurrent: string) => focusItem({ id: "foc-roll-only", state: "doing", stages: ["规划", "实现", "验收"], stageCurrent })
  resetRequests()
  let current = item("规划")
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [current], unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  assert.equal(findIn(cardOf("focus-run"), "focus-percent-ghost"), undefined)
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  assert.equal(findIn(cardOf("focus-run"), "focus-percent-ghost"), undefined, "the same number draws no ghost")
  current = item("验收")
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const changed = cardOf("focus-run")
  assert.equal(findIn(changed, "focus-percent-ghost")?.textContent, "0%", "a real change keeps the old number for the roll")
  assert.equal(findIn(changed, "focus-percent-value")?.textContent, "67%")
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const after = cardOf("focus-run")
  assert.equal(after, changed, "the rolled card is not rebuilt on the next poll")
  assert.equal(findIn(after, "focus-percent")?.classList.contains("is-roll"), true, "the finished roll stays settled instead of restarting")
})

function nativeTitles(node: FakeElement): string[] {
  const found: string[] = []
  const walk = (entry: FakeElement): void => {
    const title = entry.getAttribute("title")
    if (title !== null || entry.title !== "") found.push(title ?? String(entry.title))
    for (const child of childElements(entry)) walk(child)
  }
  walk(node)
  return found
}

test("focus cards carry no native title attributes on any node", async () => {
  const items = [
    focusItem({ id: "foc-doing", state: "doing", roleId: "role-1", roleName: "MQTT 专家", noticeSummary: "正在收尾" }),
    focusItem({ id: "foc-done", state: "done", noticeSeq: 3, deliveredAt: "2026-12-15T07:20:00.000Z" }),
    focusItem({ id: "foc-wait", state: "waiting", waitingOnFocus: [{ id: "foc-block", title: "修 Runnel Mac 红绿灯越界", state: "doing" }] }),
    focusItem({ id: "foc-ask", state: "blocked", questions: [answeredQuestion("q-1", "要合并吗？", "合并")] }),
    focusItem({ id: "foc-workers", state: "doing", jobs: [{ id: "20261215T070000Z-job01", state: "running", task: "改卡片" }] }),
  ]
  await paint(items)
  await openDone()
  const rows = ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-unread", "focus-done-list"].flatMap((id) => findAllIn(nodes(id), "focus-item"))
  assert.ok(rows.length >= items.length)
  for (const row of rows) assert.deepEqual(nativeTitles(row), [], "every focus card and its children stay free of native titles")
  assert.deepEqual(nativeTitles(cardOf("focus-run")), [])
})
