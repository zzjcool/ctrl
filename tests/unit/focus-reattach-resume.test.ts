import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { FOCUS_RESUME_PROMPT } from "../../src/focus/service-helpers.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { createRemoteToolHub } from "../../src/runtime/focus-tool-bridge.ts"
import type { RemoteToolCallRequest } from "../../src/runtime/focus-tool-bridge.ts"
import { rmTreeSync } from "../support/scratch.ts"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function harness() {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-reattach-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  return {
    home,
    db,
    runtime,
    service,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("RemoteToolHub queues a tool call until a reconnecting client flushes it", async () => {
  const hub = createRemoteToolHub({ reconnectWaitMs: 2_000 })
  const sent: RemoteToolCallRequest[] = []
  let settled = false
  const pending = hub
    .invoke("foc-1", "focus_report_progress", { summary: "queued" }, (frame) => {
      sent.push(frame)
      return false
    })
    .then((result) => {
      settled = true
      return result
    })
  await sleep(30)
  assert.equal(settled, false)
  assert.equal(sent.length, 1)
  hub.flushPending((frame) => {
    sent.push(frame)
    return true
  })
  await sleep(10)
  assert.equal(settled, false)
  const delivered = sent[1]
  assert.ok(delivered)
  assert.equal(delivered.name, "focus_report_progress")
  hub.resolve({ callId: delivered.callId, ok: true, output: "delivered after reconnect" })
  const result = await pending
  assert.deepEqual(result, { ok: true, output: "delivered after reconnect" })
})

test("RemoteToolHub fails a queued call when no client reconnects before reconnectWaitMs", async () => {
  const hub = createRemoteToolHub({ reconnectWaitMs: 30 })
  const result = await hub.invoke("foc-1", "focus_submit_completion", { summary: "done" }, () => false)
  assert.equal(result.ok, false)
  assert.match(result.output, /ctrl server client did not reconnect for tool focus_submit_completion/u)
})

test("reattachActive binds a live handle without sending an extra resume message", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "alive", goal: "keep working", stages: ["计划", "实现", "验收"] })
    const before = h.runtime.messagesOf(focus.id).length
    const reattached = await h.service.reattachActive()
    assert.deepEqual(reattached, [focus.id])
    assert.equal(h.runtime.messagesOf(focus.id).length, before)
    assert.deepEqual(
      listFocusMessages(h.db, focus.id, 20).map((message) => message.text),
      ["keep working"],
    )
  } finally {
    h.close()
  }
})

test("reattachActive cold reopens an active focus after daemon restart and resumes it", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "restarted", goal: "finish the task", stages: ["计划", "实现", "验收"] })
    h.runtime.simulateRestart()
    const reattached = await h.service.reattachActive()
    assert.deepEqual(reattached, [focus.id])
    const messages = h.runtime.messagesOf(focus.id)
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.sender, "system")
    assert.equal(messages[0]?.mode, "normal")
    assert.equal(messages[0]?.text, FOCUS_RESUME_PROMPT)
    const stored = listFocusMessages(h.db, focus.id, 20)
    assert.equal(stored.at(-1)?.text, FOCUS_RESUME_PROMPT)
    assert.equal(stored.at(-1)?.sender, "system")
    assert.ok(h.runtime.eventsOf(focus.id).some((event) => event.kind === "turn_start"))
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
  } finally {
    h.close()
  }
})

test("reattachActive requests the current build before reattaching and resumes once without duplicates", async () => {
  const h = harness()
  let release = (): void => undefined
  try {
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const focus = await h.service.openFocus({ title: "forced", goal: "finish", stages: ["计划", "实现", "验收"] })
    h.runtime.setScript(focus.id, async () => {
      await gate
    })
    const reasons: string[] = []
    Object.assign(h.runtime, {
      ensureCurrentBuild: async (options?: { reason?: string }) => {
        reasons.push(options?.reason ?? "")
        h.runtime.simulateRestart()
      },
    })
    const reattached = await h.service.reattachActive()
    assert.deepEqual(reasons, ["server-startup"])
    assert.deepEqual(reattached, [focus.id])
    await h.service.recoverIdleActive({ immediate: true })
    const resumes = h.runtime.messagesOf(focus.id).filter((message) => message.text === FOCUS_RESUME_PROMPT)
    assert.equal(resumes.length, 1)
    const storedResumes = listFocusMessages(h.db, focus.id, 20).filter((message) => message.text === FOCUS_RESUME_PROMPT)
    assert.equal(storedResumes.length, 1)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
  } finally {
    release()
    await sleep(20)
    h.close()
  }
})

test("abortFocus stops a running focus and syncs its status", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({ title: "abort", goal: "long running", stages: ["计划", "实现", "验收"] })
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.runtime.setScript(focus.id, async () => {
      await gate
    })
    const started = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "work", mode: "normal" })
    assert.equal(started.ok, true)
    assert.equal(getActorFocus(h.db, focus.id)?.actorStatus, "running")
    const aborted = await h.service.abortFocus(focus.id, "user pressed stop")
    assert.equal(aborted.ok, true)
    if (aborted.ok) assert.equal(aborted.focus.actorStatus, "idle")
    assert.equal(getActorFocus(h.db, focus.id)?.actorStatus, "idle")
    const events = h.runtime.eventsOf(focus.id)
    assert.ok(
      events.some(
        (event) =>
          event.kind === "turn_end" &&
          event.data.aborted === true &&
          event.data.reason === "user pressed stop",
      ),
    )
    release()
  } finally {
    h.close()
  }
})
