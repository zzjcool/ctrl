import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { MAX_RESTART_DEFERRALS, RESTART_DELAY_MS, RESTART_RETRY_MS, SelfEditGate } from "../../src/selfedit/gate.ts"

test("a restart backs off while a worker is still running", () => {
  assert.ok(RESTART_RETRY_MS > RESTART_DELAY_MS, "the deferral delay must be longer than the initial delay")
  assert.ok(MAX_RESTART_DEFERRALS > 1, "a single deferral is not enough to cover a worker run")
  assert.ok(
    MAX_RESTART_DEFERRALS * RESTART_RETRY_MS >= 5 * 60_000,
    "the deferral window must cover at least five minutes of worker time",
  )
})

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("scheduleRestart re-arms itself while a worker is busy instead of restarting", () => {
  const source = readFileSync(path.join(repoRoot, "src/selfedit/gate.ts"), "utf8")
  const body = source.slice(source.indexOf("scheduleRestart(attempt = 0)"), source.indexOf("private async settle"))
  assert.match(body, /this\.restartBusy\?\.\(\) === true/, "the guard must consult restartBusy")
  assert.match(body, /this\.scheduleRestart\(attempt \+ 1\)/, "a busy restart must re-arm instead of firing")
  assert.match(body, /restart deferred/, "the deferral must be logged")
})

test("the server wires restartBusy to the running worker count", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(source, /restartBusy: \(\) => \{/, "server.ts must pass restartBusy")
  assert.match(source, /return countRunning\(ensured\.home\) > 0/, "restartBusy must look at running workers")
})

function closingGate(options: { busy: () => boolean }): {
  gate: SelfEditGate
  warnings: string[]
  restarts: () => number
} {
  const warnings: string[] = []
  let restarts = 0
  const gate = new SelfEditGate({
    repoRoot: path.join(repoRoot, "scratch-gate-restart"),
    runner: { delegate: () => ({ ok: false, output: "" }) },
    verifyCommands: ["true"],
    restart: () => {
      restarts += 1
    },
    restartBusy: options.busy,
    warn: (message) => warnings.push(message),
  })
  return { gate, warnings, restarts: () => restarts }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("a deferred restart reports how many times it has waited instead of only writing to stderr", async () => {
  let busy = true
  const { gate, warnings, restarts } = closingGate({ busy: () => busy })
  assert.deepEqual(gate.restartState(), { pending: false }, "an idle gate has no restart to report")

  gate.scheduleRestart()
  assert.deepEqual(gate.restartState(), { pending: true }, "a queued restart is readable before the first deferral")

  await sleep(RESTART_DELAY_MS + 250)
  assert.equal(restarts(), 0, "a busy worker must hold the restart back")
  assert.deepEqual(gate.restartState(), {
    pending: true,
    deferred: { count: 1, max: MAX_RESTART_DEFERRALS },
  })
  assert.match(warnings.join("\n"), new RegExp(`restart deferred \\(1/${MAX_RESTART_DEFERRALS}\\)`))

  busy = false
  await sleep(50)
  assert.deepEqual(gate.restartState(), {
    pending: true,
    deferred: { count: 1, max: MAX_RESTART_DEFERRALS },
  })
  gate.scheduleRestart()
  await sleep(RESTART_DELAY_MS + 250)
  assert.equal(restarts(), 1, "an idle agent restarts instead of waiting again")
  assert.deepEqual(gate.restartState(), { pending: false }, "a fired restart is no longer pending")
})
