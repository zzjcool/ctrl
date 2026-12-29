import assert from "node:assert/strict"
import { test } from "node:test"

const load = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const model = await load("quote-model.js")
const mention = await load("mention-model.js")
const composer = await load("quote-composer.js")

function fakeNode(tag = "div"): Record<string, any> {
  return {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    attributes: new Map<string, string>(),
    children: [] as unknown[],
    style: {},
    scrollTop: 0,
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value))
    },
    appendChild(child: unknown) {
      this.children.push(child)
      return child
    },
    replaceChildren(...nodes: unknown[]) {
      this.children = [...nodes]
    },
  }
}

function installDocument(): Record<string, any> {
  const handlers = new Map<string, Array<(event?: unknown) => void>>()
  const doc = {
    activeElement: null as unknown,
    addEventListener(type: string, run: (event?: unknown) => void) {
      const list = handlers.get(type) ?? []
      list.push(run)
      handlers.set(type, list)
    },
    createElement(tag: string) {
      return fakeNode(tag)
    },
    createTextNode(text: string) {
      return { textContent: text }
    },
    createDocumentFragment() {
      return { children: [] as unknown[], appendChild(node: unknown) { this.children.push(node); return node } }
    },
    emit(type: string, event?: unknown) {
      for (const run of handlers.get(type) ?? []) run(event)
    },
  }
  ;(globalThis as Record<string, unknown>).document = doc
  return doc
}

function fakeInput(): Record<string, any> {
  const handlers = new Map<string, Array<(event?: any) => void>>()
  const input: Record<string, any> = {
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    clientWidth: 240,
    style: {},
    addEventListener(type: string, run: (event?: any) => void) {
      const list = handlers.get(type) ?? []
      list.push(run)
      handlers.set(type, list)
    },
    setSelectionRange(start: number, end: number) {
      input.selectionStart = start
      input.selectionEnd = end
    },
    setRangeText(text: string, start: number, end: number) {
      input.value = `${input.value.slice(0, start)}${text}${input.value.slice(end)}`
      const at = start + String(text).length
      input.selectionStart = at
      input.selectionEnd = at
    },
    focus() {},
    emit(type: string, event?: any) {
      for (const run of handlers.get(type) ?? []) run(event)
    },
  }
  return input
}

function fakeRow(spec: Record<string, any>): Record<string, any> {
  const row: Record<string, any> = {
    dataset: spec.dataset ?? {},
    classList: { contains: (name: string) => (spec.classes ?? []).includes(name) },
    querySelector(selector: string) {
      if (spec.nodes && Object.hasOwn(spec.nodes, selector)) return spec.nodes[selector]
      return null
    },
  }
  return row
}

test("mention context triggers on a half-width @, ignores emails and understands focus and message modes", () => {
  assert.deepEqual(mention.mentionContextAt("@", 1, []), { start: 0, end: 1, raw: "", query: "", mode: "all" })
  assert.deepEqual(mention.mentionContextAt("请看 @", 4, []), { start: 3, end: 4, raw: "", query: "", mode: "all" })
  assert.deepEqual(mention.mentionContextAt("看@修复", 4, []), { start: 1, end: 4, raw: "修复", query: "修复", mode: "all" })
  assert.deepEqual(mention.mentionContextAt("@focus 修复", 9, []), { start: 0, end: 9, raw: "focus 修复", query: "修复", mode: "focus" })
  assert.deepEqual(mention.mentionContextAt("@message ", 9, []), { start: 0, end: 9, raw: "message ", query: "", mode: "message" })
  assert.deepEqual(mention.mentionContextAt("@FOCUS 修复", 9, []), { start: 0, end: 9, raw: "FOCUS 修复", query: "修复", mode: "focus" })
  assert.deepEqual(mention.mentionContextAt("@foc", 4, []), { start: 0, end: 4, raw: "foc", query: "foc", mode: "all" })
  assert.equal(mention.mentionContextAt("foo@bar", 7, []), null, "an email address never opens the picker")
  assert.equal(mention.mentionContextAt("foo.bar@baz", 11, []), null)
  assert.equal(mention.mentionContextAt("a@", 2, []), null)
  assert.equal(mention.mentionContextAt("＠foc", 4, []), null, "full-width @ is not the trigger")
  assert.equal(mention.mentionContextAt("@登录 页", 5, []), null, "a plain query takes no spaces")
  assert.equal(mention.mentionContextAt("@foo\nbar", 8, []), null, "a newline closes the trigger")
  const chip = "@focus 【标题】"
  assert.equal(mention.mentionContextAt(chip, chip.length, [{ start: 0, end: chip.length }]), null, "a chip token hides its @")
  assert.deepEqual(
    mention.mentionContextAt(`${chip} @修复`, chip.length + 4, [{ start: 0, end: chip.length }]),
    { start: chip.length + 1, end: chip.length + 4, raw: "修复", query: "修复", mode: "all" },
    "a second @ after the chip triggers again",
  )
})

test("focus candidates dedupe pools, fall back to the first text line and name the state", () => {
  const fromFetch = { id: "foc-fetched", title: "抓取到的卡片", state: "done", updatedAt: "2026-12-20T10:00:00Z" }
  const state = {
    focus: [
      { id: "foc-1", title: "", text: "\n第一行标题\n第二行", state: "doing", updatedAt: "2026-12-21T10:00:00Z" },
      { id: "foc-1", title: "重复的", state: "open" },
      { id: "foc-2", title: "等待处理", state: "blocked", blockedBy: [{ kind: "user", id: "q-1", met: false }] },
    ],
    focusDoneItems: [{ id: "foc-3", title: "已经完成", state: "done" }],
    focusFetched: new Map([["foc-fetched", fromFetch]]),
  }
  const list = mention.mentionFocusCandidates(state, "foc-1")
  assert.deepEqual(list.map((item: Record<string, any>) => item.id), ["foc-1", "foc-2", "foc-3", "foc-fetched"])
  assert.equal(list[0].title, "第一行标题")
  assert.equal(list[0].label, "第一行标题")
  assert.equal(list[0].stateLabel, "在跑")
  assert.equal(list[0].current, true)
  assert.equal(list[0].finished, false)
  assert.equal(list[0].ref.kind, "focus")
  assert.equal(list[0].ref.id, "foc-1")
  assert.equal(list[1].stateLabel, "等你处理")
  assert.equal(list[2].finished, true)
  assert.equal(list[3].title, "抓取到的卡片")
})

test("message candidates read remembered or painted rows, keep roles and skip roots without seq", () => {
  const rows: Record<string, any>[] = []
  const userRow = fakeRow({
    dataset: { seq: "9", type: "user_message" },
    nodes: { ".row-time": { textContent: "10:30" } },
  })
  model.rememberQuotableMessage(userRow, { seq: 9, role: "user", text: "最新的用户消息，内容很长很长很长很长很长很长很长很长很长很长很长很长很长很长很长" })
  rows.push(userRow)
  const assistantRow = fakeRow({
    dataset: { seq: "10", type: "assistant_message" },
    nodes: { ".row-body": { textContent: "助手回复正文" }, ".row-time": { textContent: "", title: "2026-12-21 10:31:00" } },
  })
  rows.push(assistantRow)
  rows.push(fakeRow({ dataset: { seq: "", type: "user_message" }, nodes: { ".user-text": { textContent: "› 没有 seq" } } }))
  rows.push(fakeRow({ dataset: { seq: "11", type: "user_message" }, classes: ["row-optimistic"] }))
  const fallbackRow = fakeRow({
    dataset: { seq: "8", type: "user_message" },
    nodes: { ".user-text": { textContent: "› 早先的消息" } },
  })
  rows.push(fallbackRow)
  const doc = { querySelectorAll: () => rows }
  const list = mention.mentionMessageCandidates(doc)
  assert.deepEqual(list.map((item: Record<string, any>) => item.seq), [9, 10, 8])
  assert.equal(list[0].role, "user")
  assert.equal(list[0].roleLabel, "我")
  assert.equal(list[0].time, "10:30")
  assert.equal(list[0].label, "最新的用户消息，内容很长很长很长很…")
  assert.match(list[0].preview, /…$/u)
  assert.equal(list[1].role, "assistant")
  assert.equal(list[1].roleLabel, "助手")
  assert.equal(list[1].text, "助手回复正文")
  assert.equal(list[1].time, "2026-12-21 10:31:00")
  assert.equal(list[2].text, "早先的消息")
  assert.equal(list[2].ref.kind, "message")
  assert.equal(list[2].ref.seq, 8)
})

test("candidate ranking prefers prefixes, balances groups, caps at eight and reports the overflow", () => {
  const focuses = [
    { kind: "focus", id: "f1", title: "修复登录页主色", label: "修复登录页主色", state: "open", stateLabel: "待做", updatedAt: 100, finished: false, current: false },
    { kind: "focus", id: "f2", title: "登录页样式对齐", label: "登录页样式对齐", state: "doing", stateLabel: "在跑", updatedAt: 50, finished: false, current: false },
  ]
  const messages = []
  for (let seq = 1; seq <= 10; seq += 1) {
    messages.push({ kind: "message", seq, role: "user", roleLabel: "我", text: `消息 ${seq}`, label: `消息 ${seq}`, preview: `消息 ${seq}`, time: "", ref: {} })
  }
  messages.push({ kind: "message", seq: 20, role: "assistant", roleLabel: "助手", text: "登录页的助手回复", label: "登录页的助手回复", preview: "登录页的助手回复", time: "", ref: {} })
  const ranked = mention.mentionCandidates({ focuses, messages, query: "登录", mode: "all" })
  assert.deepEqual(ranked.groups.map((group: Record<string, any>) => group.key), ["focus", "message"])
  assert.equal(ranked.groups[0].items[0].id, "f2", "a prefix match ranks before an inner substring")
  assert.equal(ranked.groups[1].items[0].seq, 20)
  const capped = mention.mentionCandidates({ focuses, messages, query: "", mode: "all" })
  assert.equal(capped.shown, 8)
  assert.equal(capped.hidden, 5)
  assert.equal(capped.groups[0].items.length, 2)
  assert.equal(capped.groups[1].items.length, 6)
  const focusOnly = mention.mentionCandidates({ focuses, messages, query: "", mode: "focus" })
  assert.deepEqual(focusOnly.groups.map((group: Record<string, any>) => group.key), ["focus"])
  assert.equal(focusOnly.total, 2)
  const messageOnly = mention.mentionCandidates({ focuses, messages, query: "消息 3", mode: "message" })
  assert.deepEqual(messageOnly.groups.map((group: Record<string, any>) => group.key), ["message"])
  assert.equal(messageOnly.groups[0].items[0].seq, 3)
  const none = mention.mentionCandidates({ focuses, messages, query: "不存在的关键词", mode: "all" })
  assert.deepEqual(none.groups, [])
  assert.equal(none.shown, 0)
  assert.equal(none.hidden, 0)
})

test("inserting a quote over an explicit @ range replaces the query and keeps the chip atomic", () => {
  installDocument()
  const input = fakeInput()
  const mirror = fakeNode("div")
  composer.mountQuoteComposer({ input, mirror, autosize: () => {}, updateComposer: () => {} })
  input.value = "请看 @修复 并继续"
  input.setSelectionRange(6, 6)
  input.emit("input")
  const focus = model.makeFocusQuoteRef("foc-1", "修复登录页按钮主色")
  assert.equal(composer.insertQuoteRef(focus, { start: 3, end: 6 }), true)
  assert.equal(input.value, "请看 @focus 【修复登录页按钮主色】 并继续")
  assert.equal(input.value.includes("@修复"), false)
  let tokens = composer.quoteComposerTokens()
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].id, "foc-1")
  assert.equal(input.selectionStart, 3 + "@focus 【修复登录页按钮主色】".length)
  input.value = `${input.value} @修复`
  input.setSelectionRange(input.value.length, input.value.length)
  input.emit("input")
  const start = input.value.lastIndexOf("@修复")
  assert.equal(composer.insertQuoteRef(focus, { start, end: input.value.length }), false, "the same focus stays deduped")
  assert.equal(input.value.includes("@修复"), false, "the typed query is removed even when deduped")
  assert.equal(input.value.includes("@focus 【修复登录页按钮主色】"), true)
  tokens = composer.quoteComposerTokens()
  assert.equal(tokens.length, 1)
  input.value = `${input.value.trimEnd()} @消息`
  input.setSelectionRange(input.value.length, input.value.length)
  input.emit("input")
  const msgStart = input.value.lastIndexOf("@消息")
  const message = model.makeMessageQuoteRef(7, "assistant", "助手的一段原始回复内容")
  assert.equal(composer.insertQuoteRef(message, { start: msgStart, end: input.value.length }), true)
  assert.equal(input.value.includes("@消息"), false)
  tokens = composer.quoteComposerTokens()
  assert.equal(tokens.length, 2)
  assert.match(input.value, /@focus 【修复登录页按钮主色】 并继续 @message 【助手的一段原始回复内容】/u)
  assert.equal(composer.quoteComposerKey(message), "message:7")
})

test("quote insertion skips a redundant focus while the textarea already owns focus", () => {
  const doc = installDocument()
  const input = fakeInput()
  let focuses = 0
  const mirror = fakeNode("div")
  composer.mountQuoteComposer({
    input,
    mirror,
    autosize: () => {},
    updateComposer: () => {},
    focus: () => {
      focuses += 1
      doc.activeElement = input
      input.focus()
    },
  })
  doc.activeElement = input
  input.value = ""
  input.setSelectionRange(0, 0)
  input.emit("input")
  assert.equal(composer.insertQuoteRef(model.makeFocusQuoteRef("foc-focus", "保持焦点"), { start: 0, end: 0 }), true)
  assert.equal(focuses, 0, "an already focused textarea is not focused again")
  doc.activeElement = null
  input.value = ""
  input.setSelectionRange(0, 0)
  input.emit("input")
  assert.equal(composer.insertQuoteRef(model.makeFocusQuoteRef("foc-refocus", "需要聚焦"), { start: 0, end: 0 }), true)
  assert.equal(focuses, 1, "a detached focus still returns to the textarea")
})
