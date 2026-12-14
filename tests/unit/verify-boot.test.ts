import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const verifyScript = path.join(repoRoot, "scripts", "verify-boot.mjs")
const commandTimeoutMs = 1_000
const blackholeDelayMs = 30_000
const warmupRequests = 1

type Handler = (request: IncomingMessage, response: ServerResponse) => void

interface Probe {
  base: string
  stop: () => Promise<void>
}

interface RunResult {
  code: number | null
  stdout: string
  elapsedMs: number
}

async function probe(handler: Handler): Promise<Probe> {
  const server = createServer(handler)
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

function runVerify(base: string): Promise<RunResult> {
  const startedAt = Date.now()
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [verifyScript, "--base", base, "--skip-experience", "--timeout", String(commandTimeoutMs)],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let stdout = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.resume()
    child.on("close", (code) => {
      resolve({ code, stdout, elapsedMs: Date.now() - startedAt })
    })
  })
}

function healthyBody(pathname: string): string {
  if (pathname === "/api/health") return JSON.stringify({ status: "ok" })
  if (pathname === "/api/agent") return JSON.stringify({ turn: { running: false } })
  if (pathname === "/api/memories") return JSON.stringify({ memories: [{ id: "m1", text: "记一条" }] })
  if (pathname === "/api/proposals") return JSON.stringify({ proposals: [] })
  if (pathname === "/api/focus") return JSON.stringify({ items: [] })
  return '<!doctype html><html><body><div id="timeline"></div></body></html>'
}

function contentTypeFor(pathname: string): string {
  return pathname.startsWith("/api/") ? "application/json" : "text/html"
}

test("verify-boot gives up on a black hole instead of waiting it out", async () => {
  const timers = new Set<NodeJS.Timeout>()
  const server = await probe((request, response) => {
    const timer = setTimeout(() => {
      if (response.destroyed || response.writableEnded) return
      response.writeHead(200, { "content-type": "application/json" })
      response.end(healthyBody(request.url ?? "/"), "utf8")
    }, blackholeDelayMs)
    timers.add(timer)
    response.on("close", () => {
      clearTimeout(timer)
      timers.delete(timer)
    })
  })
  try {
    const run = await runVerify(server.base)
    assert.notEqual(run.code, 0, `a black hole must not pass verification: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: FAIL at step 1 \(health\)$/m)
    assert.ok(
      run.elapsedMs < 20_000,
      `verify-boot waited ${run.elapsedMs}ms on a ${blackholeDelayMs}ms black hole; the timeout never fired`,
    )
  } finally {
    for (const timer of timers) clearTimeout(timer)
    await server.stop()
  }
})

test("a step that always answers 500 still fails after its retry", async () => {
  const server = await probe((_request, response) => {
    response.writeHead(500, { "content-type": "text/plain" })
    response.end("boom", "utf8")
  })
  try {
    const run = await runVerify(server.base)
    assert.notEqual(run.code, 0, `a 500 endpoint must not pass verification: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: FAIL at step 1 \(health\)$/m)
    assert.match(run.stdout, /HTTP 500/)
    assert.match(run.stdout, /^verify-boot: 1\/6 health\s+retry 1\/2/m)
    assert.ok(run.elapsedMs < 20_000, `retrying a 500 endpoint took ${run.elapsedMs}ms`)
  } finally {
    await server.stop()
  }
})

test("a step that fails once is retried and then passes", async () => {
  let seen = 0
  const server = await probe((request, response) => {
    seen += 1
    if (seen <= warmupRequests + 1) {
      response.writeHead(500, { "content-type": "text/plain" })
      response.end("boom", "utf8")
      return
    }
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    response.writeHead(200, { "content-type": pathname.startsWith("/api/") ? "application/json" : "text/html" })
    response.end(healthyBody(pathname), "utf8")
  })
  try {
    const run = await runVerify(server.base)
    assert.equal(run.code, 0, `one transient 500 must not fail the run: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: 1\/6 health\s+retry 1\/2/m, "the retry left no trace in the log")
    assert.match(run.stdout, /^verify-boot: 1\/6 health\s+ok/m)
    assert.match(run.stdout, /^verify-boot: PASS$/m)
  } finally {
    await server.stop()
  }
})

test("the step counter uses the number of steps it actually runs", async () => {
  const source = readFileSync(verifyScript, "utf8")
  assert.ok(!/const TOTAL_STEPS/.test(source), "a hardcoded total drifts away from buildSteps")
  assert.match(source, /const total = steps\.length/, "the denominator must come from the step list")
  const server = await probe((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    response.writeHead(200, { "content-type": contentTypeFor(pathname) })
    response.end(healthyBody(pathname), "utf8")
  })
  try {
    const run = await runVerify(server.base)
    assert.equal(run.code, 0, `a healthy server must pass: ${run.stdout}`)
    const denominators = new Set([...run.stdout.matchAll(/^verify-boot: \d+\/(\d+) /gm)].map((match) => match[1]))
    assert.deepEqual([...denominators], ["6"], `every step must share one denominator: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: 6\/6 page\s+ok/m, "the last step of six must print 6/6")
  } finally {
    await server.stop()
  }
})

test("an empty lesson library is a legal memories answer", async () => {
  const server = await probe((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    if (pathname === "/api/memories") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end("[]", "utf8")
      return
    }
    response.writeHead(200, { "content-type": contentTypeFor(pathname) })
    response.end(healthyBody(pathname), "utf8")
  })
  try {
    const run = await runVerify(server.base)
    assert.equal(run.code, 0, `a fresh agent with no lessons must still boot: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: 3\/6 memories\.lesson\s+ok/m)
    assert.match(run.stdout, /count=0 \(empty is legal\)/)
  } finally {
    await server.stop()
  }
})

test("a proposals endpoint that is not an array fails the boot check", async () => {
  const server = await probe((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    if (pathname === "/api/proposals") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ proposals: "not-an-array" }), "utf8")
      return
    }
    response.writeHead(200, { "content-type": contentTypeFor(pathname) })
    response.end(healthyBody(pathname), "utf8")
  })
  try {
    const run = await runVerify(server.base)
    assert.notEqual(run.code, 0, `a broken proposals endpoint must not pass: ${run.stdout}`)
    assert.match(run.stdout, /^verify-boot: FAIL at step 4 \(proposals\)$/m)
    assert.match(run.stdout, /proposals is not an array/)
  } finally {
    await server.stop()
  }
})

test("focus checks runtime health and rejects a stale focus daemon pid", async () => {
  let observe = JSON.stringify({
    focusRuntime: {
      active: 1,
      waitingHuman: 0,
      done: 0,
      dropped: 0,
      daemon: { alive: true, pid: process.pid, socketPresent: true, pidFilePresent: true },
    },
  })
  const server = await probe((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    response.writeHead(200, { "content-type": contentTypeFor(pathname) })
    response.end(pathname === "/api/observe" ? observe : healthyBody(pathname), "utf8")
  })
  try {
    const healthy = await runVerify(server.base)
    assert.equal(healthy.code, 0, healthy.stdout)
    assert.match(healthy.stdout, /^verify-boot: 5\/6 focus\s+ok.*runtime 1\/0\/0\/0 daemon=alive/m)
    observe = JSON.stringify({
      focusRuntime: {
        active: 1,
        waitingHuman: 0,
        done: 0,
        dropped: 0,
        daemon: { alive: false, pid: 999999, socketPresent: true, pidFilePresent: true },
      },
    })
    const stale = await runVerify(server.base)
    assert.notEqual(stale.code, 0, stale.stdout)
    assert.match(stale.stdout, /^verify-boot: FAIL at step 5 \(focus\)$/m)
    assert.match(stale.stdout, /focus runtime daemon pid 999999 is not alive/)
  } finally {
    await server.stop()
  }
})

test("the script keeps the eight second default and never retries experience", () => {
  const source = readFileSync(verifyScript, "utf8")
  assert.match(source, /^const DEFAULT_TIMEOUT_MS = 8_000$/m, "the supervisor never passes --timeout, so the default is the real budget")
  assert.match(source, /^const WARMUP_TIMEOUT_MS = 3_000$/m, "the warmup must be shorter than the main timeout")
  assert.match(source, /^const NO_RETRY_STEPS = new Set\(\["experience"\]\)$/m, "experience must not be retried or it masks its own failure")
})
