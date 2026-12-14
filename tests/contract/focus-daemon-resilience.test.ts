import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { FocusActorEvent, FocusActorHandle, FocusActorMessage, FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import type { FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { rmTree } from "../support/scratch.ts"

const TEST_TIMEOUT_MS = 30_000
const trackedPids = new Set<number>()
const trackedDirs: string[] = []

after(async () => {
  for (const pid of [...trackedPids]) killPid(pid)
  trackedPids.clear()
  for (const dir of trackedDirs) await rmTree(dir)
  trackedDirs.length = 0
})

function spec(focusId: string, root: string): FocusActorSpec {
  const cwd = path.join(root, "work", focusId)
  const sessionDir = path.join(root, "sessions", focusId)
  mkdirSync(cwd, { recursive: true })
  return { focusId, title: `title ${focusId}`, goal: `goal ${focusId}`, cwd, sessionDir }
}

function message(id: string, text: string): FocusActorMessage {
  return { id, sender: "main", text, mode: "normal", at: "2026-11-30T00:00:00.000Z" }
}

function listen(handle: FocusActorHandle): FocusActorEvent[] {
  const events: FocusActorEvent[] = []
  handle.onEvent((event) => events.push(event))
  return events
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function killPid(pid: number): void {
  if (!isAlive(pid)) {
    trackedPids.delete(pid)
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {

    }
  }
  trackedPids.delete(pid)
}

test("a running focus survives client disconnect and reattaches over a new socket", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-resilience-live-"))
  trackedDirs.push(root)
  const agentHome = path.join(root, "agent")
  const first = new DaemonFocusActorRuntime({ agentHome, daemonConfig: { backend: "echo" } })
  const second = new DaemonFocusActorRuntime({ agentHome, daemonConfig: { backend: "echo" } })
  let pid = 0
  try {
    const handle = await first.open(spec("live-1", root))
    const ping = await first.pingDaemon()
    pid = ping.pid
    trackedPids.add(pid)
    assert.ok(pid > 0)
    const events = listen(handle)
    assert.deepEqual(await handle.send(message("m1", "wait:700 keep running")), { ok: true, disposition: "started" })
    await waitFor(() => events.some((event) => event.kind === "turn_start"), 5_000, "first client turn_start")
    await first.close()
    assert.equal(isAlive(pid), true)
    const attached = await second.attach("live-1")
    assert.ok(attached !== undefined)
    const reconnectedPing = await second.pingDaemon()
    assert.equal(reconnectedPing.pid, pid)
    const replayed = attached === undefined ? [] : listen(attached)
    await waitFor(() => replayed.some((event) => event.kind === "turn_end"), 5_000, "turn_end after reconnect")
    assert.ok(replayed.some((event) => event.kind === "text" && event.data.text === "wait:700 keep running"))
    await waitFor(() => attached.status() === "idle", 2_000, "idle after reconnect")
    const active = await second.listActive()
    assert.deepEqual(active.map((item) => item.focusId), ["live-1"])
  } finally {
    await second.shutdownDaemon()
    await first.close()
    if (pid > 0) killPid(pid)
    trackedPids.delete(pid)
  }
})

interface RemoteToolProbe {
  toolResults: Array<{ ok: boolean; output: string }>
  toolStart: Promise<void>
  sessionFactory: FocusSessionFactory
}

function remoteToolSessionFactory(): RemoteToolProbe {
  const toolResults: Array<{ ok: boolean; output: string }> = []
  let toolStarted: () => void = () => undefined
  const toolStart = new Promise<void>((resolve) => {
    toolStarted = resolve
  })
  const sessionFactory: FocusSessionFactory = {
    create: async (options) => {
      const listeners = new Set<(event: { kind: FocusActorEvent["kind"]; data: Record<string, unknown> }) => void>()
      const tools = (options.customTools ?? []) as Array<{
        name?: string
        execute: (
          callId: string,
          params: Record<string, unknown>,
        ) => Promise<{ content: Array<{ type: string; text: string }>; details?: { ok?: boolean } }>
      }>
      return {
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        prompt: async (item) => {
          for (const listener of [...listeners]) listener({ kind: "turn_start", data: { messageId: item.id } })
          await sleep(150)
          const tool = tools.find((entry) => entry.name === "focus_report_progress")
          if (tool !== undefined) {
            toolStarted()
            const result = await tool.execute("call-1", { summary: "after reconnect" })
            const output = result.content.map((part) => part.text).join("\n")
            toolResults.push({ ok: result.details?.ok !== false, output })
            for (const listener of [...listeners]) listener({ kind: "text", data: { text: output, delta: output } })
          }
          for (const listener of [...listeners]) listener({ kind: "turn_end", data: { messageId: item.id } })
        },
        steer: async () => undefined,
        followUp: async () => undefined,
        abort: async () => undefined,
        dispose: () => undefined,
      }
    },
  }
  return { toolResults, toolStart, sessionFactory }
}

test("a remote tool call survives client disconnect and completes after reconnect", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-resilience-tool-"))
  trackedDirs.push(root)
  const agentHome = path.join(root, "agent")
  const socketPath = path.join(root, "focus-runtime.sock")
  const probe = remoteToolSessionFactory()
  const daemon = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: probe.sessionFactory,
    reconnectWaitMs: 5_000,
  })
  const first = new DaemonFocusActorRuntime({ agentHome, socketPath })
  let second: DaemonFocusActorRuntime | undefined
  try {
    const cwd = path.join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const handle = await first.open({
      focusId: "tool-1",
      title: "tool reconnect",
      goal: "run the remote tool",
      cwd,
      sessionDir: path.join(root, "sessions", "tool-1"),
    })
    const ack = await handle.send(message("m1", "run remote tool"))
    assert.equal(ack.ok, true)
    await first.close()
    await withTimeout(probe.toolStart, 5_000, "remote tool to start after disconnect")
    const invoked: Array<{ focusId: string; name: string; args: Record<string, unknown> }> = []
    second = new DaemonFocusActorRuntime({
      agentHome,
      socketPath,
      toolExecutor: async (focusId, name, args) => {
        invoked.push({ focusId, name, args })
        return { ok: true, output: "progress recorded after reconnect" }
      },
    })
    await sleep(200)
    const attached = await second.attach("tool-1")
    assert.ok(attached !== undefined)
    await waitFor(() => probe.toolResults.length === 1, 5_000, "remote tool result")
    assert.deepEqual(probe.toolResults[0], { ok: true, output: "progress recorded after reconnect" })
    assert.equal(invoked.length, 1)
    assert.equal(invoked[0]?.focusId, "tool-1")
    assert.equal(invoked[0]?.name, "focus_report_progress")
    assert.deepEqual(invoked[0]?.args, { summary: "after reconnect" })
  } finally {
    if (second !== undefined) await second.shutdownDaemon()
    await first.close()
    await daemon.close()
  }
})

test("client respawns a SIGKILLed daemon and restores active focus sessions", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-resilience-crash-"))
  trackedDirs.push(root)
  const agentHome = path.join(root, "agent")
  let crashResolve: () => void = () => {}
  const crashSeen = new Promise<void>((resolve) => {
    crashResolve = resolve
  })
  let crashCount = 0
  const client = new DaemonFocusActorRuntime({
    agentHome,
    daemonConfig: { backend: "echo" },
    onDaemonCrash: () => {
      crashCount += 1
      crashResolve()
    },
  })
  let firstPid = 0
  let secondPid = 0
  try {
    const handle = await client.open(spec("crash-1", root))
    const events = listen(handle)
    assert.deepEqual(await handle.send(message("m1", "wait:5000 hold")), { ok: true, disposition: "started" })
    await waitFor(() => events.some((event) => event.kind === "turn_start"), 5_000, "turn_start before kill")
    const ping = await client.pingDaemon()
    firstPid = ping.pid
    trackedPids.add(firstPid)
    killPid(firstPid)
    await withTimeout(crashSeen, 5_000, "crash callback")
    assert.ok(crashCount >= 1)
    await waitFor(() => !isAlive(firstPid), 5_000, "first daemon exit")
    const active = await client.listActive()
    assert.deepEqual(active.map((item) => [item.focusId, item.status]), [["crash-1", "idle"]])
    const restarted = await client.pingDaemon()
    secondPid = restarted.pid
    trackedPids.add(secondPid)
    assert.ok(secondPid > 0)
    assert.notEqual(secondPid, firstPid)
    assert.deepEqual(await handle.send(message("m2", "after restart")), { ok: true, disposition: "started" })
    await waitFor(
      () => events.some((event) => event.kind === "text" && event.data.text === "after restart"),
      5_000,
      "text after restart",
    )
    await waitFor(() => handle.status() === "idle", 2_000, "idle after restart")
  } finally {
    await client.shutdownDaemon()
    if (firstPid > 0) killPid(firstPid)
    if (secondPid > 0) killPid(secondPid)
    trackedPids.delete(firstPid)
    trackedPids.delete(secondPid)
  }
})
