import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import { spawnPty, type PtyProcess } from "../../src/machines/terminal-pty.ts"
import { classifyTerminalFailure, prepareTerminalTarget } from "../../src/machines/terminal-ssh.ts"
import { machineCredentialRef, machineProxyPasswordRef, knownHostsAlias, writeMachineCredential } from "../../src/machines/secrets.ts"
import { isMachineFailure, writeKnownHostsEntry } from "../../src/machines/ssh-core.ts"
import { LOCAL_SSH_AUTH_REF } from "../../src/shared/machine-types.ts"
import type { Machine } from "../../src/shared/machine-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"

const FAKE_KEY = ["-----BEGIN OPENSSH PRIVATE KEY-----", "ZmFrZS1rZXktZm9yLXRlc3Rpbmc=", "-----END OPENSSH PRIVATE KEY-----"].join("\n")

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function machineFixture(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mach-term-args",
    name: "term-args",
    kind: "ssh",
    host: "127.0.0.1",
    port: 2222,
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

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return dir
}

function baseEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ...extra,
  }
}

function rejectsCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(isMachineFailure(error))
    assert.equal(error.code, code)
    return true
  }
}

interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

interface LiveSession {
  pty: PtyProcess
  bytes: () => Buffer
  clear: () => void
  waitFor: (check: (buf: Buffer) => boolean, timeoutMs?: number) => Promise<Buffer>
  waitText: (text: string, timeoutMs?: number) => Promise<Buffer>
  waitExit: (timeoutMs?: number) => Promise<ExitInfo>
}

function openLive(t: TestContext, options: { argv: string[]; env: NodeJS.ProcessEnv; cols?: number; rows?: number }): LiveSession {
  let chunks: Buffer[] = []
  let exitInfo: ExitInfo | undefined
  let resolveExit: (info: ExitInfo) => void = () => undefined
  const exitPromise = new Promise<ExitInfo>((resolve) => {
    resolveExit = resolve
  })
  const pty = spawnPty({
    argv: options.argv,
    env: options.env,
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    onData: (chunk) => {
      chunks.push(chunk)
    },
    onExit: (code, signal) => {
      exitInfo = { code, signal }
      resolveExit(exitInfo)
    },
  })
  t.after(() => {
    try { pty.kill("SIGKILL") } catch {}
  })
  const waitFor = async (check: (buf: Buffer) => boolean, timeoutMs = 10000): Promise<Buffer> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const all = Buffer.concat(chunks)
      if (check(all)) return all
      if (exitInfo !== undefined) throw new Error(`pty exited early with ${String(exitInfo.code)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error("timed out waiting for live pty output")
  }
  const waitExit = (timeoutMs = 8000): Promise<ExitInfo> => {
    if (exitInfo !== undefined) return Promise.resolve(exitInfo)
    return Promise.race([
      exitPromise,
      new Promise<ExitInfo>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for live pty exit")), timeoutMs)
        void exitPromise.then(() => clearTimeout(timer))
      }),
    ])
  }
  return {
    pty,
    bytes: () => Buffer.concat(chunks),
    clear: () => {
      chunks = []
    },
    waitFor,
    waitText: (text: string, timeoutMs?: number): Promise<Buffer> => waitFor((buf) => buf.includes(Buffer.from(text)), timeoutMs),
    waitExit,
  }
}

function findProcessesWithArg(marker: string): number[] {
  const found: number[] = []
  let entries: string[] = []
  try {
    entries = readdirSync("/proc")
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue
    let cmdline = ""
    try {
      cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8")
    } catch {
      continue
    }
    if (cmdline.includes(marker)) found.push(Number(entry))
  }
  return found
}

test("prepareTerminalTarget builds local shell argv env cwd and fallbacks", async (t: TestContext) => {
  const root = tempDir(t, "ctrl-term-local-")
  const env = baseEnv(root, {
    USER: "alice",
    LOGNAME: "alice",
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    LC_ALL: "C",
    LC_CTYPE: "C.UTF-8",
    TZ: "UTC",
    TMPDIR: "/tmp",
    TERM: "dumb",
    CTRL_SECRET: "do-not-pass",
    PI_TOKEN: "do-not-pass",
  })
  const machine = machineFixture({ kind: "local", id: "local", host: undefined, port: undefined, username: undefined })
  const target = await prepareTerminalTarget(machine, { ctrlRoot: root, env })
  assert.deepEqual(target.argv, ["/bin/bash", "-l"])
  assert.equal(target.cwd, root)
  assert.equal(target.env.HOME, root)
  assert.equal(target.env.SHELL, "/bin/bash")
  assert.equal(target.env.TERM, "xterm-256color")
  assert.equal(target.env.COLORTERM, "truecolor")
  assert.equal(target.env.USER, "alice")
  assert.equal(target.env.LANG, "C.UTF-8")
  assert.equal(target.env.TZ, "UTC")
  assert.equal(Object.hasOwn(target.env, "CTRL_SECRET"), false)
  assert.equal(Object.hasOwn(target.env, "PI_TOKEN"), false)
  assert.equal(typeof target.cleanup, "function")
  target.cleanup()
  const shTarget = await prepareTerminalTarget(machine, { ctrlRoot: root, env: { ...env, SHELL: "/bin/sh" } })
  assert.deepEqual(shTarget.argv, ["/bin/sh"])
  assert.equal(shTarget.env.SHELL, "/bin/sh")
  const fallback = await prepareTerminalTarget(machine, { ctrlRoot: root, env: { ...env, SHELL: "bin/bash" } })
  assert.deepEqual(fallback.argv, ["/bin/bash", "-l"])
  assert.equal(fallback.env.SHELL, "/bin/bash")
})

test("prepareTerminalTarget enforces disabled unknown and key credential errors", async (t: TestContext) => {
  const root = tempDir(t, "ctrl-term-errors-")
  const env = baseEnv(root)
  const localDisabled = machineFixture({ kind: "local", id: "local", policy: { disabled: true, allowedRoleIds: [] } })
  await assert.rejects(() => prepareTerminalTarget(localDisabled, { ctrlRoot: root, env }), rejectsCode("MACHINE_DISABLED"))
  const sshDisabled = machineFixture({ policy: { disabled: true, allowedRoleIds: [] } })
  await assert.rejects(() => prepareTerminalTarget(sshDisabled, { ctrlRoot: root, env }), rejectsCode("MACHINE_DISABLED"))
  await assert.rejects(() => prepareTerminalTarget(machineFixture({ host: undefined }), { ctrlRoot: root, env }), rejectsCode("MACHINE_UNKNOWN"))
  const missingRef = machineCredentialRef("mach-term-missing")
  await assert.rejects(
    () => prepareTerminalTarget(machineFixture({ id: "mach-term-missing", credentialRef: missingRef }), { ctrlRoot: root, env }),
    rejectsCode("AUTH_KEY_INVALID"),
  )
  const invalidRef = machineCredentialRef("mach-term-invalid")
  writeMachineCredential(root, invalidRef, "not a private key")
  await assert.rejects(
    () => prepareTerminalTarget(machineFixture({ id: "mach-term-invalid", credentialRef: invalidRef }), { ctrlRoot: root, env }),
    rejectsCode("AUTH_KEY_INVALID"),
  )
})

test("prepareTerminalTarget key mode builds interactive ssh args and cleans temp key", async (t: TestContext) => {
  const root = tempDir(t, "ctrl-term-key-")
  const env = baseEnv(root, { LANG: "C.UTF-8" })
  const machine = machineFixture({ id: "mach-term-key", host: "gpu.example.test", port: 2222, credentialRef: machineCredentialRef("mach-term-key") })
  writeMachineCredential(root, machine.credentialRef as string, FAKE_KEY)
  const target = await prepareTerminalTarget(machine, { ctrlRoot: root, env })
  assert.equal(target.argv[0], "ssh")
  const dash = target.argv.indexOf("--")
  assert.ok(dash > 0)
  assert.deepEqual(target.argv.slice(dash - 3, dash), ["-tt", "-o", "EscapeChar=none"])
  assert.equal(optionValue(target.argv, "StrictHostKeyChecking"), "yes")
  assert.equal(optionValue(target.argv, "UserKnownHostsFile"), path.join(root, "machines", "known_hosts"))
  assert.equal(optionValue(target.argv, "HostKeyAlias"), knownHostsAlias(machine.id))
  assert.equal(optionValue(target.argv, "ControlMaster"), "no")
  assert.equal(optionValue(target.argv, "ControlPath"), "none")
  assert.equal(optionValue(target.argv, "IdentitiesOnly"), "yes")
  assert.equal(target.argv[target.argv.length - 1], "gpu.example.test")
  const keyIndex = target.argv.indexOf("-i")
  assert.ok(keyIndex > 0)
  const keyFile = target.argv[keyIndex + 1] as string
  assert.equal(existsSync(keyFile), true)
  assert.equal(statSync(keyFile).mode & 0o777, 0o600)
  assert.equal(readFileSync(keyFile, "utf8"), `${FAKE_KEY}\n`)
  assert.equal(JSON.stringify(target.argv).includes("BEGIN OPENSSH"), false)
  assert.equal(target.env.TERM, "xterm-256color")
  assert.equal(target.env.LANG, "C.UTF-8")
  target.cleanup()
  assert.equal(existsSync(keyFile), false)
  assert.equal(existsSync(path.dirname(keyFile)), false)
})

test("prepareTerminalTarget local ssh auth uses config default keys and rejects missing env", async (t: TestContext) => {
  const root = tempDir(t, "ctrl-term-localssh-")
  const home = tempDir(t, "ctrl-term-home-")
  mkdirSync(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
  const config = path.join(home, ".ssh", "config")
  writeFileSync(config, "Host example\n  HostName 127.0.0.1\n", { mode: 0o600 })
  chmodSync(config, 0o600)
  const identity = path.join(home, ".ssh", "id_rsa")
  writeFileSync(identity, FAKE_KEY, { mode: 0o600 })
  chmodSync(identity, 0o600)
  const env = baseEnv(home, { SSH_AUTH_SOCK: "" })
  const machine = machineFixture({ id: "mach-term-localauth", credentialRef: LOCAL_SSH_AUTH_REF })
  const target = await prepareTerminalTarget(machine, { ctrlRoot: root, env, homeDir: home })
  assert.deepEqual(target.argv.slice(0, 3), ["ssh", "-F", config])
  assert.equal(optionValue(target.argv, "ControlMaster"), "no")
  assert.equal(target.argv.includes("-tt"), true)
  assert.deepEqual(target.argv.slice(target.argv.indexOf("-i"), target.argv.indexOf("-i") + 2), ["-i", identity])
  target.cleanup()
  const emptyHome = tempDir(t, "ctrl-term-emptyhome-")
  mkdirSync(path.join(emptyHome, ".ssh"), { recursive: true, mode: 0o700 })
  const emptyEnv = baseEnv(emptyHome, { SSH_AUTH_SOCK: "" })
  await assert.rejects(
    () => prepareTerminalTarget(machine, { ctrlRoot: root, env: emptyEnv, homeDir: emptyHome }),
    rejectsCode("AUTH_LOCAL_UNAVAILABLE"),
  )
  const agentMachine = machineFixture({ id: "mach-term-agentmissing", credentialRef: undefined })
  await assert.rejects(
    () => prepareTerminalTarget(agentMachine, { ctrlRoot: root, env: emptyEnv, homeDir: emptyHome }),
    rejectsCode("AUTH_AGENT_UNAVAILABLE"),
  )
})

test("prepareTerminalTarget preserves jump command and socks5 proxies", async (t: TestContext) => {
  const root = tempDir(t, "ctrl-term-proxy-")
  const env = baseEnv(root)
  const id = "mach-term-proxy"
  const ref = machineCredentialRef(id)
  const proxySecret = "socks-secret-term-value"
  writeMachineCredential(root, ref, FAKE_KEY)
  writeMachineCredential(root, machineProxyPasswordRef(id), proxySecret)
  const socksProxy = { type: "socks5" as const, host: "127.0.0.1", port: 1080, username: "user" }
  const socksMachine = machineFixture({ id, credentialRef: ref, proxy: socksProxy })
  const socksTarget = await prepareTerminalTarget(socksMachine, { ctrlRoot: root, env })
  const proxyCommand = optionValue(socksTarget.argv, "ProxyCommand") ?? ""
  assert.match(proxyCommand, /socks5-connect/u)
  assert.match(proxyCommand, /127\.0\.0\.1:1080/u)
  assert.equal(socksTarget.env.CTRL_SOCKS5_USER, "user")
  assert.equal(socksTarget.env.CTRL_SOCKS5_PASSWORD, proxySecret)
  assert.equal(JSON.stringify(socksTarget.argv).includes(proxySecret), false)
  assert.deepEqual(socksMachine.proxy, socksProxy)
  socksTarget.cleanup()
  const jumpMachine = machineFixture({ id, credentialRef: ref, proxy: { type: "jump", jump: "root@bastion:2222" } })
  const jumpTarget = await prepareTerminalTarget(jumpMachine, { ctrlRoot: root, env })
  const jumpIndex = jumpTarget.argv.indexOf("-J")
  assert.ok(jumpIndex >= 0)
  assert.equal(jumpTarget.argv[jumpIndex + 1], "root@bastion:2222")
  jumpTarget.cleanup()
  const commandMachine = machineFixture({ id, credentialRef: ref, proxy: { type: "command", command: "nc %h %p" } })
  const commandTarget = await prepareTerminalTarget(commandMachine, { ctrlRoot: root, env })
  assert.equal(optionValue(commandTarget.argv, "ProxyCommand"), "nc %h %p")
  commandTarget.cleanup()
})

test("classifyTerminalFailure classifies ssh failures and ignores unrelated exit 255", () => {
  const pinned = machineFixture({
    id: "mach-term-classify",
    hostKey: { algo: "ssh-test", fingerprint: "SHA256:test", trustedAt: "2020-01-01T00:00:00.000Z" },
  })
  const refused = classifyTerminalFailure(255, "ssh: connect to host 127.0.0.1 port 22: Connection refused\n", pinned)
  assert.equal(refused?.code, "MACHINE_OFFLINE")
  assert.match(refused?.message ?? "", /^MACHINE_OFFLINE: .*Connection refused/u)
  assert.equal(classifyTerminalFailure(1, "Permission denied (publickey).", pinned), undefined)
  assert.equal(classifyTerminalFailure(null, "Connection refused", pinned), undefined)
  assert.equal(classifyTerminalFailure(255, "goodbye from user program", pinned), undefined)
  const denied = classifyTerminalFailure(255, "Permission denied (publickey).\r\n", pinned)
  assert.equal(denied?.code, "AUTH_FAILED")
  assert.match(denied?.message ?? "", /^AUTH_FAILED: /u)
  const changed = classifyTerminalFailure(255, "REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.\n", pinned)
  assert.equal(changed?.code, "HOST_KEY_CHANGED")
  const unknown = classifyTerminalFailure(255, "Host key verification failed.\n", machineFixture({ id: "mach-term-unknown-hostkey" }))
  assert.equal(unknown?.code, "HOST_KEY_UNKNOWN")
  const agent = classifyTerminalFailure(255, "Could not open a connection to your authentication agent.\n", machineFixture({ id: "mach-term-agent" }))
  assert.equal(agent?.code, "AUTH_AGENT_UNAVAILABLE")
  const proxyMachine = machineFixture({ id: "mach-term-proxyfail", proxy: { type: "command", command: "nc %h %p" } })
  const proxy = classifyTerminalFailure(255, "CTRL_PROXY_ERROR: SOCKS5 proxy authentication failed\n", proxyMachine)
  assert.equal(proxy?.code, "PROXY_FAILED")
  const scrubbed = classifyTerminalFailure(255, "https://user:super-secret-pass@proxy.example:1080 failed Connection refused\n", pinned)
  assert.equal(scrubbed?.code, "MACHINE_OFFLINE")
  assert.equal(scrubbed?.message.includes("super-secret-pass"), false)
  assert.match(scrubbed?.message ?? "", /\[redacted\]@/u)
})

test("prepareTerminalTarget and spawnPty run an interactive remote shell over sshd", async (t: TestContext) => {
  const fixture = sshd
  if (fixture === undefined) {
    t.skip("sshd fixture is unavailable in this environment")
    return
  }
  const root = tempDir(t, "ctrl-term-live-")
  const id = "mach-term-live"
  const ref = machineCredentialRef(id)
  const machine = machineFixture({ id, host: "127.0.0.1", port: fixture.port, username: "root", credentialRef: ref })
  writeMachineCredential(root, ref, fixture.clientKey)
  const parts = readFileSync(`${fixture.hostKeyPath}.pub`, "utf8").trim().split(/\s+/u)
  writeKnownHostsEntry(root, machine, { algo: parts[0] as string, key: parts[1] as string })
  const env = baseEnv(root, { LANG: "C.UTF-8", TERM: "dumb" })
  const target = await prepareTerminalTarget(machine, { ctrlRoot: root, env })
  const marker = path.join(root, "machines", "known_hosts")
  try {
    const live = openLive(t, { argv: target.argv, env: target.env, cols: 80, rows: 24 })
    live.pty.write("stty -echo 2>/dev/null; printf 'READY\\n'\n")
    await live.waitText("READY\r\n")
    live.clear()
    live.pty.write("echo hi\n")
    await live.waitText("hi\r\n")
    live.clear()
    live.pty.write("stty size\n")
    await live.waitText("24 80")
    live.pty.resize(40, 12)
    await new Promise((resolve) => setTimeout(resolve, 300))
    live.clear()
    live.pty.write("stty size\n")
    await live.waitText("12 40")
    live.pty.write("exit 7\n")
    const exit = await live.waitExit(8000)
    assert.equal(exit.code, 7)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.deepEqual(findProcessesWithArg(marker), [])
  } finally {
    target.cleanup()
  }
})
