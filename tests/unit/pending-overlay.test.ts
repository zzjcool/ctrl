import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { absorbMarkers } from "../../src/web/public/composer-attach.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const pendingModule = readFileSync(path.join(repoRoot, "src/web/public/pending.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

function declarationsOf(selector: string): string[] {
  const found: string[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(styles); match; match = rule.exec(styles)) {
    const selectors = match[1].split(",").map((entry) => entry.replace(/\s+/g, " ").trim())
    if (!selectors.includes(selector)) continue
    found.push(match[2].replace(/\s+/g, " ").trim())
  }
  return found
}

function declaredValue(selector: string, property: string): string | undefined {
  for (const declarations of declarationsOf(selector)) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declarations)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

function composerBox(): string {
  const start = html.indexOf('<div class="composer-box" id="composer-box">')
  assert.ok(start >= 0, "index.html draws one composer box")
  const end = html.indexOf('<span class="composer-hint"', start)
  assert.ok(end > start, "the composer box holds the hint")
  return html.slice(start, end)
}

const queueModule = readFileSync(path.join(repoRoot, "src/web/public/composer-queue.js"), "utf8")
const storeJs = readFileSync(path.join(repoRoot, "src/web/public/store.js"), "utf8")
const panelSource = `${sliceFrom(pendingModule, "const TURN_PHASES = {", "\nexport {")}\n${queueSource()}`

interface PanelEl {
  hidden: boolean
  textContent: string
  value: string
  dataset: Record<string, string>
  children: PanelEl[]
  className: string
  type: string
  title: string
  innerHTML: string
  click: () => void
  appendChild: (node: PanelEl) => PanelEl
  replaceChildren: (...nodes: PanelEl[]) => void
  setAttribute: (name: string, value: string) => void
  addEventListener: (type: string, run: () => void) => void
}

function balanced(source: string, open: number): string {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(open, index + 1)
  }
  assert.fail("the block never closes")
}

function queueFunction(name: string): string {
  const marker = `function ${name}(`
  const at = queueModule.indexOf(marker)
  assert.ok(at >= 0, `composer-queue.js is missing ${name}`)
  const start = at >= 6 && queueModule.slice(at - 6, at) === "async " ? at - 6 : at
  return queueModule.slice(start, queueModule.indexOf("{", at) + balanced(queueModule, queueModule.indexOf("{", at)).length)
}

function queueSource(): string {
  const names = ["inboxItems", "inboxItemView", "applyInbox", "queueRow", "queueFocusKey", "queueFocusRestore", "renderQueue", "cancelInboxItem", "restoreQueued", "stopFromComposer", "pendingElapsedOf"]
  const parts = names.filter((name) => queueModule.includes(`function ${name}(`)).map(queueFunction)
  return [`const INBOX_PATH = "/inbox"`, `let queueRenderSignature = ""`, `let refreshInbox = () => {}`, ...parts].join("\n\n")
}

interface PanelHarness {
  state: { turn: Record<string, unknown>; inbox?: Record<string, unknown>; sending: boolean }
  els: {
    runPanel: PanelEl
    statusTitle: PanelEl
    statusDetail: PanelEl
    statusContext: PanelEl
    statusClock: PanelEl
    timer: PanelEl
    turnClock: PanelEl
    turnTimer: PanelEl
    queueBar: PanelEl
    queueCount: PanelEl
    queueText: PanelEl
    input: PanelEl & { focus: () => void }
  }
  calls: string[]
  sync: () => void
  apply: (data: unknown) => boolean
  render: () => void
  cancel: (seq: number) => Promise<boolean>
  restore: () => Promise<boolean>
  stop: () => Promise<void>
  elapsed: (turn: Record<string, unknown>, now: number) => string
}

function panelEl(): PanelEl {
  const node: PanelEl = {
    hidden: false,
    textContent: "",
    value: "",
    dataset: {},
    children: [],
    className: "",
    type: "",
    title: "",
    innerHTML: "",
    click: () => {},
    appendChild: (child) => {
      node.children.push(child)
      return child
    },
    replaceChildren: (...next) => {
      node.children = next
    },
    setAttribute: () => {},
    addEventListener: (type, run) => {
      if (type === "click") node.click = run
    },
  }
  return node
}

function panelDocEl(_tag: string, className?: string, text?: string): PanelEl {
  const node = panelEl()
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function queueLines(ui: PanelHarness): string[] {
  return ui.els.queueText.children.map((row) => row.children[0]?.textContent ?? "")
}

function inputEl(focuses: { count: number }): PanelEl & { focus: () => void } {
  return {
    ...panelEl(),
    value: "",
    focus: () => {
      focuses.count += 1
    },
  }
}

function panelHarness(): PanelHarness {
  const focuses = { count: 0 }
  const state: PanelHarness["state"] = { turn: { running: false }, sending: false }
  const els = {
    runPanel: { ...panelEl(), hidden: true },
    statusTitle: panelEl(), statusDetail: { ...panelEl(), hidden: true }, statusContext: { ...panelEl(), hidden: true },
    statusClock: { ...panelEl(), hidden: true },
    timer: panelEl(),
    turnClock: { ...panelEl(), hidden: true },
    turnTimer: panelEl(),
    queueBar: { ...panelEl(), hidden: true },
    queueCount: panelEl(),
    queueText: panelEl(),
    input: inputEl(focuses),
  }
  const calls: string[] = []
  const fakeWindow = { setInterval: () => 1, clearInterval: () => {} }
  const factory = new Function(
    "state",
    "els",
    "window",
    "api",
    "toast",
    "messageOf",
    "syncPartial",
    "syncThinking",
    "updateComposer",
    "autosize",
    "stopWork",
    "el",
    "iconMarkup",
    "absorbMarkers",
    `${panelSource}\nreturn { syncRunPanel, applyInbox, renderQueue, cancelInboxItem, restoreQueued, stopFromComposer, pendingElapsedOf }`,
  )
  const api = factory(
    state,
    els,
    fakeWindow,
    async (path: string, options?: { method?: string }) => {
      calls.push(`${options?.method ?? "GET"} ${path}`)
      return {}
    },
    () => {},
    () => "",
    () => {},
    () => {},
    () => {},
    () => {},
    () => {
      calls.push("stop")
    },
    panelDocEl,
    () => "",
    absorbMarkers,
  ) as {
    syncRunPanel: () => void
    applyInbox: (data: unknown) => boolean
    renderQueue: () => void
    cancelInboxItem: (seq: number) => Promise<boolean>
    restoreQueued: () => Promise<boolean>
    stopFromComposer: () => void
    pendingElapsedOf: (turn: Record<string, unknown>, now: number) => string
  }
  return {
    state,
    els,
    calls,
    sync: () => api.syncRunPanel(),
    apply: (data) => api.applyInbox(data),
    render: () => api.renderQueue(),
    cancel: (seq) => api.cancelInboxItem(seq),
    restore: () => api.restoreQueued(),
    stop: async () => {
      api.stopFromComposer()
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    elapsed: api.pendingElapsedOf,
  }
}

test("the run panel is the composer box's first child, inside the box and in the flow", () => {
  const box = composerBox()
  const panel = box.indexOf('<div class="run-panel" id="run-panel" hidden>')
  assert.ok(panel > 0, "index.html ships the panel statically, so its DOM order is stable")
  const line = box.indexOf('class="composer-line"')
  assert.ok(line > panel, "the panel sits above the input row inside the same box")
  assert.equal(box.slice(0, panel).includes('class="run-panel"'), false, "the panel is the box's first child")

  assert.equal(declaredValue(".run-panel", "position"), undefined, "nothing positions the panel: it takes its own row")
  assert.equal(styles.includes(".row-pending"), false, "the floating line is gone with its rules")
  assert.equal(declaredValue(".run-panel", "pointer-events"), undefined, "the panel is a row now, so it takes the pointer again")
  assert.equal(styles.includes("calc(100% + var(--space-2))"), false, "no rule measures the panel against the top of the box")

  assert.equal(declaredValue(".run-panel", "grid-row"), "1", "the panel owns the box's first row")
  assert.equal(declaredValue(".composer-line", "grid-row"), "2", "the input row follows it")
  assert.equal(declaredValue(".queue-bar", "grid-row"), "3", "the queue waits under the input")
  assert.equal(declaredValue(".composer-box", "position"), "relative", "the box still anchors the floating toolbar")
})

test("the status detail and context sit between the title and the clock and stay hidden while idle", () => {
  const box = composerBox()
  const title = box.indexOf('id="status-title"')
  const detail = box.indexOf('id="status-detail"')
  const context = box.indexOf('id="status-context"')
  const clock = box.indexOf('id="status-clock"')
  assert.ok(title > 0 && detail > title && context > detail && clock > context, "the detail and context follow the title and precede the clock")
  assert.equal(box.includes('<span class="status-detail" id="status-detail" hidden></span>'), true, "the detail ships hidden between the nodes")
  assert.equal(box.includes('<span class="status-context" id="status-context" hidden></span>'), true, "the context ships hidden beside the detail")
  assert.match(storeJs, /statusDetail: document\.getElementById\("status-detail"\)/, "store.js resolves the detail the page draws")
  assert.match(storeJs, /statusContext: document\.getElementById\("status-context"\)/, "store.js resolves the context cell")
  assert.match(appJs, /attachRollingText\(els\.statusContext\)/, "the context cell shares the rolling numbers")

  const ui = panelHarness()
  ui.sync()
  assert.equal(ui.els.statusDetail.hidden, true, "an idle turn shows no detail")
  assert.equal(ui.els.statusDetail.textContent, "")
  assert.equal(ui.els.statusContext.hidden, true, "an idle turn shows no context")
  assert.equal(ui.els.statusContext.textContent, "")

  ui.state.turn = { running: true, startedAt: new Date().toISOString(), phase: "waiting", detail: "准备上下文", step: 2, contextTokens: 205_000 }
  ui.sync()
  assert.equal(ui.els.statusDetail.hidden, false)
  assert.equal(ui.els.statusDetail.textContent, "第2步 · 准备上下文")
  assert.equal(ui.els.statusDetail.title, "第2步 · 准备上下文 · 上下文 205k", "the full detail survives in its title when the row clips")
  assert.equal(ui.els.statusContext.hidden, false)
  assert.equal(ui.els.statusContext.textContent, "上下文 205k")

  ui.state.turn = { running: false }
  ui.sync()
  assert.equal(ui.els.statusDetail.hidden, true, "the detail leaves with the turn")
  assert.equal(ui.els.statusDetail.textContent, "")
  assert.equal(ui.els.statusDetail.title, "")
  assert.equal(ui.els.statusContext.hidden, true, "the context leaves with the turn")
  assert.equal(ui.els.statusContext.textContent, "")
  assert.equal(ui.els.statusContext.title, "")
})

test("nothing draws a rule between the panel and the input; space and the phone field's fill set them apart", () => {
  assert.equal(declaredValue(".run-panel", "border-bottom"), undefined, "no hairline: space separates status from input")
  assert.equal(declaredValue(".composer-line", "border-top"), undefined, "and the input row does not draw it either")
  const phone = styles.slice(styles.indexOf("@media (max-width: 900px) {"))
  assert.match(
    phone,
    /\.composer \.composer-line \{\s*margin: var\(--space-1\);\s*border-radius: var\(--radius-md\);\s*background: color-mix\(in srgb, var\(--fg\) 5%, var\(--surface-soft\)\);/,
    "below 900px the field's own 4px margin and 5% fill keep it off the panel",
  )
  assert.match(
    styles,
    /--space-run-row-height:\s*28px;\s*--space-run-row-line:\s*20px;\s*--space-run-row-pad-y:\s*var\(--space-1\);\s*--space-run-row-pad-x:\s*var\(--space-3\);\s*--space-run-row-gap:\s*var\(--space-1\);\s*--space-run-time-width:\s*calc\(1ch \* 7\);/,
    "the row tokens are declared once: 28px high over a 20px line with 4px vertical padding and one 7ch clock slot",
  )
  assert.equal(declaredValue(".run-panel", "height"), "var(--space-run-row-height)", "the row consumes the shared height token")
  assert.equal(declaredValue(".run-panel", "min-height"), "var(--space-run-row-height)", "the row keeps the same floor")
  assert.equal(declaredValue(".run-panel", "line-height"), "var(--space-run-row-line)", "the row consumes the shared line box")
  assert.equal(declaredValue(".run-panel", "padding"), "var(--space-run-row-pad-y) var(--space-run-row-pad-x)")
  assert.equal(declaredValue(".stop-button", "min-height"), "32px")
  assert.equal(declaredValue(".stop-button", "width"), "32px")
  assert.equal(declaredValue(".stop-button", "margin-left"), "auto", "the stop control is pinned to the row's right end")
  assert.equal(declaredValue(".status-clock", "margin-left"), undefined, "the status cells never stretch a gap")
  assert.equal(declaredValue(".timer", "width"), "var(--space-run-time-width)", "one fixed clock slot absorbs every duration length")
  assert.equal(declaredValue(".run-panel", "gap"), "var(--space-run-row-gap)")
  assert.match(declaredValue(".composer-box", "border-radius") ?? "", /var\(--radius-lg\)/, "the fused box takes the panel radius")
  assert.match(declaredValue(".composer-box", "box-shadow") ?? "", /var\(--shadow-overlay\)/, "the box floats on the transcript's shadow token")
})

test("the spinner spins on a token period and the off switch stands it still", () => {
  assert.equal(declaredValue(".spinner", "width"), "12px")
  assert.equal(declaredValue(".spinner", "height"), "12px")
  assert.equal(declaredValue(".spinner", "border"), "1.5px solid var(--line)")
  assert.equal(declaredValue(".spinner", "border-top-color"), "var(--fg-muted)")
  assert.equal(declaredValue(".spinner", "animation"), "spin var(--motion-spin) linear infinite")
  assert.match(styles, /@keyframes spin \{\s*to \{\s*transform: rotate\(360deg\);/, "the ring turns a full circle")

  const reduceAt = styles.indexOf("@media (prefers-reduced-motion: reduce)")
  assert.ok(reduceAt > 0, "styles.css carries the off switch")
  const off = styles.slice(reduceAt)
  assert.match(off, /\* \{\s*animation-duration: 1ms !important;/, "the universal off switch covers the ring")
  assert.equal(/\.spinner \{[^}]*animation: none/.test(off), false, "the ring is slowed to 1ms, not reset to 0s")
})

test("idle hides the whole panel and running fills it from the real turn", () => {
  const ui = panelHarness()
  ui.sync()
  assert.equal(ui.els.runPanel.hidden, true, "no turn, no panel")
  assert.equal(ui.els.statusTitle.textContent, "")

  ui.state.turn = { running: true, startedAt: new Date().toISOString(), phase: "writing", tool: "" }
  ui.sync()
  assert.equal(ui.els.runPanel.hidden, false)
  assert.equal(ui.els.statusTitle.textContent, "生成中", "the words are the server's phase, not a scripted clock")
  assert.equal(ui.els.runPanel.dataset.phase, "writing")
  assert.equal(ui.els.statusClock.hidden, false)
  assert.equal(ui.els.timer.textContent, "0s")
  assert.equal(ui.els.turnClock.hidden, true, "a single quantity is drawn once, with no label to tell apart")

  ui.state.turn = { running: true, startedAt: new Date().toISOString(), phase: "tool", tool: "recall" }
  ui.sync()
  assert.equal(ui.els.statusTitle.textContent, "调用 recall")
  assert.equal(ui.els.runPanel.dataset.tool, "recall")

  ui.state.turn = { running: false }
  ui.sync()
  assert.equal(ui.els.runPanel.hidden, true, "the panel leaves with the turn")
  assert.equal(ui.els.runPanel.dataset.phase, undefined, "no stale phase rides on the hidden panel")
  assert.equal(ui.els.timer.textContent, "")
  assert.equal(ui.els.turnTimer.textContent, "", "the turn clock leaves with the panel")
})

test("a turn that never reported a start draws no clock and no dangling separator", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true, phase: "waiting" }
  ui.sync()
  assert.equal(ui.els.statusTitle.textContent, "等模型")
  assert.equal(ui.els.statusClock.hidden, true, "the dot and the timer leave together")
  assert.equal(ui.els.timer.textContent, "")
})

test("the composer run panel carries no tok/s reading while the status bar keeps its own", () => {
  const box = composerBox()
  assert.equal(box.includes('id="status-rate"'), false, "the composer run panel draws no per-turn speed cell")
  assert.equal(box.includes("tok/s"), false, "the run panel markup carries no tok/s text")
  assert.equal(box.includes("≈"), false, "the run panel markup carries no approximation mark")
  assert.match(html, /id="status-speed"[^>]*>0 tok\/s</, "the status bar keeps its unified site speed reading")
  assert.match(appJs, /wireStatusDigits\(\[[^\]]*els\.speed/, "the status bar speed stays wired")
  assert.equal(pendingModule.includes("tok/s"), false, "the run panel script no longer formats tok/s")
  assert.equal(pendingModule.includes("≈"), false, "the run panel script no longer formats the approximation mark")
  assert.equal(pendingModule.includes("statusRate"), false, "the run panel script no longer paints a rate cell")
  assert.equal(storeJs.includes("status-rate"), false, "the page store holds no run-panel rate element")
  assert.equal(appJs.includes("els.statusRate"), false, "app.js no longer attaches a roll controller to a run-panel rate")

  const ui = panelHarness()
  ui.state.turn = {
    running: true,
    startedAt: new Date().toISOString(),
    phase: "thinking",
    step: 1,
    usage: { outputTokens: 297, generatingMs: 1000, steps: 1, live: true },
  }
  ui.sync()
  assert.equal(ui.els.runPanel.hidden, false)
  assert.equal(ui.els.statusTitle.textContent, "思考中")
  assert.equal(ui.els.statusDetail.textContent, "第1步")
  assert.equal(ui.els.timer.textContent, "0s")
  assert.equal(ui.els.statusClock.hidden, false)
  assert.equal("statusRate" in ui.els, false)
})

const INBOX = {
  items: [
    { seq: 12, ts: "2026-11-30T12:00:00.000Z", text: "再看一眼日志" },
    { seq: 13, ts: "2026-11-30T12:00:01.000Z", text: "顺便把状态贴出来" },
  ],
  pending: 2,
  limit: 8,
  consumedSeq: 11,
}

test("the queue bar draws what the server inbox holds", () => {
  const ui = panelHarness()
  assert.equal(ui.apply(INBOX), true, "the inbox view is the one source of the bar")
  ui.render()

  assert.equal(ui.els.queueBar.hidden, false)
  assert.equal(ui.els.queueCount.textContent, "排队 2 条")
  assert.deepEqual(queueLines(ui), ["再看一眼日志", "顺便把状态贴出来"], "one row per unconsumed message, in seq order")
  assert.deepEqual(ui.state.inbox, {
    items: INBOX.items,
    pending: 2,
    limit: 8,
    consumedSeq: 11,
  })
  assert.equal(ui.calls.length, 0, "drawing the bar never asks the server again")
})

test("an empty inbox draws no bar and no count", () => {
  const ui = panelHarness()
  ui.apply({ items: [], pending: 0, limit: 8, consumedSeq: 13 })
  ui.render()

  assert.equal(ui.els.queueBar.hidden, true, "nothing waiting means no bar")
  assert.equal(ui.els.queueCount.textContent, "")
  assert.deepEqual(queueLines(ui), [])
})

test("a row's remove control deletes that seq on the server", async () => {
  const ui = panelHarness()
  ui.apply(INBOX)
  ui.render()
  ui.els.queueText.children[1]?.children[1]?.click()

  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(ui.calls, ["DELETE /inbox/13"], "the row cancels the message it names, not the whole queue")
  assert.equal(ui.els.queueCount.textContent, "排队 1 条")
  assert.deepEqual(queueLines(ui), ["再看一眼日志"], "the row leaves as soon as the server takes the cancel")
})

test("cancelling puts every unconsumed line back under the draft", async () => {
  const ui = panelHarness()
  ui.apply(INBOX)
  ui.render()
  ui.els.input.value = "第一句"

  assert.equal(await ui.restore(), true)
  assert.equal(ui.els.input.value, "第一句\n再看一眼日志\n顺便把状态贴出来", "the draft keeps its place above the queue")
  assert.deepEqual(ui.calls, ["DELETE /inbox/12", "DELETE /inbox/13"], "every line is withdrawn from the server too")
  assert.equal(ui.els.queueBar.hidden, true)
})

test("an empty draft takes the queue without a leading newline", async () => {
  const ui = panelHarness()
  ui.apply({ items: [INBOX.items[0]], pending: 1, limit: 8, consumedSeq: 11 })
  ui.render()
  ui.els.input.value = ""

  await ui.restore()
  assert.equal(ui.els.input.value, "再看一眼日志")
})

test("nothing in the inbox means nothing to restore", async () => {
  const ui = panelHarness()
  ui.apply({ items: [], pending: 0, limit: 8, consumedSeq: 0 })
  ui.render()

  assert.equal(await ui.restore(), false, "there is nothing to give back")
  assert.deepEqual(ui.calls, [])
  assert.equal(ui.els.queueBar.hidden, true)
})

test("the stop control gives the inbox back before it aborts", async () => {
  const ui = panelHarness()
  ui.apply({ items: [INBOX.items[0]], pending: 1, limit: 8, consumedSeq: 11 })
  ui.render()
  ui.state.turn = { running: true }

  await ui.stop()
  assert.deepEqual(ui.calls, ["DELETE /inbox/12", "stop"], "the words come back out of the inbox before the turn is aborted")
  assert.equal(ui.els.input.value, "再看一眼日志")
})

test("the page keeps no queue of its own", () => {
  assert.equal(/queued: \[/.test(storeJs), false, "state carries no string array of pending sends")
  assert.equal(appJs.includes("enqueueMessage"), false, "nothing parks a send in browser memory")
  assert.equal(appJs.includes("flushQueue"), false, "nothing flushes a browser queue at the end of a turn")
  assert.match(queueModule, /const INBOX_PATH = "\/inbox"/, "the bar reads the inbox route")
  assert.match(queueModule, /method: "DELETE"/, "a row cancels its seq on the server")
})

test("DESIGN.md says the queue is the server's inbox", () => {
  assert.match(design, /The queue is the server's inbox, not the page's memory\./)
  assert.match(design, /nothing is queued in the browser\./)
})

test("the stop button is its own control in the panel, wired to the abort", () => {
  const box = composerBox()
  assert.match(box, /id="run-panel"[\s\S]*id="stop-button"[^>]*aria-label="停止"[^>]*title="停止"[^>]*><span class="icon" data-icon="stop"/, "the panel carries a fixed icon stop control with an accessible name and tooltip")
  assert.equal(box.indexOf('id="stop-button"') < box.indexOf('class="composer-line"'), true, "it sits above the input, not in the send button")
  assert.match(appJs, /els\.stopButton\.addEventListener\("click", \(\) => \{\s*stopFromComposer\(\)/, "the click runs the composer's own stop path")
  assert.equal(appJs.includes('"stop-mark"'), false, "the send button no longer carries a stop mark")
  assert.equal(styles.includes(".btn-send.is-stop"), false, "no rule switches the send button into a stop")
})

test("the composer box app.js reaches for is the one index.html draws", () => {
  assert.match(appJs, /composerBox: document\.getElementById\("composer-box"\)/)
  assert.match(appJs, /runPanel: document\.getElementById\("run-panel"\)/)
  assert.match(appJs, /queueBar: document\.getElementById\("queue-bar"\)/)
  const tag = /<div class="composer-box" id="composer-box">/.exec(html)
  assert.ok(tag !== null, "index.html ships one composer box carrying that id")
})

test("DESIGN.md states both rules this change implements", () => {
  assert.match(design, /That line does not live in the transcript\./)
  assert.match(design, /A reply in progress carries no clock\./)
  assert.match(design, /it is drawn once `assistant_message` has landed/)
})

test("DESIGN.md records the panel as the composer's own first row and the height it costs", () => {
  assert.match(design, /It is the composer's first row, inside the box and\s+above the input/)
  assert.match(design, /The row is 28px on desktop and 32px below 620px/)
  assert.match(design, /it shifts the input by one row/)
})
