import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { after, before, test, type TestContext } from "node:test"
import {
  SSH_CONTROL_PATH_MAX,
  SSH_CONTROL_PERSIST_SEC,
  ensureSshControlDir,
  execSsh,
  removeStaleSshControlSocket,
  sshBaseArgs,
  sshControlDir,
  sshControlPath,
  writeKnownHostsEntry,
} from "../../src/machines/ssh.ts"
import type { Machine } from "../../src/shared/machine-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function machineFixture(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mach-reuse-args",
    name: "reuse-args",
    kind: "ssh",
    host: "gpu.example.test",
    port: 36000,
    username: "root",
    tags: [],
    policy: { disabled: false, allowedRoleIds: [] },
    state: "unknown",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  }
}

function optionValue(args: string[], key: string): string | undefined {
  const prefix = `${key}=`
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== "-o") continue
    const value = args[index + 1] as string
    if (value.startsWith(prefix)) return value.slice(prefix.length)
  }
  return undefined
}

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

function pubKeyLine(file: string): string {
  return readFileSync(`${file}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" ")
}

function pinHost(root: string, machine: Pick<Machine, "id">, fixture: SshdFixture): void {
  const parts = pubKeyLine(fixture.hostKeyPath).split(" ")
  writeKnownHostsEntry(root, machine, { algo: parts[0] as string, key: parts[1] as string })
}

function skipWithoutSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

function createDeadSocket(socketPath: string): void {
  const script = "const net=require('node:net');const server=net.createServer();server.listen(process.argv[1],()=>process.exit(0))"
  const result = spawnSync(process.execPath, ["-e", script, socketPath], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}

function exitMaster(socketPath: string, port: number): void {
  spawnSync(
    "ssh",
    ["-F", "/dev/null", "-o", `ControlPath=${socketPath}`, "-O", "exit", "-p", String(port), "-l", "root", "--", "127.0.0.1"],
    { stdio: "ignore", timeout: 3_000 },
  )
  try { rmSync(socketPath, { force: true }) } catch {}
}

test("sshBaseArgs enables per-config control master reuse with safe short paths and preserves proxy and host key options", () => {
  const machine = machineFixture()
  const args = sshBaseArgs(machine, "/tmp/ctrl-root", undefined, { authFingerprint: "fp-1" })
  assert.equal(optionValue(args, "ControlMaster"), "auto")
  assert.equal(optionValue(args, "ControlPersist"), String(SSH_CONTROL_PERSIST_SEC))
  const controlPath = optionValue(args, "ControlPath")
  assert.ok(controlPath !== undefined)
  assert.ok(controlPath.length < SSH_CONTROL_PATH_MAX)
  assert.equal(controlPath.startsWith(`${sshControlDir()}${path.sep}`), true)
  assert.match(path.basename(controlPath), /^[0-9a-f]{32}$/u)
  assert.equal(controlPath.includes("gpu.example.test"), false)
  assert.equal(optionValue(args, "StrictHostKeyChecking"), "yes")
  assert.equal(optionValue(args, "UserKnownHostsFile"), "/tmp/ctrl-root/machines/known_hosts")
  assert.equal(optionValue(args, "GlobalKnownHostsFile"), "none")
  assert.equal(optionValue(args, "ConnectTimeout"), "15")
  assert.equal(optionValue(args, "BatchMode"), "yes")
  const disabled = sshBaseArgs(machine, "/tmp/ctrl-root", undefined, { reuse: false })
  assert.equal(optionValue(disabled, "ControlMaster"), "no")
  assert.equal(optionValue(disabled, "ControlPath"), "none")
  assert.equal(optionValue(disabled, "ControlPersist"), undefined)
  const local = sshBaseArgs(machineFixture({ credentialRef: "auth://local" }), "/tmp/ctrl-root")
  assert.deepEqual(local.slice(0, 2), ["-F", "/dev/null"])
  assert.equal(optionValue(local, "ControlMaster"), "auto")
  const proxied = machineFixture({ proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", hasPassword: true } })
  const proxiedArgs = sshBaseArgs(proxied, "/tmp/ctrl-root")
  assert.match(optionValue(proxiedArgs, "ProxyCommand") ?? "", /socks5-connect/u)
  assert.equal(optionValue(proxiedArgs, "ControlMaster"), "auto")
  const jumpArgs = sshBaseArgs(machineFixture({ proxy: { type: "jump", jump: "root@bastion" } }), "/tmp/ctrl-root")
  assert.equal(jumpArgs.includes("-J"), true)
  assert.equal(optionValue(jumpArgs, "ControlMaster"), "auto")
  const configuredLocal = sshBaseArgs(machineFixture({ credentialRef: "auth://local" }), "/tmp/ctrl-root", undefined, {
    localConfig: "/tmp/home/.ssh/config",
    defaultIdentityFiles: ["/tmp/home/.ssh/id_rsa"],
  })
  assert.deepEqual(configuredLocal.slice(0, 2), ["-F", "/tmp/home/.ssh/config"])
})

test("sshControlPath isolates machines and connection config without leaking secrets", async () => {
  const base = machineFixture({
    id: "mach-hash",
    host: "gpu.example.test",
    port: 36000,
    username: "root",
    credentialRef: "auth://local",
    proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "alice" },
  })
  const options = {
    authFingerprint: "auth-a",
    proxyPasswordDigest: "pw-a",
    strictHostKeyChecking: "yes" as const,
    localConfig: "/tmp/home/.ssh/config",
    defaultIdentityFiles: ["/tmp/home/.ssh/id_rsa"],
  }
  const basePath = sshControlPath(base, "/tmp/root-a", options)
  assert.equal(sshControlPath({ ...base }, "/tmp/root-a", { ...options }), basePath)
  assert.ok(basePath.length < SSH_CONTROL_PATH_MAX)
  assert.match(path.basename(basePath), /^[0-9a-f]{32}$/u)
  const machineVariants: Machine[] = [
    { ...base, id: "mach-other" },
    { ...base, host: "other.example.test" },
    { ...base, port: 36001 },
    { ...base, username: "other" },
    { ...base, credentialRef: "secret://machines/x/key" },
    { ...base, proxy: { type: "jump", jump: "root@bastion" } },
    { ...base, proxy: { type: "command", command: "nc %h %p" } },
    { ...base, proxy: { type: "socks5", host: "127.0.0.1", port: 1081, username: "alice" } },
  ]
  for (const variant of machineVariants) {
    assert.notEqual(sshControlPath(variant, "/tmp/root-a", options), basePath)
  }
  const optionVariants = [
    { authFingerprint: "auth-b" },
    { proxyPasswordDigest: "pw-b" },
    { strictHostKeyChecking: "accept-new" as const },
    { localConfig: "/tmp/home/.ssh/config2" },
    { defaultIdentityFiles: ["/tmp/home/.ssh/id_rsa2"] },
    { knownHostsRoot: "/tmp/root-b" },
  ]
  for (const variant of optionVariants) {
    assert.notEqual(sshControlPath(base, "/tmp/root-a", { ...options, ...variant }), basePath)
  }
  assert.notEqual(sshControlPath(base, "/tmp/root-b", options), basePath)
  const secret = "socks-secret-marker"
  const commandPath = sshControlPath(machineFixture({ proxy: { type: "command", command: `ssh -o ProxyCommand=nc ${secret} %h %p` } }), "/tmp/root-a")
  assert.equal(commandPath.includes(secret), false)
  assert.equal(commandPath.includes("%h"), false)
  const dir = ensureSshControlDir()
  assert.ok(dir !== undefined)
  assert.equal(lstatSync(dir).isDirectory(), true)
  assert.equal(lstatSync(dir).mode & 0o777, 0o700)
  const deadPath = path.join(dir, `dead-${process.pid}-${Date.now()}`)
  createDeadSocket(deadPath)
  assert.equal(lstatSync(deadPath).isSocket(), true)
  assert.equal(await removeStaleSshControlSocket(deadPath), true)
  assert.equal(existsSync(deadPath), false)
})

test("stale control sockets are rebuilt and reused by sshBaseArgs", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const root = tempRoot("ctrl-reuse-stale-")
  t.after(() => rmTreeSync(root))
  const machine = machineFixture({ id: "mach-reuse-stale", host: "127.0.0.1", port: fixture.port, username: "root" })
  pinHost(root, machine, fixture)
  const args = sshBaseArgs(machine, root, fixture.clientKeyPath)
  const controlPath = optionValue(args, "ControlPath")
  assert.ok(controlPath !== undefined)
  const controlDir = ensureSshControlDir()
  assert.ok(controlDir !== undefined)
  createDeadSocket(controlPath)
  assert.equal(lstatSync(controlPath).isSocket(), true)
  t.after(() => exitMaster(controlPath, fixture.port))
  const first = spawnSync("ssh", [...args, "printf stale-rebuilt"], { encoding: "utf8", timeout: 15_000 })
  assert.equal(first.status, 0, first.stderr)
  assert.equal(first.stdout, "stale-rebuilt")
  assert.equal(lstatSync(controlPath).isSocket(), true)
  const stat = lstatSync(controlPath)
  const second = spawnSync("ssh", [...args, "printf stale-reused"], { encoding: "utf8", timeout: 15_000 })
  assert.equal(second.status, 0, second.stderr)
  assert.equal(second.stdout, "stale-reused")
  assert.equal(lstatSync(controlPath).ino, stat.ino)
  assert.equal(lstatSync(controlPath).isSocket(), true)
})

function expectedExecControlPath(machine: Machine, root: string, credential: string): string {
  const authFingerprint = createHash("sha256").update(`key\u0000${credential}`).digest("hex")
  return sshControlPath(machine, root, { authFingerprint, proxyPasswordDigest: "" })
}

function writeFallbackWrapper(wrapperDir: string, marker: string): { env: NodeJS.ProcessEnv } {
  const realSsh = spawnSync("which", ["ssh"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/ssh"
  const wrapper = path.join(wrapperDir, "ssh")
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${marker}"`,
      'case " $* " in',
      '  *" ControlMaster=auto "*) echo "ControlSocket /tmp/ctrl-test-mux: failed to create control socket" >&2; exit 255 ;;',
      "esac",
      `exec "${realSsh}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  chmodSync(wrapper, 0o755)
  return { env: { ...process.env, PATH: `${wrapperDir}:${process.env.PATH ?? ""}` } }
}

test("execSsh reuses one control master across calls", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const root = tempRoot("ctrl-reuse-exec-")
  const homeDir = tempRoot("ctrl-reuse-home-")
  t.after(() => {
    rmTreeSync(root)
    rmTreeSync(homeDir)
  })
  mkdirSync(path.join(homeDir, ".ssh"), { recursive: true, mode: 0o700 })
  const machine = machineFixture({ id: "mach-reuse-exec", host: "127.0.0.1", port: fixture.port, username: "root" })
  pinHost(root, machine, fixture)
  const socketPath = expectedExecControlPath(machine, root, fixture.clientKey)
  t.after(() => exitMaster(socketPath, fixture.port))
  const options = { credential: fixture.clientKey, homeDir, timeoutMs: 10_000 }
  const first = await execSsh(machine, root, "printf reuse-one", options)
  assert.equal(first.exitCode, 0, first.stderr.toString())
  assert.equal(first.stdout.toString(), "reuse-one")
  assert.equal(lstatSync(socketPath).isSocket(), true)
  const stat = lstatSync(socketPath)
  const second = await execSsh(machine, root, "printf reuse-two", options)
  assert.equal(second.exitCode, 0, second.stderr.toString())
  assert.equal(second.stdout.toString(), "reuse-two")
  assert.equal(lstatSync(socketPath).ino, stat.ino)
  assert.equal(lstatSync(socketPath).isSocket(), true)
})

test("execSsh falls back to a fresh connection when multiplexing fails and skips reuse for accept-new scans", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const homeDir = tempRoot("ctrl-reuse-home-")
  const wrapperDir = tempRoot("ctrl-reuse-bin-")
  const fallbackRoot = tempRoot("ctrl-reuse-fallback-")
  const acceptNewRoot = tempRoot("ctrl-reuse-accept-new-")
  t.after(() => {
    rmTreeSync(homeDir)
    rmTreeSync(wrapperDir)
    rmTreeSync(fallbackRoot)
    rmTreeSync(acceptNewRoot)
  })
  mkdirSync(path.join(homeDir, ".ssh"), { recursive: true, mode: 0o700 })
  mkdirSync(path.join(acceptNewRoot, "machines"), { recursive: true, mode: 0o700 })
  const marker = path.join(wrapperDir, "calls.log")
  const { env } = writeFallbackWrapper(wrapperDir, marker)
  const common = { credential: fixture.clientKey, homeDir, env, timeoutMs: 10_000 }
  const fallbackMachine = machineFixture({ id: "mach-reuse-fallback", host: "127.0.0.1", port: fixture.port, username: "root" })
  pinHost(fallbackRoot, fallbackMachine, fixture)
  const fallback = await execSsh(fallbackMachine, fallbackRoot, "printf fallback-ok", common)
  assert.equal(fallback.exitCode, 0, fallback.stderr.toString())
  assert.equal(fallback.stdout.toString(), "fallback-ok")
  const fallbackCalls = readFileSync(marker, "utf8").trim().split(/\r?\n/u)
  assert.equal(fallbackCalls.length, 2)
  assert.match(fallbackCalls[0] as string, /ControlMaster=auto/u)
  assert.match(fallbackCalls[1] as string, /ControlMaster=no/u)
  assert.match(fallbackCalls[1] as string, /ControlPath=none/u)
  writeFileSync(marker, "")
  const noReuseMachine = machineFixture({ id: "mach-reuse-off", host: "127.0.0.1", port: fixture.port, username: "root" })
  pinHost(fallbackRoot, noReuseMachine, fixture)
  const noReuse = await execSsh(noReuseMachine, fallbackRoot, "printf no-reuse-ok", { ...common, reuse: false })
  assert.equal(noReuse.exitCode, 0, noReuse.stderr.toString())
  assert.equal(noReuse.stdout.toString(), "no-reuse-ok")
  const noReuseCalls = readFileSync(marker, "utf8").trim().split(/\r?\n/u)
  assert.equal(noReuseCalls.length, 1)
  assert.match(noReuseCalls[0] as string, /ControlMaster=no/u)
  assert.equal(noReuseCalls[0]?.includes("ControlMaster=auto"), false)
  writeFileSync(marker, "")
  const acceptNewMachine = machineFixture({ id: "mach-reuse-accept-new", host: "127.0.0.1", port: fixture.port, username: "root" })
  const acceptNew = await execSsh(acceptNewMachine, fallbackRoot, "printf accept-new-ok", {
    ...common,
    knownHostsRoot: acceptNewRoot,
    strictHostKeyChecking: "accept-new",
  })
  assert.equal(acceptNew.exitCode, 0, acceptNew.stderr.toString())
  assert.equal(acceptNew.stdout.toString(), "accept-new-ok")
  const acceptNewCalls = readFileSync(marker, "utf8").trim().split(/\r?\n/u)
  assert.equal(acceptNewCalls.length, 1)
  assert.equal(acceptNewCalls[0]?.includes("ControlMaster=auto"), false)
})
