import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { MachineService } from "../../src/machines/service.ts"
import { prepareSshInvocation, socks5ProxyCommand, sshForwardArgs } from "../../src/machines/ssh-exec.ts"
import { LOCAL_SSH_AUTH_REF, type Machine } from "../../src/shared/machine-types.ts"
import {
  DEFAULT_FORWARD_TARGET_HOST,
  PORT_FORWARD_RESERVED_PORT,
  formatForwardListenAddress,
  formatForwardTargetAddress,
  formatForwardTargetHost,
  parseForwardLocalPortSpec,
  parseStoredForwards,
  validateForwardAutoStart,
  validateForwardLabel,
  validateForwardLocalPortNumber,
  validateForwardTargetHost,
  validateForwardTargetPort,
} from "../../src/machines/port-forward-config.ts"
import { allocateForwardLocalPort, assertLocalPortAvailable, isLocalPortFree } from "../../src/machines/port-forward-ports.ts"
import { MachineError } from "../../src/machines/service-store.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface ServiceFixture {
  root: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
}

function createServiceFixture(prefix: string): ServiceFixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root, homeDir: root, now: () => new Date("2026-01-01T00:00:00.000Z") })
  return { root, db, service }
}

function disposeServiceFixture(fixture: ServiceFixture): void {
  fixture.db.close()
  rmTreeSync(fixture.root)
}

async function rejectsMachineError(run: () => Promise<unknown>, status: number, errorCode?: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof MachineError)
    assert.equal(error.status, status)
    if (errorCode !== undefined) assert.equal(error.body?.errorCode, errorCode)
    return true
  })
}

function createMachine(fixture: ServiceFixture, name: string, extra: Record<string, unknown> = {}): string {
  const created = fixture.service.create({
    name,
    host: "127.0.0.1",
    port: 22,
    username: "root",
    auth: { type: "key", privateKey: "test-key-material\n" },
    ...extra,
  }) as { id: string }
  return String(created.id)
}

function sshMachine(overrides: Partial<Machine> = {}): Machine {
  const stamp = "2026-01-01T00:00:00.000Z"
  return {
    id: "mach-test",
    name: "test",
    kind: "ssh",
    host: "10.0.0.5",
    port: 2222,
    username: "dev",
    credentialRef: "secret://machines/mach-test/key",
    tags: [],
    policy: { disabled: false, allowedRoleIds: [] },
    state: "unknown",
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  }
}

function hasOption(args: string[], option: string): boolean {
  return args.some((arg, index) => arg === "-o" && args[index + 1] === option)
}

function hasFlag(args: string[], flag: string, value: string): boolean {
  return args.some((arg, index) => arg === flag && args[index + 1] === value)
}

function optionValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index < 0 ? undefined : args[index + 1]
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

function occupiedPort(): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

function parseStoredForwardsLegacyCases(): void {
  assert.deepEqual(parseStoredForwards(undefined), [])
  assert.deepEqual(parseStoredForwards(null), [])
  assert.deepEqual(parseStoredForwards(""), [])
  assert.deepEqual(parseStoredForwards("   "), [])
  assert.deepEqual(parseStoredForwards("{broken"), [])
  assert.deepEqual(parseStoredForwards("{}"), [])
  assert.deepEqual(parseStoredForwards("[]"), [])
  const parsed = parseStoredForwards(
    JSON.stringify([
      { id: " f1 ", label: "  web  ", localPort: 9001, targetHost: "[::1]", targetPort: 80, autoStart: true },
      { id: "f2", localPort: 9002, targetHost: "bad host", targetPort: 80 },
      { id: "f3", localPort: 7333, targetHost: "127.0.0.1", targetPort: 80 },
      { id: "f4", localPort: 9004, targetHost: "127.0.0.1", targetPort: 80, autoStart: "yes" },
      { id: "f5", localPort: 9005, targetHost: "127.0.0.1", targetPort: 0 },
      { id: "f1", localPort: 9006, targetHost: "127.0.0.1", targetPort: 80 },
      { id: "f7", localPort: 9001, targetHost: "127.0.0.1", targetPort: 80 },
      { id: "f8", label: "bad\nlabel", localPort: 9008, targetHost: "127.0.0.1", targetPort: 80 },
      "not-an-object",
    ]),
  )
  assert.deepEqual(parsed, [
    { id: "f1", label: "web", localPort: 9001, targetHost: "::1", targetPort: 80, autoStart: true },
    { id: "f4", localPort: 9004, targetHost: "127.0.0.1", targetPort: 80, autoStart: false },
  ])
  const many = Array.from({ length: 20 }, (_, index) => ({
    id: `f${index}`,
    localPort: 10000 + index,
    targetHost: "127.0.0.1",
    targetPort: 80,
    autoStart: false,
  }))
  const capped = parseStoredForwards(many)
  assert.equal(capped.length, 16)
  assert.equal(capped[0]?.id, "f0")
  assert.equal(capped[15]?.id, "f15")
}

test("parseStoredForwards tolerates legacy values, bad JSON and invalid entries", () => {
  parseStoredForwardsLegacyCases()
})

test("forward label, host, port and local port validation follows contract", () => {
  assert.deepEqual(validateForwardLabel(undefined), { ok: true, value: undefined })
  assert.deepEqual(validateForwardLabel("  web  "), { ok: true, value: "web" })
  assert.deepEqual(validateForwardLabel("   "), { ok: true, value: undefined })
  assert.equal(validateForwardLabel("x".repeat(64)).ok, true)
  assert.equal(validateForwardLabel("x".repeat(65)).ok, false)
  assert.equal(validateForwardLabel("bad\nlabel").ok, false)
  assert.equal(validateForwardLabel(42).ok, false)
  assert.deepEqual(validateForwardTargetHost(undefined), { ok: true, value: DEFAULT_FORWARD_TARGET_HOST })
  assert.deepEqual(validateForwardTargetHost(" example.com "), { ok: true, value: "example.com" })
  assert.deepEqual(validateForwardTargetHost("127.0.0.1"), { ok: true, value: "127.0.0.1" })
  assert.deepEqual(validateForwardTargetHost("::1"), { ok: true, value: "::1" })
  assert.deepEqual(validateForwardTargetHost("[::1]"), { ok: true, value: "::1" })
  for (const bad of ["", " ", "host name", "user@host", "http://host", "-oProxyCommand=x", "host\u0000", "[::1", "::1]", "[not-ip]", "bad:host", "a..b", "x".repeat(256)]) {
    assert.equal(validateForwardTargetHost(bad).ok, false, bad)
  }
  for (const good of [1, 22, 65535]) assert.deepEqual(validateForwardTargetPort(good), { ok: true, value: good })
  for (const bad of [0, 65536, -1, 1.5, Number.NaN, "80", null]) {
    assert.equal(validateForwardTargetPort(bad).ok, false, String(bad))
  }
  assert.equal(validateForwardLocalPortNumber(1), undefined)
  assert.equal(validateForwardLocalPortNumber(65535), undefined)
  assert.match(String(validateForwardLocalPortNumber(0)), /1–65535/u)
  assert.match(String(validateForwardLocalPortNumber(65536)), /1–65535/u)
  assert.match(String(validateForwardLocalPortNumber(7333)), /reserved/u)
  assert.deepEqual(parseForwardLocalPortSpec(undefined), { ok: true, value: { kind: "keep" } })
  assert.deepEqual(parseForwardLocalPortSpec(null), { ok: true, value: { kind: "auto" } })
  assert.deepEqual(parseForwardLocalPortSpec(""), { ok: true, value: { kind: "auto" } })
  assert.deepEqual(parseForwardLocalPortSpec(" AUTO "), { ok: true, value: { kind: "auto" } })
  assert.deepEqual(parseForwardLocalPortSpec(" 8080 "), { ok: true, value: { kind: "port", port: 8080 } })
  assert.deepEqual(parseForwardLocalPortSpec(8080), { ok: true, value: { kind: "port", port: 8080 } })
  for (const bad of ["0", "12x", true, 7333, "7333", 0, 65536]) {
    assert.equal(parseForwardLocalPortSpec(bad).ok, false, String(bad))
  }
  assert.deepEqual(validateForwardAutoStart(undefined), { ok: true, value: false })
  assert.deepEqual(validateForwardAutoStart(true), { ok: true, value: true })
  assert.equal(validateForwardAutoStart("yes").ok, false)
  assert.equal(PORT_FORWARD_RESERVED_PORT, 7333)
  assert.equal(formatForwardTargetHost("::1"), "[::1]")
  assert.equal(formatForwardTargetHost("127.0.0.1"), "127.0.0.1")
  assert.equal(formatForwardListenAddress(9123), "127.0.0.1:9123")
  assert.equal(formatForwardTargetAddress("::1", 80), "[::1]:80")
  assert.equal(formatForwardTargetAddress("127.0.0.1", 8080), "127.0.0.1:8080")
})

test("migration adds forwards_json to a legacy machines table", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-migration-"))
  const file = path.join(root, "memory.db")
  try {
    const raw = new DatabaseSync(file)
    raw.exec(
      `CREATE TABLE machines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('ssh')),
        host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 22,
        username TEXT NOT NULL,
        credential_ref TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        roots_json TEXT NOT NULL DEFAULT '[]',
        default_root TEXT NOT NULL DEFAULT '',
        policy_json TEXT NOT NULL DEFAULT '{}',
        state TEXT NOT NULL DEFAULT 'unknown',
        health_json TEXT,
        host_key_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    )
    raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    const stamp = new Date("2026-01-01T00:00:00.000Z").toISOString()
    for (let version = 1; version <= 63; version += 1) {
      raw.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(version, `m${version}`, stamp)
    }
    raw
      .prepare("INSERT INTO machines (id, name, kind, host, port, username, created_at, updated_at) VALUES (?, ?, 'ssh', ?, ?, ?, ?, ?)")
      .run("mach-legacy", "legacy-box", "127.0.0.1", 22, "root", stamp, stamp)
    raw.close()
    const db = openMemoryDb(file)
    try {
      const columns = db.prepare("PRAGMA table_info(machines)").all() as Array<{ name?: string; notnull?: number; dflt_value?: string }>
      const forwardsColumn = columns.find((column) => column.name === "forwards_json")
      const proxyColumn = columns.find((column) => column.name === "proxy_json")
      assert.equal(forwardsColumn?.notnull, 1)
      assert.equal(forwardsColumn?.dflt_value, "'[]'")
      assert.equal(proxyColumn?.notnull, 1)
      assert.equal(proxyColumn?.dflt_value, "'{}'")
      const row = db.prepare("SELECT forwards_json FROM machines WHERE id = ?").get("mach-legacy") as { forwards_json?: string }
      assert.equal(row.forwards_json, "[]")
    } finally {
      db.close()
    }
    const reopened = openMemoryDb(file)
    const after = reopened.prepare("SELECT forwards_json FROM machines WHERE id = ?").get("mach-legacy") as { forwards_json?: string }
    assert.equal(after.forwards_json, "[]")
    reopened.close()
  } finally {
    rmTreeSync(root)
  }
})

test("local port availability detects occupancy, duplicates and reserved ports", async () => {
  const fx = createServiceFixture("ctrl-fwd-ports-")
  const occupied = await occupiedPort()
  try {
    assert.equal(await isLocalPortFree(occupied.port), false)
    const machineId = createMachine(fx, "ports-box")
    await rejectsMachineError(
      () => assertLocalPortAvailable(fx.db, PORT_FORWARD_RESERVED_PORT, { machineId }),
      400,
      "INVALID_LOCAL_PORT",
    )
    await rejectsMachineError(
      () => assertLocalPortAvailable(fx.db, occupied.port, { machineId }),
      409,
      "PORT_IN_USE",
    )
    await assertLocalPortAvailable(fx.db, occupied.port, { machineId, skipBindProbe: true })
    const allocated = await allocateForwardLocalPort(fx.db)
    assert.ok(Number.isInteger(allocated) && allocated >= 1 && allocated <= 65535)
    assert.notEqual(allocated, PORT_FORWARD_RESERVED_PORT)
    assert.equal(await isLocalPortFree(allocated), true)
    const manual = await freePort()
    const created = (await fx.service.forwards.create(machineId, {
      localPort: manual,
      targetHost: "127.0.0.1",
      targetPort: 8080,
    })) as { id: string; localPort: number }
    assert.equal(created.localPort, manual)
    await rejectsMachineError(
      () => assertLocalPortAvailable(fx.db, manual, { machineId }),
      409,
      "PORT_IN_USE",
    )
    await assertLocalPortAvailable(fx.db, manual, { machineId, forwardId: created.id })
    const otherMachine = createMachine(fx, "ports-box-2")
    await rejectsMachineError(
      () => assertLocalPortAvailable(fx.db, manual, { machineId: otherMachine }),
      409,
      "PORT_IN_USE",
    )
  } finally {
    await occupied.close()
    disposeServiceFixture(fx)
  }
  assert.equal(await isLocalPortFree(occupied.port), true)
})

test("service rejects forwards on local and disabled machines and enforces the limit", async () => {
  const fx = createServiceFixture("ctrl-fwd-service-")
  try {
    await rejectsMachineError(
      () => fx.service.forwards.create("local", { targetPort: 80 }),
      400,
    )
    const machineId = createMachine(fx, "service-box")
    const created = (await fx.service.forwards.create(machineId, {
      localPort: "auto",
      targetPort: 8080,
      label: " first ",
    })) as { id: string; localPort: number; label?: string; runtime: { state: string; attempts: number } }
    assert.equal(created.label, "first")
    assert.equal(created.runtime.state, "stopped")
    assert.equal(created.runtime.attempts, 0)
    fx.service.update(machineId, { disabled: true })
    await rejectsMachineError(
      () => fx.service.forwards.create(machineId, { targetPort: 81 }),
      409,
      "MACHINE_DISABLED",
    )
    await rejectsMachineError(() => fx.service.forwards.start(machineId, created.id), 409, "MACHINE_DISABLED")
    await rejectsMachineError(() => fx.service.forwards.update(machineId, created.id, { label: "nope" }), 409, "MACHINE_DISABLED")
    await rejectsMachineError(() => fx.service.forwards.update("local", created.id, { label: "nope" }), 400)
    await rejectsMachineError(() => fx.service.forwards.delete("local", created.id), 400)
    await rejectsMachineError(() => fx.service.forwards.start("local", created.id), 400)
    const limitMachine = createMachine(fx, "limit-box")
    for (let index = 0; index < 16; index += 1) {
      await fx.service.forwards.create(limitMachine, { localPort: "auto", targetPort: 8000 + index })
    }
    await rejectsMachineError(
      () => fx.service.forwards.create(limitMachine, { localPort: "auto", targetPort: 9000 }),
      409,
    )
    const detail = fx.service.view(limitMachine, { detail: true }) as { forwards?: Array<{ runtime?: unknown }> }
    assert.equal(detail.forwards?.length, 16)
    assert.ok(detail.forwards?.every((forward) => forward.runtime !== undefined))
  } finally {
    disposeServiceFixture(fx)
  }
})

test("service keeps forwards on machine update and handles duplicates, occupied ports and reuse", async () => {
  const fx = createServiceFixture("ctrl-fwd-service-crud-")
  const occupied = await occupiedPort()
  try {
    const machineId = createMachine(fx, "crud-box")
    const first = (await fx.service.forwards.create(machineId, {
      localPort: "auto",
      targetPort: 8080,
      label: " first ",
    })) as { id: string; localPort: number }
    const manual = await freePort()
    const second = (await fx.service.forwards.create(machineId, {
      localPort: manual,
      targetHost: "localhost",
      targetPort: 8081,
    })) as { id: string; localPort: number }
    assert.equal(second.localPort, manual)
    await rejectsMachineError(
      () => fx.service.forwards.create(machineId, { localPort: manual, targetPort: 8082 }),
      409,
      "PORT_IN_USE",
    )
    await rejectsMachineError(
      () => fx.service.forwards.create(machineId, { localPort: PORT_FORWARD_RESERVED_PORT, targetPort: 8082 }),
      400,
    )
    await rejectsMachineError(
      () => fx.service.forwards.create(machineId, { localPort: occupied.port, targetPort: 8082 }),
      409,
      "PORT_IN_USE",
    )
    await rejectsMachineError(
      () => fx.service.forwards.create(machineId, { localPort: 8082, targetPort: 80, extra: true }),
      400,
    )
    const renamed = fx.service.update(machineId, { name: "crud-box-renamed", tags: ["ops"] }) as {
      name: string
      forwards?: Array<{ id: string; localPort: number }>
    }
    assert.equal(renamed.name, "crud-box-renamed")
    assert.deepEqual(
      renamed.forwards?.map((forward) => forward.id),
      [first.id, second.id],
    )
    const nextPort = await freePort()
    const updated = (await fx.service.forwards.update(machineId, first.id, {
      localPort: nextPort,
      targetHost: "[::1]",
      targetPort: 9000,
      label: "updated",
      autoStart: true,
    })) as { localPort: number; targetHost: string; targetPort: number; label?: string; autoStart: boolean }
    assert.equal(updated.localPort, nextPort)
    assert.equal(updated.targetHost, "::1")
    assert.equal(updated.targetPort, 9000)
    assert.equal(updated.label, "updated")
    assert.equal(updated.autoStart, true)
    const reusedOld = (await fx.service.forwards.create(machineId, {
      localPort: first.localPort,
      targetPort: 9100,
    })) as { id: string; localPort: number }
    assert.equal(reusedOld.localPort, first.localPort)
    const deleted = await fx.service.forwards.delete(machineId, second.id)
    assert.deepEqual(deleted, { deleted: true, id: second.id, machineId })
    await rejectsMachineError(() => fx.service.forwards.delete(machineId, second.id), 404)
    await rejectsMachineError(() => fx.service.forwards.update(machineId, "fwd-missing", { label: "x" }), 404)
    const reusedDeleted = (await fx.service.forwards.create(machineId, {
      localPort: manual,
      targetPort: 9200,
    })) as { id: string; localPort: number }
    assert.equal(reusedDeleted.localPort, manual)
    const detail = fx.service.view(machineId, { detail: true }) as { forwards?: Array<{ id: string }> }
    assert.equal(detail.forwards?.some((forward) => forward.id === second.id), false)
    assert.equal(detail.forwards?.length, 3)
  } finally {
    await occupied.close()
    disposeServiceFixture(fx)
  }
})

test("sshForwardArgs builds isolated forwarding options and proxy flags", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-args-"))
  try {
    const forward = { localPort: 9000, targetHost: "127.0.0.1", targetPort: 80 }
    const jumpMachine = sshMachine({ proxy: { type: "jump", jump: "bastion@example:2200" } })
    const args = sshForwardArgs(jumpMachine, root, "/tmp/ctrl-key", forward, { reuse: true })
    assert.ok(args.includes("-N"))
    assert.equal(optionValue(args, "-L"), "127.0.0.1:9000:127.0.0.1:80")
    assert.ok(hasOption(args, "ExitOnForwardFailure=yes"))
    assert.ok(hasOption(args, "ClearAllForwardings=no"))
    assert.equal(args.filter((arg) => arg.startsWith("ClearAllForwardings=")).join(","), "ClearAllForwardings=no")
    assert.ok(hasOption(args, "ControlMaster=no"))
    assert.ok(hasOption(args, "ControlPath=none"))
    assert.equal(args.some((arg) => arg.startsWith("ControlMaster=auto") || arg.startsWith("ControlPath=/")), false)
    for (const option of [
      "BatchMode=yes",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=3",
      "StrictHostKeyChecking=yes",
      `UserKnownHostsFile=${path.join(root, "machines", "known_hosts")}`,
      "IdentitiesOnly=yes",
    ]) {
      assert.ok(hasOption(args, option), option)
    }
    assert.ok(hasFlag(args, "-F", "/dev/null"))
    assert.ok(hasFlag(args, "-i", "/tmp/ctrl-key"))
    assert.ok(hasFlag(args, "-J", "bastion@example:2200"))
    const commandMachine = sshMachine({ proxy: { type: "command", command: "nc %h %p" } })
    assert.ok(hasOption(sshForwardArgs(commandMachine, root, "/tmp/ctrl-key", forward), "ProxyCommand=nc %h %p"))
    const socksMachine = sshMachine({ proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u" } })
    const socksArgs = sshForwardArgs(socksMachine, root, "/tmp/ctrl-key", forward)
    assert.ok(socksArgs.includes(`ProxyCommand=${socks5ProxyCommand(socksMachine.proxy as Extract<Machine["proxy"], { type: "socks5" }>)}`))
    const socksCommand = socksArgs.find((arg) => arg.startsWith("ProxyCommand=")) ?? ""
    assert.match(socksCommand, /socks5-connect/u)
    assert.match(socksCommand, /--proxy '127\.0\.0\.1:1080'/u)
  } finally {
    rmTreeSync(root)
  }
})

test("sshForwardArgs brackets IPv6 target hosts", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-args-v6-"))
  try {
    const machine = sshMachine()
    const loopback = sshForwardArgs(machine, root, "/tmp/ctrl-key", { localPort: 9001, targetHost: "::1", targetPort: 8080 })
    assert.equal(optionValue(loopback, "-L"), "127.0.0.1:9001:[::1]:8080")
    const remote = sshForwardArgs(machine, root, "/tmp/ctrl-key", { localPort: 9002, targetHost: "2001:db8::1", targetPort: 443 })
    assert.equal(optionValue(remote, "-L"), "127.0.0.1:9002:[2001:db8::1]:443")
  } finally {
    rmTreeSync(root)
  }
})

test("sshForwardArgs uses local ssh config and default identity mode", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-fwd-args-local-"))
  try {
    const machine = sshMachine({ credentialRef: LOCAL_SSH_AUTH_REF, host: "devbox", port: 22, username: "dev" })
    const forward = { localPort: 9000, targetHost: "127.0.0.1", targetPort: 80 }
    const explicit = sshForwardArgs(machine, root, undefined, forward, {
      localConfig: "/home/dev/.ssh/config",
      defaultIdentityFiles: ["/home/dev/.ssh/id_ed25519"],
    })
    assert.ok(hasFlag(explicit, "-F", "/home/dev/.ssh/config"))
    assert.ok(hasFlag(explicit, "-i", "/home/dev/.ssh/id_ed25519"))
    assert.equal(hasOption(explicit, "IdentitiesOnly=yes"), false)
    assert.ok(hasOption(explicit, "ClearAllForwardings=no"))
    const fallback = sshForwardArgs(machine, root, undefined, forward)
    assert.ok(hasFlag(fallback, "-F", "/dev/null"))
    const home = path.join(root, "home")
    mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
    const configPath = path.join(home, ".ssh", "config")
    writeFileSync(configPath, "Host devbox\n  HostName 127.0.0.1\n", { mode: 0o600 })
    chmodSync(configPath, 0o600)
    const identityPath = path.join(home, ".ssh", "id_ed25519")
    writeFileSync(identityPath, "test-identity-material", { mode: 0o600 })
    chmodSync(identityPath, 0o600)
    const prepared = await prepareSshInvocation(machine, root, {
      homeDir: home,
      env: { ...process.env, HOME: home, SSH_AUTH_SOCK: "" },
    })
    try {
      const args = sshForwardArgs(
        machine,
        root,
        prepared.keyFile,
        { localPort: 9003, targetHost: "127.0.0.1", targetPort: 9004 },
        prepared.baseOptions,
      )
      assert.ok(hasFlag(args, "-F", configPath))
      assert.ok(hasFlag(args, "-i", identityPath))
      assert.ok(hasOption(args, "ControlMaster=no"))
      assert.ok(hasOption(args, "ClearAllForwardings=no"))
    } finally {
      prepared.cleanup()
    }
  } finally {
    rmTreeSync(root)
  }
})

test("concurrent auto port allocation keeps ports unique across machines", async () => {
  const fx = createServiceFixture("ctrl-fwd-concurrent-")
  try {
    const firstMachine = createMachine(fx, "concurrent-a")
    const secondMachine = createMachine(fx, "concurrent-b")
    const requests = [
      ...Array.from({ length: 5 }, (_, index) =>
        fx.service.forwards.create(firstMachine, { localPort: "auto", targetPort: 7000 + index }),
      ),
      ...Array.from({ length: 5 }, (_, index) =>
        fx.service.forwards.create(secondMachine, { localPort: null, targetPort: 7100 + index }),
      ),
    ]
    const views = (await Promise.all(requests)) as Array<{ id: string; localPort: number }>
    const ports = views.map((view) => view.localPort)
    assert.equal(new Set(ports).size, ports.length)
    for (const port of ports) {
      assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535)
      assert.notEqual(port, PORT_FORWARD_RESERVED_PORT)
      assert.equal(await isLocalPortFree(port), true)
    }
    const firstDetail = fx.service.view(firstMachine, { detail: true }) as { forwards?: unknown[] }
    const secondDetail = fx.service.view(secondMachine, { detail: true }) as { forwards?: unknown[] }
    assert.equal(firstDetail.forwards?.length, 5)
    assert.equal(secondDetail.forwards?.length, 5)
  } finally {
    disposeServiceFixture(fx)
  }
})
