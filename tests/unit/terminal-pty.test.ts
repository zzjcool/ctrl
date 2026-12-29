import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { spawnPty, type PtyProcess } from "../../src/machines/terminal-pty.ts"

const SHELL_ARGS = ["/bin/bash", "--noprofile", "--norc"]
const BASE_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  TERM: "xterm-256color",
}

interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

interface WaitEntry {
  check: (buf: Buffer) => boolean
  resolve: (buf: Buffer) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface Session {
  pty: PtyProcess
  errors: Error[]
  waitFor: (check: (buf: Buffer) => boolean, timeoutMs?: number) => Promise<Buffer>
  waitText: (text: string, timeoutMs?: number) => Promise<Buffer>
  waitExit: (timeoutMs?: number) => Promise<ExitInfo>
  bytes: () => Buffer
  clear: () => void
}

function openSession(t: TestContext, options: { argv?: string[]; cols?: number; rows?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Session {
  let chunks: Buffer[] = []
  const errors: Error[] = []
  let exited: ExitInfo | undefined
  const waiters: WaitEntry[] = []
  const exitWaiters: Array<(info: ExitInfo) => void> = []
  const notify = (): void => {
    const all = Buffer.concat(chunks)
    for (const entry of [...waiters]) {
      if (!entry.check(all)) continue
      const index = waiters.indexOf(entry)
      if (index >= 0) waiters.splice(index, 1)
      clearTimeout(entry.timer)
      entry.resolve(all)
    }
  }
  const pty = spawnPty({
    argv: options.argv ?? SHELL_ARGS,
    env: options.env ?? BASE_ENV,
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    onData: (chunk) => {
      chunks.push(chunk)
      notify()
    },
    onExit: (code, signal) => {
      exited = { code, signal }
      for (const entry of waiters.splice(0)) {
        clearTimeout(entry.timer)
        entry.reject(new Error("process exited before output matched"))
      }
      for (const resolve of exitWaiters.splice(0)) resolve(exited)
    },
    onError: (error) => {
      errors.push(error)
    },
  })
  t.after(() => {
    try { pty.kill("SIGKILL") } catch {}
  })
  const waitFor = (check: (buf: Buffer) => boolean, timeoutMs = 8000): Promise<Buffer> => {
    const current = Buffer.concat(chunks)
    if (check(current)) return Promise.resolve(current)
    return new Promise<Buffer>((resolve, reject) => {
      let entry: WaitEntry
      const timer = setTimeout(() => {
        const index = waiters.indexOf(entry)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error("timed out waiting for pty output"))
      }, timeoutMs)
      entry = { check, resolve, reject, timer }
      waiters.push(entry)
    })
  }
  const waitExit = (timeoutMs = 8000): Promise<ExitInfo> => {
    if (exited !== undefined) return Promise.resolve(exited)
    return new Promise<ExitInfo>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for pty exit")), timeoutMs)
      exitWaiters.push((info) => {
        clearTimeout(timer)
        resolve(info)
      })
    })
  }
  return {
    pty,
    errors,
    waitFor,
    waitText: (text: string, timeoutMs?: number): Promise<Buffer> => waitFor((buf) => buf.includes(Buffer.from(text)), timeoutMs),
    waitExit,
    bytes: () => Buffer.concat(chunks),
    clear: () => {
      chunks = []
    },
  }
}

function childPids(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
    if (raw === "") return []
    const direct = raw.split(/\s+/u).map(Number).filter((value) => Number.isFinite(value))
    return direct.flatMap((child) => [child, ...childPids(child)])
  } catch {
    return []
  }
}

function alive(pid: number): boolean {
  return existsSync(`/proc/${pid}`)
}

async function waitAllDead(pids: number[], timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pids.every((pid) => !alive(pid))) return true
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  return pids.every((pid) => !alive(pid))
}

test("pty runs shell commands and echoes hello", async (t: TestContext) => {
  const session = openSession(t)
  session.pty.write("echo hello\n")
  const out = await session.waitFor((buf) => /[\r\n]hello\r\n/u.test(buf.toString("utf8")))
  assert.match(out.toString("utf8"), /[\r\n]hello\r\n/u)
  session.pty.write("exit 0\n")
  const exit = await session.waitExit()
  assert.equal(exit.code, 0)
})

test("pty applies initial window size and resize", async (t: TestContext) => {
  const session = openSession(t, { cols: 80, rows: 24 })
  session.pty.write("stty size\n")
  await session.waitText("24 80")
  session.pty.resize(40, 12)
  session.pty.write("stty size\n")
  await session.waitText("12 40")
})

test("pty preserves UTF-8 output and working directory", async (t: TestContext) => {
  const session = openSession(t, { cwd: "/tmp" })
  session.pty.write("printf '你好:%s\\n' 世界\n")
  const out = await session.waitText("你好:世界")
  assert.ok(out.toString("utf8").includes("你好:世界"))
  session.clear()
  session.pty.write("pwd\n")
  const pwd = await session.waitText("/tmp")
  assert.ok(pwd.toString("utf8").includes("/tmp"))
})

test("pty pause and resume keep large output intact", async (t: TestContext) => {
  const session = openSession(t)
  session.pty.write("stty -echo; printf '\\nREADY\\n'\n")
  await session.waitText("\r\nREADY\r\n")
  session.clear()
  session.pty.pause()
  session.pty.write("printf 'BEGIN\\n'; head -c 204800 /dev/zero | tr '\\0' A; printf '\\nFINISH\\n'\n")
  await new Promise((resolve) => setTimeout(resolve, 150))
  session.pty.resume()
  const out = await session.waitText("FINISH", 15000)
  const text = out.toString("latin1")
  const start = text.indexOf("BEGIN\r\n")
  const end = text.indexOf("\r\nFINISH")
  assert.ok(start >= 0)
  assert.ok(end > start)
  const payload = text.slice(start + "BEGIN\r\n".length, end)
  assert.equal(payload.length, 204800)
  assert.equal(/^A+$/u.test(payload), true)
})

test("pty reports child exit code", async (t: TestContext) => {
  const session = openSession(t)
  session.pty.write("exit 7\n")
  const exit = await session.waitExit()
  assert.equal(exit.code, 7)
  assert.equal(exit.signal, null)
})

test("pty preserves binary input bytes in raw mode", async (t: TestContext) => {
  const session = openSession(t)
  session.pty.write("stty raw -echo; printf 'READY\\n'; cat\n")
  await session.waitFor((buf) => buf.includes(Buffer.from("READY\n")))
  const mark = session.bytes().length
  const payload = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
  session.pty.write(payload)
  const out = await session.waitFor((buf) => buf.length - mark >= payload.length)
  assert.equal(out.subarray(mark, mark + payload.length).equals(payload), true)
})

test("pty kill terminates helper and spawned process group", async (t: TestContext) => {
  const session = openSession(t, { argv: ["/bin/sh", "-c", "echo PID:$$; sleep 297; echo done"] })
  const out = await session.waitFor((buf) => /PID:\d+/u.test(buf.toString("utf8")))
  const match = /PID:(\d+)/u.exec(out.toString("utf8"))
  assert.ok(match !== null)
  const shellPid = Number((match as RegExpExecArray)[1])
  await new Promise((resolve) => setTimeout(resolve, 150))
  const pids = [shellPid, ...childPids(shellPid)]
  assert.ok(pids.length >= 2)
  session.pty.kill()
  await session.waitExit()
  assert.equal(await waitAllDead(pids), true)
})
