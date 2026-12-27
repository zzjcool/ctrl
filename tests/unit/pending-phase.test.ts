import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { STREAM_TOPICS } from "../../src/web/public/stream.js"
import { TURN_PHASES } from "../../src/server/turns.ts"
import { turnView } from "../../src/server/ui-projection.ts"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const pendingModule = readFileSync(path.join(repoRoot, "src/web/public/pending.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `the module is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `the module is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const pendingSource = sliceModule(pendingModule, "const TURN_PHASES = {", "\nexport {")
const applyTurnSource = sliceFrom("function applyTurn(", "function applyMemoryMeta")
const streamSource = sliceFrom("function applyStreamDelta(", "function setStreamLive")

const POLL_CATCHUP_MS = 60

interface PanelEl {
  hidden: boolean
  textContent: string
  value: string
  dataset: Record<string, string>
  focus: () => void
}

interface Harness {
  state: Record<string, unknown>
  els: {
    runPanel: PanelEl
    statusTitle: PanelEl
    statusDetail: PanelEl & { title: string }
    statusContext: PanelEl & { title: string }
    statusClock: PanelEl
    statusRate: PanelEl
    timer: PanelEl
    turnClock: PanelEl
    turnTimer: PanelEl
    queueBar: PanelEl
    queueText: PanelEl
    input: PanelEl
  }
  polls: Array<{ wait: number; urgent: boolean }>
  frame: (bus: unknown) => void
  raw: (frame: unknown) => void
  syncPanel: () => void
  panelHidden: () => boolean
  title: () => string
  detail: () => string
  detailTitle: () => string
  detailHidden: () => boolean
  context: () => string
  contextHidden: () => boolean
  contextTitle: () => string
  timerText: () => string
  turnTimerText: () => string
  turnClockHidden: () => boolean
  clockHidden: () => boolean
  rate: () => string
  ratePresent: () => boolean
  phase: () => string
  advance: (ms: number) => void
  intervalCount: () => number
  phases: Record<string, { label: string }>
  discarded: () => number
}

function panelEl(): PanelEl {
  return { hidden: false, textContent: "", value: "", dataset: {}, focus: () => {} }
}

function harness(): Harness {
  const els = {
    runPanel: { ...panelEl(), hidden: true },
    statusTitle: panelEl(), statusDetail: { ...panelEl(), hidden: true, title: "" }, statusContext: { ...panelEl(), hidden: true, title: "" },
    statusClock: { ...panelEl(), hidden: true },
    statusRate: { ...panelEl(), hidden: true },
    timer: panelEl(),
    turnClock: { ...panelEl(), hidden: true }, turnTimer: panelEl(),
    queueBar: { ...panelEl(), hidden: true },
    queueText: panelEl(),
    input: panelEl(),
  }
  const state: Record<string, unknown> = {
    turn: { running: false },
    rows: [], stickToBottom: true,
  }
  let clock = Date.parse("2026-11-30T12:00:00.000Z")
  const intervals = new Map<number, { every: number; run: () => void }>()
  let nextInterval = 1
  const polls: Array<{ wait: number; urgent: boolean }> = []; let discarded = 0
  const frames: unknown[] = []
  const fakeWindow = {
    setInterval: (run: () => void, every: number) => {
      const id = nextInterval
      nextInterval += 1
      intervals.set(id, { every, run })
      return id
    },
    clearInterval: (id: number) => {
      intervals.delete(id)
    },
  }
  class FakeDate {
    constructor() {
      this.value = clock
    }

    value: number

    static now(): number {
      return clock
    }

    static parse(value: string): number {
      return Date.parse(value)
    }
  }

  const factory = new Function(
    "state",
    "els",
    "window",
    "syncPartial",
    "syncThinking",
    "updateComposer",
    "updateHead",
    "sendMessage",
    "autosize",
    "stopWork",
    "schedulePoll",
    "el",
    "iconMarkup",
    "Date",
    "STREAM_TOPICS",
    "POLL_CATCHUP_MS", "discardThinking",
    `const partialHold = { text: () => "", key: () => "", hold() {}, release: () => true }\nlet refreshInbox = () => {}\n${pendingSource}\n${applyTurnSource}\n${streamSource}\n` +
      "return { syncRunPanel, applyTurn, applyStreamFrame, TURN_PHASES }",
  ) as (...args: unknown[]) => {
    syncRunPanel: () => void
    applyTurn: (turn: unknown) => void
    applyStreamFrame: (frame: unknown) => void
    TURN_PHASES: Record<string, { label: string }>
  }

  const api = factory(
    state,
    els,
    fakeWindow,
    () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {},
    (wait: number, urgent = false) => {
      polls.push({ wait, urgent })
    },
    () => ({}),
    () => "",
    FakeDate,
    STREAM_TOPICS, POLL_CATCHUP_MS, () => { discarded += 1 },
  )

  return {
    state,
    els,
    polls, discarded: () => discarded,
    phases: api.TURN_PHASES,
    frame: (bus: unknown) => {
      frames.push(bus)
      api.applyStreamFrame(delivered(bus as { topic?: unknown }))
    },
    raw: (frame: unknown) => {
      api.applyStreamFrame(frame)
    },
    syncPanel: () => api.syncRunPanel(),
    panelHidden: () => els.runPanel.hidden,
    title: () => els.statusTitle.textContent,
    detail: () => els.statusDetail.textContent, detailTitle: () => els.statusDetail.title, detailHidden: () => els.statusDetail.hidden,
    context: () => els.statusContext.textContent, contextHidden: () => els.statusContext.hidden, contextTitle: () => els.statusContext.title,
    timerText: () => els.timer.textContent,
    turnTimerText: () => els.turnTimer.textContent,
    turnClockHidden: () => els.turnClock.hidden,
    clockHidden: () => els.statusClock.hidden,
    rate: () => els.statusRate.textContent,
    ratePresent: () => !els.statusRate.hidden,
    phase: () => els.runPanel.dataset.phase ?? "",
    advance: (ms: number) => {
      const target = clock + ms
      for (;;) {
        let due: { id: number; every: number; run: () => void } | null = null
        let dueAt = Number.POSITIVE_INFINITY
        for (const [id, entry] of intervals) {
          const at = clock + entry.every
          if (at > target) continue
          if (at < dueAt) {
            dueAt = at
            due = { id, ...entry }
          }
        }
        if (due === null) break
        clock = dueAt
        due.run()
      }
      clock = target
    },
    intervalCount: () => intervals.size,
  }
}

function busFrame(topic: string, data: unknown): { topic: string; at: string; data: unknown } {
  return { topic, at: "2026-11-30T12:00:00.000Z", data }
}

function delivered(bus: { topic?: unknown }): unknown {
  return { topic: bus.topic, at: 0, data: bus }
}

test("a stream delta arrives inside the bus envelope and still lands in the turn", () => {
  const ui = harness()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "half ", kind: "assistant" }))
  assert.equal((ui.state.turn as { partial?: string }).partial, "half ", "the token is not dropped one level down")
  assert.equal((ui.state.turn as { running?: boolean }).running, true)

  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "an answer", kind: "assistant" }))
  assert.equal((ui.state.turn as { partial?: string }).partial, "half an answer")

  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "想一下", kind: "thinking" }))
  assert.equal((ui.state.turn as { thinking?: string }).thinking, "想一下", "a thinking delta lands in thinking")
  assert.equal((ui.state.turn as { partial?: string }).partial, "half an answer", "thinking never lands in partial")

  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "", kind: "assistant", reset: true, resetReason: "retry" }))
  assert.equal((ui.state.turn as { partial?: string }).partial, "", "a reset empties the partial half")
  assert.equal((ui.state.turn as { thinking?: string }).thinking, "", "a reset empties the thinking half too")
  assert.equal((ui.state.turn as { running?: boolean }).running, true, "a reset keeps the turn running")
  assert.equal((ui.state.turn as { phase?: string }).phase, "writing", "a reset leaves the phase alone")
  assert.equal(ui.discarded(), 1, "a retry reset discards the stale live thinking block")
})

test("a step reset clears the streamed text without discarding the finished step block", () => {
  const ui = harness()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "想完了", kind: "thinking" }))
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "", kind: "assistant", reset: true, resetReason: "step" }))
  assert.equal((ui.state.turn as { thinking?: string }).thinking, "")
  assert.equal(ui.discarded(), 0, "a step boundary keeps the previous step's block")
})

test("turn deltas name their phase and repaint the panel when turn.state drops a frame", () => {
  const ui = harness()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "想一下", kind: "thinking" }))
  assert.equal(ui.title(), "思考中", "a thinking delta moves a missing phase to thinking")
  assert.equal(ui.phase(), "thinking")
  assert.equal(ui.panelHidden(), false, "the panel is repainted without waiting for turn.state")

  ui.frame(busFrame("turn.state", { turn: { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting" } }))
  assert.equal(ui.title(), "等模型")
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "正文", kind: "assistant" }))
  assert.equal(ui.title(), "生成中", "a text delta moves waiting through to writing")
  assert.equal(ui.phase(), "writing")
})

test("a text delta with no phase at all still shows the writing title", () => {
  const ui = harness()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "答", kind: "assistant" }))
  assert.equal(ui.title(), "生成中")
  assert.equal(ui.phase(), "writing")
  assert.equal(ui.panelHidden(), false)
})

test("an aborting turn shows the stopping label until the server clears it", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, phase: "writing" }
  ui.syncPanel()
  assert.equal(ui.title(), "生成中")
  ui.state.aborting = true
  ui.syncPanel()
  assert.equal(ui.title(), "正在停止", "the first click changes the title before the abort reply arrives")
  assert.equal(ui.panelHidden(), false)
  ui.state.aborting = false
  ui.syncPanel()
  assert.equal(ui.title(), "生成中", "a failed or reverted abort falls back to the real phase")
})

test("a delta never steals a phase the server already named", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, phase: "tool", tool: "recall" }
  ui.syncPanel()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "先说一句", kind: "thinking" }))
  assert.equal(ui.phase(), "tool")
  assert.equal(ui.title(), "调用 recall")
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "再写一句", kind: "assistant" }))
  assert.equal(ui.phase(), "tool")
  assert.equal(ui.title(), "调用 recall")
})

test("the status detail shows the step and wait reason while the context size has its own cell", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "waiting", detail: "准备上下文", step: 2, contextTokens: 205_000 }
  ui.syncPanel()
  assert.equal(ui.detail(), "第2步 · 准备上下文")
  assert.equal(ui.detailHidden(), false)
  assert.equal(ui.detailTitle(), "第2步 · 准备上下文 · 上下文 205k")
  assert.equal(ui.context(), "上下文 205k", "the context size reads in its own cell beside the detail")
  assert.equal(ui.contextHidden(), false)
  assert.equal(ui.contextTitle(), "上下文 205k")

  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "thinking", step: 12, contextTokens: 905_139 }
  ui.syncPanel()
  assert.equal(ui.detail(), "第12步")
  assert.equal(ui.context(), "上下文 905k")

  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "writing", contextTokens: 950 }
  ui.syncPanel()
  assert.equal(ui.detail(), "")
  assert.equal(ui.detailHidden(), true)
  assert.equal(ui.context(), "上下文 950")

  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "thinking", contextTokens: 1_200_000 }
  ui.syncPanel()
  assert.equal(ui.context(), "上下文 1.2m")
})

test("the status detail explains a long first-token wait and lets the server detail win", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "waiting" }
  ui.syncPanel()
  assert.equal(ui.detail(), "", "a fresh wait invents no reason")
  assert.equal(ui.detailHidden(), true)
  ui.advance(9_000)
  assert.equal(ui.detail(), "")
  assert.equal(ui.detailHidden(), true, "before ten seconds the wait stays quiet")
  ui.advance(1_000)
  assert.equal(ui.detail(), "等首字", "the ticker refreshes the detail when the wait passes ten seconds")
  assert.equal(ui.detailHidden(), false)

  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "waiting", detail: "准备上下文" }
  ui.syncPanel()
  assert.equal(ui.detail(), "准备上下文", "the server detail takes precedence over the generic wait note")

  ui.state.turn = { running: true, startedAt, requestStartedAt: startedAt, phase: "tool", tool: "recall" }
  ui.syncPanel()
  assert.equal(ui.detail(), "", "a non-waiting phase never claims the first token is late")
  assert.equal(ui.detailHidden(), true)
})

test("an idle turn clears and hides the status detail", () => {
  const ui = harness()
  ui.syncPanel()
  assert.equal(ui.detail(), "")
  assert.equal(ui.detailHidden(), true)

  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting", detail: "准备上下文", step: 1, contextTokens: 1200 }
  ui.syncPanel()
  assert.equal(ui.detail(), "第1步 · 准备上下文")
  assert.equal(ui.detailHidden(), false)
  assert.equal(ui.context(), "上下文 1k")
  assert.equal(ui.contextHidden(), false)

  ui.frame(busFrame("turn.state", { turn: { running: false, phase: "done" } }))
  assert.equal(ui.detail(), "")
  assert.equal(ui.detailHidden(), true)
  assert.equal(ui.detailTitle(), "")
  assert.equal(ui.context(), "")
  assert.equal(ui.contextHidden(), true)
  assert.equal(ui.contextTitle(), "")
})

test("a frame that names a delta but carries no data is ignored instead of counted", () => {
  const ui = harness()
  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "kept", kind: "assistant" }))
  const kept = (ui.state.turn as { partial?: string }).partial
  assert.equal(kept, "kept")

  ui.frame({ topic: "turn.delta", at: "2026-11-30T12:00:01.000Z" })
  ui.frame(busFrame("turn.delta", null))
  ui.frame({ topic: "turn.delta", data: "not an object" })
  ui.frame({ topic: "turn.delta" })
  ui.raw(null)
  ui.raw({ topic: "turn.delta", data: null })
  ui.raw({})

  assert.equal((ui.state.turn as { partial?: string }).partial, "kept", "an outer frame alone is not an increment")
})

test("a turn.state frame unwraps to the turn it carries, phase and tool included", () => {
  const ui = harness()
  ui.frame(
    busFrame("turn.state", {
      turn: { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "tool", tool: "recall" },
    }),
  )
  const turn = ui.state.turn as Record<string, unknown>
  assert.equal(turn.running, true)
  assert.equal(turn.phase, "tool")
  assert.equal(turn.tool, "recall", "the tool's name survives the client whitelist")
})

test("a running turn that changes phase repaints the line and asks for no poll; a turn that stops asks for one", () => {
  const ui = harness()
  ui.frame(busFrame("turn.state", { turn: { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing" } }))
  assert.equal(ui.title(), "生成中")
  assert.equal(ui.panelHidden(), false)

  ui.frame(
    busFrame("turn.state", {
      turn: { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing", usage: { outputTokens: 60, generatingMs: 1000, steps: 0, live: true } },
    }),
  )
  assert.equal(ui.rate(), "≈ 60 tok/s", "the live reading reaches the line while the model is still writing")
  assert.equal(ui.ratePresent(), true)

  ui.frame(busFrame("turn.state", { turn: { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "tool", tool: "codemode" } }))
  assert.equal(ui.title(), "调用 codemode")
  assert.equal(ui.ratePresent(), false, "the rate leaves the line while a tool runs")
  assert.deepEqual(ui.polls, [], "a running turn needs no catch-up poll, whatever its phase")

  ui.frame(busFrame("turn.state", { turn: { running: false, phase: "done" } }))
  assert.deepEqual(ui.polls, [{ wait: POLL_CATCHUP_MS, urgent: true }], "the frame that ends the turn is the one that fetches its events")
})

test("any other stream frame asks for a catch-up poll instead of waiting out the safety floor", () => {
  const ui = harness()
  ui.frame(busFrame("events.append", { seq: 12 }))
  assert.deepEqual(ui.polls, [{ wait: POLL_CATCHUP_MS, urgent: true }])
})

test("the running line names its phase and its tool in words", () => {
  const ui = harness()
  const expectations: Array<[string, string]> = [
    ["waiting", "等模型"],
    ["thinking", "思考中"],
    ["writing", "生成中"],
    ["tool", "调用 recall"],
    ["compacting", "压缩中"],
    ["retrying", "重试中"],
  ]
  for (const [phase, label] of expectations) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall" }
    ui.syncPanel()
    assert.equal(ui.title(), label, `phase ${phase} must read as its own words`)
    assert.equal(ui.phase(), phase, `the panel carries phase ${phase}`)
    assert.equal(ui.panelHidden(), false, "one turn holds one running row")
  }
  assert.equal(ui.title().includes("运行中"), false, "the old running line is gone")
})

test("the phase table is total over the declared phases and the old label never comes back", () => {
  const ui = harness()
  assert.deepEqual(
    Object.keys(ui.phases).sort(),
    [...TURN_PHASES].sort(),
    "the client names every phase the server can send, and no phase it cannot",
  )
  for (const phase of TURN_PHASES) {
    const entry = ui.phases[phase]
    assert.equal(typeof entry?.label, "string", `${phase} needs words`)
    assert.ok((entry?.label ?? "").length > 0, `${phase} needs non-empty words`)
    assert.equal(entry?.label.includes("…"), false, `${phase} names the stage instead of trailing off`)
    assert.equal("icon" in (entry ?? {}), false, `${phase} carries no per-phase mark: one ring speaks for all of them`)
  }
  assert.equal(appJs.includes("运行中…"), false, "no running line falls back to the old words")
  assert.equal(appJs.includes("pending-icon"), false, "the per-phase mark left with its icon sheet lookup")
  assert.match(styles, /^\.spinner \{/m, "the one mark on the panel is the ring")
  assert.equal(appJs.includes("data-icon-name=\"clock\""), false, "no clock glyph stands in for the ring")
})

test("the running duration ticks locally every second from the timestamp the server sent", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing" }
  ui.syncPanel()
  assert.equal(ui.timerText(), "0s")
  assert.equal(ui.intervalCount(), 1, "the clock is armed once, not once per sync")

  ui.syncPanel()
  assert.equal(ui.intervalCount(), 1, "a second sync does not arm a second clock")

  ui.advance(3000)
  assert.equal(ui.timerText(), "3s")
  ui.advance(62_000)
  assert.equal(ui.timerText(), "1:05", "past the minute the clock reads minutes and seconds")
  ui.advance(3_600_000)
  assert.equal(ui.timerText(), "1:01:05", "past the hour the minutes fold into the clock too")

  ui.state.turn = { running: false, phase: "done" }
  ui.syncPanel()
  assert.equal(ui.panelHidden(), true, "a settled turn leaves no running row")
  assert.equal(ui.intervalCount(), 0, "and no clock keeps ticking behind it")
  assert.equal(ui.turnTimerText(), "", "a settled turn keeps no turn clock behind it")
  assert.equal(ui.turnClockHidden(), true)
})

test("one unlabelled turn clock runs from the turn start across waiting, tools and writing", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, requestStartedAt: "2026-11-30T12:00:30.000Z", phase: "waiting" }
  ui.advance(30_000)
  ui.syncPanel()
  assert.equal(ui.timerText(), "30s", "the one clock counts the whole turn, not each request")
  assert.equal(ui.turnClockHidden(), true, "the second clock never appears")
  assert.equal(ui.turnTimerText(), "", "no duplicate duration is written beside it")

  ui.advance(12_000)
  assert.equal(ui.timerText(), "42s", "waiting keeps the same clock counting")

  ui.state.turn = { running: true, startedAt, requestStartedAt: "2026-11-30T12:00:30.000Z", phase: "tool", tool: "recall" }
  ui.syncPanel()
  assert.equal(ui.timerText(), "42s", "a tool keeps the turn clock")
  ui.advance(7000)
  assert.equal(ui.timerText(), "49s")

  ui.state.turn = { running: true, startedAt, requestStartedAt: "2026-11-30T12:00:49.000Z", phase: "writing" }
  ui.syncPanel()
  assert.equal(ui.timerText(), "49s", "a new request never resets the single turn clock")
  assert.equal(ui.turnClockHidden(), true)
  assert.equal(ui.turnTimerText(), "")
})

test("a turn that never reported a request start keeps one unlabelled clock", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing" }
  ui.syncPanel()
  ui.advance(3000)
  assert.equal(ui.timerText(), "3s", "an older server's turn stamp still drives the clock")
  assert.equal(ui.turnClockHidden(), true, "nothing repeats a quantity that is drawn once")
  assert.equal(ui.turnTimerText(), "")
})

test("a turn that never reported a timestamp shows no duration at all", () => {
  const ui = harness()
  ui.state.turn = { running: true, phase: "waiting" }
  ui.syncPanel()
  assert.equal(ui.timerText(), "")
  assert.equal(ui.title(), "等模型")
})

test("the server whitelists the phase and only a tool phase carries a tool", () => {
  assert.deepEqual(turnView({ running: false, phase: "done" }), { running: false, phase: "done" }, "a settled turn keeps its terminal phase")
  assert.deepEqual(turnView({ running: true, phase: "spinning" }), { running: true }, "an undeclared phase is dropped")
  assert.deepEqual(turnView({ running: true, phase: "tool", tool: "recall" }), {
    running: true,
    phase: "tool",
    tool: "recall",
  })
  assert.deepEqual(turnView({ running: true, phase: "writing", tool: "recall" }), {
    running: true,
    phase: "writing",
  })
  assert.deepEqual(turnView({ running: true, phase: "waiting" }), { running: true, phase: "waiting" })
})

test("the ring turns on the spin period and the off switch slows it to one millisecond", () => {
  const reduceAt = styles.indexOf("@media (prefers-reduced-motion: reduce)")
  assert.ok(reduceAt > 0, "styles.css carries the off switch")

  const before = styles.slice(0, reduceAt)
  const ring = /\.spinner \{[^}]*\}/.exec(before)
  assert.ok(ring !== null, "the ring has a rule outside the off switch")
  assert.match(ring[0], /animation: spin var\(--motion-spin\) linear infinite;/, "it turns on the one spin period, linearly")
  assert.equal(/job-pulse/.test(ring[0]), false, "the in-flight mark is a turn, not a breath")

  const after = styles.slice(reduceAt)
  assert.match(after, /\* \{\s*animation-duration: 1ms !important;/, "reduced motion squeezes the ring rather than re-timing it")
  assert.equal(/\.spinner \{[^}]*animation: none/.test(after), false, "the off switch leaves the ring at one millisecond, not zero")
})

test("switching phase keeps the same row and a fast transition instead of a flash", () => {
  const ui = harness()
  const panel = ui.els.runPanel
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting" }
  ui.syncPanel()
  for (const phase of ["thinking", "writing", "tool", "compacting", "retrying"]) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall" }
    ui.syncPanel()
    assert.equal(ui.els.runPanel, panel, `phase ${phase} updates the panel in place`)
  }
  const block = /\.status-title \{[^}]*\}/.exec(styles)
  assert.ok(block !== null, "the words have a rule")
  assert.match(block[0], /transition: color var\(--motion-fast\) ease;/, "§8.5: a label changing its own state is the fast register")
})

test("a completed step's tokens over its own generating window reads as a real rate", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.syncPanel()
  assert.equal(ui.timerText(), "0s", "the duration keeps its own node")
  assert.equal(ui.rate(), "38 tok/s", "380 tokens over 10s is 38 tok/s")
  assert.equal(ui.ratePresent(), true)

  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 421, generatingMs: 10_000, steps: 3 },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "42 tok/s", "the next step replaces the reading instead of adding to it")
  assert.equal(ui.panelHidden(), false, "one row carries the duration and the rate together")
})

test("a reading no model could produce is shown as a dash instead of a number", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "thinking",
    usage: { outputTokens: 149_380, generatingMs: 1000, steps: 1, live: true },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "—", "149380 tok/s is past the ceiling, so the line says it cannot read this one")
  assert.equal(ui.ratePresent(), true, "a reading it refuses to print still holds its place in the row")
})

test("a believable rate still prints the reading", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "thinking",
    usage: { outputTokens: 45, generatingMs: 1000, steps: 1 },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "45 tok/s")

  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "thinking",
    usage: { outputTokens: 2000, generatingMs: 1000, steps: 1 },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "2000 tok/s", "the ceiling itself is still a rate")
})

test("no generating window means no rate segment in the row at all", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 0, steps: 0 },
  }
  ui.syncPanel()
  assert.equal(ui.timerText(), "0s", "the duration still stands on its own")
  assert.equal(ui.ratePresent(), false, "a zero window draws nothing, not 0 and not a dash")

  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting" }
  ui.syncPanel()
  assert.equal(ui.ratePresent(), false, "a turn that never streamed carries no rate")
  assert.equal(ui.title(), "等模型", "the seven labels are untouched")
  assert.equal(ui.rate(), "", "an absent reading leaves an empty span, not a dash")
})

test("the rate is tabular so a rising number does not shake the line", () => {
  const block = /\.status-rate \{[^}]*\}/.exec(styles)
  assert.ok(block !== null, "the rate has a rule of its own")
  assert.match(block[0], /font-variant-numeric: tabular-nums;/, "§3: numerals do not jitter")
  assert.match(block[0], /color: var\(--fg-dim\);/, "it reads as the duration beside it")
  const clientside = sliceFrom("function pendingRateOf(", "function isTurnUsage(")
  assert.match(clientside, /Math\.round\(usage\.outputTokens \/ \(usage\.generatingMs \/ 1000\)\)/, "the reading is tokens over seconds")
})

test("a settled turn leaves no rate behind", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.syncPanel()
  assert.equal(ui.ratePresent(), true)

  ui.state.turn = { running: false, phase: "done" }
  ui.syncPanel()
  assert.equal(ui.panelHidden(), true, "the row leaves with the turn")
  assert.equal(ui.ratePresent(), false, "and so does its rate")
  assert.equal(ui.rate(), "", "nothing on the page keeps counting")
})

test("a reading leaves the line while the model is not writing, and returns with the next step", () => {
  const ui = harness()
  const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2 }
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing", usage }
  ui.syncPanel()
  assert.equal(ui.rate(), "38 tok/s", "the step that is writing carries its rate")
  for (const phase of ["waiting", "tool", "compacting", "retrying"]) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall", usage }
    ui.syncPanel()
    assert.equal(ui.ratePresent(), false, `phase ${phase} draws no reading: nothing is being written`)
    assert.equal(ui.timerText(), "0s", "the one unlabelled duration stays on the line through every phase")
    assert.equal(ui.turnClockHidden(), true, `phase ${phase} draws no second duration`)
    assert.equal(ui.turnTimerText(), "", `phase ${phase} writes nothing into the hidden second clock`)
  }
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "thinking", usage }
  ui.syncPanel()
  assert.equal(ui.rate(), "38 tok/s", "the next step's writing brings the reading back")
  assert.equal(ui.panelHidden(), false, "it comes back on the row it left")
})

test("the server whitelists usage and only a running turn keeps it", () => {
  const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2 }
  assert.deepEqual(turnView({ running: true, phase: "writing", usage }), {
    running: true,
    phase: "writing",
    usage,
  }, "a live reading survives the whitelist")
  assert.deepEqual(turnView({ running: false, phase: "done", usage }), { running: false, phase: "done" }, "a settled turn drops it")
  assert.deepEqual(turnView({ running: true, phase: "writing", usage: { outputTokens: 380, generatingMs: 0, steps: 1 } }), {
    running: true,
    phase: "writing",
  }, "a zero window is not a reading")
  assert.deepEqual(turnView({ running: true, phase: "writing", usage: { outputTokens: "380", generatingMs: 10_000, steps: 1 } }), {
    running: true,
    phase: "writing",
  }, "a string is not a token count")
})

test("an estimated rate while the model writes carries the approximation mark", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 120, generatingMs: 3000, steps: 0, live: true },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "≈ 40 tok/s", "an estimate says so, and exists before the first step ends")
  assert.equal(ui.ratePresent(), true, "the line carries it while the model writes")

  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.syncPanel()
  assert.equal(ui.rate(), "38 tok/s", "the finished step replaces the estimate and drops the mark")
  assert.equal(ui.panelHidden(), false, "the estimate and the measurement share the same row")
})

test("a live flag that is absent or false leaves the measured reading unmarked", () => {
  const ui = harness()
  for (const live of [undefined, false]) {
    const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2, ...(live === undefined ? {} : { live }) }
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing", usage }
    ui.syncPanel()
    assert.equal(ui.rate(), "38 tok/s", `live=${String(live)} is a measured reading`)
    assert.equal(ui.rate().includes("≈"), false, `live=${String(live)} draws no approximation mark`)
  }
})

test("a live reading is whitelisted in before a step has finished, and a bare zero step count is not", () => {
  const live = { outputTokens: 120, generatingMs: 3000, steps: 0, live: true }
  assert.deepEqual(
    turnView({ running: true, phase: "writing", usage: live }),
    { running: true, phase: "writing", usage: live },
    "an estimate may arrive before the first step ends",
  )
  assert.deepEqual(
    turnView({ running: true, phase: "writing", usage: { outputTokens: 120, generatingMs: 3000, steps: 0 } }),
    { running: true, phase: "writing" },
    "a zero step count without the estimate's mark is not a reading",
  )
  assert.deepEqual(
    turnView({ running: true, phase: "writing", usage: { outputTokens: 120, generatingMs: 3000, steps: 0, live: "yes" } }),
    { running: true, phase: "writing" },
    "a live flag that is not a boolean is ignored instead of buying a reading",
  )
})

test("a silent thinking turn stops claiming to think, hides its stale rate and resumes on a fresh delta", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = {
    running: true,
    startedAt,
    requestStartedAt: startedAt,
    phase: "thinking",
    step: 1,
    thinking: "先想一下",
    usage: { outputTokens: 141, generatingMs: 1000, steps: 0, live: true },
  }
  ui.syncPanel()
  assert.equal(ui.title(), "思考中")
  assert.equal(ui.rate(), "≈ 141 tok/s")
  assert.equal(ui.ratePresent(), true)
  assert.equal(ui.state.turnStalled, false)

  ui.advance(3_000)
  assert.equal(ui.ratePresent(), false, "a frozen live rate leaves the row after the idle window")

  ui.advance(12_000)
  assert.equal(ui.title(), "响应慢", "fifteen quiet seconds stop reading as active thinking")
  assert.equal(ui.detail(), "第1步 · 15秒无输出")
  assert.equal(ui.clockHidden(), false, "the raw elapsed clock is still true wall time")
  assert.equal(ui.timerText(), "15s")
  assert.equal(ui.state.turnStalled, true, "the live thinking block is told to settle")

  const previous = ui.state.turn as Record<string, unknown>
  ui.state.turn = {
    ...previous,
    thinking: "先想一下，再补一段真正的新输出",
    usage: { outputTokens: 260, generatingMs: 2500, steps: 0, live: true },
  }
  ui.syncPanel()
  assert.equal(ui.title(), "思考中", "a new delta restores the live label")
  assert.equal(ui.rate(), "≈ 104 tok/s", "and a rate computed from this turn's own live usage")
  assert.equal(ui.ratePresent(), true)
  assert.equal(ui.detail(), "第1步")
  assert.equal(ui.state.turnStalled, false)
})

test("a lost connection clears the clocks and rate and shows reconnect instead of fake thinking", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = {
    running: true,
    startedAt,
    requestStartedAt: startedAt,
    phase: "thinking",
    step: 1,
    thinking: "卡住的思考",
    usage: { outputTokens: 141, generatingMs: 1000, steps: 0, live: true },
  }
  ui.syncPanel()
  ui.advance(5_000)
  assert.equal(ui.timerText(), "5s")

  ui.state.errors = 2
  ui.syncPanel()
  assert.equal(ui.title(), "连接中断")
  assert.equal(ui.detail(), "重连中")
  assert.equal(ui.detailHidden(), false)
  assert.equal(ui.clockHidden(), true, "no clock keeps accumulating against a dead connection")
  assert.equal(ui.turnClockHidden(), true)
  assert.equal(ui.timerText(), "")
  assert.equal(ui.turnTimerText(), "")
  assert.equal(ui.ratePresent(), false)
  assert.equal(ui.rate(), "")
  assert.equal(ui.state.turnStalled, true)
  ui.advance(7_000)
  assert.equal(ui.timerText(), "", "the hidden clock stays quiet while disconnected")

  ui.state.errors = 0
  ui.syncPanel()
  assert.equal(ui.title(), "思考中")
  assert.equal(ui.detail(), "第1步")
  assert.equal(ui.clockHidden(), false)
  assert.equal(ui.timerText(), "12s", "the clock resumes from the real turn start instead of restarting")
  assert.equal(ui.state.turnStalled, false)
})

test("a long tool phase keeps its own label and never becomes a stale thinking row", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, phase: "tool", tool: "bash", step: 2 }
  ui.syncPanel()
  ui.advance(45_000)
  assert.equal(ui.title(), "调用 bash")
  assert.equal(ui.detail(), "第2步")
  assert.equal(ui.ratePresent(), false)
  assert.equal(ui.state.turnStalled, false)
  assert.equal(ui.timerText(), "45s")
})

test("a settled turn clears stall state and the next turn starts fresh", () => {
  const ui = harness()
  const startedAt = "2026-11-30T12:00:00.000Z"
  ui.state.turn = { running: true, startedAt, phase: "writing", thinking: "旧输出" }
  ui.syncPanel()
  ui.advance(20_000)
  assert.equal(ui.state.turnStalled, true)
  ui.state.turn = { running: false, phase: "done" }
  ui.syncPanel()
  assert.equal(ui.panelHidden(), true)
  assert.equal(ui.state.turnStalled, false)
  assert.equal(ui.timerText(), "")
  assert.equal(ui.turnTimerText(), "")
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:20.000Z", phase: "thinking", thinking: "新一轮" }
  ui.syncPanel()
  assert.equal(ui.title(), "思考中")
  assert.equal(ui.detail(), "")
  assert.equal(ui.state.turnStalled, false)
  assert.equal(ui.ratePresent(), false)
})
