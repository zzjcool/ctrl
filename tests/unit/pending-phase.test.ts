import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { STREAM_TOPICS } from "../../src/web/public/stream.js"
import { TURN_PHASES } from "../../src/server/turns.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const icons = readFileSync(path.join(repoRoot, "src/web/public/icons.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const pendingSource = sliceFrom("function buildPending()", "function optimisticUserRows()")
const normalizeSource = sliceFrom("function normalizeTurn(", "const RESUME_TITLE")
const applyTurnSource = sliceFrom("function applyTurn(", "function applyMemoryMeta")
const streamSource = sliceFrom("function applyStreamDelta(", "function setStreamLive")

const POLL_CATCHUP_MS = 60

interface FakeNode {
  tag: string
  className: string
  textContent: string
  innerHTML: string
  dataset: Record<string, string>
  attributes: Record<string, string>
  children: FakeNode[]
  parent: FakeNode | null
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string
  appendChild(node: FakeNode): FakeNode
  append(...nodes: FakeNode[]): void
  remove(): void
  find(className: string): FakeNode | null
  readonly lastElementChild: FakeNode | null
  readonly parentNode: FakeNode | null
}

function fakeNode(tag: string): FakeNode {
  const node = {
    tag,
    className: "",
    textContent: "",
    innerHTML: "",
    dataset: {} as Record<string, string>,
    attributes: {} as Record<string, string>,
    children: [] as FakeNode[],
    parent: null as FakeNode | null,
    setAttribute(name: string, value: string): void {
      node.attributes[name] = value
    },
    getAttribute(name: string): string {
      return node.attributes[name] ?? ""
    },
    appendChild(child: FakeNode): FakeNode {
      child.remove()
      child.parent = node
      node.children.push(child)
      return child
    },
    append(...nodes: FakeNode[]): void {
      for (const item of nodes) node.appendChild(item)
    },
    remove(): void {
      const parent = node.parent
      if (parent === null) return
      const at = parent.children.indexOf(node)
      if (at >= 0) parent.children.splice(at, 1)
      node.parent = null
    },
    find(className: string): FakeNode | null {
      for (const child of node.children) {
        if (child.className.split(" ").includes(className)) return child
        const nested = child.find(className)
        if (nested !== null) return nested
      }
      return null
    },
    get lastElementChild(): FakeNode | null {
      return node.children[node.children.length - 1] ?? null
    },
    get parentNode(): FakeNode | null {
      return node.parent
    },
  } as FakeNode
  return node
}

interface Harness {
  state: Record<string, unknown>
  rows: FakeNode
  host: FakeNode
  polls: Array<{ wait: number; urgent: boolean }>
  frame: (bus: unknown) => void
  raw: (frame: unknown) => void
  syncPending: () => void
  pendingLine: () => FakeNode | null
  pendingText: () => string
  pendingIcon: () => string
  pendingElapsed: () => string
  pendingRate: () => string
  pendingRatePresent: () => boolean
  pendingPhase: () => string
  advance: (ms: number) => void
  intervalCount: () => number
  normalize: (turn: unknown) => Record<string, unknown>
  phases: Record<string, { label: string; icon: string }>
}

function harness(): Harness {
  const rows = fakeNode("div")
  const composerBox = fakeNode("div")
  const state: Record<string, unknown> = {
    turn: { running: false },
    pendingEl: null,
    rows: [],
    stickToBottom: true,
  }
  const els = { rows, composerBox }
  let clock = Date.parse("2026-11-30T12:00:00.000Z")
  const intervals = new Map<number, { every: number; run: () => void }>()
  let nextInterval = 1
  const polls: Array<{ wait: number; urgent: boolean }> = []
  const frames: unknown[] = []
  const el = (tag: string, className?: string, text?: string): FakeNode => {
    const node = fakeNode(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }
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
  const document = { createElement: (tag: string) => fakeNode(tag) }
  const iconMarkup = (name: string): string =>
    `<span class="icon" data-icon-name="${name}" aria-hidden="true"></span>`

  const factory = new Function(
    "state",
    "els",
    "window",
    "document",
    "el",
    "timeLabel",
    "iconMarkup",
    "syncPartial",
    "syncThinking",
    "Date",
    "STREAM_TOPICS",
    "POLL_CATCHUP_MS",
    "schedulePoll",
    "updateHead",
    "updateComposer",
    `${pendingSource}\n${normalizeSource}\n${applyTurnSource}\n${streamSource}\n` +
      "return { syncPending, normalizeTurn, applyTurn, applyStreamFrame, TURN_PHASES, pendingLine: () => pendingLine }",
  ) as (...args: unknown[]) => {
    syncPending: () => void
    normalizeTurn: (turn: unknown) => Record<string, unknown>
    applyTurn: (turn: unknown) => void
    applyStreamFrame: (frame: unknown) => void
    TURN_PHASES: Record<string, { label: string; icon: string }>
    pendingLine: () => { root: FakeNode; icon: FakeNode; text: FakeNode; elapsed: FakeNode; rate: FakeNode } | null
  }

  const api = factory(
    state,
    els,
    fakeWindow,
    document,
    el,
    () => "12:00",
    iconMarkup,
    () => {},
    () => {},
    FakeDate,
    STREAM_TOPICS,
    POLL_CATCHUP_MS,
    (wait: number, urgent = false) => {
      polls.push({ wait, urgent })
    },
    () => {},
    () => {},
  )

  const line = () => api.pendingLine()

  return {
    state,
    rows,
    host: composerBox,
    polls,
    phases: api.TURN_PHASES,
    frame: (bus: unknown) => {
      frames.push(bus)
      api.applyStreamFrame(delivered(bus as { topic?: unknown }))
    },
    raw: (frame: unknown) => {
      api.applyStreamFrame(frame)
    },
    syncPending: () => api.syncPending(),
    pendingLine: () => {
      const found = composerBox.find("pending")
      return found === null ? null : found.parent === null ? null : found.parent.parent
    },
    pendingText: () => line()?.text.textContent ?? "",
    pendingIcon: () => line()?.icon.innerHTML ?? "",
    pendingElapsed: () => line()?.elapsed.textContent ?? "",
    pendingRate: () => line()?.rate.textContent ?? "",
    pendingRatePresent: () => composerBox.find("pending-rate") !== null,
    pendingPhase: () => line()?.root.dataset.phase ?? "",
    normalize: (turn: unknown) => api.normalizeTurn(turn),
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

  ui.frame(busFrame("turn.delta", { sessionId: "main", text: "", kind: "assistant", reset: true }))
  assert.equal((ui.state.turn as { partial?: string }).partial, "", "a reset empties the partial")
  assert.equal((ui.state.turn as { thinking?: string }).thinking, "想一下", "a reset only empties the half it names")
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

test("any other stream frame asks for a catch-up poll instead of waiting out the safety floor", () => {
  const ui = harness()
  ui.frame(busFrame("events.append", { seq: 12 }))
  assert.deepEqual(ui.polls, [{ wait: POLL_CATCHUP_MS, urgent: true }])
})

test("the running line names its phase, its tool and the icon that phase owns", () => {
  const ui = harness()
  const expectations: Array<[string, string, string]> = [
    ["waiting", "等模型返回", "clock"],
    ["thinking", "正在思考", "book"],
    ["writing", "正在写正文", "pencil"],
    ["tool", "正在调用 recall", "settings"],
    ["compacting", "正在压缩上下文", "compress"],
    ["retrying", "正在重试模型", "refresh"],
  ]
  for (const [phase, label, icon] of expectations) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall" }
    ui.syncPending()
    assert.equal(ui.pendingText(), label, `phase ${phase} must read as its own words`)
    assert.equal(ui.pendingPhase(), phase, `the row carries phase ${phase}`)
    assert.match(ui.pendingIcon(), new RegExp(`data-icon-name="${icon}"`), `phase ${phase} takes the ${icon} icon`)
    assert.equal(ui.host.children.length, 1, "one turn holds one running row")
  }
  assert.equal(ui.pendingText().includes("运行中"), false, "the old running line is gone")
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
    assert.match(icons, new RegExp(`^\\s{2}"${entry?.icon}":`, "m"), `${phase}'s icon ${entry?.icon} must be vendored`)
    assert.match(icons, new RegExp(`^\\s{2}"${entry?.icon}":`, "m"))
  }
  assert.equal(appJs.includes("运行中…"), false, "no running line falls back to the old words")
  assert.equal(appJs.includes('"spin"'), false, "the client no longer asks for a spinner element")
  assert.equal(/\.spin\b/.test(styles), false, "and there is no spinner rule to revive")
})

test("the running duration ticks locally every second from the timestamp the server sent", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing" }
  ui.syncPending()
  assert.equal(ui.pendingElapsed(), "0s")
  assert.equal(ui.intervalCount(), 1, "the clock is armed once, not once per sync")

  ui.syncPending()
  assert.equal(ui.intervalCount(), 1, "a second sync does not arm a second clock")

  ui.advance(3000)
  assert.equal(ui.pendingElapsed(), "3s")
  ui.advance(62_000)
  assert.equal(ui.pendingElapsed(), "1m05s")
  ui.advance(3_600_000)
  assert.equal(ui.pendingElapsed(), "1h01m", "past the hour the seconds fold into minutes")

  ui.state.turn = { running: false, phase: "done" }
  ui.syncPending()
  assert.equal(ui.host.children.length, 0, "a settled turn leaves no running row")
  assert.equal(ui.intervalCount(), 0, "and no clock keeps ticking behind it")
})

test("a turn that never reported a timestamp shows no duration at all", () => {
  const ui = harness()
  ui.state.turn = { running: true, phase: "waiting" }
  ui.syncPending()
  assert.equal(ui.pendingElapsed(), "")
  assert.equal(ui.pendingText(), "等模型返回")
})

test("the phase is whitelisted on the way in and only a tool phase carries a tool", () => {
  const ui = harness()
  assert.deepEqual(ui.normalize({ running: false, phase: "done" }), { running: false }, "a settled row keeps no live phase")
  assert.deepEqual(ui.normalize({ running: true, phase: "spinning" }), { running: true }, "an undeclared phase is dropped")
  assert.deepEqual(ui.normalize({ running: true, phase: "tool", tool: "recall" }), {
    running: true,
    phase: "tool",
    tool: "recall",
  })
  assert.deepEqual(ui.normalize({ running: true, phase: "writing", tool: "recall" }), {
    running: true,
    phase: "writing",
  })
  assert.deepEqual(ui.normalize({ running: true, phase: "waiting" }), { running: true, phase: "waiting" })
})

test("the phase mark breathes at the ambient period and stands still under reduced motion", () => {
  const reduceAt = styles.indexOf("@media (prefers-reduced-motion: reduce)")
  assert.ok(reduceAt > 0, "styles.css carries the off switch")

  const before = styles.slice(0, reduceAt)
  const breathing = /\.pending-icon \{[^}]*\}/.exec(before)
  assert.ok(breathing !== null, "the phase mark has a rule outside the off switch")
  assert.match(
    breathing[0],
    /animation: job-pulse var\(--motion-pulse\) ease-in-out infinite;/,
    "it breathes at the one ambient period, with the job dot's own keyframes",
  )
  assert.equal(/rotate/.test(breathing[0]), false, "a breathing mark never rotates")
  assert.equal(/spin/.test(breathing[0]), false, "a breathing mark is not a spinner")

  const after = styles.slice(reduceAt)
  assert.match(after, /\.pending-icon \{\s*animation: none;/, "reduced motion stops the mark but keeps it readable")
  assert.equal(/job-pulse/.test(after), false, "the off switch removes the animation instead of re-timing it")

  const pendingBlock = styles.slice(styles.indexOf(".pending {"), styles.indexOf(".thinking {"))
  assert.equal(/rotate\(/.test(pendingBlock), false)
  assert.equal(/@keyframes/.test(pendingBlock), false, "no one-off register is introduced for the running line")
})

test("switching phase keeps the same row and a fast transition instead of a flash", () => {
  const ui = harness()
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting" }
  ui.syncPending()
  const row = ui.host.lastElementChild
  assert.ok(row !== null)
  for (const phase of ["thinking", "writing", "tool", "compacting", "retrying"]) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall" }
    ui.syncPending()
    assert.equal(ui.host.lastElementChild, row, `phase ${phase} updates the row in place`)
  }
  const block = /\.pending-text \{[^}]*\}/.exec(styles)
  assert.ok(block !== null, "the words have a rule")
  assert.match(block[0], /transition: color var\(--motion-fast\) ease;/, "§8.5: a label changing its own state is the fast register")
  const iconBlock = /\.pending-icon \{[^}]*\}/.exec(styles)
  assert.ok(iconBlock !== null)
  assert.match(iconBlock[0], /transition: color var\(--motion-fast\) ease;/)
})

test("a completed step's tokens over its own generating window reads as a real rate", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.syncPending()
  assert.equal(ui.pendingElapsed(), "0s", "the duration keeps its own node")
  assert.equal(ui.pendingRate(), "· 38 tok/s", "380 tokens over 10s is 38 tok/s")
  assert.equal(ui.pendingRatePresent(), true)

  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 421, generatingMs: 10_000, steps: 3 },
  }
  ui.syncPending()
  assert.equal(ui.pendingRate(), "· 42 tok/s", "the next step replaces the reading instead of adding to it")
  assert.equal(ui.host.children.length, 1, "one row carries the duration and the rate together")
})

test("no generating window means no rate segment in the row at all", () => {
  const ui = harness()
  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 0, steps: 0 },
  }
  ui.syncPending()
  assert.equal(ui.pendingElapsed(), "0s", "the duration still stands on its own")
  assert.equal(ui.pendingRatePresent(), false, "a zero window draws nothing, not 0 and not a dash")

  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "waiting" }
  ui.syncPending()
  assert.equal(ui.pendingRatePresent(), false, "a turn that never streamed carries no rate")
  assert.equal(ui.pendingText(), "等模型返回", "the seven labels are untouched")
  assert.equal(ui.host.find("pending-rate"), null)
})

test("the rate is tabular so a rising number does not shake the line", () => {
  const block = /\.pending-rate \{[^}]*\}/.exec(styles)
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
  ui.syncPending()
  assert.equal(ui.pendingRatePresent(), true)

  ui.state.turn = { running: false, phase: "done" }
  ui.syncPending()
  assert.equal(ui.host.children.length, 0, "the row leaves with the turn")
  assert.equal(ui.pendingRatePresent(), false, "and so does its rate")
  assert.equal(
    domText(ui.rows).includes("tok/s") || domText(ui.host).includes("tok/s"),
    false,
    "nothing on the page keeps counting",
  )
})

test("a reading leaves the line while the model is not writing, and returns with the next step", () => {
  const ui = harness()
  const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2 }
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing", usage }
  ui.syncPending()
  assert.equal(ui.pendingRate(), "· 38 tok/s", "the step that is writing carries its rate")
  for (const phase of ["waiting", "tool", "compacting", "retrying"]) {
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase, tool: "recall", usage }
    ui.syncPending()
    assert.equal(ui.pendingRatePresent(), false, `phase ${phase} draws no reading: nothing is being written`)
    assert.equal(ui.pendingElapsed(), "0s", "the duration keeps its own line through the wait")
  }
  ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "thinking", usage }
  ui.syncPending()
  assert.equal(ui.pendingRate(), "· 38 tok/s", "the next step's writing brings the reading back")
  assert.equal(ui.host.children.length, 1, "it comes back on the row it left")
})

function domText(node: FakeNode): string {
  return [node.textContent, ...node.children.map(domText)].join(" ")
}

test("usage is whitelisted on the way in and only a running turn keeps it", () => {
  const ui = harness()
  const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2 }
  assert.deepEqual(ui.normalize({ running: true, phase: "writing", usage }), {
    running: true,
    phase: "writing",
    usage,
  }, "a live reading survives the client whitelist")
  assert.deepEqual(ui.normalize({ running: false, phase: "done", usage }), { running: false }, "a settled turn drops it")
  assert.deepEqual(ui.normalize({ running: true, phase: "writing", usage: { outputTokens: 380, generatingMs: 0, steps: 1 } }), {
    running: true,
    phase: "writing",
  }, "a zero window is not a reading")
  assert.deepEqual(ui.normalize({ running: true, phase: "writing", usage: { outputTokens: "380", generatingMs: 10_000, steps: 1 } }), {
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
  ui.syncPending()
  assert.equal(ui.pendingRate(), "· ≈ 40 tok/s", "an estimate says so, and exists before the first step ends")
  assert.equal(ui.pendingRatePresent(), true, "the line carries it while the model writes")

  ui.state.turn = {
    running: true,
    startedAt: "2026-11-30T12:00:00.000Z",
    phase: "writing",
    usage: { outputTokens: 380, generatingMs: 10_000, steps: 2 },
  }
  ui.syncPending()
  assert.equal(ui.pendingRate(), "· 38 tok/s", "the finished step replaces the estimate and drops the mark")
  assert.equal(ui.host.children.length, 1, "the estimate and the measurement share the same row")
})

test("a live flag that is absent or false leaves the measured reading unmarked", () => {
  const ui = harness()
  for (const live of [undefined, false]) {
    const usage = { outputTokens: 380, generatingMs: 10_000, steps: 2, ...(live === undefined ? {} : { live }) }
    ui.state.turn = { running: true, startedAt: "2026-11-30T12:00:00.000Z", phase: "writing", usage }
    ui.syncPending()
    assert.equal(ui.pendingRate(), "· 38 tok/s", `live=${String(live)} is a measured reading`)
    assert.equal(ui.pendingRate().includes("≈"), false, `live=${String(live)} draws no approximation mark`)
  }
})

test("a live reading is whitelisted in before a step has finished, and a bare zero step count is not", () => {
  const ui = harness()
  const live = { outputTokens: 120, generatingMs: 3000, steps: 0, live: true }
  assert.deepEqual(
    ui.normalize({ running: true, phase: "writing", usage: live }),
    { running: true, phase: "writing", usage: live },
    "an estimate may arrive before the first step ends",
  )
  assert.deepEqual(
    ui.normalize({ running: true, phase: "writing", usage: { outputTokens: 120, generatingMs: 3000, steps: 0 } }),
    { running: true, phase: "writing" },
    "a zero step count without the estimate's mark is not a reading",
  )
  assert.deepEqual(
    ui.normalize({ running: true, phase: "writing", usage: { outputTokens: 120, generatingMs: 3000, steps: 0, live: "yes" } }),
    { running: true, phase: "writing" },
    "a live flag that is not a boolean is ignored instead of buying a reading",
  )
})
