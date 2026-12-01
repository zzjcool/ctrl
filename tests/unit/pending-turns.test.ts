import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, test } from "node:test"
import {
  MAX_PENDING_ATTEMPTS,
  MAX_PENDING_TURNS,
  PENDING_TURNS_FILE,
  REPLAY_NOTE,
  dropPendingTurn,
  enqueuePendingTurn,
  listPendingTurns,
  replayText,
  stripReplay,
  takeRetryableTurn,
} from "../../src/server/pending-turns.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"

const QUOTA_BODY =
  'LLM request failed: HTTP 429 from http://fake.local/v1/chat/completions: {"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}'

const QUOTA_CODE_BODY =
  'LLM request failed: HTTP 429 from http://fake.local/v1/chat/completions: {"error":{"code":14018,"message":"daily quota exhausted"}}'

afterEach(() => {
  resetSettings()
})

async function agentHome(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "ctrl-pending-"))
}

async function seedFile(home: string, turns: unknown[]): Promise<void> {
  await writeFile(path.join(home, PENDING_TURNS_FILE), `{"turns":${JSON.stringify(turns)}}`, "utf8")
}

function entry(text: string, attempts: number, lastError = "e"): Record<string, unknown> {
  return { text, origin: "turn", attempts, at: "2026-01-01T00:00:00.000Z", lastError }
}

async function captureStderr(run: () => void): Promise<string> {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    run()
  } finally {
    process.stderr.write = original
  }
  return lines.join("")
}

test("a failed turn is queued and handed back to the retry loop", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "网络断了那条", origin: "turn", error: "fetch failed" })
  assert.equal(listPendingTurns(home).length, 1)
  const taken = takeRetryableTurn(home)
  assert.equal(taken?.text, "网络断了那条")
  assert.equal(taken?.attempts, 1)
  dropPendingTurn(home, "网络断了那条")
  assert.equal(listPendingTurns(home).length, 0, "a successful turn clears its entry")
})

test("the same text failing again counts up, refreshes its stamp and does not pile up", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "同一条", origin: "wake", error: "e1" }, new Date("2026-01-01T00:00:00.000Z"))
  enqueuePendingTurn(home, { text: "同一条", origin: "wake", error: "e2" }, new Date("2026-01-01T00:05:00.000Z"))
  const turns = listPendingTurns(home)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.attempts, 2)
  assert.equal(turns[0]?.lastError, "e2")
  assert.equal(turns[0]?.at, "2026-01-01T00:05:00.000Z", "every attempt refreshes at")
})

test("the attempt cap drops the entry instead of keeping a dead turn forever", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "顽固", origin: "turn", error: "HTTP 500" })
  const taken: number[] = []
  const errors = await captureStderr(() => {
    while (true) {
      const next = takeRetryableTurn(home)
      if (next === undefined) break
      taken.push(next.attempts)
      enqueuePendingTurn(home, { text: next.text, origin: next.origin, error: "HTTP 500" })
    }
  })
  assert.deepEqual(taken, [1, 2], "a retryable failure is retried until the cap")
  assert.deepEqual(listPendingTurns(home), [], "nobody calls dropPendingTurn: exhaustion itself must clear the entry")
  assert.match(errors, new RegExp(`dropping pending turn after ${MAX_PENDING_ATTEMPTS} attempts`), errors)
})

test("maxPendingAttempts 0 drops the first failure instead of holding it forever", async () => {
  seedSettings({ maxPendingAttempts: 0 })
  const home = await agentHome()
  const errors = await captureStderr(() => {
    enqueuePendingTurn(home, { text: "一次就死", origin: "heartbeat", error: "HTTP 500" })
  })
  assert.deepEqual(listPendingTurns(home), [], "zero retries means the failure is not kept around")
  assert.equal(takeRetryableTurn(home), undefined)
  assert.match(errors, /dropping pending turn after 1 attempt/, errors)
})

test("capacity eviction spares retryable turns and drops the exhausted ones first", async () => {
  const home = await agentHome()
  await seedFile(home, [
    entry("死 1", MAX_PENDING_ATTEMPTS),
    entry("活 1", 1),
    entry("死 2", MAX_PENDING_ATTEMPTS),
    entry("活 2", 2),
    entry("活 3", 1),
  ])
  assert.equal(listPendingTurns(home).length, MAX_PENDING_TURNS)
  const errors = await captureStderr(() => {
    enqueuePendingTurn(home, { text: "新 1", origin: "turn", error: "e" })
    enqueuePendingTurn(home, { text: "新 2", origin: "turn", error: "e" })
  })
  const texts = listPendingTurns(home).map((turn) => turn.text)
  assert.equal(texts.length, MAX_PENDING_TURNS)
  for (const kept of ["活 1", "活 2", "活 3", "新 1", "新 2"]) assert.ok(texts.includes(kept), `lost ${kept}: ${texts.join(",")}`)
  assert.doesNotMatch(errors, /oldest retryable/, errors)
  assert.match(errors, /evicting an exhausted pending turn/, errors)
})

test("evicting a retryable turn is possible only when nothing is exhausted, and it is logged", async () => {
  const home = await agentHome()
  const retryable = Array.from({ length: MAX_PENDING_TURNS }, (_unused, index) => entry(`活 ${index + 1}`, 1))
  await seedFile(home, retryable)
  const errors = await captureStderr(() => {
    enqueuePendingTurn(home, { text: "新 1", origin: "turn", error: "e" })
  })
  const texts = listPendingTurns(home).map((turn) => turn.text)
  assert.equal(texts.length, MAX_PENDING_TURNS)
  assert.deepEqual(texts, ["活 2", "活 3", "活 4", "活 5", "新 1"], "the oldest retryable turn gives way")
  assert.match(errors, /evicting the oldest retryable pending turn: 活 1/, errors)
})

test("a spent quota is dropped on the first failure instead of burning retries", async () => {
  const home = await agentHome()
  const errors = await captureStderr(() => {
    enqueuePendingTurn(home, { text: "额度", origin: "turn", error: QUOTA_BODY })
    enqueuePendingTurn(home, { text: "额度码", origin: "wake", error: QUOTA_CODE_BODY })
  })
  assert.deepEqual(listPendingTurns(home), [], "a permanent error is never queued")
  assert.match(errors, /dropping pending turn after a permanent error/, errors)
  assert.match(errors, /insufficient_quota/, errors)
})

test("a quota entry left by an older build is dropped instead of retried", async () => {
  const home = await agentHome()
  await seedFile(home, [entry("旧额度", 1, QUOTA_BODY)])
  const errors = await captureStderr(() => {
    assert.equal(takeRetryableTurn(home), undefined, "a spent quota must never be retried")
  })
  assert.deepEqual(listPendingTurns(home), [], "the dead entry is cleared from the file")
  assert.match(errors, /dropping pending turn after a permanent error/, errors)
})

test("an old pending file still reads and the write format is unchanged", async () => {
  const home = await agentHome()
  const old = `{"turns":[{"text":"老条目","origin":"wake","attempts":1,"at":"2025-11-01T00:00:00.000Z","lastError":"old"}]}\n`
  await writeFile(path.join(home, PENDING_TURNS_FILE), old, "utf8")
  const turns = listPendingTurns(home)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.text, "老条目")
  assert.equal(takeRetryableTurn(home)?.text, "老条目")
  enqueuePendingTurn(home, { text: "新条目", origin: "turn", error: "e" }, new Date("2026-01-02T03:04:05.000Z"))
  const raw = await readFile(path.join(home, PENDING_TURNS_FILE), "utf8")
  assert.match(raw, /^\{"turns":\[\{.*\}\]\}\n$/, raw)
  const parsed = JSON.parse(raw) as { turns: Record<string, unknown>[] }
  assert.deepEqual(Object.keys(parsed.turns[0] ?? {}).sort(), ["at", "attempts", "lastError", "origin", "text"])
  assert.equal(parsed.turns[1]?.at, "2026-01-02T03:04:05.000Z")
})

test("an empty turn is never queued", async () => {
  const home = await agentHome()
  assert.equal(enqueuePendingTurn(home, { text: "   ", origin: "turn", error: "e" }), undefined)
  assert.equal(listPendingTurns(home).length, 0)
})

test("a retried turn says it is a replay, so the model does not do the work twice", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "[ctrl] 20261201T093438Z-e1ee8e finished → proposal 20261201-173437", origin: "wake", error: "turn interrupted by shutdown" })
  const taken = takeRetryableTurn(home)
  assert.equal(taken?.text, "[ctrl] 20261201T093438Z-e1ee8e finished → proposal 20261201-173437", "the file keeps the message it was given")
  const delivered = replayText(taken?.text ?? "")
  assert.ok(delivered.startsWith("[ctrl] 20261201T093438Z-e1ee8e finished"), "the wake keeps its prefix, so the log still finds it")
  assert.ok(delivered.includes(REPLAY_NOTE), "the retry is labelled as one")
  assert.equal(replayText(delivered), delivered, "a replay is never labelled twice")
  assert.equal(stripReplay(delivered), taken?.text, "the queue entry still matches the text it was stored under")
})

test("the replay label does not split one entry into two", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "同一条", origin: "wake", error: "e1" })
  enqueuePendingTurn(home, { text: replayText("同一条"), origin: "wake", error: "e2" })
  assert.equal(listPendingTurns(home).length, 1, "a retried turn failing again counts up instead of piling up")
  assert.equal(listPendingTurns(home)[0]?.attempts, 2)
})

test("a successful retry clears its entry even though it ran with the replay label", async () => {
  const home = await agentHome()
  enqueuePendingTurn(home, { text: "网络断了那条", origin: "turn", error: "fetch failed" })
  dropPendingTurn(home, replayText("网络断了那条"))
  assert.equal(listPendingTurns(home).length, 0)
})

test("the retry loop is the one place that labels a replay", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
  const server = readFileSync(path.join(root, "src/server/server.ts"), "utf8")
  assert.match(server, /runTurn\(ctx, log, replayText\(turn\.text\)/, "a retried turn is delivered through replayText")
  assert.doesNotMatch(server, /runTurn\(ctx, log, turn\.text,/, "no path hands the stored text over unlabelled")
})
