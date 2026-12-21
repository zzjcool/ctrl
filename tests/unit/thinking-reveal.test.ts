import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  THINKING_REVEAL_FLUSH_DRAIN_MS,
  THINKING_REVEAL_MIN_RATE,
  THINKING_REVEAL_RATE_ALPHA,
  THINKING_REVEAL_RATE_WINDOW_MS,
  createThinkingReveal,
  feedThinkingReveal,
  flushThinkingReveal,
  stepThinkingReveal,
  thinkingPrefix,
} from "../../src/web/public/thinking-reveal.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function collect(text: string, chunks: string[], stepMs = 16, chunkMs = 120): { steps: number[]; final: string; elapsed: number } {
  const reveal = createThinkingReveal()
  let at = 0
  let built = ""
  let index = 0
  let shown = ""
  const steps: number[] = []
  let elapsed = 0
  let nextChunkAt = 0
  for (let tick = 0; tick < 2000; tick += 1) {
    if (index < chunks.length && at >= nextChunkAt) {
      built += chunks[index]
      feedThinkingReveal(reveal, built, at)
      index += 1
      nextChunkAt += chunkMs
    }
    at += stepMs
    const prefix = stepThinkingReveal(reveal, at)
    assert.ok(prefix.startsWith(shown), "the reveal only appends, never rewrites or duplicates")
    if (prefix.length > shown.length) steps.push(prefix.length - shown.length)
    shown = prefix
    if (index >= chunks.length && shown === text) {
      elapsed = at
      break
    }
  }
  return { steps, final: shown, elapsed }
}

test("thinking reveal uses the exact cadence constants of the prose reveal", () => {
  assert.equal(THINKING_REVEAL_RATE_WINDOW_MS, 700)
  assert.equal(THINKING_REVEAL_RATE_ALPHA, 0.3)
  assert.equal(THINKING_REVEAL_MIN_RATE, 8)
  assert.equal(THINKING_REVEAL_FLUSH_DRAIN_MS, 75)
  const revealSource = readFileSync(path.join(repoRoot, "src/web/public/reveal.js"), "utf8")
  assert.match(revealSource, /const REVEAL_RATE_WINDOW_MS = 700/u)
  assert.match(revealSource, /const REVEAL_RATE_ALPHA = 0\.3/u)
  assert.match(revealSource, /const REVEAL_MIN_RATE = 8/u)
  assert.match(revealSource, /const REVEAL_FLUSH_DRAIN_MS = 75/u)
})

test("a whole block that lands at once spreads across frames in order", () => {
  const text = "好的，我先看清题目要求。这是一段完整的推理内容，用于验证极快到达时仍逐字显示。"
  const reveal = createThinkingReveal()
  feedThinkingReveal(reveal, text, 0)
  let at = 0
  let shown = ""
  const steps: number[] = []
  for (let tick = 0; tick < 400 && shown.length < text.length; tick += 1) {
    at += 16
    const prefix = stepThinkingReveal(reveal, at)
    assert.ok(prefix.startsWith(shown))
    if (prefix.length > shown.length) steps.push(prefix.length - shown.length)
    shown = prefix
  }
  assert.equal(shown, text, "the final text is exact, with no character lost or repeated")
  assert.ok(steps.length > 5, "a whole block must not appear in one jump")
  assert.ok(Math.max(...steps) <= 6, `expected small frame steps, got ${Math.max(...steps)}`)
})

test("chunks landing every 120ms stay incremental and finish with the exact text", () => {
  const chunks = [
    "好的，我先看清题目要求。",
    "这是一段用于复现思考块流式显示的较长推理内容，",
    "逐步分析每一个条件与约束，",
    "确认正文和思考是否采用相同的平滑揭示节奏。",
    "然后再给出最终结论与建议。",
  ]
  const text = chunks.join("")
  const result = collect(text, chunks)
  assert.equal(result.final, text)
  assert.ok(result.steps.length >= 20, `expected many small steps, got ${result.steps.length}`)
  assert.ok(Math.max(...result.steps) <= 8, `expected no chunk-sized jump, got ${Math.max(...result.steps)}`)
  assert.ok(result.steps.reduce((sum, step) => sum + step, 0) === text.length)
})

test("flushing at message end drains the queue well inside the exit fade", () => {
  const reveal = createThinkingReveal()
  const text = "abcdefghijklmnopqrstuvwxyz".repeat(4)
  feedThinkingReveal(reveal, text, 0)
  stepThinkingReveal(reveal, 16)
  flushThinkingReveal(reveal)
  let at = 16
  let elapsed = 0
  for (let tick = 0; tick < 40 && reveal.shown < text.length; tick += 1) {
    at += 16
    elapsed += 16
    stepThinkingReveal(reveal, at)
  }
  assert.equal(reveal.shown, text.length, "the flush must land every character")
  assert.equal(thinkingPrefix(reveal.text, reveal.shown), text)
  assert.ok(elapsed <= 150, `the flush took ${elapsed} ms`)
})

test("a surrogate pair is never cut in half while revealing", () => {
  const text = "a😀bcdefghij"
  const reveal = createThinkingReveal()
  feedThinkingReveal(reveal, text, 0)
  let at = 0
  let shown = ""
  for (let tick = 0; tick < 200 && shown.length < text.length; tick += 1) {
    at += 16
    const prefix = stepThinkingReveal(reveal, at)
    const last = prefix.charCodeAt(prefix.length - 1)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), "a lone high surrogate must never be painted")
    shown = prefix
  }
  assert.equal(shown, text)
})

test("a replacement text restarts from empty instead of mixing with the old prefix", () => {
  const reveal = createThinkingReveal()
  feedThinkingReveal(reveal, "old thought", 0)
  for (let tick = 1; tick <= 8; tick += 1) stepThinkingReveal(reveal, tick * 16)
  assert.ok(reveal.shown > 0)
  feedThinkingReveal(reveal, "new", 200)
  assert.equal(reveal.text, "new")
  assert.equal(reveal.shown, 0)
  let shown = ""
  for (let tick = 0; tick < 100 && shown.length < 3; tick += 1) {
    shown = stepThinkingReveal(reveal, 200 + (tick + 1) * 16)
  }
  assert.equal(shown, "new")
})

test("slow single-character deltas stay ordered and complete without backlog", () => {
  const reveal = createThinkingReveal()
  const text = "慢速思考逐字到达"
  let at = 0
  let built = ""
  let shown = ""
  for (const ch of text) {
    built += ch
    feedThinkingReveal(reveal, built, at)
    for (let tick = 0; tick < 13; tick += 1) {
      at += 16
      const prefix = stepThinkingReveal(reveal, at)
      assert.ok(prefix.startsWith(shown))
      shown = prefix
    }
  }
  for (let tick = 0; tick < 30 && shown.length < text.length; tick += 1) {
    at += 16
    shown = stepThinkingReveal(reveal, at)
  }
  assert.equal(shown, text)
  assert.equal(thinkingPrefix(reveal.text, reveal.shown), text)
})
