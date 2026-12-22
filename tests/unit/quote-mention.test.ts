import assert from "node:assert/strict"
import { test } from "node:test"

const load = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const model = await load("quote-model.js")
const composer = await load("quote-composer.js")
const attach = await load("composer-attach.js")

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

function fakeMirror(): Record<string, any> {
  const mirror = fakeNode("div")
  mirror.replaceChildren = (...nodes: unknown[]) => {
    mirror.children = nodes.flatMap((node) => (node && Array.isArray((node as Record<string, any>).children) ? (node as Record<string, any>).children : [node]))
  }
  return mirror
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

const doc = installDocument()
const input = fakeInput()
const mirror = fakeMirror()

composer.mountQuoteComposer({ input, mirror, autosize: () => {}, updateComposer: () => {} })

function keyEvent(key: string): Record<string, any> {
  const event = {
    key,
    keyCode: 0,
    isComposing: false,
    prevented: false,
    preventDefault() {
      event.prevented = true
    },
  }
  return event
}

test("a quote ref renders the focus or message display text with a clipped real prefix", () => {
  assert.equal(model.quoteDisplayText(model.makeFocusQuoteRef("foc-1", "修复登录页按钮主色")), "@focus 【修复登录页按钮主色】")
  const longFocus = model.makeFocusQuoteRef("foc-2", "这是一个非常非常非常非常非常非常非常非常长的焦点标题")
  assert.match(model.quoteDisplayText(longFocus), /^@focus 【.*…】$/u)
  const messageText = "帮我把登录页的按钮改成主色，并检查亮暗主题"
  const message = model.makeMessageQuoteRef(12, "user", messageText)
  assert.equal(model.quoteDisplayText(message), "@message 【帮我把登录页的按钮改成主色，并检查…】")
  assert.equal(model.quoteMessageLabel("短消息"), "短消息")
  assert.equal(model.quoteMessageLabel(" \n "), "空消息")
  assert.equal(model.quoteRefKey({ kind: "focus", id: "foc-1" }), "focus:foc-1")
  assert.equal(model.quoteRefKey({ kind: "message", seq: 12 }), "message:12")
})

test("sending appends a readable quote block with the focus id and message seq while old text stays plain", () => {
  const focus = model.makeFocusQuoteRef("foc-9", "修复登录页按钮主色")
  const message = model.makeMessageQuoteRef(14, "assistant", "先查按钮样式\n再更新主题变量")
  const sent = model.appendQuoteContext("@focus 【修复登录页按钮主色】 请看", [
    { ...focus, detail: true },
    { ...message, detail: true },
  ])
  assert.match(sent, /^@focus 【修复登录页按钮主色】 请看\n\n\[引用\]\n/u)
  assert.match(sent, /@focus 【修复登录页按钮主色】 · focus:foc-9/u)
  assert.match(sent, /@message 【先查按钮样式 再更新主题变量】 · seq:14 · role:assistant/u)
  assert.match(sent, /> 先查按钮样式\n> 再更新主题变量/u)
  const split = model.splitQuoteContext(sent)
  assert.equal(split.text, "@focus 【修复登录页按钮主色】 请看")
  assert.match(split.quotes, /focus:foc-9/u)
  const old = model.splitQuoteContext("一条旧消息 [image:/m/a.png]")
  assert.equal(old.text, "一条旧消息 [image:/m/a.png]")
  assert.equal(old.quotes, "")
  assert.equal(model.appendQuoteContext("只有文字", [{ ...focus, detail: false }]), "只有文字")
})

test("legacy single newline quote blocks parse metadata and resolve inline mentions", () => {
  const legacy = "@focus 【修复登录页按钮主色】 请处理\n[引用]\n@focus 【修复登录页按钮主色】 · focus:foc-9"
  const split = model.splitQuoteContext(legacy)
  assert.equal(split.text, "@focus 【修复登录页按钮主色】 请处理")
  assert.equal(split.quotes, "@focus 【修复登录页按钮主色】 · focus:foc-9")
  const refs = model.parseQuoteContext([
    "@focus 【修复登录页按钮主色】 · focus:foc-9",
    "@message 【先查按钮样式 再更新主题变量】 · seq:14 · role:assistant",
    "> 先查按钮样式",
    "> 再更新主题变量",
  ].join("\n"))
  assert.deepEqual(refs.map((ref: Record<string, unknown>) => [ref.kind, ref.label, ref.id, ref.seq, ref.role]), [
    ["focus", "修复登录页按钮主色", "foc-9", null, ""],
    ["message", "先查按钮样式 再更新主题变量", "", 14, "assistant"],
  ])
  assert.equal(refs[1].text, "先查按钮样式\n再更新主题变量")
  const text = "@focus 【修复登录页按钮主色】 和 @message 【先查按钮样式 再更新主题变量】 再看 @focus 【不存在】"
  const tokens = model.resolveQuoteMentions(text, refs)
  assert.deepEqual(tokens.map((token: Record<string, unknown>) => [token.kind, token.id, token.seq, token.role]), [
    ["focus", "foc-9", null, ""],
    ["message", "", 14, "assistant"],
    ["focus", "", null, ""],
  ])
  assert.equal(tokens[0].display, "@focus 【修复登录页按钮主色】")
  assert.equal(tokens[1].text, "先查按钮样式\n再更新主题变量")
})

test("display tokens parse both kinds and leave malformed text alone", () => {
  const tokens = model.parseQuoteDisplayTokens("看 @focus 【标题】 和 @message 【前缀…】 再 @focus 没括号")
  assert.deepEqual(
    tokens.map((token: Record<string, unknown>) => [token.kind, token.label]),
    [
      ["focus", "标题"],
      ["message", "前缀…"],
    ],
  )
  assert.equal(tokens[0].start, 2)
  assert.equal("看 @focus 【标题】 和 @message 【前缀…】 再 @focus 没括号".slice(tokens[1].start, tokens[1].end), "@message 【前缀…】")
})

test("inserting a quote at the caret makes one whole chip, adds text after it, and dedupes the same focus", () => {
  input.value = "请看 "
  input.setSelectionRange(3, 3)
  input.emit("input")
  assert.equal(composer.insertQuoteRef({ kind: "focus", id: "foc-1", title: "修复登录页按钮主色" }), true)
  assert.equal(input.value, "请看 @focus 【修复登录页按钮主色】 ")
  assert.equal(input.selectionStart, input.value.length)
  assert.equal(composer.quoteComposerTokens().length, 1)
  const marks = mirror.children.filter((node: Record<string, any>) => node.className === "composer-ref-bg")
  assert.equal(marks.length, 1)
  assert.equal(marks[0].textContent, "@focus 【修复登录页按钮主色】")
  input.value = `${input.value}再加一句`
  input.setSelectionRange(input.value.length, input.value.length)
  input.emit("input")
  assert.equal(composer.insertQuoteRef({ kind: "message", seq: 7, role: "user", text: "原始消息内容" }), true)
  assert.equal(composer.insertQuoteRef({ kind: "focus", id: "foc-1", title: "修复登录页按钮主色" }), false)
  assert.equal(composer.quoteComposerTokens().length, 2)
  const tokens = composer.quoteComposerTokens()
  assert.equal(input.value.slice(tokens[0].start, tokens[0].end), "@focus 【修复登录页按钮主色】")
  assert.equal(input.value.slice(tokens[1].start, tokens[1].end), "@message 【原始消息内容】")
})

test("the chip is atomic: backspace removes it whole, the caret cannot sit inside it, and serialization carries details", () => {
  const tokens = composer.quoteComposerTokens()
  const first = tokens[0]
  input.setSelectionRange(first.end, first.end)
  const del = keyEvent("Backspace")
  input.emit("keydown", del)
  assert.equal(del.prevented, true)
  assert.equal(input.value.includes("@focus 【修复登录页按钮主色】"), false)
  assert.equal(composer.quoteComposerTokens().length, 1)
  const second = composer.quoteComposerTokens()[0]
  input.setSelectionRange(second.start + 3, second.start + 3)
  doc.activeElement = input
  doc.emit("selectionchange")
  assert.equal(input.selectionStart, second.end)
  input.setSelectionRange(second.end, second.end)
  input.value = `${input.value.replace(/\s+$/u, "")} 补充说明`
  input.setSelectionRange(input.value.length, input.value.length)
  input.emit("input")
  const wire = attach.composeMessage(input.value).trim()
  assert.match(wire, /@message 【原始消息内容】 补充说明\n\n\[引用\]\n/u)
  assert.match(wire, /@message 【原始消息内容】 · seq:7 · role:user/u)
  assert.match(wire, /> 原始消息内容/u)
  const draft = input.value
  const snapshot = composer.captureQuoteComposer()
  input.value = ""
  input.emit("input")
  composer.clearQuoteComposer()
  assert.equal(composer.quoteComposerTokens().length, 0)
  input.value = draft
  composer.restoreQuoteComposer(snapshot)
  assert.equal(composer.quoteComposerTokens().length, 1)
  composer.clearQuoteComposer()
  assert.equal(composer.quoteComposerTokens().length, 0)
})
