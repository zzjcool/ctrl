import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  MAX_PENDING_ATTEMPTS,
  dropPendingTurn,
  enqueuePendingTurn,
  exhaustedTurns,
  listPendingTurns,
  takeRetryableTurn,
} from "../../src/server/pending-turns.ts"

test("a failed turn is queued and handed back to the retry loop", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pending-"))
  enqueuePendingTurn(home, { text: "网络断了那条", origin: "turn", error: "fetch failed" })
  assert.equal(listPendingTurns(home).length, 1)
  const taken = takeRetryableTurn(home)
  assert.equal(taken?.text, "网络断了那条")
  assert.equal(taken?.attempts, 1)
  dropPendingTurn(home, "网络断了那条")
  assert.equal(listPendingTurns(home).length, 0, "a successful turn clears its entry")
})

test("the same text failing again counts up instead of piling up", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pending-"))
  enqueuePendingTurn(home, { text: "同一条", origin: "wake", error: "e1" })
  enqueuePendingTurn(home, { text: "同一条", origin: "wake", error: "e2" })
  const turns = listPendingTurns(home)
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.attempts, 2)
  assert.equal(turns[0]?.lastError, "e2")
})

test("a turn stops being retried after the attempt cap, and stays visible", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pending-"))
  enqueuePendingTurn(home, { text: "顽固", origin: "turn", error: "e" })
  while (true) {
    const next = takeRetryableTurn(home)
    if (next === undefined) break
    enqueuePendingTurn(home, { text: next.text, origin: next.origin, error: "e" })
  }
  assert.equal(takeRetryableTurn(home), undefined, "an exhausted turn must not be retried forever")
  const exhausted = exhaustedTurns(home)
  assert.equal(exhausted.length, 1)
  assert.equal(exhausted[0]?.attempts, MAX_PENDING_ATTEMPTS)
  dropPendingTurn(home, "顽固")
  assert.equal(listPendingTurns(home).length, 0)
})

test("an aborted or empty turn is never queued", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pending-"))
  assert.equal(enqueuePendingTurn(home, { text: "   ", origin: "turn", error: "e" }), undefined)
  assert.equal(listPendingTurns(home).length, 0)
})
