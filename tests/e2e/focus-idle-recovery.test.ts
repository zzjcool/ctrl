import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FOCUS_RESUME_PROMPT } from "../../src/focus/service-helpers.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import { apiRequest } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("idle and hibernated active focuses show waiting and recovery resumes them without interrupting running work", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-idle-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-idle-e2e-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: "focus-idle-recovery",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    sweepIntervalMs: 120_000,
    focusRuntime: runtime,
  })
  let releaseRunning = (): void => undefined
  let releaseResume = (): void => undefined
  try {
    const service = running.ctx.focusActors
    assert.ok(service, "focus actors are wired")
    const db = running.ctx.memory.handle()
    assert.ok(db, "memory database is open")
    await sleep(100)
    const runningFocus = await service.openFocus({ title: "running focus", goal: "stay busy", stages: ["计划", "收尾"], cwd: workspace })
    const idleFocus = await service.openFocus({ title: "idle focus", goal: "wake me", stages: ["计划", "收尾"], cwd: workspace })
    const runningGate = new Promise<void>((resolve) => {
      releaseRunning = resolve
    })
    runtime.setScript(runningFocus.id, async () => {
      await runningGate
    })
    const sent = await service.sendMessage({ focusId: runningFocus.id, sender: "main", text: "work", mode: "normal" })
    assert.equal(sent.ok, true)
    assert.equal(getActorFocus(db, runningFocus.id)?.actorStatus, "running")
    const idleHandle = await runtime.attach(idleFocus.id)
    assert.ok(idleHandle !== undefined)
    await idleHandle?.hibernate()
    assert.equal(getActorFocus(db, idleFocus.id)?.actorStatus, "hibernated")
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve
    })
    let resumed = false
    runtime.setScript(idleFocus.id, async (_focusId, message) => {
      if (message.text === FOCUS_RESUME_PROMPT) {
        resumed = true
        await resumeGate
      }
    })
    const before = await apiRequest(running.port, "GET", "/api/v1/focus?view=panel&finished=0")
    assert.equal(before.status, 200, before.text)
    const beforeRows = before.json.items as Array<Record<string, unknown>>
    assert.equal(beforeRows.find((row) => row.id === idleFocus.id)?.state, "waiting")
    assert.equal(beforeRows.find((row) => row.id === runningFocus.id)?.state, "doing")
    const woken = await service.recoverIdleActive()
    assert.deepEqual(woken, [idleFocus.id])
    assert.equal(resumed, true)
    assert.equal((await runtime.attach(idleFocus.id))?.status(), "running")
    assert.equal((await runtime.attach(runningFocus.id))?.status(), "running")
    const stored = listFocusMessages(db, idleFocus.id, 20)
    assert.equal(stored.at(-1)?.text, FOCUS_RESUME_PROMPT)
    assert.equal(stored.at(-1)?.sender, "system")
    assert.ok(runtime.messagesOf(idleFocus.id).some((message) => message.text === FOCUS_RESUME_PROMPT))
    assert.equal(runtime.messagesOf(runningFocus.id).some((message) => message.text === FOCUS_RESUME_PROMPT), false)
    assert.equal(listFocusMessages(db, runningFocus.id, 20).some((message) => message.text === FOCUS_RESUME_PROMPT), false)
    assert.equal(getActorFocus(db, runningFocus.id)?.actorStatus, "running")
    const after = await apiRequest(running.port, "GET", "/api/v1/focus?view=panel&finished=0")
    assert.equal(after.status, 200, after.text)
    const afterRows = after.json.items as Array<Record<string, unknown>>
    assert.equal(afterRows.find((row) => row.id === idleFocus.id)?.state, "doing")
    assert.equal(afterRows.find((row) => row.id === runningFocus.id)?.state, "doing")
  } finally {
    releaseRunning()
    releaseResume()
    await sleep(20)
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
  }
})
