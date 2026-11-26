import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const icons = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")

const iconMarkup = (name: string, className?: string): string =>
  `<span class="icon ${className ?? ""}" data-icon-name="${name}" aria-hidden="true"><svg viewBox="0 0 24 24" width="18" height="18" fill="none"></svg></span>`

interface Rule {
  selector: string
  declarations: string
}

interface Declaration {
  property: string
  value: string
}

function cssRules(source: string): Rule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "")
  const rules: Rule[] = []
  const contexts: string[] = []
  let buffer = ""
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "{") {
      const selector = buffer.trim()
      buffer = ""
      if (selector.startsWith("@")) {
        contexts.push(selector)
        index += 1
        continue
      }
      const end = text.indexOf("}", index)
      rules.push({ selector, declarations: text.slice(index + 1, end) })
      index = end + 1
      continue
    }
    if (char === "}") {
      contexts.pop()
      buffer = ""
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  return rules
}

function declarations(body: string): Declaration[] {
  const found: Declaration[] = []
  for (const part of body.split(";")) {
    const trimmed = part.trim()
    if (trimmed === "") continue
    const colon = trimmed.indexOf(":")
    if (colon <= 0) continue
    found.push({ property: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() })
  }
  return found
}

function rulesFor(source: string, fragment: string): Rule[] {
  return cssRules(source).filter((rule) => rule.selector.includes(fragment))
}

function declared(source: string, selector: string, property: string): string[] {
  const values: string[] = []
  for (const rule of cssRules(source)) {
    if (rule.selector !== selector) continue
    for (const declaration of declarations(rule.declarations)) {
      if (declaration.property === property) values.push(declaration.value)
    }
  }
  return values
}

const PAINTED_BORDER = /^(?:border|border-(?:top|right|bottom|left|block|inline)(?:-[a-z]+)?|border-(?:width|style|color))$/

const PAINTED_BACKGROUND = /^background(?:-color|-image)?$/

const SURFACE_TOKENS = [
  "var(--code-bg)",
  "var(--panel)",
  "var(--panel-2)",
  "var(--surface)",
  "var(--surface-soft)",
  "var(--bg)",
  "var(--bg-soft)",
]

function describe(rule: Rule, declaration: Declaration): string {
  return `${rule.selector} { ${declaration.property}: ${declaration.value} }`
}

const ICON_GLYPH_CODES = [0x25b2, 0x25b6, 0x25b8, 0x25bc, 0x25be, 0x25c0, 0x2303, 0x2304, 0x25cf, 0x25cb]

function glyphFindings(source: string, file: string): string[] {
  const findings: string[] = []
  source.split("\n").forEach((line, index) => {
    for (const char of line) {
      const code = char.codePointAt(0) ?? 0
      if (!ICON_GLYPH_CODES.includes(code)) continue
      const hex = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`
      findings.push(`${file}:${index + 1}: ${hex}`)
    }
  })
  return findings
}

class FakeNode {
  tagName: string
  className = ""
  type = ""
  textContent = ""
  innerHTML = ""
  parentNode: FakeNode | null = null
  children: FakeNode[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, Array<() => void>>()

  constructor(tagName: string) {
    this.tagName = tagName
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
  }

  getAttribute(name: string): string {
    return this.attributes.get(name) ?? ""
  }

  addEventListener(event: string, handler: () => void): void {
    const existing = this.listeners.get(event) ?? []
    existing.push(handler)
    this.listeners.set(event, existing)
  }

  click(): void {
    for (const handler of this.listeners.get("click") ?? []) handler()
  }

  appendChild(child: FakeNode): FakeNode {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node)
  }

  insertBefore(child: FakeNode, reference: FakeNode): FakeNode {
    const at = this.children.indexOf(reference)
    child.parentNode = this
    this.children.splice(at < 0 ? this.children.length : at, 0, child)
    return child
  }

  remove(): void {
    if (this.parentNode === null) return
    const siblings = this.parentNode.children
    const at = siblings.indexOf(this)
    if (at >= 0) siblings.splice(at, 1)
    this.parentNode = null
  }

  getBoundingClientRect(): { height: number } {
    return { height: 0 }
  }

  get lastElementChild(): FakeNode | null {
    return this.children.length === 0 ? null : this.children[this.children.length - 1]
  }

  get previousElementSibling(): FakeNode | null {
    if (this.parentNode === null) return null
    const siblings = this.parentNode.children
    const at = siblings.indexOf(this)
    return at <= 0 ? null : siblings[at - 1]
  }
}

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const thinkingSource = sliceFrom("function syncPending()", "\nfunction buildPartial()")

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  content: FakeNode
  text: FakeNode
  manual: boolean
  live: boolean
  timer: number
}

interface Harness {
  rows: FakeNode
  node: () => ThinkingNode | null
  sync: () => void
  answer: (text: string) => void
  think: (text: string) => void
  pump: () => number
  advance: (ms: number) => void
  open: () => boolean
  blocks: () => FakeNode[]
  text: () => string
  pendingTimers: () => number
}

function harness(): Harness {
  const rows = new FakeNode("div")
  const state: Record<string, unknown> = { thinkingEl: null, turn: null, partialEl: null, pendingEl: null }
  const timers = new Map<number, { at: number; handler: () => void }>()
  const frames: Array<() => void> = []
  let nextTimer = 1
  let now = 0
  let partial = ""
  const document = { createElement: (tag: string) => new FakeNode(tag) }
  const window = {
    requestAnimationFrame: (handler: () => void) => {
      frames.push(handler)
      return frames.length
    },
    setTimeout: (handler: () => void, ms: number) => {
      const id = nextTimer
      nextTimer += 1
      timers.set(id, { at: now + ms, handler })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  const el = (tag: string, className: string, text?: string) => {
    const node = new FakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
  const els = { rows }
  const factory = new Function(
    "state",
    "els",
    "window",
    "document",
    "el",
    "timeLabel",
    "iconMarkup",
    "partialText",
    "scheduleStickToBottom",
    "invalidatePillAnchor",
    `${thinkingSource}\nreturn { syncThinking, buildThinking, clearThinking }`,
  ) as (
    state: unknown,
    els: unknown,
    window: unknown,
    document: unknown,
    el: unknown,
    timeLabel: (date: Date) => string,
    iconMarkup: (name: string, className?: string) => string,
    partialText: () => string,
    scheduleStickToBottom: () => void,
    invalidatePillAnchor: () => void,
  ) => { syncThinking: () => void }
  const api = factory(
    state,
    els,
    window,
    document,
    el,
    () => "09:41",
    iconMarkup,
    () => partial,
    () => {},
    () => {},
  )
  const node = () => (state.thinkingEl as ThinkingNode | null) ?? null
  return {
    rows,
    node,
    sync: () => api.syncThinking(),
    answer: (text: string) => {
      partial = text
    },
    think: (text: string) => {
      state.turn = text === "" ? { running: true } : { running: true, thinking: text }
    },
    pump: () => {
      const queued = frames.splice(0, frames.length)
      for (const handler of queued) handler()
      return queued.length
    },
    advance: (ms: number) => {
      const target = now + ms
      for (;;) {
        let due: [number, { at: number; handler: () => void }] | null = null
        for (const entry of timers) {
          if (entry[1].at > target) continue
          if (due === null || entry[1].at < due[1].at) due = entry
        }
        if (due === null) break
        timers.delete(due[0])
        now = due[1].at
        due[1].handler()
      }
      now = target
    },
    open: () => node()?.toggle?.getAttribute("aria-expanded") === "true",
    blocks: () => rows.children.filter((child) => child.className.includes("row-thinking")),
    text: () => {
      const body: FakeNode | undefined = node()?.text
      return body?.textContent ?? ""
    },
    pendingTimers: () => timers.size,
  }
}

test("the thinking block paints no box of its own", () => {
  const painted: string[] = []
  const surface: string[] = []
  for (const rule of rulesFor(styles, "thinking")) {
    for (const declaration of declarations(rule.declarations)) {
      if (PAINTED_BORDER.test(declaration.property)) {
        const flat = declaration.value.trim()
        if (flat !== "0" && flat !== "none") painted.push(describe(rule, declaration))
      }
      if (PAINTED_BACKGROUND.test(declaration.property)) {
        if (declaration.value.trim() !== "transparent") painted.push(describe(rule, declaration))
      }
      if (/^border.*radius$/.test(declaration.property)) {
        painted.push(describe(rule, declaration))
      }
      if (declaration.property === "box-shadow") painted.push(describe(rule, declaration))
      for (const token of SURFACE_TOKENS) {
        if (declaration.value.includes(token)) surface.push(describe(rule, declaration))
      }
    }
  }
  assert.deepEqual(painted, [])
  assert.deepEqual(surface, [])
  assert.deepEqual(
    rulesFor(styles, "thinking").filter((rule) => declarations(rule.declarations).some((declaration) => declaration.property === "border-top")),
    [],
  )
  assert.deepEqual(declared(styles, ".thinking", "border"), [])
  assert.deepEqual(declared(styles, ".thinking", "border-radius"), [])
  assert.deepEqual(declared(styles, ".thinking", "background"), [])
})

test("the disclosure triangle is an icon, never a text glyph", () => {
  const thinkingCss = rulesFor(styles, "thinking")
    .map((rule) => `${rule.selector} {${rule.declarations}}`)
    .join("\n")
  const findings = [...glyphFindings(thinkingCss, "styles.css"), ...glyphFindings(thinkingSource, "app.js")]
  assert.deepEqual(findings, [])
  const generated = rulesFor(styles, "thinking")
    .filter((rule) => declarations(rule.declarations).some((declaration) => declaration.property === "content"))
    .map((rule) => rule.selector)
  assert.deepEqual(generated, [])
  assert.match(appJs, /iconMarkup\("chevron-down", "thinking-mark"\)/)
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  assert.match(String(ui.node()?.toggle.innerHTML), /data-icon-name="chevron-down"/)
  assert.match(icons, /"chevron-down":/)
  assert.deepEqual(declared(styles, '.thinking-title[aria-expanded="true"] .thinking-mark', "transform"), [
    "rotate(180deg)",
  ])
  assert.deepEqual(declared(styles, ".thinking-mark", "transition"), ["transform 140ms ease"])
})

test("a thinking block opens as a placeholder and grows, never appears whole", () => {
  assert.deepEqual(declared(styles, ".thinking-content", "grid-template-rows"), ["0fr"])
  assert.deepEqual(declared(styles, '.thinking-title[aria-expanded="true"] + .thinking-content', "grid-template-rows"), [
    "1fr",
  ])
  assert.deepEqual(declared(styles, ".thinking-content", "max-height"), [])
  assert.equal(/details\.open\s*=\s*true/.test(appJs), false)
  assert.equal(/scrollHeight/.test(thinkingSource), false)

  const ui = harness()
  ui.think("先看看题目")
  ui.sync()
  assert.equal(ui.node()?.toggle.getAttribute("aria-expanded"), "false", "the first frame is a one line placeholder")
  assert.equal(ui.node()?.label.textContent, "正在思考")
  assert.equal(ui.blocks().length, 1)

  assert.equal(ui.pump(), 1, "the growth is scheduled, not instant")
  assert.equal(ui.open(), true, "the placeholder then grows in place")
  assert.equal(ui.text(), "先看看题目")
})

test("streaming text never collapses the open block", () => {
  const ui = harness()
  ui.think("一")
  ui.sync()
  ui.pump()
  assert.equal(ui.open(), true)

  ui.think("一二")
  ui.sync()
  assert.equal(ui.open(), true, "a longer reasoning must not fold the block")

  ui.think("一二三")
  ui.answer("答案是三")
  ui.sync()
  assert.equal(ui.open(), true, "the first answer character must not collapse the block")
  assert.equal(ui.node()?.label.textContent, "思考")

  ui.advance(999)
  assert.equal(ui.open(), true, "a quarter second of quiet does not fold it either")
})

test("the block folds itself one second after thinking ends", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  ui.pump()
  assert.equal(ui.open(), true)
  assert.equal(ui.pendingTimers(), 0, "nothing is scheduled while the model is still reasoning")

  ui.answer("答案")
  ui.sync()
  assert.equal(ui.pendingTimers(), 1, "the answer starting schedules exactly one fold")
  assert.equal(ui.open(), true)
  ui.advance(999)
  assert.equal(ui.open(), true, "the fold waits the full second")
  ui.advance(1)
  assert.equal(ui.open(), false, "one second after thinking ends the block folds itself")
  assert.equal(ui.pendingTimers(), 0)
})

test("the block stays open when the reader opened it themselves", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  ui.pump()
  const toggle = ui.node()?.toggle
  assert.ok(toggle)
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "", "streaming keeps the block on its own budget")

  toggle.click()
  assert.equal(ui.open(), false, "a click folds the block")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "", "folding is not an act of reading past the budget")
  toggle.click()
  assert.equal(ui.open(), true, "a second click opens it again")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true", "the reader opened it, so the text is uncapped")

  ui.answer("答案")
  ui.sync()
  assert.equal(ui.pendingTimers(), 0, "no fold is even scheduled once the reader has taken over")
  ui.advance(60_000)
  assert.equal(ui.open(), true, "a reader who opened the block keeps it open")
  assert.deepEqual(declared(styles, '.thinking[data-reader-open="true"] .thinking-text', "max-height"), ["none"])
  assert.deepEqual(declared(styles, '.thinking[data-reader-open="true"] .thinking-text', "overflow"), ["visible"])
  assert.deepEqual(declared(styles, ".thinking-text", "max-height"), ["260px"])
})

test("two reasoning segments become one block", () => {
  const ui = harness()
  ui.think("第一段")
  ui.sync()
  ui.pump()
  ui.think("第一段第二段")
  ui.sync()
  ui.think("第一段第二段第三段")
  ui.sync()
  ui.answer("答")
  ui.sync()

  assert.equal(ui.blocks().length, 1, "a turn owns one thinking block, never one per segment")
  assert.equal(ui.rows.children.length, 1)
  assert.equal(ui.text(), "第一段第二段第三段")
  assert.equal(ui.node()?.label.textContent, "思考")
})
