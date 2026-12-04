import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { proseArrive } from "../../src/web/public/arrival.js"
import { webDir, webModuleSource } from "./app-source.ts"

const appJs = webModuleSource("app.js")
const revealModule = readFileSync(path.join(webDir, "reveal.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

function sliceModule(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `reveal.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `reveal.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const revealSource = sliceModule(revealModule, "const REVEAL_RATE_WINDOW_MS", "\nexport {")
const syncPartialSource = sliceFrom("function syncPartial()", "let lastAgentSnapshot = 0")
const clearPartialSource = sliceFrom("function clearPartial(", "function partialText")
const visibilitySource = sliceFrom('document.addEventListener("visibilitychange"', 'window.addEventListener("focus"')

type Body = { rendered: string }

type PartialEl = { body: Body }

type Snapshot = {
  text: string
  shown: number
  drawn: number
  max: number
  raf: number
  row: PartialEl | null
  ema: number
  carry: number
  flushLeft: number
  arrivals: number
}

type Arrival = { at: number; chars: number }

type RevealApi = {
  revealPush: (text: string, at?: number) => void
  revealFrame: (stamp?: number) => void
  revealStep: (dtMs?: number) => boolean
  revealPaint: () => void
  revealShowAll: () => void
  revealReset: () => void
  revealResume: () => void
  revealStop: () => void
  revealSealBoot: () => void
  revealFlush: () => void
  revealRate: (queue: number) => number
  revealWindowRate: (arrivals: Arrival[], at: number, chars: number) => number
  revealBlendRate: (previous: number, instant: number) => number
  safeRevealPrefix: (text: string, shown: number) => string
  snapshot: () => Snapshot
  forceShown: (value: number) => void
  forceMax: (value: number) => void
  forceEma: (value: number) => void
}

type Visibility = "visible" | "hidden" | "missing"

type Replay = {
  state: { partialEl: PartialEl | null }
  api: RevealApi
  frames: Map<number, () => void>
  pump: () => void
  paints: string[]
  warnings: string[]
  setVisibility: (value: Visibility) => void
}

const revealBody = [
  revealSource,
  `return { revealPush, revealFrame, revealStep, revealPaint, revealShowAll, revealReset, revealResume, revealStop, revealSealBoot, revealFlush, revealRate, revealWindowRate, revealBlendRate, safeRevealPrefix,`,
  `  snapshot: () => ({ text: revealText, shown: revealShown, drawn: revealDrawn, max: revealVisibleMax, raf: revealRaf, row: revealRow, ema: revealRateEma, carry: revealCarry, flushLeft: revealFlushLeft, arrivals: revealArrivals.length }),`,
  `  forceShown: (value) => { revealShown = value }, forceMax: (value) => { revealVisibleMax = value }, forceEma: (value) => { revealRateEma = value } }`,
].join("\n")

function replay(options: { reduced?: boolean; visibility?: Visibility; boot?: boolean } = {}): Replay {
  const frames = new Map<number, () => void>()
  let nextId = 1
  const fakeWindow = {
    requestAnimationFrame: (callback: () => void) => {
      const id = nextId++
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
    matchMedia: (query: string) => ({ matches: options.reduced === true, media: query }),
  }
  const fakeDocument: { visibilityState?: string } = {}
  const setVisibility = (value: Visibility) => {
    if (value === "missing") delete fakeDocument.visibilityState
    else fakeDocument.visibilityState = value
  }
  setVisibility(options.visibility ?? "visible")
  const state: { partialEl: PartialEl | null } = { partialEl: null }
  const paints: string[] = []
  const warnings: string[] = []
  const renderProse = (container: Body, text: string) => {
    const rendered = String(text)
    container.rendered = rendered
    paints.push(rendered)
  }
  const fakeConsole = {
    warn: (message: unknown) => {
      warnings.push(String(message))
    },
  }
  const factory = new Function("state", "window", "document", "renderProse", "console", "proseArrive", revealBody) as (
    state: { partialEl: PartialEl | null },
    window: unknown,
    document: { visibilityState?: string },
    renderProse: (container: Body, text: string) => void,
    console: { warn: (message: unknown) => void },
    proseArrive: (nodes: readonly unknown[]) => void,
  ) => RevealApi
  const api = factory(state, fakeWindow, fakeDocument, renderProse, fakeConsole, proseArrive)
  if (options.boot !== true) api.revealSealBoot()
  const pump = () => {
    const pending = [...frames.entries()]
    frames.clear()
    for (const [, callback] of pending) callback()
  }
  return { state, api, frames, pump, paints, warnings, setVisibility }
}

function node(): PartialEl {
  return { body: { rendered: "" } }
}

function settle(ui: Replay): number {
  let count = 0
  while (ui.frames.size && count < 500) {
    ui.pump()
    count += 1
  }
  return count
}

function close(actual: number, expected: number, message: string): void {
  assert.ok(Math.abs(actual - expected) <= 1e-6, `${message}: expected ${expected}, got ${actual}`)
}

test("the reveal climbs at a constant speed instead of decaying into a crawl", () => {
  const ui = replay()
  ui.state.partialEl = node()
  const text = "字".repeat(1000)
  ui.api.revealPush(text)

  const seen: number[] = [0]
  let frames = 0
  while (ui.frames.size && frames < 500) {
    ui.pump()
    frames += 1
    seen.push(ui.api.snapshot().shown)
  }

  const steps: number[] = []
  for (let index = 1; index < seen.length; index += 1) {
    assert.ok(seen[index] > seen[index - 1], `frame ${index} went from ${seen[index - 1]} to ${seen[index]}`)
    steps.push(seen[index] - seen[index - 1])
  }
  assert.ok(frames > 1, "the reveal must be spread over several frames")
  assert.ok(
    Math.abs(steps[0] - steps[steps.length - 1]) <= 1,
    `the emission drifts from ${steps[0]} to ${steps[steps.length - 1]} characters per frame`,
  )
  assert.equal(ui.api.snapshot().shown, 1000)
  assert.equal(ui.state.partialEl?.body.rendered, text)
  assert.equal(ui.frames.size, 0, "the loop stops by itself once the text is fully revealed")
  assert.equal(ui.api.snapshot().raf, 0)
})

test("a target that shrinks is clamped on the spot instead of rewinding the animation", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(1000))
  ui.pump()
  ui.pump()
  ui.pump()
  const before = ui.api.snapshot().shown
  assert.ok(before > 0 && before < 1000, `three frames revealed ${before} characters`)

  ui.api.revealPush("y".repeat(200))
  assert.equal(ui.api.snapshot().shown, 200, "a shorter answer must land on its own length at once")
  assert.equal(ui.state.partialEl.body.rendered, "y".repeat(200))
  assert.equal(ui.frames.size, 0, "there is nothing left to animate after a shrink")

  ui.api.revealStep()
  assert.equal(ui.api.snapshot().shown, 200, "a further step must not overshoot or rewind")
})

test("a fresh partial row restarts the reveal from zero", () => {
  const ui = replay()
  const first = node()
  ui.state.partialEl = first
  ui.api.revealPush("abcdefghij")
  settle(ui)
  assert.equal(ui.api.snapshot().shown, 10, "the first row reveals itself")

  const second = node()
  ui.state.partialEl = second
  ui.api.revealPush("abcdefghij")
  assert.equal(ui.api.snapshot().shown, 0, "a new row is a new message, so the reveal starts over")
  assert.equal(ui.api.snapshot().row, second)
  assert.equal(ui.api.snapshot().drawn, -1)
  assert.equal(second.body.rendered, "")

  for (let frame = 0; frame < 10; frame += 1) ui.pump()
  assert.ok(ui.api.snapshot().shown > 0 && ui.api.snapshot().shown < 10)
})

test("safeRevealPrefix keeps an unclosed code fence and grows the code body with the reveal", () => {
  const open = "abc\n```js\ncode"
  for (let shown = 0; shown <= open.length; shown += 1) {
    assert.equal(ui_safe(open, shown), open.slice(0, shown), `shown ${shown} must be the plain prefix`)
  }

  assert.equal(ui_safe(open, 0), "")
  assert.equal(ui_safe(open, 4), "abc\n")
  assert.equal(ui_safe(open, 6), "abc\n``", "two backticks are not a fence yet")
  assert.equal(ui_safe(open, 7), "abc\n```", "the third backtick opens a fence and stays visible")
  assert.equal(ui_safe(open, 8), "abc\n```j")
  assert.equal(ui_safe(open, open.length), open, "an unclosed fence shows the code that already arrived")

  const closed = "abc\n```\ncode\n```\ntail"
  assert.equal(ui_safe(closed, closed.length), closed)
  assert.equal(ui_safe(closed, 12), closed.slice(0, 12), "a prefix stops inside the fence body, not before it")

  assert.equal(ui_safe("hello world", 5), "hello")
  assert.equal(ui_safe("hello world", 400), "hello world")
})

test("an unclosed fence grows monotonically from the first frame to the last", () => {
  const ui = replay()
  ui.state.partialEl = node()
  const text = `intro\n\`\`\`js\n${"const n = 1\n".repeat(40)}`
  ui.api.revealPush(text)

  const lengths: number[] = []
  while (ui.frames.size) {
    ui.pump()
    const rendered: string = ui.state.partialEl.body.rendered
    lengths.push(rendered.length)
    assert.equal(text.slice(0, rendered.length), rendered, "every painted frame is a clean prefix of the answer")
  }

  assert.ok(lengths.length > 3, `the reveal only painted ${lengths.length} frames`)
  for (let index = 0; index < lengths.length; index += 1) {
    const previous = index === 0 ? 0 : lengths[index - 1]
    assert.ok(lengths[index] >= previous, `frame ${index} went from ${previous} to ${lengths[index]} visible characters`)
  }
  assert.equal(lengths[lengths.length - 1], text.length, "the last frame shows everything")
})

test("a poll that grows the answer past an unclosed fence never shrinks the painted prefix", () => {
  const ui = replay()
  ui.state.partialEl = node()
  const head = "intro\n```js\n"
  const first = `${head}${"a".repeat(395 - head.length)}`
  assert.equal(first.length, 395)
  ui.api.revealPush(first)
  settle(ui)
  assert.equal(ui.state.partialEl.body.rendered, first, "the settled first poll shows the whole code block")
  assert.equal(ui.paints[ui.paints.length - 1], first)
  assert.equal(ui.api.snapshot().shown, 395)

  const second = `${first}${"b".repeat(200)}`
  assert.equal(second.length, 595)
  ui.api.revealPush(second)
  assert.equal(ui.frames.size, 1, "the next poll resumes the reveal instead of finishing on the spot")

  const lengths = ui.paints.map((paint) => paint.length)
  while (ui.frames.size) {
    ui.pump()
    const rendered: string = ui.state.partialEl.body.rendered
    lengths.push(rendered.length)
    assert.equal(second.slice(0, rendered.length), rendered)
  }

  for (let index = 1; index < lengths.length; index += 1) {
    assert.ok(
      lengths[index] >= lengths[index - 1],
      `paint ${index} collapsed from ${lengths[index - 1]} to ${lengths[index]} visible characters`,
    )
  }
  assert.ok(lengths.includes(395), "the poll boundary starts from the length that was already on screen")
  assert.equal(lengths[lengths.length - 1], 595)
  assert.equal(ui.state.partialEl.body.rendered, second)
  assert.deepEqual(ui.warnings, [], "the monotonicity watchdog must stay quiet on a normal poll")
})

test("a finished answer with an unbalanced fence is still rendered in full", () => {
  const ui = replay()
  ui.state.partialEl = node()
  const text = "intro\n```js\nconst a = 1\n\n```\nnaked fence above\n\ntail\n```\nafter"
  ui.api.revealPush(text)
  settle(ui)
  assert.equal(ui.state.partialEl.body.rendered, text, "a complete answer is never trimmed back to a fence")
  assert.equal(ui.api.snapshot().shown, text.length)

  const stuck = replay()
  stuck.state.partialEl = node()
  const lone = "only\n```\nnever closed"
  stuck.api.revealPush(lone)
  settle(stuck)
  assert.equal(stuck.state.partialEl.body.rendered, lone)
})

test("the monotonicity watchdog warns without changing what is painted", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdefgh")
  ui.api.revealStop()
  ui.api.forceShown(6)
  ui.api.revealPaint()
  assert.equal(ui.api.snapshot().max, 6)
  assert.equal(ui.state.partialEl.body.rendered, "abcdef")
  assert.deepEqual(ui.warnings, [])

  ui.api.forceShown(3)
  ui.api.revealPaint()
  assert.equal(ui.warnings.length, 1, "a shorter prefix is reported once")
  assert.match(ui.warnings[0], /went backwards/)
  assert.equal(ui.state.partialEl.body.rendered, "abc", "the watchdog reports but never rewrites the frame")
  assert.equal(ui.api.snapshot().max, 6, "the high water mark is not lowered by the bad frame")

  ui.api.revealReset()
  assert.equal(ui.api.snapshot().max, 0, "a reset clears the high water mark")
})

test("safeRevealPrefix never slices an emoji or a surrogate pair in half", () => {
  const text = "a😀b🧑‍🚀c👨‍👩‍👧‍👦d"
  for (let shown = 0; shown <= text.length + 2; shown += 1) {
    const prefix = ui_safe(text, shown)
    const encoded = JSON.stringify(prefix)
    assert.equal(
      /\\u[dD][89abAB][0-9a-fA-F]{2}/.test(encoded),
      false,
      `shown ${shown} produced a lone surrogate: ${encoded}`,
    )
    assert.equal(text.slice(0, prefix.length), prefix, `shown ${shown} is not a prefix of the answer`)
  }
  assert.equal(ui_safe(text, text.length), text, "a full reveal keeps every character")
  assert.equal(ui_safe("😀\n```\nx", 6), "😀\n```", "an open fence after an emoji keeps the fence and its body")
})

test("revealStep reports that it is done once the shown text reaches the target", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdef")
  ui.api.revealStop()
  assert.equal(ui.frames.size, 0)
  let guard = 0
  let more = true
  while (more && guard < 50) {
    more = ui.api.revealStep()
    guard += 1
  }
  assert.equal(more, false)
  assert.equal(ui.api.snapshot().shown, 6)
  assert.equal(ui.api.revealStep(), false, "a settled reveal must keep reporting that it is done")
  assert.equal(ui.frames.size, 0, "a finished step schedules nothing")
  assert.equal(guard < 50, true)
})

test("a zero, negative, NaN or infinite shown count falls back to an empty prefix", () => {
  for (const shown of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(ui_safe("abcdef", shown), "", `shown ${String(shown)} must render nothing`)
  }

  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdefgh")
  ui.api.forceShown(Number.NaN)
  assert.doesNotThrow(() => ui.api.revealPush("abcdefghi"))
  assert.equal(Number.isFinite(ui.api.snapshot().shown), true)
  assert.doesNotThrow(() => ui.api.revealPaint())
  ui.api.forceShown(-5)
  ui.api.revealPush("abcdefghij")
  assert.equal(ui.api.snapshot().shown, 0)
  assert.doesNotThrow(() => ui.pump())
})

test("prefers-reduced-motion paints the whole partial instead of animating it", () => {
  const ui = replay({ reduced: true })
  ui.state.partialEl = node()
  const text = "字".repeat(500)
  ui.api.revealPush(text)
  assert.equal(ui.frames.size, 0, "no frame loop when motion is reduced")
  assert.equal(ui.state.partialEl.body.rendered, text)
  assert.equal(ui.api.snapshot().shown, 500)

  ui.api.revealPush(`${text}更多`)
  assert.equal(ui.frames.size, 0)
  assert.equal(ui.state.partialEl.body.rendered, `${text}更多`)
})

test("a hidden tab parks the reveal and finishes it once the tab is visible again", () => {
  const ui = replay({ visibility: "hidden" })
  ui.state.partialEl = node()
  const text = "字".repeat(300)
  ui.api.revealPush(text)
  assert.equal(ui.frames.size, 0, "a background tab must not burn frames")
  assert.equal(ui.api.snapshot().shown, 0)

  ui.setVisibility("visible")
  ui.api.revealResume()
  assert.equal(ui.frames.size, 1, "becoming visible resumes the loop")
  ui.pump()
  assert.ok(ui.api.snapshot().shown > 0 && ui.api.snapshot().shown < 300)
  settle(ui)
  assert.equal(ui.state.partialEl.body.rendered, text)
})

test("a document without a visibilityState still reveals instead of freezing", () => {
  const ui = replay({ visibility: "missing" })
  ui.state.partialEl = node()
  ui.api.revealPush("abcdefghij")
  assert.equal(ui.frames.size, 1)
  settle(ui)
  assert.equal(ui.state.partialEl.body.rendered, "abcdefghij")
})

test("a settled reveal paints the whole answer even when its fence never closes", () => {
  const ui = replay()
  ui.state.partialEl = node()
  const text = "intro\n```js\nconst a = 1"
  ui.api.revealPush(text)
  const seen: string[] = []
  while (ui.frames.size) {
    ui.pump()
    seen.push(ui.state.partialEl.body.rendered)
  }
  assert.ok(
    seen.some((frame) => frame.includes("```js")),
    `no frame ever showed the open fence: ${JSON.stringify(seen)}`,
  )
  for (const frame of seen) assert.equal(text.slice(0, frame.length), frame, "every frame is the head of the answer")
  assert.equal(ui.state.partialEl.body.rendered, text, "the last frame must show everything that arrived")
})

test("a frame that lands inside the same character does not repaint", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(200))
  ui.pump()
  const painted = ui.paints.length
  const shown = ui.api.snapshot().shown
  ui.api.forceShown(Math.floor(shown) + 0.4)
  ui.api.revealPaint()
  assert.equal(ui.paints.length, painted, "a fraction of a character is not worth a re-parse")
  ui.api.forceShown(Math.floor(shown) + 1.4)
  ui.api.revealPaint()
  assert.equal(ui.paints.length, painted + 1)
})

test("a backlog is drained at the rate its own arrival implies, with no ceiling", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(1400), 0)
  close(ui.api.snapshot().ema, 2000, "an arrival burst is not clamped to a constant")
  close(ui.api.revealRate(0), 2000, "the queue is empty, so the arrival speed is the rate")
})

test("a queue that is larger than one window is drained before the next poll lands", () => {
  const ui = replay()
  ui.api.forceEma(20)
  close(ui.api.revealRate(700), 1000, "700 queued characters over the 700 ms window is 1000 c/s")
  close(ui.api.revealRate(1400), 2000, "twice the backlog drains twice as fast")
  ui.api.forceEma(Number.NaN)
  assert.equal(ui.api.revealRate(0), 8, "only a lower bound is kept, so nothing freezes")
})

test("clearing the partial drops the reveal state and cancels the frame", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdefghij")
  assert.equal(ui.frames.size, 1)
  ui.api.revealReset()
  assert.equal(ui.frames.size, 0)
  assert.equal(ui.api.snapshot().shown, 0)
  assert.equal(ui.api.snapshot().text, "")
  assert.equal(ui.api.snapshot().row, null)
  assert.equal(ui.api.snapshot().raf, 0)
})

test("syncPartial feeds the reveal instead of painting the whole answer", () => {
  assert.match(syncPartialSource, /revealPush\(text\)/)
  assert.equal(syncPartialSource.includes("renderProse("), false, "the bubble must not be re-rendered in full on every poll")
  assert.match(clearPartialSource, /revealReset\(\)/)
  assert.match(visibilitySource, /revealStop\(\)/)
  assert.match(visibilitySource, /revealResume\(\)/)
})

function ui_safe(text: string, shown: number): string {
  const ui = replay()
  return ui.api.safeRevealPrefix(text, shown)
}

test("a poll that brings no new text leaves the bubble untouched", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdef")
  ui.api.revealShowAll()
  const painted = ui.paints.length
  ui.api.revealPush("abcdef")
  assert.equal(ui.api.snapshot().shown, 6)
  assert.equal(ui.paints.length, painted, "an unchanged answer must not be re-parsed every poll")
  ui.api.revealPush("abcdefg")
  assert.equal(ui.frames.size, 1, "a longer answer starts the reveal again")
})

test("a new target replaces the pending frame instead of stacking a second loop", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(400))
  assert.equal(ui.frames.size, 1)
  ui.api.revealPush("y".repeat(800))
  assert.equal(ui.frames.size, 1, "one loop at a time, even when a frame is already pending")
  ui.api.revealPush("z".repeat(1200))
  assert.equal(ui.frames.size, 1)
  const frames = settle(ui)
  assert.ok(frames < 70)
  assert.equal(ui.state.partialEl.body.rendered, "z".repeat(1200))
  assert.equal(ui.frames.size, 0)
})

test("the arrival window drops the batch that landed exactly one window ago", () => {
  const ui = replay()
  const arrivals: Arrival[] = []
  for (const at of [0, 700, 1400, 2100]) {
    close(ui.api.revealWindowRate(arrivals, at, 700), 1000, `the window is wrong at ${at} ms`)
    assert.equal(arrivals.length, 1, `the window kept ${arrivals.length} batches at ${at} ms`)
  }

  const young: Arrival[] = []
  ui.api.revealWindowRate(young, 0, 350)
  close(ui.api.revealWindowRate(young, 350, 350), 1000, "two halves of a window are one window")
})

test("the blend follows the arrival speed with alpha 0.3 and seeds itself on the first sample", () => {
  const ui = replay()
  assert.equal(ui.api.revealBlendRate(Number.NaN, 500), 500, "the first sample is the whole EMA")
  assert.equal(ui.api.revealBlendRate(500, 500), 500)
  assert.equal(ui.api.revealBlendRate(0, 1000), 300)
  assert.equal(ui.api.revealBlendRate(1000, 0), 700)
})

test("the measured rate is the arrival rate, not twice it and not half of it", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(700), 0)
  close(ui.api.snapshot().ema, 1000, "700 characters inside one window is 1000 c/s")
  ui.api.revealPush("x".repeat(1400), 700)
  close(ui.api.snapshot().ema, 1000, "the poll boundary must not add the previous batch again")
  close(ui.api.revealRate(700), 1000, "the backlog of one poll is drained inside one window")
})

test("a slow emitter still counts its fractional characters instead of rounding them to zero", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("abcdefg", 0)
  close(ui.api.revealRate(7), 10, "seven queued characters over a 700 ms window is 10 c/s")
  for (let frame = 0; frame < 10; frame += 1) ui.pump()
  assert.ok(ui.api.snapshot().shown >= 1, "ten frames at 10 c/s carry 1.67 characters, so one must land")
  assert.ok(ui.api.snapshot().shown < 7, "and the reveal must not jump to the end either")
})

test("finishing the turn drains the queue well inside the 150 ms flush ceiling", () => {
  const ui = replay()
  ui.state.partialEl = node()
  ui.api.revealPush("x".repeat(500))
  ui.api.revealFlush()
  let elapsed = 0
  let frames = 0
  while (ui.frames.size && frames < 100 && ui.api.snapshot().shown < 500) {
    ui.pump()
    elapsed += 1000 / 60
    frames += 1
  }
  assert.equal(ui.api.snapshot().shown, 500, "the tail must be fully painted")
  assert.equal(ui.state.partialEl.body.rendered, "x".repeat(500))
  assert.ok(elapsed <= 150, `the flush took ${elapsed} ms, which is past the ceiling`)
  assert.ok(frames > 1, "a flush is fast, not an instant snap")
})

test("a refresh paints the partial it already had instead of typing it a second time", () => {
  const ui = replay({ boot: true })
  ui.state.partialEl = node()
  const text = "字".repeat(300)
  ui.api.revealPush(text, 0)
  assert.equal(ui.api.snapshot().shown, 300, "the boot payload was on screen before this page existed")
  assert.equal(ui.state.partialEl.body.rendered, text)
  assert.equal(ui.frames.size, 0, "a refreshed page must not replay the whole answer")

  ui.api.revealSealBoot()
  const grown = `${text}${"新".repeat(20)}`
  ui.api.revealPush(grown, 700)
  assert.equal(ui.frames.size, 1, "characters that arrive during this page do animate")
  assert.ok(ui.api.snapshot().shown < grown.length)

  const late = replay()
  late.state.partialEl = node()
  late.api.revealPush("abcdefghij")
  assert.equal(late.api.snapshot().shown, 0, "a turn that starts after boot starts from zero")
})
