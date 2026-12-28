import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import net from "node:net"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { startSocks5Proxy, type Socks5ProxyHandle } from "../support/socks5.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const helperPath = path.join(repoRoot, "src/machines/socks5-connect.ts")
const WAIT_TIMEOUT_MS = 5_000

interface EchoServer {
  port: number
  close(): Promise<void>
}

interface ProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

interface RunningHelper {
  child: ChildProcess
  stdout: string
  stderr: string
  waitForExit(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stop(): void
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function helperEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.CTRL_SOCKS5_USER
  delete env.CTRL_SOCKS5_PASSWORD
  for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

async function startEchoServer(): Promise<EchoServer> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => {
      sockets.delete(socket)
    })
    socket.on("error", () => {})
    socket.pipe(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    close(): Promise<void> {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
    },
  }
}

async function closedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo
  const port = address.port
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) reject(error)
      else resolve()
    })
  })
  return port
}

function startHelper(args: string[], env: NodeJS.ProcessEnv = helperEnv()): RunningHelper {
  const child = spawn(process.execPath, ["--experimental-strip-types", helperPath, ...args], {
    cwd: repoRoot,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const state = { stdout: "", stderr: "" }
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    state.stdout += chunk
  })
  child.stderr.on("data", (chunk: string) => {
    state.stderr += chunk
  })
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  return {
    child,
    get stdout(): string {
      return state.stdout
    },
    get stderr(): string {
      return state.stderr
    },
    waitForExit(timeoutMs = WAIT_TIMEOUT_MS): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          reject(new Error("socks5 helper did not exit in time"))
        }, timeoutMs)
        exitPromise.then(
          (result) => {
            clearTimeout(timer)
            resolve(result)
          },
          (error: unknown) => {
            clearTimeout(timer)
            reject(error)
          },
        )
      })
    },
    stop(): void {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    },
  }
}

function runHelper(args: string[], env: NodeJS.ProcessEnv = helperEnv(), timeoutMs = WAIT_TIMEOUT_MS): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", helperPath, ...args], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`socks5 helper did not exit in time for ${args.join(" ")}`))
    }, timeoutMs)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

test("socks5 helper tunnels to an IPv4 target and records the requested endpoint", { timeout: 10_000 }, async () => {
  const echo = await startEchoServer()
  const proxy = await startSocks5Proxy({ targetHost: "127.0.0.1", targetPort: echo.port })
  let running: RunningHelper | undefined
  try {
    running = startHelper(["--proxy", `127.0.0.1:${proxy.port}`, "127.0.0.1", String(echo.port)])
    await waitFor(() => proxy.targets.length === 1, "proxy CONNECT target")
    assert.deepEqual(proxy.targets[0], { host: "127.0.0.1", port: echo.port })
    assert.ok(proxy.connections >= 1)
    const payload = "hello socks5 tunnel\n"
    running.child.stdin?.write(payload)
    await waitFor(() => running?.stdout === payload, "echo through IPv4 tunnel")
    running.child.stdin?.end()
    const exit = await running.waitForExit()
    assert.equal(exit.code, 0)
    assert.equal(running.stderr, "")
    assert.equal(running.stdout, payload)
  } finally {
    running?.stop()
    await proxy.close()
    await echo.close()
  }
})

test("socks5 helper sends a domain target as a SOCKS5 domain address", { timeout: 10_000 }, async () => {
  const echo = await startEchoServer()
  const proxy = await startSocks5Proxy({ targetHost: "127.0.0.1", targetPort: echo.port })
  let running: RunningHelper | undefined
  try {
    running = startHelper(["--proxy", `127.0.0.1:${proxy.port}`, "localhost", String(echo.port)])
    await waitFor(() => proxy.targets.length === 1, "proxy CONNECT target")
    assert.deepEqual(proxy.targets[0], { host: "localhost", port: echo.port })
    const payload = "domain echo"
    running.child.stdin?.write(payload)
    await waitFor(() => running?.stdout === payload, "echo through domain tunnel")
    running.child.stdin?.end()
    const exit = await running.waitForExit()
    assert.equal(exit.code, 0)
    assert.equal(running.stderr, "")
  } finally {
    running?.stop()
    await proxy.close()
    await echo.close()
  }
})

test("socks5 helper authenticates with username and password", { timeout: 10_000 }, async () => {
  const echo = await startEchoServer()
  const secret = "s3cr3t-auth-pass"
  const proxy = await startSocks5Proxy({
    targetHost: "127.0.0.1",
    targetPort: echo.port,
    username: "test-user",
    password: secret,
  })
  let running: RunningHelper | undefined
  try {
    running = startHelper(
      ["--proxy", `127.0.0.1:${proxy.port}`, "127.0.0.1", String(echo.port)],
      helperEnv({ CTRL_SOCKS5_USER: "test-user", CTRL_SOCKS5_PASSWORD: secret }),
    )
    await waitFor(() => proxy.targets.length === 1, "proxy CONNECT target")
    assert.deepEqual(proxy.targets[0], { host: "127.0.0.1", port: echo.port })
    const payload = "authenticated echo"
    running.child.stdin?.write(payload)
    await waitFor(() => running?.stdout === payload, "echo through authenticated tunnel")
    running.child.stdin?.end()
    const exit = await running.waitForExit()
    assert.equal(exit.code, 0)
    assert.equal(running.stderr, "")
  } finally {
    running?.stop()
    await proxy.close()
    await echo.close()
  }
})

test("socks5 helper reports auth failure without leaking credentials", { timeout: 10_000 }, async () => {
  const echo = await startEchoServer()
  const expectedSecret = "expected-auth-secret"
  const suppliedSecret = "supplied-auth-secret"
  const proxy: Socks5ProxyHandle = await startSocks5Proxy({
    targetHost: "127.0.0.1",
    targetPort: echo.port,
    username: "test-user",
    password: expectedSecret,
  })
  try {
    const result = await runHelper(
      ["--proxy", `127.0.0.1:${proxy.port}`, "127.0.0.1", String(echo.port)],
      helperEnv({ CTRL_SOCKS5_USER: "test-user", CTRL_SOCKS5_PASSWORD: suppliedSecret }),
    )
    assert.notEqual(result.code, 0)
    assert.equal(result.signal, null)
    assert.match(result.stderr, /^CTRL_PROXY_ERROR: /)
    assert.equal(result.stderr.trim().split("\n").length, 1)
    assert.match(result.stderr, /authentication failed/i)
    assert.ok(!result.stderr.includes(suppliedSecret))
    assert.ok(!result.stderr.includes(expectedSecret))
    assert.ok(!result.stderr.includes("test-user"))
    assert.equal(result.stdout, "")
    assert.ok(proxy.connections >= 1)
  } finally {
    await proxy.close()
    await echo.close()
  }
})

test("socks5 helper reports dead proxy port with proxy context", { timeout: 10_000 }, async () => {
  const port = await closedPort()
  const result = await runHelper(["--proxy", `127.0.0.1:${port}`, "127.0.0.1", "22"])
  assert.notEqual(result.code, 0)
  assert.equal(result.signal, null)
  assert.match(result.stderr, /^CTRL_PROXY_ERROR: /)
  assert.equal(result.stderr.trim().split("\n").length, 1)
  assert.match(result.stderr, /proxy/i)
  assert.ok(result.stderr.includes(`127.0.0.1:${port}`))
  assert.equal(result.stdout, "")
})

test("socks5 helper reports a proxy connection refusal", { timeout: 10_000 }, async () => {
  const echo = await startEchoServer()
  const proxy = await startSocks5Proxy({ targetHost: "127.0.0.1", targetPort: echo.port, reject: true })
  try {
    const result = await runHelper(["--proxy", `127.0.0.1:${proxy.port}`, "127.0.0.1", String(echo.port)])
    assert.notEqual(result.code, 0)
    assert.equal(result.signal, null)
    assert.match(result.stderr, /^CTRL_PROXY_ERROR: /)
    assert.equal(result.stderr.trim().split("\n").length, 1)
    assert.match(result.stderr, /refused connection/i)
    assert.match(result.stderr, /connection refused/i)
    assert.ok(result.stderr.includes(`127.0.0.1:${echo.port}`))
    assert.deepEqual(proxy.targets[0], { host: "127.0.0.1", port: echo.port })
    assert.equal(result.stdout, "")
  } finally {
    await proxy.close()
    await echo.close()
  }
})

test("socks5 helper rejects missing and invalid arguments cleanly", { timeout: 10_000 }, async () => {
  const cases = [
    [],
    ["--proxy", "127.0.0.1:1080", "127.0.0.1"],
    ["127.0.0.1", "22"],
    ["--proxy", "127.0.0.1:not-a-port", "127.0.0.1", "22"],
    ["--proxy", "127.0.0.1:1080", "127.0.0.1", "70000"],
    ["--proxy", "::1:1080", "127.0.0.1", "22"],
  ]
  for (const args of cases) {
    const result = await runHelper(args)
    assert.notEqual(result.code, 0, `expected failure for ${JSON.stringify(args)}`)
    assert.equal(result.signal, null)
    assert.match(result.stderr, /^CTRL_PROXY_ERROR: /)
    assert.equal(result.stderr.trim().split("\n").length, 1)
    assert.equal(result.stdout, "")
  }
})
