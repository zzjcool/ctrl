import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { absorbMarkers } from "../../src/web/public/composer-attach.js"
import { appSources } from "./app-source.ts"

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

const panelSource = `${sliceFrom(pendingModule, "const TURN_PHASES = {", "\nexport {")}\n${sliceFrom(appJs, "function queuedMessages(", "function optimisticUserRows()")}`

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

interface PanelHarness {
  state: { turn: Record<string, unknown>; queued: string[]; sending: boolean }
  els: {
    runPanel: PanelEl
    statusTitle: PanelEl
    statusClock: PanelEl
    statusRate: PanelEl
    timer: PanelEl
    queueBar: PanelEl
    queueCount: PanelEl
    queueText: PanelEl
    input: PanelEl & { focus: () => void }
  }
  sent: string[]
  sync: () => void
  enqueue: (text: string) => void
  restore: () => boolean
  flush: () => boolean
  stop: () => void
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

function panelDocEl(tag: string, className?: string, text?: string): PanelEl {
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
  const state = { turn: { running: false } as Record<string, unknown>, queued: [] as string[], sending: false }
  const els = {
    runPanel: { ...panelEl(), hidden: true },
    statusTitle: panelEl(),
    statusClock: { ...panelEl(), hidden: true },
    statusRate: { ...panelEl(), hidden: true },
    timer: panelEl(),
    queueBar: { ...panelEl(), hidden: true },
    queueCount: panelEl(),
    queueText: panelEl(),
    input: inputEl(focuses),
  }
  const sent: string[] = []
  const fakeWindow = {
    setInterval: () => 1,
    clearInterval: () => {},
  }
  const factory = new Function(
    "state",
    "els",
    "window",
    "syncPartial",
    "syncThinking",
    "updateComposer",
    "sendMessage",
    "autosize",
    "stopWork",
    "el",
    "iconMarkup",
    "absorbMarkers",
    `${panelSource}\nreturn { syncRunPanel, enqueueMessage, dequeueMessage, clearQueue, restoreQueued, flushQueue, stopFromComposer, pendingElapsedOf }`,
  ) as (...args: unknown[]) => {
    syncRunPanel: () => void
    enqueueMessage: (text: string) => void
    dequeueMessage: (text: string) => boolean
    clearQueue: () => boolean
    restoreQueued: () => boolean
    flushQueue: () => boolean
    stopFromComposer: () => void
    pendingElapsedOf: (turn: Record<string, unknown>, now: number) => string
  }
  const api = factory(
    state,
    els,
    fakeWindow,
    () => {},
    () => {},
    () => {},
    (text: string) => {
      sent.push(text)
    },
    () => {},
    () => {
      sent.push("stop")
    },
    panelDocEl,
    () => "",
    absorbMarkers,
  )
  return {
    state,
    els,
    sent,
    sync: () => api.syncRunPanel(),
    enqueue: (text) => api.enqueueMessage(text),
    restore: () => api.restoreQueued(),
    flush: () => api.flushQueue(),
    stop: () => api.stopFromComposer(),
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

test("the panel is one hairline away from the input and states where it lives", () => {
  assert.equal(declaredValue(".run-panel", "border-bottom"), "1px solid var(--line)", "one 1px hairline separates status from input")
  assert.equal(declaredValue(".run-panel", "min-height"), "38px", "the row is 38px: a 30px stop control in two 4px bands")
  assert.equal(declaredValue(".stop-button", "min-height"), "30px")
  assert.equal(declaredValue(".stop-button", "margin-left"), "auto", "the stop control ends the row")
  assert.equal(declaredValue(".run-panel", "gap"), "var(--space-2)")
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
  assert.equal(ui.els.statusTitle.textContent, "正在写正文", "the words are the server's phase, not a scripted clock")
  assert.equal(ui.els.runPanel.dataset.phase, "writing")
  assert.equal(ui.els.statusClock.hidden, false)
  assert.equal(ui.els.timer.textContent, "0s")

  ui.state.turn = { running: true, startedAt: new Date().toISOString(), phase: "tool", tool: "recall" }
  ui.sync()
  assert.equal(ui.els.statusTitle.textContent, "正在调用 recall")
  assert.equal(ui.els.runPanel.dataset.tool, "recall")

  ui.state.turn = { running: false }
  ui.sync()
  assert.equal(ui.els.runPanel.hidden, true, "the panel leaves with the turn")
  assert.equal(ui.els.runPanel.dataset.phase, undefined, "no stale phase rides on the hidden panel")
  assert.equal(ui.els.timer.textContent, "")
})

test("a turn that never reported a start draws no clock and no dangling separator", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true, phase: "waiting" }
  ui.sync()
  assert.equal(ui.els.statusTitle.textContent, "等模型返回")
  assert.equal(ui.els.statusClock.hidden, true, "the dot and the timer leave together")
  assert.equal(ui.els.timer.textContent, "")
})

test("the rate only appears once a generating window exists", () => {
  const ui = panelHarness()
  ui.state.turn = {
    running: true,
    startedAt: new Date().toISOString(),
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.sync()
  assert.equal(ui.els.statusRate.textContent, "· 38 tok/s")
  assert.equal(ui.els.statusRate.hidden, false)

  ui.state.turn = { running: true, startedAt: new Date().toISOString(), phase: "waiting" }
  ui.sync()
  assert.equal(ui.els.statusRate.textContent, "")
  assert.equal(ui.els.statusRate.hidden, true, "an empty reading takes no gap in the row")
})

test("a message sent while the turn runs waits in the bar instead of being lost", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("再看一眼日志")
  assert.deepEqual(ui.state.queued, ["再看一眼日志"])
  assert.equal(ui.els.queueBar.hidden, false)
  assert.equal(ui.els.queueCount.textContent, "排队 1 条")
  assert.deepEqual(queueLines(ui), ["再看一眼日志"])
})

test("a second message joins the first instead of replacing it", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("第一条")
  ui.enqueue("第二条")
  assert.deepEqual(ui.state.queued, ["第一条", "第二条"], "the queue keeps every line in the order it was typed")
  assert.equal(ui.els.queueCount.textContent, "排队 2 条")
  assert.deepEqual(queueLines(ui), ["第一条", "第二条"], "one row per message, no line folded into another")
})

test("the send path queues instead of stopping, and clears the draft it queued", () => {
  const send = sliceFrom(appJs, "async function sendMessage(", "async function abortTurn(")
  assert.match(send, /if \(state\.turn && state\.turn\.running\) \{/, "a running turn is checked before the POST")
  assert.match(send, /enqueueMessage\(text\)/, "the text goes to the queue")
  assert.match(send, /els\.input\.value = ""/, "the draft is emptied once it is queued")
  assert.equal(/stopWork\(/.test(send), false, "sending never stops the turn any more")
})

test("the end of the turn sends the queued line by itself", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("排队那条")
  ui.state.turn = { running: false }
  assert.equal(ui.flush(), true)
  assert.deepEqual(ui.sent, ["排队那条"], "the queued line is what goes out")
  assert.deepEqual(ui.state.queued, [])
  assert.equal(ui.els.queueBar.hidden, true)
})

test("a flush never fires into a turn that is still running", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("别急")
  assert.equal(ui.flush(), false)
  assert.deepEqual(ui.sent, [])
  assert.deepEqual(ui.state.queued, ["别急"], "the line keeps waiting")
})

test("nothing queued means nothing to flush and no empty bar", () => {
  const ui = panelHarness()
  ui.sync()
  assert.equal(ui.flush(), false)
  assert.equal(ui.restore(), false, "there is nothing to give back")
  assert.deepEqual(ui.sent, [])
  assert.equal(ui.els.queueBar.hidden, true)
  assert.deepEqual(queueLines(ui), [])
})

test("cancelling puts the line back under the draft, on its own line", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("第二句")
  ui.els.input.value = "第一句"
  assert.equal(ui.restore(), true)
  assert.equal(ui.els.input.value, "第一句\n第二句", "the draft is kept and the queue lands under it")
  assert.deepEqual(ui.state.queued, [])
  assert.equal(ui.els.queueBar.hidden, true)

  ui.enqueue("只有这句")
  ui.els.input.value = ""
  ui.restore()
  assert.equal(ui.els.input.value, "只有这句", "an empty draft takes the text without a leading newline")
})

test("the stop control gives the queue back before it aborts", () => {
  const ui = panelHarness()
  ui.state.turn = { running: true }
  ui.enqueue("留着")
  ui.stop()
  assert.deepEqual(ui.sent, ["stop"], "the abort is what the control asks for")
  assert.deepEqual(ui.state.queued, [], "a stop does not fire the queue into the next turn")
  assert.equal(ui.els.input.value, "留着", "the queued words wait in the input instead of vanishing")
})

test("the stop button is its own control in the panel, wired to the abort", () => {
  const box = composerBox()
  assert.match(box, /id="run-panel"[\s\S]*id="stop-button"[^>]*>停止</, "the panel carries a text stop control")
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
  assert.match(design, /The row is 38px/)
  assert.match(design, /it shifts the input by one row/)
})
