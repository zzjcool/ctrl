import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { FOCUS_RESUME_PROMPT } from "../../src/focus/service-helpers.ts"
import type { SubagentStatusView } from "../../src/focus/tools.ts"
import { actorFocusViewState } from "../../src/kernel/focus/actor-state.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, getActorFocus, listFocusMessages, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

interface HarnessOptions {
  autoSettleOnIdle?: boolean
  readSubagents?: () => SubagentStatusView[]
  verifyChecks?: () => Promise<{ passed: boolean; outcomes: []; evidence: string[] }>
}

function harness(options: HarnessOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-idle-recovery-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  let nowMs = Date.parse("2026-06-01T00:00:00.000Z")
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: options.verifyChecks ?? (async () => ({ passed: true, outcomes: [], evidence: [] })),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: options.readSubagents ?? (() => []),
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    now: () => new Date(nowMs),
    ...(options.autoSettleOnIdle === undefined ? {} : { autoSettleOnIdle: options.autoSettleOnIdle }),
  })
  return {
    home,
    db,
    runtime,
    guardrails,
    service,
    advance(ms: number) {
      nowMs += ms
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function openInput(title: string, extra: Record<string, unknown> = {}) {
  return { title, goal: `${title} goal`, stages: ["计划", "收尾"], ...extra }
}

test("actorFocusViewState maps all actor states and statuses", () => {
  assert.equal(actorFocusViewState("active", "running"), "doing")
  assert.equal(actorFocusViewState("active", "idle"), "waiting")
  assert.equal(actorFocusViewState("active", "hibernated"), "waiting")
  assert.equal(actorFocusViewState("active", "dead"), "waiting")
  assert.equal(actorFocusViewState("waiting_human", "idle"), "blocked")
  assert.equal(actorFocusViewState("queued", "idle"), "queued")
  assert.equal(actorFocusViewState("done", "idle"), "done")
  assert.equal(actorFocusViewState("dropped", "dead"), "dropped")
  assert.equal(actorFocusViewState("stopped", "idle"), "stopped")
})

test("recoverIdleActive wakes idle and hibernated active focuses with cooldown and immediate bypass", async () => {
  const h = harness()
  try {
    const idle = await h.service.openFocus(openInput("idle active"))
    const hibernated = await h.service.openFocus(openInput("hibernated active"))
    await (await h.runtime.attach(hibernated.id))?.hibernate()
    assert.equal(getActorFocus(h.db, hibernated.id)?.actorStatus, "hibernated")
    const woken = await h.service.recoverIdleActive()
    assert.deepEqual(woken.sort(), [idle.id, hibernated.id].sort())
    for (const id of [idle.id, hibernated.id]) {
      assert.equal(h.runtime.messagesOf(id).at(-1)?.text, FOCUS_RESUME_PROMPT)
      const stored = listFocusMessages(h.db, id, 20)
      assert.equal(stored.at(-1)?.text, FOCUS_RESUME_PROMPT)
      assert.equal(stored.at(-1)?.sender, "system")
      assert.ok(h.runtime.eventsOf(id).some((event) => event.kind === "turn_start"))
    }
    const counts = new Map([idle.id, hibernated.id].map((id) => [id, h.runtime.messagesOf(id).length]))
    assert.deepEqual(await h.service.recoverIdleActive(), [])
    for (const id of [idle.id, hibernated.id]) assert.equal(h.runtime.messagesOf(id).length, counts.get(id))
    h.advance(4 * 60_000)
    assert.deepEqual(await h.service.recoverIdleActive(), [])
    h.advance(2 * 60_000)
    assert.deepEqual((await h.service.recoverIdleActive()).sort(), [idle.id, hibernated.id].sort())
    for (const id of [idle.id, hibernated.id]) assert.equal(h.runtime.messagesOf(id).length, (counts.get(id) ?? 0) + 1)
    assert.deepEqual((await h.service.recoverIdleActive({ immediate: true })).sort(), [idle.id, hibernated.id].sort())
    for (const id of [idle.id, hibernated.id]) assert.equal(h.runtime.messagesOf(id).length, (counts.get(id) ?? 0) + 2)
  } finally {
    h.close()
  }
})

test("recoverIdleActive reopens a dead handle after restart", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus(openInput("dead handle"))
    h.runtime.simulateRestart()
    const woken = await h.service.recoverIdleActive({ immediate: true })
    assert.deepEqual(woken, [focus.id])
    assert.equal(h.runtime.messagesOf(focus.id).at(-1)?.text, FOCUS_RESUME_PROMPT)
    assert.equal(listFocusMessages(h.db, focus.id, 20).at(-1)?.text, FOCUS_RESUME_PROMPT)
  } finally {
    h.close()
  }
})

test("recoverIdleActive skips running, waiting_human, queued and settled focuses", async () => {
  const h = harness()
  try {
    const running = await h.service.openFocus(openInput("running"))
    const waiting = await h.service.openFocus(openInput("waiting"))
    const queued = await h.service.openFocus(openInput("queued"))
    const done = await h.service.openFocus(openInput("done"))
    const dropped = await h.service.openFocus(openInput("dropped"))
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.runtime.setScript(running.id, async () => {
      await gate
    })
    assert.equal((await h.service.sendMessage({ focusId: running.id, sender: "main", text: "work", mode: "normal" })).ok, true)
    assert.equal(getActorFocus(h.db, running.id)?.actorStatus, "running")
    updateActorFocusState(h.db, waiting.id, "waiting_human", {
      reason: "need input",
      why: "need input",
      blockedBy: [{ kind: "user", id: "q-waiting", note: "need input" }],
    })
    assert.equal((await h.service.completeFocusByHuman(done.id, "done")).ok, true)
    assert.equal((await h.service.dropFocus(dropped.id, "cleanup")).ok, true)
    updateActorFocusState(h.db, queued.id, "queued", { queuedAt: new Date().toISOString() })
    const before = new Map([running.id, waiting.id, queued.id, done.id, dropped.id].map((id) => [id, h.runtime.messagesOf(id).length]))
    assert.deepEqual(await h.service.recoverIdleActive({ immediate: true }), [])
    for (const id of [running.id, waiting.id, queued.id, done.id, dropped.id]) {
      assert.equal(h.runtime.messagesOf(id).length, before.get(id))
    }
    assert.equal(h.runtime.messagesOf(running.id).filter((message) => message.text === FOCUS_RESUME_PROMPT).length, 0)
    release()
    await sleep(10)
  } finally {
    h.close()
  }
})

test("recoverIdleActive skips active jobs from scopes and subagent reads", async () => {
  let subagents: SubagentStatusView[] = []
  const h = harness({ readSubagents: () => subagents })
  try {
    const focus = await h.service.openFocus(openInput("busy with jobs"))
    assert.equal(h.guardrails.scopes.track(focus.id, "job-scope").ok, true)
    assert.deepEqual(await h.service.recoverIdleActive(), [])
    h.guardrails.scopes.release(focus.id, "job-scope")
    subagents = [{ jobId: "job-read", focusId: focus.id, state: "running" }]
    assert.deepEqual(await h.service.recoverIdleActive(), [])
    subagents = [{ jobId: "job-read", focusId: focus.id, state: "queued" }]
    assert.deepEqual(await h.service.recoverIdleActive(), [])
    assert.equal(h.runtime.messagesOf(focus.id).filter((message) => message.text === FOCUS_RESUME_PROMPT).length, 0)
    subagents = [{ jobId: "job-read", focusId: focus.id, state: "done" }]
    assert.deepEqual(await h.service.recoverIdleActive(), [focus.id])
    assert.equal(h.runtime.messagesOf(focus.id).filter((message) => message.text === FOCUS_RESUME_PROMPT).length, 1)
  } finally {
    h.close()
  }
})

test("recoverIdleActive skips focuses in settleAfterTurn verification", async () => {
  let releaseChecks = (): void => undefined
  const checksGate = new Promise<void>((resolve) => {
    releaseChecks = resolve
  })
  let checksStarted = false
  const h = harness({
    autoSettleOnIdle: true,
    verifyChecks: async () => {
      checksStarted = true
      await checksGate
      return { passed: true, outcomes: [], evidence: [] }
    },
  })
  try {
    const focus = await h.service.openFocus(openInput("settling", { checks: [{ kind: "command", run: "true" }] }))
    await waitFor(() => checksStarted, "verifyChecks start")
    assert.deepEqual(await h.service.recoverIdleActive({ immediate: true }), [])
    assert.equal(h.runtime.messagesOf(focus.id).filter((message) => message.text === FOCUS_RESUME_PROMPT).length, 0)
    releaseChecks()
    await waitFor(() => getActorFocus(h.db, focus.id)?.actorState === "done", "auto settle done")
  } finally {
    releaseChecks()
    h.close()
  }
})

test("recoverIdleActive leaves unbound seeded active rows alone", async () => {
  const h = harness()
  try {
    createActorFocus(h.db, {
      id: "foc-unbound",
      title: "unbound seeded focus",
      goal: "never opened in this process",
      cwd: "/workspace",
      sessionDir: join(h.home, "focus", "foc-unbound"),
      now: "2026-06-01T00:00:00.000Z",
    })
    assert.deepEqual(await h.service.recoverIdleActive({ immediate: true }), [])
    assert.equal(h.runtime.messagesOf("foc-unbound").length, 0)
    assert.equal(listFocusMessages(h.db, "foc-unbound", 20).length, 0)
  } finally {
    h.close()
  }
})
