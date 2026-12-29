import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createRoleService } from "../../src/focus/roles.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { MachineService } from "../../src/machines/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { parseTriggerPrecheck } from "../../src/triggers/model.ts"
import { executeTriggerPrecheck, parsePrecheckOutput, redactPrecheckText, summarizePrecheckText } from "../../src/triggers/precheck.ts"
import { createTriggerService } from "../../src/triggers/service.ts"
import type { TriggerPrecheck, TriggerTemplate } from "../../src/triggers/types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function template(overrides: Partial<TriggerTemplate> = {}): TriggerTemplate {
  return {
    title: "Daily check",
    goal: "Check and remind",
    stages: ["检查", "提醒"],
    checks: [],
    deployRequired: false,
    ...overrides,
  }
}

function precheck(overrides: Partial<TriggerPrecheck> = {}): TriggerPrecheck {
  return { command: "true", ...overrides }
}

test("parseTriggerPrecheck normalizes valid input and rejects invalid fields", () => {
  assert.equal(parseTriggerPrecheck(undefined), undefined)
  assert.equal(parseTriggerPrecheck(null), undefined)
  assert.equal(parseTriggerPrecheck(""), undefined)
  assert.equal(parseTriggerPrecheck({ command: "   " }), undefined)
  assert.deepEqual(parseTriggerPrecheck({ command: " test -f /tmp/done ", timeoutMs: 5000, onError: "fail" }), {
    command: "test -f /tmp/done",
    timeoutMs: 5000,
    onError: "fail",
  })
  assert.deepEqual(parseTriggerPrecheck({ command: "true", timeout_ms: 100, on_error: "run" }), {
    command: "true",
    timeoutMs: 100,
    onError: "run",
  })
  for (const bad of [
    "hello",
    42,
    [],
    { command: 5 },
    {},
    { command: "x".repeat(8001) },
    { command: "true", timeoutMs: 99 },
    { command: "true", timeoutMs: 120001 },
    { command: "true", timeoutMs: 1.5 },
    { command: "true", timeoutMs: "5" },
    { command: "true", onError: "skip" },
    { command: "true", unexpected: 1 },
  ]) {
    assert.throws(() => parseTriggerPrecheck(bad), /template\.precheck/u, JSON.stringify(bad))
  }
})

test("parsePrecheckOutput implements run, skip, error and JSON protocol rules", () => {
  const base = { exitCode: 0, stdout: "", stderr: "", timedOut: false }
  assert.deepEqual(parsePrecheckOutput(base), { decision: "run" })
  assert.deepEqual(parsePrecheckOutput({ ...base, stdout: '{"run":true}\n' }), { decision: "run" })
  assert.deepEqual(parsePrecheckOutput({ ...base, stdout: '{"skip":false}' }), { decision: "run" })
  assert.deepEqual(parsePrecheckOutput({ ...base, stdout: '{"run":false,"reason":"already taken"}' }), { decision: "skip", reason: "already taken" })
  assert.deepEqual(parsePrecheckOutput({ ...base, stdout: '{"skip":true}' }), { decision: "skip", reason: "precheck_skip" })
  assert.deepEqual(parsePrecheckOutput({ ...base, exitCode: 10, stdout: "already marked" }), { decision: "skip", reason: "already marked" })
  assert.deepEqual(parsePrecheckOutput({ ...base, exitCode: 10, stdout: "" }), { decision: "skip", reason: "precheck_skip" })
  assert.deepEqual(parsePrecheckOutput({ ...base, stdout: 'log line\n{"skip":true,"reason":"done"}\n' }), { decision: "skip", reason: "done" })
  assert.deepEqual(parsePrecheckOutput({ ...base, exitCode: 1, stderr: "boom" }), { decision: "error", message: "exit 1: boom" })
  assert.deepEqual(parsePrecheckOutput({ ...base, exitCode: 2, stdout: "out", stderr: "" }), { decision: "error", message: "exit 2: out" })
  assert.equal(parsePrecheckOutput({ ...base, timedOut: true }).decision, "error")
  for (const stdout of ["not json at all", '{"run":"yes"}', '{"run":true,"skip":true}', '{"reason":"x"}', '{"skip":true,"reason":5}', "[1,2]"]) {
    const parsed = parsePrecheckOutput({ ...base, stdout })
    assert.equal(parsed.decision, "error", stdout)
    assert.match(parsed.message ?? "", /invalid precheck output/u)
  }
})

test("precheck output redacts secrets and truncates long details", () => {
  const previous = process.env.CTRL_PRECHECK_TEST_TOKEN
  process.env.CTRL_PRECHECK_TEST_TOKEN = "super-secret-value-12345"
  try {
    const raw = `Authorization: Bearer abcdef1234567890 token=super-secret-value-12345 sk-abcdefghijkl https://user:dummysecret99@example.com ${"x".repeat(500)}`
    const summary = summarizePrecheckText(raw)
    assert.equal(summary.includes("super-secret-value-12345"), false)
    assert.equal(summary.includes("abcdef1234567890"), false)
    assert.equal(summary.includes("sk-abcdefghijkl"), false)
    assert.equal(summary.includes("user:dummysecret99"), false)
    assert.match(summary, /\[redacted\]/u)
    assert.ok(summary.length <= 240)
    assert.equal(redactPrecheckText("plain text").includes("[redacted]"), false)
  } finally {
    if (previous === undefined) delete process.env.CTRL_PRECHECK_TEST_TOKEN
    else process.env.CTRL_PRECHECK_TEST_TOKEN = previous
  }
})

test("executeTriggerPrecheck runs locally in the configured cwd and parses skip output", async () => {
  const db = openMemoryDb(":memory:")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-local-"))
  try {
    const skip = await executeTriggerPrecheck({
      db,
      ctrlRoot: root,
      workspace: root,
      template: template({ cwd: root }),
      precheck: precheck({ command: `test "$(pwd)" = ${root} && printf '{"run":false,"reason":"cwd-ok"}'` }),
    })
    assert.equal(skip.decision, "skip")
    assert.equal(skip.reason, "cwd-ok")
    assert.ok(skip.durationMs >= 0)
    const run = await executeTriggerPrecheck({
      db,
      ctrlRoot: root,
      workspace: root,
      template: template(),
      precheck: precheck({ command: "true" }),
    })
    assert.equal(run.decision, "run")
    const failed = await executeTriggerPrecheck({
      db,
      ctrlRoot: root,
      workspace: root,
      template: template(),
      precheck: precheck({ command: "echo bad >&2; exit 3" }),
    })
    assert.equal(failed.decision, "error")
    assert.match(failed.message ?? "", /exit 3: bad/u)
  } finally {
    db.close()
    rmTreeSync(root)
  }
})

test("executeTriggerPrecheck times out and kills child processes", async () => {
  const db = openMemoryDb(":memory:")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-timeout-"))
  const pidFile = path.join(root, "child.pid")
  try {
    const started = Date.now()
    const result = await executeTriggerPrecheck({
      db,
      ctrlRoot: root,
      workspace: root,
      template: template(),
      precheck: precheck({ command: `sleep 5 & echo $! > ${JSON.stringify(pidFile)}; wait`, timeoutMs: 200 }),
    })
    const elapsed = Date.now() - started
    assert.equal(result.decision, "error")
    assert.match(result.message ?? "", /timed out after 200ms/u)
    assert.ok(elapsed < 3000, `timeout returned in ${elapsed}ms`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(existsSync(pidFile), true)
    const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    assert.ok(Number.isFinite(pid) && pid > 0)
    let alive = true
    try {
      process.kill(pid, 0)
    } catch {
      alive = false
    }
    assert.equal(alive, false, "child process was killed with the process group")
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("executeTriggerPrecheck truncates and redacts skip output from long stdout", async () => {
  const db = openMemoryDb(":memory:")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-redact-"))
  try {
    const result = await executeTriggerPrecheck({
      db,
      ctrlRoot: root,
      workspace: root,
      template: template(),
      precheck: precheck({
        command: `printf 'Bearer abcdef1234567890 '; head -c 2000 /dev/zero | tr '\\0' x; exit 10`,
      }),
    })
    assert.equal(result.decision, "skip")
    assert.equal((result.reason ?? "").includes("abcdef1234567890"), false)
    assert.match(result.reason ?? "", /\[redacted\]/u)
    assert.ok((result.reason ?? "").length <= 240)
  } finally {
    db.close()
    rmTreeSync(root)
  }
})

test("remote trigger precheck runs over SSH and skip/run outcomes reach run history", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-precheck-remote-"))
  const db = openMemoryDb(":memory:")
  try {
    const machineService = new MachineService({ db, ctrlRoot: root })
    const roles = createRoleService({ db, config: resolveFocusPiConfig({ ctrlRoot: root, env: {} }) })
    const workDir = path.join(root, "remote-work")
    mkdirSync(workDir, { recursive: true })
    const machine = machineService.create({
      name: "precheck-remote",
      host: "127.0.0.1",
      port: sshd.port,
      username: "root",
      auth: { type: "key", privateKey: sshd.clientKey },
    })
    const machineId = String(machine.id)
    const tested = await machineService.test(machineId)
    await machineService.trust(machineId, { fingerprint: String(tested.fingerprint) })
    const role = await roles.createRole({ name: "precheck-role", workdir: workDir, machines: [machineId] })
    const opened: Array<Record<string, unknown>> = []
    let nowMs = Date.parse("2026-03-02T09:00:00.000Z")
    const service = createTriggerService({
      db,
      ctrlRoot: root,
      workspace: root,
      openFocus: async (input) => {
        opened.push(input as unknown as Record<string, unknown>)
        return createActorFocus(db, {
          id: `foc-precheck-${opened.length}`,
          title: input.title,
          goal: input.goal,
          stages: input.stages,
          checks: input.checks,
          deployRequired: input.deployRequired,
          cwd: input.cwd ?? root,
          sessionDir: path.join(root, `focus-${opened.length}`),
          ...(input.machine === undefined ? {} : { machineId: input.machine }),
          now: new Date(nowMs).toISOString(),
        })
      },
      notify: () => {},
      getGlobalTimeZone: () => "UTC",
      isPaused: () => false,
      onChange: () => {},
      now: () => new Date(nowMs),
      log: () => {},
    })
    const created = await service.createTrigger({
      name: "remote-precheck",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: template({
        role: role.id,
        machine: machineId,
        cwd: workDir,
        precheck: { command: `printf '{"run":false,"reason":"remote-done"}'`, timeoutMs: 5000 },
      }),
    }, "human")
    const skipped = await service.runNow(created.id)
    assert.equal(skipped.outcome, "skipped")
    assert.equal(skipped.run.status, "skipped")
    assert.equal(skipped.run.skipReason, "precheck: remote-done")
    assert.equal(skipped.run.focusId, null)
    assert.equal(opened.length, 0)
    nowMs += 60_000
    const updated = await service.updateTrigger(created.id, { template: { precheck: { command: "true", timeoutMs: 5000 } } })
    assert.equal(updated.template.precheck?.command, "true")
    const ran = await service.runNow(created.id)
    assert.equal(ran.outcome, "created")
    assert.equal(ran.run.status, "created")
    assert.equal(opened.length, 1)
    assert.equal(opened[0]?.machine, machineId)
  } finally {
    db.close()
    rmTreeSync(root)
  }
})
