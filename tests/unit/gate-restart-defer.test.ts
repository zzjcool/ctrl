import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { MAX_RESTART_DEFERRALS, RESTART_DELAY_MS, RESTART_RETRY_MS } from "../../src/selfedit/gate.ts"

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
