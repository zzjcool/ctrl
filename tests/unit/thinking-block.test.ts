import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { splitImageMarkers } from "../../src/web/public/images.js"
import { appSources, webModuleSource } from "./app-source.ts"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = appSources()
const icons = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")
const thinkingModule = readFileSync(path.join(repoRoot, "src/web/public/thinking.js"), "utf8")
const pendingModule = readFileSync(path.join(repoRoot, "src/web/public/pending.js"), "utf8")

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

function declaredIn(source: string, selector: string, property: string): string[] {
  const values: string[] = []
  for (const rule of cssRules(source)) {
    const parts = rule.selector.split(",").map((part) => part.trim())
    if (!parts.includes(selector)) continue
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
  hidden = false
  style: Record<string, string> = {}
  classList = {
    add: (name: string): void => {
      const parts = this.className.split(" ").filter((part) => part !== "")
      if (!parts.includes(name)) parts.push(name)
      this.className = parts.join(" ")
    },
  }
  type = ""
  textContent = ""
  innerHTML = ""
  dataset: Record<string, string> = {}
  fragment = false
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

  removeAttribute(name: string): void {
    this.attributes.delete(name)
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
    if (child.fragment) {
      for (const item of child.children.splice(0, child.children.length)) {
        item.parentNode = this
        this.children.push(item)
      }
      return child
    }
    child.remove()
    child.parentNode = this
    this.children.push(child)
    return child
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node)
  }

  insertBefore(child: FakeNode, reference: FakeNode): FakeNode {
    const at = this.children.indexOf(reference)
    child.remove()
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
  return appJs.slice(start, end).replace(/^export /gm, "")
}

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `the module is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `the module is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const thinkingSource = `${webModuleSource("timeline-order.js")}\n${sliceModule(pendingModule, "const TURN_PHASES = {", "\nexport {")}\n${sliceFrom("function renderQueue(", "\nfunction buildPartial()")}\n${sliceModule(readFileSync(path.join(repoRoot, "src/web/public/thinking-reveal.js"), "utf8"), "const THINKING_REVEAL_RATE_WINDOW_MS", "\nexport {")}\n${sliceModule(thinkingModule, "const THINKING_LABEL_LIVE", "\nexport {")}`
const appendSource = `${webModuleSource("timeline-order.js")}\n${sliceFrom("function appendEvents", "function prependEvents")}`
const arrivalSource = `${webModuleSource("arrival.js")}\n${webModuleSource("partial-hold.js")}`

interface ThinkingNode {
  row: FakeNode
  block: FakeNode
  toggle: FakeNode
  label: FakeNode
  foldLabel: FakeNode
  liveEl: FakeNode
  track: FakeNode
  content: FakeNode
  text: FakeNode
  manual: boolean
  live: boolean
  phase: string
  timer: number
  turnKey: string
}

interface Harness {
  rows: FakeNode
  host: FakeNode
  panel: { hidden: boolean; dataset: Record<string, string> }
  state: Record<string, unknown>
  node: () => ThinkingNode | null
  sync: () => void
  syncPanel: () => void
  answer: (text: string) => void
  think: (text: string) => void
  begin: (startedAt: string, thinking: string) => void
  endTurn: () => void
  assistant: () => void
  pump: () => number
  hostClasses: () => string[]
  advance: (ms: number) => void
  open: () => boolean
  blocks: () => FakeNode[]
  order: () => string[]
  text: () => string
  pendingTimers: () => number; rowToggles: () => number; stickCalls: () => number; timeline: { scrollHeight: number; clientHeight: number; scrollTop: number }
  discardThinking: () => void
  claimLiveThinking: (text: string, at: number) => ThinkingNode | null
}

function harness(): Harness {
  const rows = new FakeNode("div")
  const composerBox = new FakeNode("div")
  const state: Record<string, unknown> = {
    thinkingEl: null,
    turn: null,
    partialEl: null,
    pendingEl: null,
    rows: [],
    stickToBottom: true,
    pendingNewCount: 0,
  }
  const timers = new Map<number, { at: number; handler: () => void }>()
  const frames: Array<() => void> = []
  let nextTimer = 1
  let now = 0; let assistantRow: FakeNode | null = null
  let seq = 1, rowToggles = 0, stickCalls = 0
  const document = {
    createElement: (tag: string) => new FakeNode(tag),
    createDocumentFragment: () => {
      const fragment = new FakeNode("#fragment")
      fragment.fragment = true
      return fragment
    },
  }
  const window = {
    performance: { now: () => now },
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
  const els = {
    rows,
    composerBox,
    runPanel: { hidden: true, dataset: {} },
    statusTitle: { textContent: "" },
    statusClock: { hidden: true },
    statusRate: { hidden: true, textContent: "" }, statusDetail: { hidden: true, textContent: "" },
    timer: { textContent: "" }, turnClock: { hidden: true }, turnTimer: { textContent: "" }, timeline: { scrollHeight: 1000, clientHeight: 100, scrollTop: 990 },
  }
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
    "scheduleTaskMeasure",
    "invalidatePillAnchor",
    "syncPartial",
    "clearPartial",
    "recordOf",
    "separator",
    "noteCursors",
    "updateJumpPill", "createDisclosure", "onRowToggle",
    `const placeQuoteClock = (row, time) => { row.appendChild(time); return time }\n${arrivalSource}\nconst partialHold = { text: () => "" }\n${thinkingSource}\n${appendSource}\nreturn { syncThinking, buildThinking, appendEvents, syncRunPanel, discardThinking, claimLiveThinking }`,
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
    scheduleTaskMeasure: () => void,
    invalidatePillAnchor: () => void,
    syncPartial: () => void,
    clearPartial: () => void,
    recordOf: (event: unknown) => unknown,
    separator: (date: string, day: string | null) => unknown,
    noteCursors: (events: unknown[]) => void,
    updateJumpPill: () => void, createDisclosure: (options?: any) => any, onRowToggle: () => void,
  ) => {
    syncThinking: () => void; appendEvents: (events: unknown[]) => void; syncRunPanel: () => void
    discardThinking: () => void; claimLiveThinking: (text: string, at: number) => ThinkingNode | null
  }
  const api = factory(
    state,
    els,
    window,
    document,
    el,
    () => "09:41",
    iconMarkup,
    () => ((state.turn as { running?: boolean; partial?: string } | undefined)?.running === true ? String((state.turn as { partial?: string }).partial ?? "") : ""),
    () => { stickCalls += 1 },
    () => {},
    () => {},
    () => {},
    () => {},
    () => ({ day: "2026-11-27", date: "2026-11-27", el: assistantRow }),
    () => {
      const separatorRow = new FakeNode("div")
      separatorRow.className = "sep"
      return separatorRow
    },
    () => {},
    () => {}, createDisclosure, () => { rowToggles += 1 },
  )
  const node = () => (state.thinkingEl as ThinkingNode | null) ?? null
  return {
    ...api,
    rows,
    host: composerBox,
    panel: els.runPanel, timeline: els.timeline, rowToggles: () => rowToggles, stickCalls: () => stickCalls,
    state,
    node,
    sync: () => api.syncThinking(),
    syncPanel: () => api.syncRunPanel(),
    answer: (text: string) => {
      state.turn = { ...(state.turn as object), running: true, partial: text }
    },
    think: (text: string) => {
      state.turn = { ...(state.turn as object), running: true, thinking: text === "" ? undefined : text }
    },
    begin: (startedAt: string, thinking: string) => {
      state.turn = { running: true, startedAt, thinking }
    },
    endTurn: () => {
      state.turn = { running: false }
    },
    assistant: () => {
      const row = new FakeNode("div")
      row.className = "row row-agent"
      row.dataset.type = "assistant_message"
      assistantRow = row
      seq += 1
      api.appendEvents([{ seq: seq - 1, ts: "2026-11-27T09:41:00.000Z" }])
    },
    pump: () => {
      const queued = frames.splice(0, frames.length)
      for (const handler of queued) { now += 16; handler() }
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
    order: () => rows.children.filter((child) => child.className !== "sep").map((child) => child.className),
    hostClasses: () => composerBox.children.map((child) => child.className),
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
        const hover = rule.selector === ".thinking-fold:hover"
        const dot = rule.selector === ".inspo-dot"
        if (declaration.value.trim() !== "transparent" && !hover && !dot) painted.push(describe(rule, declaration))
      }
      if (/^border.*radius$/.test(declaration.property) && !/^var\(--radius-/.test(declaration.value.trim())) {
        painted.push(describe(rule, declaration))
      }
      if (declaration.property === "box-shadow") painted.push(describe(rule, declaration))
      for (const token of SURFACE_TOKENS) {
        if (declaration.value.includes(token) && rule.selector !== ".thinking-fold:hover") surface.push(describe(rule, declaration))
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
  assert.deepEqual(declared(styles, ".thinking", "padding-left"), [], "the thinking row sits flush with the prose")
  assert.deepEqual(declared(styles, ".thinking-fold:hover", "background"), ["var(--surface-soft)"], "only the fold row paints a hover ground")
  assert.deepEqual(declared(styles, ".thinking-fold", "cursor"), ["pointer"])
})
test("the disclosure triangle is an icon, never a text glyph", () => {
  const thinkingCss = rulesFor(styles, "thinking")
    .map((rule) => `${rule.selector} {${rule.declarations}}`)
    .join("\n")
  const findings = [...glyphFindings(thinkingCss, "styles.css"), ...glyphFindings(thinkingSource, "app.js")]
  assert.deepEqual(findings, [])
  const generated = rulesFor(styles, "thinking")
    .filter((rule) => declarations(rule.declarations).some((declaration) => declaration.property === "content" && declaration.value !== '""'))
    .map((rule) => rule.selector)
  assert.deepEqual(generated, [])
  assert.deepEqual(declared(styles, ".thinking-fold::after", "content"), ['""'], "the extra hit area draws no glyph")
  assert.match(appJs, /iconMarkup\("chevron-right", "thinking-mark"\)/)
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  assert.match(String(ui.node()?.toggle.innerHTML), /data-icon-name="chevron-right"/)
  assert.match(icons, /"chevron-right":/)
  assert.match(icons, /"sparkle":/)
  assert.deepEqual(declared(styles, '.thinking-fold[aria-expanded="true"] .thinking-mark', "transform"), ["rotate(90deg)"])
  assert.deepEqual(declared(styles, ".thinking-fold .thinking-mark", "transition"), ["transform var(--motion-fast) ease"])
})
test("a thinking block opens as a placeholder and grows, never appears whole", () => {
  assert.deepEqual(declared(styles, ".disclosure-track", "grid-template-rows"), ["0fr"])
  assert.deepEqual(declaredIn(styles, '.disclosure[data-disclosure-open="true"] .disclosure-track', "grid-template-rows"), [
    "1fr",
  ])
  assert.deepEqual(declared(styles, ".disclosure-track", "max-height"), [])
  assert.deepEqual(declared(styles, ".disclosure-track", "transition"), [
    "grid-template-rows var(--motion-base) ease",
  ])
  assert.match(thinkingSource, /el\("div", "thinking disclosure"\)/)
  assert.match(thinkingSource, /el\("button", "thinking-fold thinking-title disclosure-head"\)/)
  assert.match(thinkingSource, /el\("div", "disclosure-track thinking-disclosure"\)/)
  assert.match(thinkingSource, /el\("div", "disclosure-clip thinking-clip"\)/)
  assert.match(thinkingSource, /el\("p", "thinking-text disclosure-body"\)/)
  assert.match(thinkingSource, /el\("div", "thinking-live"\)/)
  assert.match(thinkingSource, /el\("div", "thinking-viewport"\)/)
  assert.match(thinkingSource, /el\("div", "thinking-track"\)/)
  assert.equal(/details\.open\s*=\s*true/.test(appJs), false)
  assert.match(thinkingSource, /scrollHeight - box\.clientHeight - box\.scrollTop/, "the follow gate reads the timeline gap before the text grows")

  const ui = harness()
  ui.think("先看看题目")
  ui.sync()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.block.getAttribute("data-thinking-phase"), "thinking")
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false", "the full text stays folded while the live line runs")
  assert.equal(node.label.textContent, "思考中")
  assert.equal(node.foldLabel.textContent, "查看思考")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, true)
  assert.equal(ui.blocks().length, 1)
  assert.equal(ui.pump() >= 1, true, "the entrance is scheduled, not instant")
  assert.equal(ui.open(), false, "the live line never undoes the folded disclosure")
  assert.equal(ui.text(), "先看看题目")
  assert.equal(node.track.children.map((child) => child.textContent).join(""), "", "the live line starts empty")
  let frames = 1
  for (; node.track.children.length < 6 && frames < 80; frames += 1) ui.pump()
  assert.ok(frames > 1, "the reasoning reveals across frames")
  assert.equal(node.track.children.map((child) => child.textContent).join(""), "先看看题目")
})
test("whitespace-only reasoning never paints an empty block", () => {
  const ui = harness()
  ui.think(" ")
  ui.sync()
  assert.equal(ui.node(), null, "a single space from the provider is not reasoning")
  assert.deepEqual(ui.blocks(), [], "no blank 思考 row is left in the timeline")

  ui.answer("答案")
  ui.sync()
  assert.deepEqual(ui.blocks(), [], "the answer does not resurrect a blank thinking row")
  ui.assistant()
  assert.deepEqual(ui.blocks(), [])

  ui.think(" 先看题目")
  ui.sync()
  assert.equal(ui.node()?.text.textContent, " 先看题目", "real reasoning keeps its text")
  assert.equal(ui.blocks().length, 1)
})
test("streaming text keeps the live line and the answer starts its quiet exit", () => {
  const ui = harness()
  ui.think("一")
  ui.sync()
  ui.pump()
  assert.equal(ui.node()?.phase, "thinking")
  assert.equal(ui.node()?.liveEl.hidden, false)
  assert.equal(ui.open(), false)

  ui.think("一二")
  ui.sync()
  assert.equal(ui.node()?.phase, "thinking", "a longer reasoning stays live")
  assert.equal(ui.node()?.text.textContent, "一二")
  for (let frames = 0; (ui.node()?.track.children.length ?? 0) < 2 && frames < 80; frames += 1) ui.pump()
  assert.equal(ui.node()?.track.children.length, 2)

  ui.think("一二三")
  ui.answer("答案是三")
  ui.sync()
  assert.equal(ui.node()?.phase, "exiting", "the first answer character starts the exit")
  assert.equal(ui.node()?.liveEl.hidden, false, "the live line fades before hiding")
  assert.equal(ui.node()?.toggle.hidden, false, "the fold overlaps while the live line leaves")
  ui.advance(279)
  assert.equal(ui.node()?.phase, "exiting")
  ui.advance(1)
  assert.equal(ui.node()?.phase, "settled")
  assert.equal(ui.node()?.liveEl.hidden, true)
  assert.equal(ui.node()?.toggle.hidden, false)
  assert.equal(ui.open(), false, "the fold rests closed")
})
test("the shared open attribute follows the button's expanded state", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  assert.equal(ui.node()?.block.getAttribute("data-disclosure-open"), "", "a fresh block is closed")
  ui.pump()
  assert.equal(ui.node()?.block.getAttribute("data-disclosure-open"), "", "the live line does not open the disclosure")
  ui.node()?.toggle.click()
  assert.equal(ui.node()?.block.getAttribute("data-disclosure-open"), "true", "a click opens the full reasoning")
  assert.equal(ui.node()?.toggle.getAttribute("aria-expanded"), "true")
  ui.node()?.toggle.click()
  assert.equal(ui.node()?.block.getAttribute("data-disclosure-open"), "false", "a second click folds the block")
  assert.equal(ui.node()?.toggle.getAttribute("aria-expanded"), "false")
})
test("opening the shared disclosure schedules nothing of its own", () => {
  const setOpen = sliceFrom("function setThinkingOpen(node, open) {", "function thinkingOpen(node) {")
  assert.doesNotMatch(setOpen, /setTimeout/)
  assert.doesNotMatch(setOpen, /requestAnimationFrame/)
  assert.doesNotMatch(setOpen, /THINKING_FOLD_MS/)
  assert.deepEqual(declared(styles, ".disclosure", "animation"), [])
  assert.deepEqual(declared(styles, ".disclosure-track", "animation"), [])
  assert.deepEqual(declared(styles, ".disclosure-clip", "animation"), [])
  assert.deepEqual(declared(styles, ".disclosure-body", "animation"), [])
})
test("the live line falls silent and leaves a plain fold behind", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.phase, "thinking")
  assert.equal(ui.pendingTimers(), 0, "nothing is scheduled while the model is still reasoning")
  assert.equal(ui.open(), false)

  ui.answer("答案")
  ui.sync()
  assert.equal(node.phase, "exiting")
  assert.equal(ui.pendingTimers(), 1, "the answer starts one timed exit")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, false)
  ui.advance(279)
  assert.equal(node.phase, "exiting")
  ui.advance(1)
  assert.equal(node.phase, "settled")
  assert.equal(node.liveEl.hidden, true)
  assert.equal(node.toggle.hidden, false)
  assert.equal(node.toggle.style.opacity, "1")
  assert.equal(ui.pendingTimers(), 0)
  assert.equal(ui.open(), false)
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
  assert.equal(ui.open(), true, "a click expands the full reasoning")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true", "the reader opened it over the tool cap")
  toggle.click()
  assert.equal(ui.open(), false, "a second click folds the block")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "", "folding is not an act of reading past the budget")
  toggle.click()
  assert.equal(ui.open(), true, "a third click opens it again")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true", "the reader keeps the tool cap on the reopen")
  assert.equal(
    ui.node()?.block.getAttribute("data-disclosure-uncapped"),
    "",
    "the shared escape hatch stays off: the reader cap is 340px, not none",
  )

  ui.answer("答案")
  ui.sync()
  ui.advance(60_000)
  assert.equal(ui.open(), true, "a reader who opened the block keeps it open")
  assert.equal(ui.node()?.phase, "settled")
  assert.deepEqual(declared(styles, '.thinking[data-reader-open="true"] .thinking-text', "max-height"), ["var(--clamp-tool)"])
  assert.deepEqual(declared(styles, '.thinking[data-reader-open="true"] .thinking-text', "overflow"), ["auto"])
  assert.deepEqual(declared(styles, ".thinking-text", "max-height"), ["var(--clamp-thought)"])
})
test("folding the block hands the height cap back", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  ui.pump()
  const toggle = ui.node()?.toggle
  assert.ok(toggle)
  toggle.click()
  assert.equal(ui.open(), true, "the first click is the reader opening the full view")
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true")
  assert.equal(ui.node()?.block.getAttribute("data-disclosure-uncapped"), "")
  toggle.click()
  assert.equal(ui.open(), false)
  assert.equal(
    ui.node()?.block.getAttribute("data-reader-open"),
    "",
    "folding must hand the thought budget back, or the next open stays uncapped for good",
  )
  assert.equal(
    ui.node()?.block.getAttribute("data-disclosure-uncapped"),
    "",
    "the shared escape hatch never opens for a thinking block",
  )
  assert.deepEqual(declared(styles, ".thinking-text", "max-height"), ["var(--clamp-thought)"])
  toggle.click()
  assert.equal(ui.node()?.block.getAttribute("data-reader-open"), "true", "a reader who opens it again takes the tool cap again")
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
  assert.equal(ui.node()?.foldLabel.textContent, "查看思考")
})
test("the thinking block stays in the timeline after the answer lands", () => {
  const ui = harness()
  ui.think("先看看题目")
  ui.syncPanel()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  assert.deepEqual(ui.order(), ["row row-agent row-thinking"])
  assert.equal(ui.panel.hidden, false, "the run panel inside the composer box carries the turn")
  assert.deepEqual(ui.hostClasses(), [], "and nothing is appended to the box from the timeline")

  ui.answer("答案是三")
  ui.syncPanel()
  assert.equal(node.foldLabel.textContent, "查看思考")
  ui.advance(1000)
  assert.equal(node.phase, "settled")
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false", "the answer leaves the block folded")

  ui.assistant()
  assert.deepEqual(ui.order(), ["row row-agent row-thinking", "row row-agent"])

  ui.syncPanel()
  assert.deepEqual(
    ui.order(),
    ["row row-agent row-thinking", "row row-agent"],
    "the block keeps its place above the answer it belongs to",
  )

  ui.endTurn()
  ui.syncPanel()
  assert.deepEqual(ui.order(), ["row row-agent row-thinking", "row row-agent"])
  assert.equal(ui.rows.children.includes(node.row), true, "the settled block is still in the timeline")
  assert.equal(ui.blocks().length, 1)
})
test("a settled block reads 查看思考 and still opens to its reasoning", () => {
  const ui = harness()
  ui.begin("2026-11-27T09:40:00.000Z", "先数一数")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  ui.answer("答案是三")
  ui.sync()
  ui.advance(1000)
  assert.equal(node.foldLabel.textContent, "查看思考")
  assert.equal(node.phase, "settled")
  assert.equal(node.toggle.getAttribute("aria-expanded"), "false", "the settled block rests folded")

  ui.endTurn()
  ui.sync()
  assert.equal(ui.node(), null, "a settled block no longer belongs to the running turn")
  assert.equal(ui.rows.children.includes(node.row), true)
  assert.equal(node.foldLabel.textContent, "查看思考")

  node.toggle.click()
  assert.equal(node.toggle.getAttribute("aria-expanded"), "true", "a settled block opens on click")
  assert.equal(node.block.getAttribute("data-reader-open"), "true")
  assert.equal(node.text.textContent, "先数一数")
  ui.advance(60_000)
  assert.equal(node.toggle.getAttribute("aria-expanded"), "true", "reading a settled block keeps it open")
})
test("a new turn appends its own block instead of refilling the settled one", () => {
  const ui = harness()
  ui.begin("2026-11-27T09:40:00.000Z", "第一轮想法")
  ui.sync()
  ui.pump()
  const first = ui.node()
  assert.ok(first)
  ui.answer("第一轮答案")
  ui.sync()
  ui.advance(1000)

  ui.answer("")
  ui.begin("2026-11-27T09:50:00.000Z", "第二轮想法")
  ui.sync()
  ui.pump()
  const second = ui.node()
  assert.ok(second)
  assert.equal(ui.blocks().length, 2)
  assert.equal(first.phase, "settled")
  assert.equal(first.foldLabel.textContent, "查看思考")
  assert.equal(first.text.textContent, "第一轮想法", "the settled block keeps its own reasoning")
  assert.equal(second.label.textContent, "思考中")
  assert.equal(second.foldLabel.textContent, "查看思考")
  assert.equal(second.text.textContent, "第二轮想法")
})

interface RebuildProbe {
  rows: FakeNode[]
  recordOf: (event: unknown) => { seq: unknown; el: FakeNode } | null
}

function rebuildTimeline(events: Array<Record<string, unknown>>, live: FakeNode | null = null): RebuildProbe {
  const state = { seen: new Set<number>(), tools: new Map<string, unknown>(), thinkingEl: live }
  const factory = new Function(
    "state",
    "document",
    "el",
    "numberOf",
    "toDate",
    "timeLabel",
    "dayKey",
    "iconMarkup",
    "renderProse",
    "paintMessage",
    "userLine",
    "splitImageMarkers",
    "appendTextWithJobLinks",
    "imageThumb", "createDisclosure", "onRowToggle",
    `const attachEventQuote = (row, time) => { row.appendChild(time); return time }\nconst refreshEventQuote = () => {}\n${sliceFrom("const THINKING_LABEL_LIVE", "function buildThinking()")}\n${sliceFrom("function thinkingLedger()", "function settleThinking()")}\n${sliceFrom("function userLine(body, prose)", "function buildRow")}\n${sliceFrom("function buildRow", "function recordOf")}\n${sliceFrom("function recordOf", "function noteCursors")}\nreturn { recordOf }`,
  ) as (
    state: unknown,
    document: unknown,
    el: (tag: string, className: string, text?: string) => FakeNode,
    numberOf: (value: unknown) => number | null,
    toDate: (value: unknown) => Date | null,
    timeLabel: (date: Date) => string,
    dayKey: (date: Date) => string,
    iconMarkup: (name: string, className?: string) => string,
    renderProse: (body: FakeNode, text: string) => void,
    paintMessage: (body: FakeNode, text: string, paintText: (body: FakeNode, prose: string) => void) => boolean,
    userLine: (body: FakeNode, prose: string) => void,
    splitImageMarkers: (text: unknown) => { text: string; images: string[] },
    appendTextWithJobLinks: (line: FakeNode, text: string) => void,
    imageThumb: (file: unknown) => FakeNode, createDisclosure: (options?: any) => any, onRowToggle: () => void,
  ) => { recordOf: (event: unknown) => { seq: unknown; el: FakeNode } | null }
  const api = factory(
    state,
    { createElement: (tag: string) => new FakeNode(tag) },
    (tag, className, text) => {
      const node = new FakeNode(tag)
      if (className) node.className = className
      if (text !== undefined) node.textContent = text
      return node
    },
    (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    (value) => {
      const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""))
      return Number.isFinite(ms) ? new Date(ms) : null
    },
    () => "09:41",
    () => "2026-11-27",
    iconMarkup,
    () => {},
    () => true,
    () => {},
    splitImageMarkers,
    (line, text) => {
      line.textContent = text
    },
    () => new FakeNode("img"), createDisclosure, () => {},
  )
  const rows: FakeNode[] = []
  for (const event of events) {
    const record = api.recordOf(event)
    if (record !== null) rows.push(record.el)
  }
  return { rows, recordOf: api.recordOf }
}
test("a thinking record paints no row, so a rebuilt timeline carries no thinking block", () => {
  const probe = rebuildTimeline([
    { seq: 1, ts: "2026-11-27T09:41:00.000Z", type: "thinking", data: { text: "想法" } },
    { seq: 2, ts: "2026-11-27T09:41:00.000Z", type: "assistant_message", data: { text: "答案" } },
  ])
  assert.equal(
    probe.recordOf({ seq: 3, ts: "2026-11-27T09:41:00.000Z", type: "thinking", data: { text: "x" } }),
    null,
    "the event stream carries no thinking record, so nothing can rebuild a block from the log",
  )
  assert.deepEqual(
    probe.rows.filter((row) => row.className.includes("thinking")),
    [],
    "a rebuilt timeline has 0 thinking blocks",
  )
  assert.equal(probe.rows.length, 1, "the assistant message still paints, so the zero above is not vacuous")
})

function findAll(node: FakeNode, className: string): FakeNode[] {
  const found: FakeNode[] = []
  const visit = (current: FakeNode): void => {
    for (const child of current.children) {
      if (child.className.split(" ").includes(className)) found.push(child)
      visit(child)
    }
  }
  visit(node)
  return found
}
test("a replayed message carries the reasoning it was written from, folded and clickable", () => {
  const probe = rebuildTimeline([
    { seq: 1, ts: "2026-11-27T09:41:00.000Z", type: "assistant_message", data: { text: "答案", thinking: "先想一步" } },
  ])
  assert.equal(probe.rows.length, 1)
  const row = probe.rows[0]
  assert.ok(row)
  const blocks = findAll(row, "disclosure")
  assert.equal(blocks.length, 1, "the answer owns one reasoning block")
  const block = blocks[0]
  assert.ok(block)
  const body = findAll(row, "row-body")[0]
  assert.ok(body)
  assert.deepEqual(body.children, [block], "the reasoning sits above the answer it belongs to")
  assert.deepEqual(findAll(block, "thinking-label").map((node) => node.textContent), ["查看思考"])
  assert.deepEqual(findAll(block, "thinking-text").map((node) => node.textContent), ["先想一步"])
  const toggles = findAll(block, "thinking-title")
  assert.equal(toggles.length, 1)
  const toggle = toggles[0]
  assert.ok(toggle)
  assert.equal(toggle.getAttribute("aria-expanded"), "false", "a history block rests folded")
  assert.equal(block.getAttribute("data-disclosure-open"), "", "a folded block carries no open state")
  assert.equal(block.getAttribute("data-reader-open"), "", "a folded block wears no reader cap")
  assert.match(String(toggle.innerHTML), /data-icon-name="chevron-right"/)
  toggle.click()
  assert.equal(toggle.getAttribute("aria-expanded"), "true", "a history block opens on click")
  assert.equal(block.getAttribute("data-disclosure-open"), "true")
  assert.equal(block.getAttribute("data-reader-open"), "true")
  toggle.click()
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(block.getAttribute("data-disclosure-open"), "false")
})

test("a replayed message without reasoning paints no thinking block", () => {
  const probe = rebuildTimeline([
    { seq: 1, ts: "2026-11-27T09:41:00.000Z", type: "assistant_message", data: { text: "答案" } },
    { seq: 2, ts: "2026-11-27T09:41:00.000Z", type: "assistant_message", data: { text: "答案", thinking: "" } },
  ])
  assert.equal(probe.rows.length, 2, "the answers still paint, so the zero below is not vacuous")
  assert.deepEqual(probe.rows.flatMap((row) => findAll(row, "disclosure")), [], "a missing or empty reasoning adds no block")
  assert.deepEqual(probe.rows.flatMap((row) => findAll(row, "thinking")), [])
})

test("a message that lands under a live block paints one reasoning block in the unified assistant row", () => {
  const live = new FakeNode("div")
  live.className = "row row-agent row-thinking"
  const probe = rebuildTimeline(
    [{ seq: 1, ts: "2026-11-27T09:41:00.000Z", type: "assistant_message", data: { text: "答案", thinking: "先想一步" } }],
    live,
  )
  assert.equal(probe.rows.length, 1)
  assert.equal(probe.rows.flatMap((row) => findAll(row, "disclosure")).length, 1)
  assert.deepEqual(probe.rows.flatMap((row) => findAll(row, "thinking-text")).map((node) => node.textContent), ["先想一步"])
})

const TIMELINE_WIPES = [
  { pattern: /clearThinking/, name: "clearThinking" },
  { pattern: /els\.rows\.innerHTML/, name: "els.rows.innerHTML" },
  { pattern: /els\.rows\.replaceChildren/, name: "els.rows.replaceChildren" },
  { pattern: /state\.rows\s*=\s*\[\s*\]/, name: "state.rows = []" },
]

test("there is no reset: nothing wipes the timeline, and a reset must solve every state it owns before it may clear a block", () => {
  const found = TIMELINE_WIPES.filter(({ pattern }) => pattern.test(appJs)).map(({ name }) => name)
  assert.deepEqual(
    found,
    [],
    `app.js wipes the timeline (${found.join(", ")}); a reset also has to rebuild state.tools, state.pendingEl, state.partialEl, state.oldest and state.since, so it is a feature, not a one-line clear`,
  )
})

test("reasoning that resumes after the answer folded the block brings the live line back", () => {
  const ui = harness()
  ui.think("先想想")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  assert.equal(node.phase, "thinking")

  ui.answer("答案的前半")
  ui.sync()
  ui.advance(1000)
  assert.equal(node.phase, "settled")
  assert.equal(node.toggle.hidden, false)

  ui.answer("")
  ui.think("下一步的推理")
  ui.sync()
  ui.pump()
  assert.equal(ui.node(), node, "the same block resumes instead of duplicating")
  assert.equal(node.label.textContent, "思考中")
  assert.equal(node.phase, "thinking")
  assert.equal(node.liveEl.hidden, false)
  assert.equal(node.toggle.hidden, true)
  assert.equal(ui.blocks().length, 1)
})

test("a block the reader closed stays closed when more reasoning arrives", () => {
  const ui = harness()
  ui.think("先想想")
  ui.sync()
  ui.pump()
  ui.node()?.toggle.click()
  ui.node()?.toggle.click()
  assert.equal(ui.open(), false, "the reader folded it")

  ui.think("更多推理")
  ui.sync()
  ui.pump()
  assert.equal(ui.open(), false, "a reader's fold outranks the stream")
  assert.equal(ui.node()?.text.textContent, "更多推理", "but the reasoning still lands in the block")
})

test("the block keeps its place when a step lands between it and the answer", () => {
  const ui = harness()
  ui.think("先看看题目")
  ui.sync()
  ui.pump()
  ui.assistant()
  assert.deepEqual(ui.order(), ["row row-agent row-thinking", "row row-agent"])

  const bubble = new FakeNode("div")
  bubble.className = "row row-agent row-partial"
  ui.rows.appendChild(bubble)
  ui.state.partialEl = { row: bubble }
  ui.sync()
  assert.deepEqual(
    ui.order(),
    ["row row-agent row-thinking", "row row-agent", "row row-agent row-partial"],
    "the answer arrives under the step and the block stays where the turn began",
  )
})

test("a thinking delta reaches the block without waiting for a poll", () => {
  const deltaSource = sliceFrom("function applyStreamDelta", "function applyStreamTurn")
  const turnSource = sliceFrom("function applyStreamTurn", "function streamPayload")
  const applyTurnSource = sliceFrom("function applyTurn(turn)", "function applyMemoryMeta")
  assert.match(deltaSource, /syncThinking\(\)/)
  assert.match(turnSource, /syncRunPanel\(\)/, "a phase frame refreshes the panel, the bubble and the block together")
  assert.match(applyTurnSource, /partialHold\.release\(/, "a new turn lets go of the answer the previous turn left on screen")
  const syncSource = sliceFrom("function syncThinking()", "\nexport {")
  assert.doesNotMatch(syncSource, /rowFollows/, "a placed block is never moved, so nothing has to ask what follows it")
  assert.match(syncSource, /if \(node\.row\.parentNode !== els\.rows\) \{/)
  assert.match(syncSource, /orderPlaceRow\(state, els\.rows, node\.row\)/)
  assert.match(syncSource, /const live = thinkingLivePhase\(turn\) && streamingText\(\) === ""/, "only a thinking phase with no text streaming holds the block live")
})

test("the assistant message path never removes the block", () => {
  assert.equal(/clearThinking\(/.test(appendSource), false, "an assistant message may not delete the reasoning")
  assert.equal(/\.row\.remove\(\)/.test(appendSource), false)
  assert.match(appendSource, /clearPartial\(true\)/)
  assert.match(thinkingSource, /THINKING_LABEL_SETTLED/)
})

test("a mid-turn reset settles the old block and the next reasoning opens a new one", () => {
  const ui = harness()
  ui.begin("2026-11-27T09:40:00.000Z", "第一次尝试的想法")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)

  ui.begin("2026-11-27T09:40:00.000Z", "")
  ui.sync()
  assert.equal(ui.node(), null, "the reset detaches the emptied block")
  assert.equal(node.foldLabel.textContent, "查看思考")
  assert.equal(node.text.textContent, "第一次尝试的想法", "the settled block keeps its own reasoning")
  assert.equal(ui.blocks().length, 1, "the settled block stays in the timeline")

  ui.begin("2026-11-27T09:40:00.000Z", "重试后的想法")
  ui.sync()
  ui.pump()
  const second = ui.node()
  assert.ok(second)
  assert.notEqual(second, node)
  assert.equal(ui.blocks().length, 2)
  assert.equal(second.text.textContent, "重试后的想法")
  assert.equal(second.label.textContent, "思考中")
})

test("a thinking title click invalidates the pill anchor through the disclosure", () => {
  const ui = harness()
  ui.think("想一想")
  ui.sync()
  ui.pump()
  const before = ui.rowToggles()
  ui.node()?.toggle.click()
  assert.equal(ui.rowToggles(), before + 1, "the click reaches the same invalidation the rows toggle listener runs")
  ui.node()?.toggle.click()
  assert.equal(ui.rowToggles(), before + 2)
})

test("streaming growth follows only while the reader is near the bottom", () => {
  const ui = harness()
  ui.timeline.scrollHeight = 1000
  ui.timeline.clientHeight = 100
  ui.timeline.scrollTop = 990
  ui.think("第一段")
  ui.sync()
  assert.equal(ui.stickCalls(), 1, "growth at the bottom schedules the pin")
  ui.pump()
  ui.timeline.scrollTop = 400
  ui.think("第一段第二段")
  ui.sync()
  assert.equal(ui.stickCalls(), 1, "growth after the reader scrolled up does not steal the scrollbar")
  ui.timeline.scrollTop = 880
  ui.think("第一段第二段第三段")
  ui.sync()
  assert.equal(ui.stickCalls(), 2, "growth within forty pixels of the bottom follows again")
})


test("a retry reset discards the partial live block before the complete attempt streams", () => {
  const ui = harness()
  const startedAt = "2026-11-27T09:40:00.000Z"
  ui.begin(startedAt, "第一版 半段思考")
  ui.sync()
  ui.pump()
  assert.equal(ui.blocks().length, 1)
  assert.equal(ui.text(), "第一版 半段思考")

  ui.discardThinking()
  ui.begin(startedAt, "")
  ui.sync()
  assert.equal(ui.node(), null)
  assert.equal(ui.blocks().length, 0, "the abandoned retry attempt leaves no block behind")

  ui.begin(startedAt, "第一版 半段思考 完整版")
  ui.sync()
  ui.pump()
  assert.equal(ui.blocks().length, 1, "the retry shows exactly one thinking block")
  assert.equal(ui.text(), "第一版 半段思考 完整版")
})

test("a settled live block still owns its history message and upgrades a partial prefix", () => {
  const ui = harness()
  const startedAt = "2026-11-27T09:40:00.000Z"
  ui.begin(startedAt, "部分思考")
  ui.sync()
  ui.pump()
  const node = ui.node()
  assert.ok(node)
  ui.endTurn()
  ui.sync()
  assert.equal(ui.node(), null)
  assert.equal(ui.blocks().length, 1)

  const claimed = ui.claimLiveThinking("部分思考完整版", Date.parse("2026-11-27T09:41:00.000Z"))
  assert.equal(claimed, node, "the settled block matches the persisted assistant message")
  assert.equal(node.text.textContent, "部分思考完整版", "the block shows the complete reasoning")
  assert.equal(ui.blocks().length, 1)
})

test("applyStreamDelta drops the live block on retry resets and keeps it on step resets", () => {
  const deltaSource = sliceFrom("function applyStreamDelta", "function applyStreamTurn")
  assert.match(deltaSource, /data\.resetReason !== "step"\) discardThinking\(\)/)
  assert.match(deltaSource, /discardThinking\(\)/)
})
