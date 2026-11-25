import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createGracefulRestart, createSignalShutdown, parseArgs, serveServerConfig } from "../../src/cli/index.ts"
import { closeStepWithin, startServer } from "../../src/server/server.ts"
import type { DreamController } from "../../src/memory/dream.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

async function captureStderr<T>(body: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const original = process.stderr.write.bind(process.stderr) as typeof process.stderr.write
  const lines: string[] = []
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    return { result: await body(), lines }
  } finally {
    process.stderr.write = original
  }
}

async function bootServer(closeTimeoutMs: number) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ctrl-close-root-"))
  const workspace = await mkdtemp(path.join(os.tmpdir(), "ctrl-close-work-"))
  const running = await startServer({
    ...serveServerConfig(parseArgs([]), root, workspace, () => {}),
    port: 0,
    model: "test-model",
    dream: false,
    closeTimeoutMs,
    env: { ...process.env },
  })
  return {
    running,
    cleanup: async () => {
      await running.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

function stubDreams(settle: () => Promise<void>): DreamController {
  return {
    startTimer: () => {},
    stopTimer: () => {},
    tick: () => false,
    settle,
  } as unknown as DreamController
}

test("a close step that never settles is abandoned once its budget expires", async () => {
  const warnings: string[] = []
  const started = Date.now()
  await closeStepWithin({ label: "dream settle", run: () => new Promise<void>(() => {}) }, 30, (message) =>
    warnings.push(message),
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 25, `the watchdog must actually wait for the timeout, waited ${elapsed}ms`)
  assert.ok(elapsed < 2_000, `the watchdog must not wait for the step itself, waited ${elapsed}ms`)
  assert.deepEqual(warnings, ["dream settle did not finish within 30ms — closing anyway"])
})

test("a close step that fails is reported and does not stop the shutdown", async () => {
  const warnings: string[] = []
  const started = Date.now()
  await closeStepWithin(
    { label: "dream settle", run: () => Promise.reject(new Error("settle exploded")) },
    5_000,
    (message) => warnings.push(message),
  )
  assert.ok(Date.now() - started < 1_000, "a failing step must not burn the whole budget")
  assert.deepEqual(warnings, ["dream settle failed: settle exploded — closing anyway"])
})

test("a close step that throws synchronously is reported like any other failure", async () => {
  const warnings: string[] = []
  await closeStepWithin(
    {
      label: "dream settle",
      run: () => {
        throw new Error("sync boom")
      },
    },
    5_000,
    (message) => warnings.push(message),
  )
  assert.deepEqual(warnings, ["dream settle failed: sync boom — closing anyway"])
})

test("a close step that finishes in time says nothing and is awaited", async () => {
  const warnings: string[] = []
  const events: string[] = []
  await closeStepWithin(
    {
      label: "dream settle",
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        events.push("settled")
      },
    },
    5_000,
    (message) => warnings.push(message),
  )
  assert.deepEqual(events, ["settled"], "the step must be awaited before the watchdog returns")
  assert.deepEqual(warnings, [])
})

test("close returns when dreams.settle never settles", async () => {
  const rig = await bootServer(25)
  rig.running.ctx.dreams = stubDreams(() => new Promise<void>(() => {}))
  try {
    const began = Date.now()
    const { lines } = await captureStderr(() => rig.running.close())
    const elapsed = Date.now() - began
    assert.ok(elapsed >= 20, `close must wait out the short budget, waited ${elapsed}ms`)
    assert.ok(elapsed < 3_000, `close must abandon a stuck dream settle, waited ${elapsed}ms`)
    assert.ok(
      lines.some((line) => line.includes("dream settle did not finish within 25ms — closing anyway")),
      `the abandoned step must be reported, got ${JSON.stringify(lines)}`,
    )
    assert.equal(rig.running.server.listening, false, "close must still shut the socket down")
  } finally {
    await rig.cleanup()
  }
})

test("close returns when dreams.settle rejects", async () => {
  const rig = await bootServer(25)
  rig.running.ctx.dreams = stubDreams(() => Promise.reject(new Error("settle exploded")))
  try {
    const { lines } = await captureStderr(() => rig.running.close())
    assert.ok(
      lines.some((line) => line.includes("dream settle failed: settle exploded — closing anyway")),
      `the failing step must be reported, got ${JSON.stringify(lines)}`,
    )
    assert.equal(rig.running.server.listening, false, "a failing dream settle must not keep the socket open")
  } finally {
    await rig.cleanup()
  }
})

function signalRig(behavior: () => Promise<void>) {
  const events: string[] = []
  const exits: number[] = []
  const out: string[] = []
  const err: string[] = []
  const shutdown = createSignalShutdown(behavior, {
    exit: (code) => {
      events.push(`exit:${code}`)
      exits.push(code)
    },
    log: (line) => out.push(line),
    fail: (line) => err.push(line),
  })
  return { shutdown, events, exits, out, err }
}

test("a signal shutdown still exits when closing the server rejects", async () => {
  const rig = signalRig(async () => {
    rig.events.push("close")
    throw new Error("close exploded")
  })
  rig.shutdown("SIGTERM")
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(rig.events, ["close", "exit:0"], "a failing close must not strand the process")
  assert.deepEqual(rig.exits, [0], "the process must still exit cleanly")
  assert.equal(rig.err.length, 1, `the failure must be reported once, got ${JSON.stringify(rig.err)}`)
  assert.match(rig.err[0] ?? "", /close failed during SIGTERM: close exploded — exiting anyway/)
  assert.deepEqual(rig.out, ["\nctrl: SIGTERM — closing\n"], "the normal banner must not change")
})

test("a signal shutdown keeps the graceful order and wording", async () => {
  const rig = signalRig(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    rig.events.push("close")
  })
  rig.shutdown("SIGINT")
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(rig.events, ["close", "exit:0"], "close must finish before the process exits")
  assert.deepEqual(rig.out, ["\nctrl: SIGINT — closing\n"])
  assert.deepEqual(rig.err, [], "a graceful shutdown must not complain")
})

test("the cli signal path cannot strand the process on a rejected close", () => {
  const source = readFileSync(path.join(repoRoot, "src/cli/index.ts"), "utf8")
  assert.doesNotMatch(
    source,
    /void running\.close\(\)\.then\(\(\) => process\.exit\(0\)\)/,
    "the SIGTERM path must not exit only when close resolves",
  )
  assert.match(
    source,
    /const shutdown = createSignalShutdown\(\(\) => running\.close\(\)\)/,
    "serve must route both signals through the bounded shutdown helper",
  )
})

test("the server bounds the dream settle and the socket close as well as the turns", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(
    source,
    /await closeStepWithin\(\{ label: "dream settle", run: \(\) => ctx\.dreams\.settle\(\) \}, closeTimeoutMs, warn\)/,
    "close must route the dream settle through the watchdog",
  )
  assert.match(source, /label: "http server close"/, "close must bound the socket close as well")
  assert.match(
    source,
    /config\.closeTimeoutMs \?\? 0\) > 0\s*\?\s*Math\.floor\(config\.closeTimeoutMs as number\)\s*:\s*DEFAULT_CLOSE_TIMEOUT_MS/,
    "the close budget must default to the shared timeout",
  )
})

test("a booted server closes without waiting out its whole budget", async () => {
  const rig = await bootServer(40)
  try {
    const began = Date.now()
    await rig.running.close()
    assert.ok(Date.now() - began < 3_000, "a healthy close must not wait out the whole budget")
    assert.equal(rig.running.server.listening, false)
  } finally {
    await rig.cleanup()
  }
})

test("a booted server still restarts through its close before exiting", async () => {
  const rig = await bootServer(5_000)
  const events: string[] = []
  try {
    const restart = createGracefulRestart(() => rig.running.close(), {
      exit: (code) => events.push(`exit:${code}`),
      log: (line) => events.push(line.trim()),
      timeoutMs: 5_000,
    })
    restart()
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(events[0], "ctrl: self-edit restart — closing")
    assert.deepEqual(events.slice(1), ["exit:0"], "the restart must exit only after close")
    assert.equal(rig.running.server.listening, false, "the restart must close the socket before exiting")
  } finally {
    await rig.cleanup()
  }
})
