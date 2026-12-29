import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { PortForwardManager } from "../../src/machines/port-forward-manager.ts"
import { cleanupOrphanProcesses, readPidRecords, writePidRecords } from "../../src/machines/port-forward-pids.ts"
import { MachineService } from "../../src/machines/service.ts"
import { writeKnownHostsEntry } from "../../src/machines/ssh-core.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"

interface RuntimeView {
  state: string
  pid?: number
  lastError?: string
  errorCode?: string
  since: string
  lastAttempt?: string
  attempts: number
  nextRetryAt?: string
}

interface ForwardView {
  id: string
  localPort: number
  targetHost: string
  targetPort: number
  autoStart: boolean
  label?: string
  runtime: RuntimeView
}

interface ManagerFixture {
  root: string
  home: string
  db: ReturnType<typeof openMemoryDb>
  manager: PortForwardManager
  service: MachineService
  cleanup(): Promise<void>
}

interface TcpTarget {
  port: number
  close(): Promise<void>
}

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function requireSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) {
    t.skip("sshd fixture is unavailable in this environment")
    return undefined
  }
  return sshd
}

function createManagerFixture(
  options: {
    readyTimeoutMs?: number
    reconnectDelaysMs?: number[]
    env?: NodeJS.ProcessEnv
    now?: () => Date
    portFree?: (port: number) => Promise<boolean>
  } = {},
): ManagerFixture {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-mgr-root-"))
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-mgr-home-"))
  const db = openMemoryDb(":memory:")
  const manager = new PortForwardManager({
    ctrlRoot: root,
    homeDir: home,
    env: { ...process.env, HOME: home, ...(options.env ?? {}) },
    db: () => db,
    readyPollMs: 30,
    stopTimeoutMs: 500,
    readyTimeoutMs: options.readyTimeoutMs ?? 4000,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [80, 160, 320],
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.portFree === undefined ? {} : { portFree: options.portFree }),
  })
  const service = new MachineService({
    db,
    ctrlRoot: root,
    homeDir: home,
    ...(options.now === undefined ? {} : { now: options.now }),
    portForwards: manager,
  })
  return {
    root,
    home,
    db,
    manager,
    service,
    cleanup: async () => {
      try {
        await manager.shutdown()
      } finally {
        db.close()
        rmTreeSync(root)
        rmTreeSync(home)
      }
    },
  }
}

function createMachine(
  fx: ManagerFixture,
  fixture: SshdFixture,
  name: string,
  options: { privateKey?: string; proxy?: unknown; port?: number } = {},
): string {
  const created = fx.service.create({
    name,
    host: "127.0.0.1",
    port: options.port ?? fixture.port,
    username: "root",
    auth: { type: "key", privateKey: options.privateKey ?? fixture.clientKey },
    ...(options.proxy === undefined ? {} : { proxy: options.proxy }),
  }) as { id: string }
  return String(created.id)
}

function pinHostKey(fx: ManagerFixture, fixture: SshdFixture, machineId: string, pubPath = `${fixture.hostKeyPath}.pub`): void {
  const machine = fx.service.get(machineId)
  assert.ok(machine)
  const parts = readFileSync(pubPath, "utf8").trim().split(/\s+/u)
  writeKnownHostsEntry(fx.root, machine, { algo: parts[0] as string, key: parts[1] as string })
}

async function addForward(fx: ManagerFixture, machineId: string, input: Record<string, unknown> = {}): Promise<ForwardView> {
  const view = (await fx.service.forwards.create(machineId, {
    localPort: "auto",
    targetHost: "127.0.0.1",
    targetPort: 80,
    ...input,
  })) as unknown as ForwardView
  return view
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 6000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() >= deadline) throw new Error("condition timed out")
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

async function waitRuntime(
  fx: ManagerFixture,
  machineId: string,
  forwardId: string,
  predicate: (runtime: RuntimeView) => boolean,
  timeoutMs = 6000,
): Promise<RuntimeView> {
  let value = fx.manager.runtime(machineId, forwardId)
  await waitFor(() => {
    value = fx.manager.runtime(machineId, forwardId)
    return predicate(value)
  }, timeoutMs)
  return value
}

function pidFilePath(fx: ManagerFixture): string {
  return path.join(fx.root, "machines", "port-forwards.pids.json")
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function startTcpEcho(): Promise<TcpTarget> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      socket.on("error", () => {})
      socket.on("data", (chunk: Buffer) => socket.write(chunk))
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

function roundTrip(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`round trip timed out on ${port}`))
    }, 3000)
    let data = ""
    socket.once("connect", () => socket.write(payload))
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8")
      if (data.length >= payload.length) {
        clearTimeout(timer)
        socket.end()
        resolve(data)
      }
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, 400)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(false)
    })
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function occupyPort(port: number): Promise<{ close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () =>
      resolve({
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      }),
    )
  })
}

function fakeSshBin(script: string): { binDir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-fakessh-"))
  const binDir = path.join(dir, "bin")
  mkdirSync(binDir, { recursive: true })
  const file = path.join(binDir, "ssh")
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  chmodSync(file, 0o755)
  return { binDir, cleanup: () => rmTreeSync(dir) }
}

function generateUnusedKey(): { key: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-wrongkey-"))
  const file = path.join(dir, "id_ed25519")
  const result = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return { key: readFileSync(file, "utf8"), cleanup: () => rmTreeSync(dir) }
}

test("real forward carries TCP traffic, writes pid records and stop releases port", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const target = await startTcpEcho()
  t.after(() => target.close())
  const fx = createManagerFixture()
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "real-tunnel")
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: target.port })
  const runtime = await fx.manager.startForward(machineId, forward.id, { actor: "human", reason: "manual", wait: true })
  assert.equal(runtime.state, "running")
  assert.equal(typeof runtime.pid, "number")
  assert.equal(runtime.attempts, 1)
  assert.equal(await roundTrip(forward.localPort, "hello-forward"), "hello-forward")
  const records = readPidRecords(pidFilePath(fx))
  assert.equal(records.length, 1)
  assert.equal(records[0]?.pid, runtime.pid)
  assert.equal(records[0]?.localPort, forward.localPort)
  assert.equal(records[0]?.forwardId, forward.id)
  const childPid = runtime.pid as number
  const stopped = await fx.manager.stopForward(machineId, forward.id, { actor: "human", byUser: true, wait: true })
  assert.equal(stopped.state, "stopped")
  assert.equal(stopped.pid, undefined)
  await waitFor(() => !isProcessAlive(childPid))
  await waitFor(async () => !(await portOpen(forward.localPort)))
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
  const audit = fx.service.audit(machineId).items as Array<{ action: string; ok: boolean }>
  assert.ok(audit.some((item) => item.action === "forward.start" && item.ok === true))
  assert.ok(audit.some((item) => item.action === "forward.stop"))
})

test("recoverAutoStart starts only autoStart forwards", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture()
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "autostart-box")
  pinHostKey(fx, fixture, machineId)
  const autoForward = await addForward(fx, machineId, { autoStart: true })
  const manualForward = await addForward(fx, machineId, { autoStart: false })
  await fx.manager.recoverAutoStart()
  const runtime = await waitRuntime(fx, machineId, autoForward.id, (value) => value.state === "running")
  assert.equal(runtime.state, "running")
  assert.equal(await portOpen(autoForward.localPort), true)
  const manualRuntime = fx.manager.runtime(machineId, manualForward.id)
  assert.equal(manualRuntime.state, "stopped")
  assert.equal(manualRuntime.attempts, 0)
  assert.equal(await portOpen(manualForward.localPort), false)
  await fx.manager.stopForward(machineId, autoForward.id, { byUser: true, wait: true })
})

test("killed child reconnects with backoff while manual stop stays stopped", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const target = await startTcpEcho()
  t.after(() => target.close())
  const fx = createManagerFixture({ reconnectDelaysMs: [80, 160, 320] })
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "reconnect-box")
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: target.port })
  const first = await fx.manager.startForward(machineId, forward.id, { actor: "human", reason: "manual", wait: true })
  assert.equal(first.state, "running")
  assert.equal(typeof first.pid, "number")
  process.kill(first.pid as number, "SIGKILL")
  const reconnected = await waitRuntime(
    fx,
    machineId,
    forward.id,
    (runtime) => runtime.state === "running" && typeof runtime.pid === "number" && runtime.pid !== first.pid,
    8000,
  )
  assert.ok(reconnected.attempts >= 2)
  assert.equal(await roundTrip(forward.localPort, "after-reconnect"), "after-reconnect")
  const audit = fx.service.audit(machineId).items as Array<{ action: string }>
  assert.ok(audit.some((item) => item.action === "forward.reconnect"))
  const stopped = await fx.manager.stopForward(machineId, forward.id, { actor: "human", byUser: true, wait: true })
  assert.equal(stopped.state, "stopped")
  const attempts = stopped.attempts
  await new Promise((resolve) => setTimeout(resolve, 600))
  const later = fx.manager.runtime(machineId, forward.id)
  assert.equal(later.state, "stopped")
  assert.equal(later.attempts, attempts)
  assert.equal(isProcessAlive(reconnected.pid as number), false)
  assert.equal(await portOpen(forward.localPort), false)
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
})

test("occupied port and startup timeout fail with PORT_IN_USE and TIMEOUT", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fake = fakeSshBin("sleep 30")
  t.after(() => fake.cleanup())
  const fx = createManagerFixture({
    readyTimeoutMs: 300,
    reconnectDelaysMs: [5000],
    env: { PATH: `${fake.binDir}:${process.env.PATH ?? ""}` },
  })
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "port-timeout-box")
  pinHostKey(fx, fixture, machineId)
  const port = await freePort()
  const occupiedForward = await addForward(fx, machineId, { localPort: port, targetPort: 80 })
  const blocker = await occupyPort(port)
  try {
    const occupied = await fx.manager.startForward(machineId, occupiedForward.id, { wait: true })
    assert.equal(occupied.state, "error")
    assert.equal(occupied.errorCode, "PORT_IN_USE")
    assert.match(String(occupied.lastError), /PORT_IN_USE:/u)
    assert.match(String(occupied.lastError), new RegExp(String(port)))
    await fx.manager.stopForward(machineId, occupiedForward.id, { byUser: true, wait: true })
  } finally {
    await blocker.close()
  }
  const timed = await addForward(fx, machineId, { targetPort: 80 })
  const timeout = await fx.manager.startForward(machineId, timed.id, { wait: true })
  assert.equal(timeout.state, "error")
  assert.equal(timeout.errorCode, "TIMEOUT")
  assert.match(String(timeout.lastError), /TIMEOUT:/u)
  await fx.manager.stopForward(machineId, timed.id, { byUser: true, wait: true })
})

test("authentication, unknown host key and changed host key failures classify correctly", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture({ reconnectDelaysMs: [5000] })
  t.after(() => fx.cleanup())
  const unknownMachine = createMachine(fx, fixture, "unknown-host-key")
  const unknownForward = await addForward(fx, unknownMachine, { targetPort: 80 })
  const unknown = await fx.manager.startForward(unknownMachine, unknownForward.id, { wait: true })
  assert.equal(unknown.state, "error")
  assert.equal(unknown.errorCode, "HOST_KEY_UNKNOWN")
  assert.match(String(unknown.lastError), /HOST_KEY_UNKNOWN:/u)
  await fx.manager.stopForward(unknownMachine, unknownForward.id, { byUser: true, wait: true })
  const wrongKey = generateUnusedKey()
  t.after(() => wrongKey.cleanup())
  const authMachine = createMachine(fx, fixture, "auth-failure", { privateKey: wrongKey.key })
  pinHostKey(fx, fixture, authMachine)
  const authForward = await addForward(fx, authMachine, { targetPort: 80 })
  const auth = await fx.manager.startForward(authMachine, authForward.id, { wait: true })
  assert.equal(auth.state, "error")
  assert.equal(auth.errorCode, "AUTH_FAILED")
  assert.match(String(auth.lastError), /AUTH_FAILED:/u)
  await fx.manager.stopForward(authMachine, authForward.id, { byUser: true, wait: true })
  const changedMachine = createMachine(fx, fixture, "changed-host-key")
  pinHostKey(fx, fixture, changedMachine, `${fixture.clientKeyPath}.pub`)
  const changedForward = await addForward(fx, changedMachine, { targetPort: 80 })
  const changed = await fx.manager.startForward(changedMachine, changedForward.id, { wait: true })
  assert.equal(changed.state, "error")
  assert.equal(changed.errorCode, "HOST_KEY_CHANGED")
  await fx.manager.stopForward(changedMachine, changedForward.id, { byUser: true, wait: true })
})

test("immediate ssh failure classifies connection refused as MACHINE_OFFLINE", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fake = fakeSshBin('echo "ssh: connect to host 127.0.0.1 port 22: Connection refused" >&2; exit 255')
  t.after(() => fake.cleanup())
  const fx = createManagerFixture({
    reconnectDelaysMs: [5000],
    env: { PATH: `${fake.binDir}:${process.env.PATH ?? ""}` },
  })
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "offline-box")
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: 80 })
  const runtime = await fx.manager.startForward(machineId, forward.id, { wait: true })
  assert.equal(runtime.state, "error")
  assert.equal(runtime.errorCode, "MACHINE_OFFLINE")
  assert.match(String(runtime.lastError), /MACHINE_OFFLINE:/u)
  await fx.manager.stopForward(machineId, forward.id, { byUser: true, wait: true })
})

test("disabling a machine stops its forward without reconnect", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture({ reconnectDelaysMs: [80, 160, 320] })
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "disable-box")
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: 80, autoStart: true })
  const started = await fx.manager.startForward(machineId, forward.id, { actor: "human", reason: "manual", wait: true })
  assert.equal(started.state, "running")
  const pid = started.pid as number
  fx.service.update(machineId, { disabled: true })
  await waitRuntime(fx, machineId, forward.id, (runtime) => runtime.state === "stopped")
  await waitFor(() => !isProcessAlive(pid))
  await waitFor(async () => !(await portOpen(forward.localPort)))
  const attempts = fx.manager.runtime(machineId, forward.id).attempts
  await new Promise((resolve) => setTimeout(resolve, 600))
  const later = fx.manager.runtime(machineId, forward.id)
  assert.equal(later.state, "stopped")
  assert.equal(later.attempts, attempts)
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
})

test("deleting a forward or a machine stops running forwards and clears pid records", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture()
  t.after(() => fx.cleanup())
  const firstMachine = createMachine(fx, fixture, "delete-forward-box")
  pinHostKey(fx, fixture, firstMachine)
  const firstForward = await addForward(fx, firstMachine, { targetPort: 80 })
  const firstRuntime = await fx.manager.startForward(firstMachine, firstForward.id, { wait: true })
  assert.equal(firstRuntime.state, "running")
  await fx.service.forwards.delete(firstMachine, firstForward.id)
  await waitFor(() => !isProcessAlive(firstRuntime.pid as number))
  await waitFor(async () => !(await portOpen(firstForward.localPort)))
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
  const secondMachine = createMachine(fx, fixture, "delete-machine-box")
  pinHostKey(fx, fixture, secondMachine)
  const secondForward = await addForward(fx, secondMachine, { targetPort: 80 })
  const secondRuntime = await fx.manager.startForward(secondMachine, secondForward.id, { wait: true })
  assert.equal(secondRuntime.state, "running")
  fx.service.delete(secondMachine)
  await waitFor(() => !isProcessAlive(secondRuntime.pid as number))
  await waitFor(async () => !(await portOpen(secondForward.localPort)))
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
  assert.equal(fx.manager.runtime(secondMachine, secondForward.id).state, "stopped")
})

test("shutdown terminates all children and removes the pid file", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture()
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "shutdown-box")
  pinHostKey(fx, fixture, machineId)
  const first = await addForward(fx, machineId, { targetPort: 80 })
  const second = await addForward(fx, machineId, { targetPort: 81 })
  const firstRuntime = await fx.manager.startForward(machineId, first.id, { wait: true })
  const secondRuntime = await fx.manager.startForward(machineId, second.id, { wait: true })
  assert.equal(readPidRecords(pidFilePath(fx)).length, 2)
  await fx.manager.shutdown()
  assert.equal(isProcessAlive(firstRuntime.pid as number), false)
  assert.equal(isProcessAlive(secondRuntime.pid as number), false)
  assert.equal(existsSync(pidFilePath(fx)), false)
  assert.deepEqual(readPidRecords(pidFilePath(fx)), [])
  assert.equal(await portOpen(first.localPort), false)
  assert.equal(await portOpen(second.localPort), false)
  await assert.rejects(() => fx.manager.startForward(machineId, first.id, { wait: true }), /shutting down/u)
})

test("child exit clears pid records and orphan pid files are removed on recovery", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fx = createManagerFixture({ reconnectDelaysMs: [5000] })
  t.after(() => fx.cleanup())
  const machineId = createMachine(fx, fixture, "pid-cleanup-box")
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: 80 })
  const started = await fx.manager.startForward(machineId, forward.id, { wait: true })
  assert.equal(readPidRecords(pidFilePath(fx)).length, 1)
  process.kill(started.pid as number, "SIGKILL")
  await waitFor(() => readPidRecords(pidFilePath(fx)).length === 0 && !existsSync(pidFilePath(fx)))
  await fx.manager.stopForward(machineId, forward.id, { byUser: true, wait: true })
  writePidRecords(pidFilePath(fx), [
    {
      pid: 99999999,
      machineId,
      forwardId: "fwd-orphan",
      localPort: 12345,
      targetHost: "127.0.0.1",
      targetPort: 80,
      startedAt: new Date().toISOString(),
    },
  ])
  assert.equal(readPidRecords(pidFilePath(fx)).length, 1)
  await fx.manager.recoverAutoStart()
  assert.equal(existsSync(pidFilePath(fx)), false)
})

test("orphan cleanup leaves processes it does not own alive", async (t: TestContext) => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" })
  t.after(() => {
    try {
      child.kill("SIGKILL")
    } catch {}
  })
  assert.ok(child.pid)
  await cleanupOrphanProcesses(
    [
      {
        pid: child.pid as number,
        machineId: "mach-unowned",
        forwardId: "fwd-unowned",
        localPort: 12346,
        targetHost: "127.0.0.1",
        targetPort: 80,
        startedAt: new Date().toISOString(),
      },
    ],
    new Set(),
  )
  assert.equal(isProcessAlive(child.pid as number), true)
})

test("forward audit records lifecycle without leaking keys, proxy passwords or raw stderr", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const fake = fakeSshBin('echo "raw-stderr-secret-j7k2 failed" >&2; exit 255')
  t.after(() => fake.cleanup())
  const fx = createManagerFixture({
    reconnectDelaysMs: [5000],
    env: { PATH: `${fake.binDir}:${process.env.PATH ?? ""}` },
  })
  t.after(() => fx.cleanup())
  const proxyPassword = "proxy-secret-oq7x2"
  const machineId = createMachine(fx, fixture, "audit-box", {
    proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: proxyPassword },
  })
  pinHostKey(fx, fixture, machineId)
  const forward = await addForward(fx, machineId, { targetPort: 80, label: "initial" })
  await fx.service.forwards.update(machineId, forward.id, { label: "renamed", targetPort: 81 })
  const runtime = await fx.manager.startForward(machineId, forward.id, { actor: "human", reason: "manual", wait: true })
  assert.equal(runtime.state, "error")
  assert.equal(runtime.errorCode, "CONNECTION_LOST")
  await fx.manager.stopForward(machineId, forward.id, { actor: "human", byUser: true, wait: true })
  await fx.service.forwards.delete(machineId, forward.id)
  const audit = fx.service.audit(machineId, 100)
  const items = audit.items as Array<{ action: string; detail?: Record<string, unknown> }>
  const actions = new Set(items.map((item) => item.action))
  for (const action of ["forward.create", "forward.update", "forward.start", "forward.stop", "forward.reconnect", "forward.delete"]) {
    assert.ok(actions.has(action), action)
  }
  const text = JSON.stringify(items)
  assert.equal(text.includes(proxyPassword), false)
  assert.equal(text.includes("raw-stderr-secret-j7k2"), false)
  for (const line of fixture.clientKey.trim().split(/\r?\n/u)) {
    if (line.length >= 24) assert.equal(text.includes(line), false)
  }
})
