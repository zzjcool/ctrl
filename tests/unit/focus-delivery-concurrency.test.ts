import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusActorService, FocusNotice } from "../../src/focus/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import type { FocusActorEvent, FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import type { FocusSessionBackend, FocusSessionEvent, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

class SlowQueueFactory implements FocusSessionFactory {
  readonly processed: string[] = []
  readonly steered: string[] = []
  last: SlowQueueBackend | undefined

  async create(): Promise<FocusSessionBackend> {
    this.last = new SlowQueueBackend(this)
    return this.last
  }
}

class SlowQueueBackend implements FocusSessionBackend {
  private readonly factory: SlowQueueFactory
  private readonly listeners = new Set<(event: FocusSessionEvent) => void>()
  private readonly queue: Array<{ id: string; text: string; mode: "normal" | "steer" | "follow_up" | "redirect" }> = []
  private disposed = false
  private active: { timer: NodeJS.Timeout; resolve: () => void } | undefined

  constructor(factory: SlowQueueFactory) {
    this.factory = factory
  }

  subscribe(listener: (event: FocusSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async prompt(message: Parameters<FocusSessionBackend["prompt"]>[0]): Promise<void> {
    if (this.disposed) throw new Error("focus session is disposed")
    if (this.active !== undefined) {
      if (message.mode === "steer") {
        this.steerMessage(message)
        return
      }
      this.queue.push({ id: message.id, text: message.text, mode: message.mode })
      return
    }
    await this.startRun(message)
  }

  async steer(message: Parameters<FocusSessionBackend["steer"]>[0]): Promise<void> {
    this.steerMessage(message)
  }

  async followUp(message: Parameters<FocusSessionBackend["followUp"]>[0]): Promise<void> {
    this.queue.push({ id: message.id, text: message.text, mode: message.mode })
  }

  isBusy(): boolean {
    return this.active !== undefined || this.queue.length > 0
  }

  clearQueue(): void {
    this.queue.length = 0
  }

  async abort(): Promise<void> {
    const current = this.active
    if (current === undefined) return
    this.active = undefined
    clearTimeout(current.timer)
    current.resolve()
    this.emit("turn_end", { aborted: true })
  }

  dispose(): void {
    this.disposed = true
    this.queue.length = 0
    const current = this.active
    if (current === undefined) return
    this.active = undefined
    clearTimeout(current.timer)
    current.resolve()
  }

  private emit(kind: FocusActorEvent["kind"], data: Record<string, unknown> = {}): void {
    for (const listener of [...this.listeners]) listener({ kind, data })
  }

  private steerMessage(message: { id: string; text: string }): void {
    this.factory.steered.push(message.text)
    this.emit("text", { text: message.text, messageId: message.id, steer: true })
  }

  private pump(): void {
    if (this.disposed || this.active !== undefined) return
    const next = this.queue.shift()
    if (next !== undefined) void this.startRun(next)
  }

  private startRun(message: { id: string; text: string; mode: string }): Promise<void> {
    this.factory.processed.push(message.text)
    this.emit("turn_start", { messageId: message.id, mode: message.mode })
    this.emit("text", { text: message.text, messageId: message.id })
    const match = /wait:(\d+)/u.exec(message.text)
    const waitMs = match === null ? 5 : Number(match[1])
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.finishRun(message.id, resolve), waitMs)
      this.active = { timer, resolve }
    })
  }

  private finishRun(messageId: string, resolve: () => void): void {
    if (this.active === undefined) return
    this.active = undefined
    this.emit("turn_end", { messageId })
    resolve()
    if (!this.disposed) setImmediate(() => this.pump())
  }
}

function actorSpec(root: string, focusId: string): FocusActorSpec {
  return {
    focusId,
    title: focusId,
    goal: `goal ${focusId}`,
    cwd: root,
    sessionDir: path.join(root, "sessions", focusId),
  }
}

test("daemon queues, steers, and redirects concurrent messages on a busy actor without errors or loss", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-delivery-daemon-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const probe = new SlowQueueFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: probe,
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handle = await client.open(actorSpec(root, "busy-modes"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    assert.deepEqual(
      await handle.send({ id: "m1", sender: "main", text: "wait:600 first", mode: "normal", at: "t1" }),
      { ok: true, disposition: "started" },
    )
    await waitFor(() => events.some((event) => event.kind === "turn_start"), 2_000, "turn_start")
    assert.deepEqual(
      await handle.send({ id: "m2", sender: "system", text: "note while running", mode: "normal", at: "t2" }),
      { ok: true, disposition: "queued" },
    )
    assert.deepEqual(
      await handle.send({ id: "m3", sender: "main", text: "second follow up", mode: "follow_up", at: "t3" }),
      { ok: true, disposition: "queued" },
    )
    assert.deepEqual(
      await handle.send({ id: "m4", sender: "main", text: "hurry up", mode: "steer", at: "t4" }),
      { ok: true, disposition: "steered" },
    )
    assert.deepEqual(
      await handle.send({ id: "m5", sender: "main", text: "third queued", mode: "normal", at: "t5" }),
      { ok: true, disposition: "queued" },
    )
    await waitFor(() => probe.processed.length === 4, 3_000, "all queued messages delivered")
    await waitFor(() => handle.status() === "idle", 2_000, "idle after queued drain")
    await waitFor(() => probe.last !== undefined && !probe.last.isBusy(), 2_000, "backend idle after queued drain")
    assert.deepEqual(probe.processed, ["wait:600 first", "note while running", "second follow up", "third queued"])
    assert.deepEqual(probe.steered, ["hurry up"])
    assert.equal(events.some((event) => event.kind === "error"), false)
    assert.deepEqual(
      await handle.send({ id: "r1", sender: "main", text: "wait:800 slow", mode: "normal", at: "t6" }),
      { ok: true, disposition: "started" },
    )
    await waitFor(() => probe.processed.includes("wait:800 slow"), 2_000, "slow run start")
    assert.deepEqual(
      await handle.send({ id: "r2", sender: "main", text: "stale queued", mode: "normal", at: "t7" }),
      { ok: true, disposition: "queued" },
    )
    assert.deepEqual(
      await handle.send({ id: "r3", sender: "main", text: "wait:20 fresh direction", mode: "redirect", at: "t8" }),
      { ok: true, disposition: "started" },
    )
    await waitFor(() => probe.processed.includes("wait:20 fresh direction"), 2_000, "redirect fresh run")
    await waitFor(() => handle.status() === "idle", 2_000, "idle after redirect")
    assert.equal(probe.processed.includes("stale queued"), false)
    assert.equal(events.some((event) => event.kind === "error"), false)
  } finally {
    await client.shutdownDaemon().catch(() => undefined)
    await server.close().catch(() => undefined)
    rmTreeSync(root)
  }
})

function expectQueued(result: Awaited<ReturnType<FocusActorService["sendMessage"]>>, disposition: string): void {
  assert.equal(result.ok, true)
  assert.equal(result.ok ? result.ack?.ok === true && result.ack.disposition : "", disposition)
}

async function sendServiceBurst(service: FocusActorService, focusId: string, factory: SlowQueueFactory): Promise<void> {
  expectQueued(await service.sendMessage({ focusId, sender: "main", text: "wait:10 queued normal", mode: "normal" }), "queued")
  expectQueued(
    await service.sendMessage({ focusId, sender: "main", text: "wait:10 queued follow_up", mode: "follow_up" }),
    "queued",
  )
  expectQueued(await service.sendMessage({ focusId, sender: "main", text: "steer while busy", mode: "steer" }), "steered")
  const updated = await service.updateFocus({
    focusId,
    title: "running incident regression updated",
    note: "wait:10 update note while running",
  })
  assert.equal(updated.ok, true)
  expectQueued(await service.sendMessage({ focusId, sender: "system", text: "wait:10 automatic nudge", mode: "normal" }), "queued")
  await waitFor(
    () =>
      factory.processed.some((text) => text.includes("wait:10 queued normal")) &&
      factory.processed.some((text) => text.includes("wait:10 queued follow_up")) &&
      factory.processed.some((text) => text.includes("wait:10 update note while running")) &&
      factory.processed.some((text) => text.includes("wait:10 automatic nudge")),
    4_000,
    "all concurrent deliveries processed",
  )
  assert.deepEqual(factory.steered, ["steer while busy"])
}

function assertServiceStayedActive(input: {
  service: FocusActorService
  db: MemoryDb
  focusId: string
  observations: FocusActorEvent[]
  notices: FocusNotice[]
}): void {
  const { service, db, focusId, observations, notices } = input
  assert.equal(notices.some((notice) => notice.kind === "error"), false)
  assert.equal(notices.some((notice) => notice.text.includes("执行异常")), false)
  assert.equal(getActorFocus(db, focusId)?.actorState, "active")
  assert.equal(service.inspectFocus(focusId)?.lastError, undefined)
  assert.equal(observations.some((event) => event.kind === "error"), false)
}

test("focus service concurrent focus_message, update note and system nudge never mark a running focus failed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-delivery-service-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const factory = new SlowQueueFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: factory,
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  const db = openMemoryDb(":memory:")
  const notices: FocusNotice[] = []
  const observations: FocusActorEvent[] = []
  const service = createFocusActorService({
    db,
    agentHome,
    defaultWorkspace: root,
    runtime: client,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job", output: "ok" }),
    readSubagents: () => [],
    stopSubagent: async () => ({ ok: true, detail: "stopped" }),
    autoSettleOnIdle: false,
    onNotice: (notice) => notices.push(notice),
    onEvent: (event) => observations.push(event),
  })
  try {
    const focus = await service.openFocus({
      title: "running incident regression",
      goal: "wait:600 initial slow task",
      stages: ["执行", "验收"],
      cwd: root,
    })
    await waitFor(() => observations.some((event) => event.kind === "turn_start"), 2_000, "initial turn_start")
    await sendServiceBurst(service, focus.id, factory)
    assertServiceStayedActive({ service, db, focusId: focus.id, observations, notices })
  } finally {
    await service.close().catch(() => undefined)
    db.close()
    await client.shutdownDaemon().catch(() => undefined)
    await server.close().catch(() => undefined)
    rmTreeSync(root)
  }
})
