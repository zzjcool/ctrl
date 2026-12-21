import assert from "node:assert/strict"
import { test } from "node:test"
import type { Socket } from "node:net"
import { raceConnections } from "../../src/engine/llm-connection.ts"
import type { ConnectAttempt } from "../../src/engine/llm-connection.ts"

interface FakeAttempt extends ConnectAttempt {
  connect(): void
  fail(error: Error): void
  destroyed: boolean
}

function fakeAttempt(address: string): FakeAttempt {
  let connected: (() => void) | undefined
  let failed: ((error: Error) => void) | undefined
  return {
    address,
    family: 4,
    socket: {} as Socket,
    destroyed: false,
    onConnected(listener) {
      connected = listener
    },
    onError(listener) {
      failed = listener
    },
    connect() {
      connected?.()
    },
    fail(error) {
      failed?.(error)
    },
    destroy() {
      this.destroyed = true
    },
  }
}

const ADDRESSES = [
  { address: "192.0.2.1", family: 4 },
  { address: "192.0.2.2", family: 4 },
]

test("a healthy second address wins when the first handshake stalls", async () => {
  const attempts = new Map<string, FakeAttempt>()
  const startedAt = Date.now()
  const race = raceConnections(
    ADDRESSES,
    (address) => {
      const attempt = fakeAttempt(address.address)
      attempts.set(address.address, attempt)
      return attempt
    },
    { staggerMs: 10, timeoutMs: 500 },
  )
  setTimeout(() => attempts.get("192.0.2.2")?.connect(), 25)
  const winner = await race
  assert.equal(winner.address, "192.0.2.2")
  assert.equal(attempts.get("192.0.2.1")?.destroyed, true)
  assert.equal(attempts.get("192.0.2.2")?.destroyed, false)
  assert.ok(Date.now() - startedAt < 400)
})

test("the first healthy address settles before later addresses are started", async () => {
  const attempts: FakeAttempt[] = []
  const race = raceConnections(
    ADDRESSES,
    (address) => {
      const attempt = fakeAttempt(address.address)
      attempts.push(attempt)
      queueMicrotask(() => attempt.connect())
      return attempt
    },
    { staggerMs: 100, timeoutMs: 500 },
  )
  const winner = await race
  assert.equal(winner.address, "192.0.2.1")
  assert.equal(attempts.length, 1)
})

test("all failing addresses reject with the last connection error", async () => {
  const attempts: FakeAttempt[] = []
  const race = raceConnections(
    ADDRESSES,
    (address) => {
      const attempt = fakeAttempt(address.address)
      attempts.push(attempt)
      queueMicrotask(() => attempt.fail(new Error(address.address === "192.0.2.1" ? "first down" : "ECONNREFUSED")))
      return attempt
    },
    { staggerMs: 5, timeoutMs: 500 },
  )
  await assert.rejects(race, /ECONNREFUSED/)
  assert.equal(attempts.length, 2)
  assert.equal(attempts.every((attempt) => attempt.destroyed), true)
})

test("a stalled connection rejects with the undici connect timeout code", async () => {
  const race = raceConnections(ADDRESSES, (address) => fakeAttempt(address.address), {
    staggerMs: 5,
    timeoutMs: 30,
  })
  await assert.rejects(race, (error: Error & { code?: string }) => {
    assert.equal(error.name, "ConnectTimeoutError")
    assert.equal(error.code, "UND_ERR_CONNECT_TIMEOUT")
    assert.match(error.message, /192\.0\.2\.1/)
    return true
  })
})
