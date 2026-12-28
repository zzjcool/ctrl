import assert from "node:assert/strict"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { FocusActorEvent, FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { rmTreeSync } from "../support/scratch.ts"

const TEST_TIMEOUT_MS = 30_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
  if (!isAlive(pid)) return
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function spec(root: string, focusId: string): FocusActorSpec {
  return {
    focusId,
    title: focusId,
    goal: focusId,
    cwd: root,
    sessionDir: path.join(root, "sessions", focusId),
  }
}

test(
  "client replaces an idle stale daemon whose buildId differs and spawns the expected build",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-idle-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    let newPid = 0
    try {
      await oldClient.open(spec(root, "idle-stale"))
      const oldPing = await oldClient.pingDaemon()
      oldPid = oldPing.pid
      assert.equal(oldPing.buildId, "build-a")
      assert.equal(oldPing.running, 0)
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      const ping = await next.pingDaemon()
      newPid = ping.pid
      assert.equal(ping.buildId, "build-b")
      assert.notEqual(newPid, oldPid)
      await waitFor(() => !isAlive(oldPid), 5_000, "old daemon exit")
      const handle = await next.open(spec(root, "after-upgrade"))
      const events: FocusActorEvent[] = []
      handle.onEvent((event) => events.push(event))
      assert.deepEqual(
        await handle.send({ id: "n1", sender: "main", text: "wait:10 after", mode: "normal", at: "t1" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => events.some((event) => event.kind === "text" && event.data.text === "wait:10 after"), 2_000, "new daemon run")
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      if (newPid > 0) killPid(newPid)
      rmTreeSync(root)
    }
  },
)

test(
  "client defers stale daemon replacement while a focus is running and upgrades after it settles",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-running-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    let newPid = 0
    try {
      const oldHandle = await oldClient.open(spec(root, "live-stale"))
      const oldEvents: FocusActorEvent[] = []
      oldHandle.onEvent((event) => oldEvents.push(event))
      assert.deepEqual(
        await oldHandle.send({ id: "l1", sender: "main", text: "wait:250 keep running", mode: "normal", at: "t1" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => oldEvents.some((event) => event.kind === "turn_start"), 2_000, "old turn_start")
      const oldPing = await oldClient.pingDaemon()
      oldPid = oldPing.pid
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      const attached = await next.attach("live-stale")
      assert.ok(attached !== undefined)
      const liveEvents: FocusActorEvent[] = []
      attached?.onEvent((event) => liveEvents.push(event))
      const adopted = await next.pingDaemon()
      assert.equal(adopted.pid, oldPid)
      assert.equal(adopted.buildId, "build-a")
      assert.equal(isAlive(oldPid), true)
      await waitFor(() => oldEvents.some((event) => event.kind === "turn_end"), 3_000, "old turn_end")
      await waitFor(() => !isAlive(oldPid), 5_000, "old daemon replaced after idle")
      const upgraded = await next.pingDaemon()
      newPid = upgraded.pid
      assert.notEqual(newPid, oldPid)
      assert.equal(upgraded.buildId, "build-b")
      assert.equal(attached?.status(), "idle")
      assert.deepEqual(
        await attached?.send({ id: "l2", sender: "main", text: "wait:10 after upgrade", mode: "normal", at: "t2" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(
        () => liveEvents.some((event) => event.kind === "text" && event.data.text === "wait:10 after upgrade"),
        3_000,
        "message after upgrade",
      )
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      if (newPid > 0) killPid(newPid)
      rmTreeSync(root)
    }
  },
)

test(
  "client forces stale daemon replacement before waking an existing focus while the old daemon is busy",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-new-open-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    let newPid = 0
    try {
      const oldHandle = await oldClient.open(spec(root, "busy-stale"))
      const oldEvents: FocusActorEvent[] = []
      oldHandle.onEvent((event) => oldEvents.push(event))
      assert.deepEqual(
        await oldHandle.send({ id: "b1", sender: "main", text: "wait:5000 keep busy", mode: "normal", at: "t1" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => oldEvents.some((event) => event.kind === "turn_start"), 2_000, "old turn_start")
      await oldClient.open(spec(root, "idle-stale"))
      const oldPing = await oldClient.pingDaemon()
      oldPid = oldPing.pid
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      const attached = await next.attach("busy-stale")
      assert.ok(attached !== undefined)
      const adopted = await next.pingDaemon()
      assert.equal(adopted.pid, oldPid)
      assert.equal(adopted.buildId, "build-a")
      const idle = await next.attach("idle-stale")
      assert.ok(idle !== undefined)
      const idleEvents: FocusActorEvent[] = []
      idle.onEvent((event) => idleEvents.push(event))
      assert.deepEqual(
        await idle.send({ id: "b0", sender: "main", text: "wait:10 wake after upgrade", mode: "normal", at: "t0" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => idleEvents.some((event) => event.kind === "text" && event.data.text === "wait:10 wake after upgrade"), 3_000, "woke focus on new daemon")
      const upgraded = await next.pingDaemon()
      newPid = upgraded.pid
      assert.notEqual(newPid, oldPid)
      assert.equal(upgraded.buildId, "build-b")
      await waitFor(() => !isAlive(oldPid), 5_000, "old busy daemon exit")
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      if (newPid > 0) killPid(newPid)
      rmTreeSync(root)
    }
  },
)

test(
  "client forces stale daemon replacement before opening a new focus while the old daemon is busy",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-new-open-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    let newPid = 0
    try {
      const oldHandle = await oldClient.open(spec(root, "busy-stale"))
      const oldEvents: FocusActorEvent[] = []
      oldHandle.onEvent((event) => oldEvents.push(event))
      assert.deepEqual(
        await oldHandle.send({ id: "b1", sender: "main", text: "wait:5000 keep busy", mode: "normal", at: "t1" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => oldEvents.some((event) => event.kind === "turn_start"), 2_000, "old turn_start")
      const oldPing = await oldClient.pingDaemon()
      oldPid = oldPing.pid
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      const freshEvents: FocusActorEvent[] = []
      const fresh = await next.open(spec(root, "fresh-after-upgrade"))
      fresh.onEvent((event) => freshEvents.push(event))
      const upgraded = await next.pingDaemon()
      newPid = upgraded.pid
      assert.notEqual(newPid, oldPid)
      assert.equal(upgraded.buildId, "build-b")
      await waitFor(() => !isAlive(oldPid), 5_000, "old busy daemon exit")
      assert.deepEqual(
        await fresh.send({ id: "b2", sender: "main", text: "wait:10 fresh", mode: "normal", at: "t2" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => freshEvents.some((event) => event.kind === "text" && event.data.text === "wait:10 fresh"), 2_000, "fresh focus on new daemon")
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      if (newPid > 0) killPid(newPid)
      rmTreeSync(root)
    }
  },
)

test(
  "client forces stale daemon replacement while a focus is running via ensureCurrentBuild",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-force-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    let newPid = 0
    try {
      const oldHandle = await oldClient.open(spec(root, "busy-stale"))
      const oldEvents: FocusActorEvent[] = []
      oldHandle.onEvent((event) => oldEvents.push(event))
      assert.deepEqual(
        await oldHandle.send({ id: "f1", sender: "main", text: "wait:5000 keep busy", mode: "normal", at: "t1" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => oldEvents.some((event) => event.kind === "turn_start"), 2_000, "old turn_start")
      const oldPing = await oldClient.pingDaemon()
      oldPid = oldPing.pid
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      const attached = await next.attach("busy-stale")
      assert.ok(attached !== undefined)
      assert.equal((await next.pingDaemon()).pid, oldPid)
      let replaced = 0
      next.setDaemonReplacedHandler(() => {
        replaced += 1
      })
      await next.ensureCurrentBuild({ reason: "server-startup" })
      const upgraded = await next.pingDaemon()
      newPid = upgraded.pid
      assert.notEqual(newPid, oldPid)
      assert.equal(upgraded.buildId, "build-b")
      await waitFor(() => !isAlive(oldPid), 5_000, "old busy daemon exit")
      assert.equal(replaced, 1)
      const reopened = await next.attach("busy-stale")
      assert.ok(reopened !== undefined)
      const events: FocusActorEvent[] = []
      reopened?.onEvent((event) => events.push(event))
      assert.deepEqual(
        await reopened?.send({ id: "f2", sender: "main", text: "wait:10 after force", mode: "normal", at: "t2" }),
        { ok: true, disposition: "started" },
      )
      await waitFor(() => events.some((event) => event.kind === "text" && event.data.text === "wait:10 after force"), 3_000, "forced focus run")
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      if (newPid > 0) killPid(newPid)
      rmTreeSync(root)
    }
  },
)

test(
  "ensureCurrentBuild is idempotent and leaves a compatible daemon running",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-same-"))
    const agentHome = path.join(root, "agent")
    const client = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-same",
      daemonConfig: { backend: "echo" },
    })
    let pid = 0
    try {
      await client.open(spec(root, "same-build"))
      const ping = await client.pingDaemon()
      pid = ping.pid
      await client.ensureCurrentBuild({ reason: "one" })
      await client.ensureCurrentBuild({ reason: "two" })
      const after = await client.pingDaemon()
      assert.equal(after.pid, pid)
      assert.equal(after.buildId, "build-same")
      assert.equal(isAlive(pid), true)
    } finally {
      await client.shutdownDaemon().catch(() => undefined)
      client.close().catch(() => undefined)
      if (pid > 0) killPid(pid)
      rmTreeSync(root)
    }
  },
)

test(
  "stale replacement prechecks the daemon entry and leaves the old daemon alive on failure",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-fail-"))
    const agentHome = path.join(root, "agent")
    const oldClient = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-a",
      daemonConfig: { backend: "echo" },
    })
    let next: DaemonFocusActorRuntime | undefined
    let oldPid = 0
    try {
      await oldClient.open(spec(root, "idle-stale"))
      oldPid = (await oldClient.pingDaemon()).pid
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-b",
        daemonEntry: path.join(root, "missing-daemon.js"),
        upgradePollMs: 20,
        daemonConfig: { backend: "echo" },
      })
      await assert.rejects(() => next!.ensureCurrentBuild({ reason: "test" }), /focus daemon entry not found/u)
      assert.equal(isAlive(oldPid), true)
      assert.equal((await oldClient.pingDaemon()).pid, oldPid)
      await next.close()
      next = undefined
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      await oldClient.shutdownDaemon().catch(() => undefined)
      oldClient.close().catch(() => undefined)
      if (oldPid > 0) killPid(oldPid)
      rmTreeSync(root)
    }
  },
)

test(
  "stale replacement escalates to SIGKILL when the old daemon ignores shutdown and SIGTERM",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-kill-"))
    const agentHome = path.join(root, "agent")
    const socketPath = path.join(agentHome, "focus-runtime.sock")
    const script = [
      "import net from 'node:net'",
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "const socketPath = process.env.TEST_SOCKET",
      "fs.mkdirSync(path.dirname(socketPath), { recursive: true })",
      "try { fs.unlinkSync(socketPath) } catch {}",
      "const server = net.createServer((sock) => {",
      "  let buf = ''",
      "  sock.on('data', (chunk) => {",
      "    buf += chunk.toString('utf8')",
      "    let idx = buf.indexOf('\\n')",
      "    while (idx >= 0) {",
      "      const line = buf.slice(0, idx)",
      "      buf = buf.slice(idx + 1)",
      "      let frame",
      "      try { frame = JSON.parse(line) } catch { idx = buf.indexOf('\\n'); continue }",
      "      if (frame.op === 'ping') sock.write(JSON.stringify({ id: frame.id, ok: true, data: { pid: process.pid, version: 2, active: 0, running: 0, buildId: 'build-old', workers: true, speed: true } }) + '\\n')",
      "      idx = buf.indexOf('\\n')",
      "    }",
      "  })",
      "})",
      "process.on('SIGTERM', () => {})",
      "process.on('SIGINT', () => {})",
      "process.on('SIGHUP', () => {})",
      "server.listen(socketPath)",
    ].join("\n")
    const { spawn } = await import("node:child_process")
    const dummy = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, TEST_SOCKET: socketPath },
      stdio: "ignore",
    })
    const dummyPid = dummy.pid ?? 0
    let next: DaemonFocusActorRuntime | undefined
    let newPid = 0
    try {
      await waitFor(() => isAlive(dummyPid), 2_000, "dummy daemon pid")
      await waitFor(() => existsSync(socketPath), 2_000, "dummy daemon socket")
      next = new DaemonFocusActorRuntime({
        agentHome,
        buildId: "build-new",
        upgradePollMs: 20,
        retireGraceMs: 150,
        terminateWaitMs: 150,
        daemonConfig: { backend: "echo" },
      })
      await next.ensureCurrentBuild({ reason: "timeout-test" })
      assert.equal(isAlive(dummyPid), false)
      const ping = await next.pingDaemon()
      newPid = ping.pid
      assert.equal(ping.buildId, "build-new")
      assert.notEqual(newPid, dummyPid)
    } finally {
      await next?.shutdownDaemon().catch(() => undefined)
      next?.close().catch(() => undefined)
      if (newPid > 0) killPid(newPid)
      if (isAlive(dummyPid)) killPid(dummyPid)
      rmTreeSync(root)
    }
  },
)

test(
  "client invokes the daemon replaced handler after connect and reconnect and swallows handler failures",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-upgrade-handler-"))
    const agentHome = path.join(root, "agent")
    const client = new DaemonFocusActorRuntime({
      agentHome,
      buildId: "build-handler",
      daemonConfig: { backend: "echo" },
    })
    let firstPid = 0
    let secondPid = 0
    let calls = 0
    try {
      client.setDaemonReplacedHandler(() => {
        calls += 1
        throw new Error("handler boom")
      })
      const ping = await client.pingDaemon()
      firstPid = ping.pid
      assert.equal(calls, 1)
      await client.open(spec(root, "reconnect-focus"))
      killPid(firstPid)
      await waitFor(() => !isAlive(firstPid), 5_000, "first daemon exit")
      const reconnected = await client.pingDaemon()
      secondPid = reconnected.pid
      assert.notEqual(secondPid, firstPid)
      assert.equal(calls, 2)
      const attached = await client.attach("reconnect-focus")
      assert.ok(attached !== undefined)
      assert.equal(attached?.status(), "idle")
    } finally {
      await client.shutdownDaemon().catch(() => undefined)
      client.close().catch(() => undefined)
      if (firstPid > 0) killPid(firstPid)
      if (secondPid > 0) killPid(secondPid)
      rmTreeSync(root)
    }
  },
)
