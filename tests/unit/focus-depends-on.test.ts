import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice, FocusOpenInput } from "../../src/focus/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { resetSettings, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const STAGES = ["计划", "实现"]

interface Harness {
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  db: ReturnType<typeof openMemoryDb>
  notices: FocusNotice[]
  worktreeCalls: Array<{ focusId: string; cwd: string }>
  setConcurrency(limit: number): void
  open(input: FocusOpenInput): Promise<ActorFocusRecord>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-depends-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const notices: FocusNotice[] = []
  const worktreeCalls: Array<{ focusId: string; cwd: string }> = []
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: ["check:ok"] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dep", output: "ok" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    prepareFocusWorktree: async (request) => {
      worktreeCalls.push({ focusId: request.focusId, cwd: request.cwd })
      return { cwd: `/wt/${request.focusId}`, branch: `focus/${request.focusId}`, repoRoot: "/repo", warnings: [] }
    },
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  return {
    service,
    runtime,
    db,
    notices,
    worktreeCalls,
    setConcurrency(limit: number) {
      setSettings(db, { focusMaxConcurrent: limit })
    },
    open(input) {
      return service.openFocus(input)
    },
    close() {
      resetSettings(db)
      db.close()
      rmTreeSync(home)
    },
  }
}

function openBasic(h: Harness, title: string, extra: Partial<FocusOpenInput> = {}) {
  return h.open({ title, goal: `goal ${title}`, stages: STAGES, ...extra })
}

function waitingCalls(h: Harness, focusId: string): number {
  return h.worktreeCalls.filter((call) => call.focusId === focusId).length
}

test("fan-in convergence waits on all prerequisites and promotes with deliverable summaries", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    const a = await openBasic(h, "A")
    const b = await openBasic(h, "B")
    const c = await openBasic(h, "C", { dependsOn: [a.id, b.id] })
    assert.equal(c.actorState, "queued")
    assert.equal(h.service.inspectFocus(c.id)?.waitingOn?.length, 2)
    assert.deepEqual(h.service.inspectFocus(c.id)?.waitingOn, [a.id, b.id])
    assert.equal(getActorFocus(h.db, c.id)?.stageSummary, "等待前置任务完成（0/2）")
    assert.equal(waitingCalls(h, c.id), 0)
    assert.equal(h.runtime.messagesOf(c.id).length, 0)

    const first = await h.service.completeFocusByHuman(a.id, "A shipped")
    assert.equal(first.ok, true)
    assert.equal(getActorFocus(h.db, c.id)?.actorState, "queued")
    assert.deepEqual(h.service.inspectFocus(c.id)?.waitingOn, [b.id])
    assert.equal(getActorFocus(h.db, c.id)?.stageSummary, "等待前置任务完成（1/2）")
    assert.equal(waitingCalls(h, c.id), 0)
    assert.equal(h.runtime.messagesOf(c.id).length, 0)

    const second = await h.service.completeFocusByHuman(b.id, "B shipped")
    assert.equal(second.ok, true)
    assert.equal(getActorFocus(h.db, c.id)?.actorState, "active")
    assert.equal(h.service.inspectFocus(c.id)?.waitingOn, undefined)
    assert.equal(waitingCalls(h, c.id), 1)
    assert.equal(getActorFocus(h.db, c.id)?.cwd, `/wt/${c.id}`)
    const sent = h.runtime.messagesOf(c.id)
    assert.ok(sent.length >= 1)
    const taskText = sent[0]?.text ?? ""
    assert.match(taskText, /前置依赖已完成（交付摘要）：/u)
    assert.ok(taskText.includes(a.id))
    assert.ok(taskText.includes(b.id))
    assert.ok(taskText.includes("A shipped"))
    assert.ok(taskText.includes("B shipped"))
    assert.ok(h.notices.some((notice) => notice.kind === "opened" && notice.focusId === c.id))
  } finally {
    h.close()
  }
})

test("a waiting focus does not block an unrelated focus when slots are free", async () => {
  const h = harness()
  try {
    h.setConcurrency(2)
    const a = await openBasic(h, "anchor")
    const c = await openBasic(h, "dependent", { dependsOn: [a.id] })
    assert.equal(c.actorState, "queued")
    assert.deepEqual(h.service.inspectFocus(c.id)?.waitingOn, [a.id])
    const d = await openBasic(h, "independent")
    assert.equal(d.actorState, "active")
    assert.equal(h.runtime.messagesOf(d.id).length, 1)
    assert.ok(h.notices.some((notice) => notice.kind === "opened" && notice.focusId === d.id))
    assert.equal(getActorFocus(h.db, c.id)?.actorState, "queued")
    assert.equal(waitingCalls(h, c.id), 0)
  } finally {
    h.close()
  }
})

test("dropping a prerequisite moves a waiting dependent to stopped with an error notice", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    const a = await openBasic(h, "A")
    const c = await openBasic(h, "C", { dependsOn: [a.id] })
    assert.equal(c.actorState, "queued")
    const dropped = await h.service.dropFocus(a.id, "cancelled by human", "human")
    assert.equal(dropped.ok, true)
    const record = getActorFocus(h.db, c.id)
    assert.equal(record?.actorState, "stopped")
    const reason = `前置依赖已放弃或失效：${a.id}`
    assert.equal(record?.reason, reason)
    assert.equal(record?.stageSummary, reason)
    assert.equal(h.service.inspectFocus(c.id)?.actorState, "stopped")
    assert.deepEqual(h.service.inspectFocus(c.id)?.waitingOn, [a.id])
    assert.ok(
      h.notices.some(
        (notice) =>
          notice.kind === "error" && notice.focusId === c.id && notice.text.includes(a.id),
      ),
    )
    assert.equal(h.notices.some((notice) => notice.kind === "waiting_human" && notice.focusId === c.id), false)
    assert.equal(waitingCalls(h, c.id), 0)
  } finally {
    h.close()
  }
})

test("open rejects unknown and dropped dependencies without creating a focus", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    await assert.rejects(
      () => openBasic(h, "ghost", { dependsOn: ["foc-missing"] }),
      /depends_on references unknown focus: foc-missing/u,
    )
    assert.equal(h.service.listFocusRecords().length, 0)
    assert.equal(h.worktreeCalls.length, 0)
    const a = await openBasic(h, "A")
    await h.service.dropFocus(a.id, "gone", "human")
    await assert.rejects(
      () => openBasic(h, "late", { dependsOn: [a.id] }),
      /depends_on prerequisite is dropped or missing/u,
    )
    assert.equal(h.service.listFocusRecords().length, 1)
    assert.equal(waitingCalls(h, "late"), 0)
  } finally {
    h.close()
  }
})

test("a live key is idempotent and a settled key opens a fresh focus", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    const first = await openBasic(h, "first", { key: "Deploy - Task" })
    assert.equal(first.key, "deploy-task")
    const again = await openBasic(h, "second", { key: "deploy_task" })
    assert.equal(again.id, first.id)
    assert.equal(getActorFocus(h.db, first.id)?.title, "first")
    assert.equal(h.worktreeCalls.length, 1)
    assert.equal(h.runtime.messagesOf(first.id).length, 1)
    assert.equal(h.notices.filter((notice) => notice.kind === "opened").length, 1)
    assert.equal(h.service.listFocusRecords().length, 1)
    const settled = await h.service.completeFocusByHuman(first.id, "done once")
    assert.equal(settled.ok, true)
    const fresh = await openBasic(h, "third", { key: "deploy-task" })
    assert.notEqual(fresh.id, first.id)
    assert.equal(fresh.actorState, "active")
    assert.equal(fresh.key, "deploy-task")
    assert.equal(h.worktreeCalls.length, 2)
    assert.equal(h.runtime.messagesOf(fresh.id).length, 1)
  } finally {
    h.close()
  }
})

test("dependsOn resolves a prerequisite key to its focus id and injects its summary", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    const prereq = await openBasic(h, "design", { key: "Prereq Key" })
    await h.service.completeFocusByHuman(prereq.id, "key deliverable")
    const dependent = await openBasic(h, "build", { dependsOn: ["prereq_key"] })
    assert.deepEqual(dependent.dependsOn, [prereq.id])
    assert.equal(dependent.actorState, "active")
    const taskText = h.runtime.messagesOf(dependent.id)[0]?.text ?? ""
    assert.ok(taskText.includes(prereq.id))
    assert.ok(taskText.includes("key deliverable"))
  } finally {
    h.close()
  }
})

test("focus_update clears dependsOn to promote immediately and rejects dependency cycles", async () => {
  const h = harness()
  try {
    h.setConcurrency(0)
    const a = await openBasic(h, "A")
    const c = await openBasic(h, "C", { dependsOn: [a.id] })
    assert.equal(c.actorState, "queued")
    const cleared = await h.service.updateFocus({
      focusId: c.id,
      dependsOn: [],
      note: "start now",
      sender: "main",
    })
    assert.equal(cleared.ok, true)
    if (cleared.ok) assert.equal(getActorFocus(h.db, c.id)?.actorState, "active")
    assert.equal(waitingCalls(h, c.id), 0)
    assert.ok(h.runtime.messagesOf(c.id).length >= 1)
    assert.ok(listFocusMessages(h.db, c.id, 20).some((message) => message.text.includes("前置依赖已清空")))

    const x = await openBasic(h, "X")
    const y = await openBasic(h, "Y")
    const xy = await h.service.updateFocus({ focusId: x.id, dependsOn: [y.id], sender: "main" })
    assert.equal(xy.ok, true)
    const cycle = await h.service.updateFocus({ focusId: y.id, dependsOn: [x.id], sender: "main" })
    assert.equal(cycle.ok, false)
    if (!cycle.ok) assert.match(cycle.error, /cycle/u)
    assert.equal(getActorFocus(h.db, y.id)?.dependsOn, undefined)
  } finally {
    h.close()
  }
})
