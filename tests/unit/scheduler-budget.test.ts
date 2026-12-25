import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("the server no longer constructs or wires the observer scheduler", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.doesNotMatch(server, /createScheduler/)
  assert.doesNotMatch(server, /ctx\.scheduler/)
  assert.doesNotMatch(server, /schedulerTokenBudget|schedulerTickMs|schedulerDebounceMs/)
  assert.doesNotMatch(server, /DEFAULT_SCHEDULER_/)
  assert.match(server, /installTriggerRuntime\(ctx, config\.triggers\?\.enabled !== false\)/)
  assert.match(server, /startTriggerLoop\(ctx\)/)
})

test("the observer scheduler runtime and its settings keys are gone", () => {
  assert.equal(existsSync(path.join(repoRoot, "src/server/scheduler-timers.ts")), false)
  assert.equal(existsSync(path.join(repoRoot, "src/kernel/schedule/budget.ts")), false)
  assert.equal(existsSync(path.join(repoRoot, "src/kernel/schedule/debounce.ts")), false)
  assert.equal(existsSync(path.join(repoRoot, "src/kernel/schedule/keys.ts")), false)
  assert.equal(existsSync(path.join(repoRoot, "src/server/scheduler.ts")), false)
})

test("the heartbeat safety window reads the trigger scheduler dispatch stamp", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(server, /schedulerLastDispatchAt: \(\) => ctx\.triggerScheduler\?\.lastDispatchAt\(\) \?\? null/)
})
