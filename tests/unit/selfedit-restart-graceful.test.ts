import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_RESTART_TIMEOUT_MS,
  createGracefulRestart,
  parseArgs,
  serveServerConfig,
} from "../../src/cli/index.ts"
import { DEFAULT_CLOSE_TIMEOUT_MS, shutdownTurnsWithin, startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { RESTART_DELAY_MS, SelfEditGate } from "../../src/selfedit/gate.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

async function waitFor(predicate: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not reached within ${ms}ms`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function harness(behavior: () => Promise<void>, timeoutMs: number) {
  const events: string[] = []
  const exits: number[] = []
  const lines: string[] = []
  const restart = createGracefulRestart(behavior, {
    exit: (code) => {
      events.push(`exit:${code}`)
      exits.push(code)
    },
    log: (line) => lines.push(line),
    timeoutMs,
  })
  return { restart, events, exits, lines }
}

test("a self-edit restart closes the server before it exits", async () => {
  const rig = harness(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    rig.events.push("close")
  }, 5_000)
  rig.restart()
  await waitFor(() => rig.exits.length > 0)
  assert.deepEqual(rig.events, ["close", "exit:0"], "close must finish before the process exits")
})

test("a restart still exits when closing the server fails", async () => {
  const rig = harness(async () => {
    rig.events.push("close")
    throw new Error("close exploded")
  }, 5_000)
  rig.restart()
  await waitFor(() => rig.exits.length > 0)
  assert.deepEqual(rig.events, ["close", "exit:0"], "a failing close must not strand the process")
  assert.ok(
    rig.lines.some((line) => line.includes("close exploded")),
    `the close failure must be reported, got ${JSON.stringify(rig.lines)}`,
  )
})

test("a restart exits once the close watchdog expires even if close never settles", async () => {
  const rig = harness(() => new Promise<void>(() => {}), 30)
  const started = Date.now()
  rig.restart()
  await waitFor(() => rig.exits.length > 0)
  assert.deepEqual(rig.exits, [0], "a hanging close must not keep the process alive")
  assert.ok(Date.now() - started >= 25, "the watchdog must actually wait for the timeout")
  assert.ok(
    rig.lines.some((line) => line.includes("30ms")),
    `the watchdog must say how long it waited, got ${JSON.stringify(rig.lines)}`,
  )
})

test("a restart is idempotent so a second schedule cannot double-exit", async () => {
  const rig = harness(async () => {}, 5_000)
  rig.restart()
  rig.restart()
  await waitFor(() => rig.exits.length > 0)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(rig.events, ["exit:0"], "one restart must only exit once")
})

test("the cli config hands the server a graceful restart instead of a bare exit", () => {
  const flags = parseArgs([])
  const restart = () => {}
  const config = serveServerConfig(flags, "/tmp/ctrl-root", "/tmp/ctrl-workspace", restart)
  assert.ok(config.selfEdit !== undefined, "serve must configure self-edit")
  assert.equal(typeof config.selfEdit.restart, "function", "selfEdit.restart must be a function")
  assert.equal(config.selfEdit.restart, restart, "the injected restart must be the graceful one")
  assert.equal(config.workspace, "/tmp/ctrl-workspace", "the extracted builder must keep the workspace")
  assert.equal(config.root, "/tmp/ctrl-root", "the extracted builder must keep the root")
})

test("the cli restart closes the running server it built", () => {
  const source = readFileSync(path.join(repoRoot, "src/cli/index.ts"), "utf8")
  assert.match(source, /restartClose\.close = \(\) => running\.close\(\)/, "the restart must close the running server")
  assert.match(source, /selfEdit: \{ restart \}/, "serve must pass selfEdit.restart to startServer")
})

test("the gate keeps a bare exit as its restart default", () => {
  const original = process.exit
  const codes: number[] = []
  process.exit = ((code?: number) => {
    codes.push(code ?? 0)
  }) as typeof process.exit
  try {
    const gate = new SelfEditGate({
      repoRoot: "/tmp/ctrl-gate-default",
      runner: { delegate: () => ({ ok: false, output: "no workers here" }) },
      warn: () => {},
    })
    assert.equal(typeof gate.restart, "function", "the gate always exposes a restart")
    gate.restart()
    assert.deepEqual(codes, [0], "without an injected restart the gate still exits on the spot")
  } finally {
    process.exit = original
  }
})

test("the server bounds the turn shutdown with a watchdog", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(source, /await shutdownTurnsWithin\(ctx\.turns, /, "close must route the turn shutdown through the watchdog")
  assert.match(source, /DEFAULT_CLOSE_TIMEOUT_MS/, "close must use the shared default timeout")
})

test("a graceful turn shutdown resolves quietly within the watchdog", async () => {
  const warnings: string[] = []
  let stopped = 0
  await shutdownTurnsWithin(
    {
      shutdown: async () => {
        stopped += 1
      },
    },
    DEFAULT_CLOSE_TIMEOUT_MS,
    (message) => warnings.push(message),
  )
  assert.equal(stopped, 1, "shutdown must be called once")
  assert.deepEqual(warnings, [], "a graceful shutdown must not warn")
})

test("a hanging turn shutdown is abandoned once the watchdog expires", async () => {
  const warnings: string[] = []
  const started = Date.now()
  await shutdownTurnsWithin({ shutdown: () => new Promise<void>(() => {}) }, 30, (message) => warnings.push(message))
  assert.ok(Date.now() - started >= 25, "the watchdog must actually wait for the timeout")
  assert.equal(warnings.length, 1, `the timeout must be reported once, got ${JSON.stringify(warnings)}`)
  assert.match(warnings[0] ?? "", /did not finish within 30ms/)
})

test("a failing turn shutdown still propagates so the caller can log it", async () => {
  await assert.rejects(
    shutdownTurnsWithin(
      {
        shutdown: async () => {
          throw new Error("turns exploded")
        },
      },
      5_000,
      () => {},
    ),
    /turns exploded/,
  )
})

test("the watchdog defaults leave room for a turn to finish but not forever", () => {
  assert.ok(DEFAULT_CLOSE_TIMEOUT_MS >= 5_000, "a turn needs a few seconds to stop")
  assert.ok(DEFAULT_CLOSE_TIMEOUT_MS <= 30_000, "a restart must not wait forever")
  assert.ok(DEFAULT_RESTART_TIMEOUT_MS >= 5_000, "closing needs a few seconds")
  assert.ok(DEFAULT_RESTART_TIMEOUT_MS <= 30_000, "a restart must not wait forever")
  assert.ok(RESTART_DELAY_MS < DEFAULT_RESTART_TIMEOUT_MS, "the restart delay must be shorter than the close budget")
})

test("a booted server restarts through its own close instead of a bare exit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ctrl-restart-root-"))
  const workspace = await mkdtemp(path.join(os.tmpdir(), "ctrl-restart-work-"))
  let running: RunningServer | undefined
  const exits: Array<{ code: number; listening: boolean }> = []
  const restartClose: { close?: () => Promise<void> } = {}
  const restart = createGracefulRestart(() => restartClose.close?.() ?? Promise.resolve(), {
    exit: (code) => exits.push({ code, listening: running?.server.listening === true }),
    log: () => {},
    timeoutMs: 5_000,
  })
  try {
    const started = await startServer({
      ...serveServerConfig(parseArgs([]), root, workspace, restart),
      port: 0,
      model: "test-model",
      dream: false,
      env: { ...process.env },
    })
    running = started
    restartClose.close = () => started.close()
    assert.equal(running.ctx.selfEdit.restart, restart, "the server must hand the gate the injected restart")
    assert.equal(running.server.listening, true, "the server must be listening before the restart")
    running.ctx.selfEdit.restart()
    await waitFor(() => exits.length > 0)
    assert.deepEqual(exits, [{ code: 0, listening: false }], "exit must happen after the socket is closed")
  } finally {
    await running?.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  }
})
