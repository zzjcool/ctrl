import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { createFocusToolGuards } from "../../src/focus/tool-guards.ts"
import { validateActorTransition } from "../../src/kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../../src/kernel/focus/actor-state.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  createActorFocus,
  getActorFocus,
  listActiveFocusActors,
  updateActorFocusState,
} from "../../src/memory/focus-actor-ledger.ts"
import { createQuestion, getQuestion } from "../../src/memory/questions.ts"
import { migrateFocusStoppedState } from "../../src/memory/store-focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { actorViewPatch } from "../../src/server/focus-actor-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function harness() {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-budget-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: ["check:ok"] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  return {
    home,
    db,
    runtime,
    guardrails,
    notices,
    service,
    tool(focusId: string, name: string) {
      const found = service.createToolsForFocus(focusId).find((entry) => entry.name === name)
      assert.ok(found, `missing focus tool ${name}`)
      return found
    },
    async close() {
      await service.close()
      db.close()
      rmTreeSync(home)
    },
  }
}

function guardFor(h: ReturnType<typeof harness>) {
  const hibernated: string[] = []
  const notices: Array<{ kind: string; focusId: string; text: string; questionId?: string }> = []
  const guards = createFocusToolGuards({
    db: h.db,
    createQuestion: undefined,
    applyTransition: (record, to, options) => {
      const verdict = validateActorTransition({
        from: record.actorState,
        to,
        actor: options.actor,
        ...(options.checksPassed === undefined ? {} : { checksPassed: options.checksPassed }),
        ...(options.questionId === undefined ? {} : { questionId: options.questionId }),
        ...(options.reason === undefined || options.reason === null ? {} : { reason: options.reason }),
      })
      if (!verdict.ok) return { ok: false, error: verdict.message }
      const updated = updateActorFocusState(h.db, record.id, to as ActorFocusState, {
        ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        ...(options.why === undefined ? {} : { why: options.why }),
        ...(options.stageSummary === undefined ? {} : { stageSummary: options.stageSummary }),
        ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
        ...(options.blockedBy === undefined ? {} : { blockedBy: options.blockedBy }),
      })
      if (updated === undefined) return { ok: false, error: `focus ${record.id} disappeared` }
      return { ok: true, focus: updated }
    },
    hibernate: async (focusId) => {
      hibernated.push(focusId)
    },
    notice: (kind, focusId, text, questionId) => {
      notices.push({ kind, focusId, text, ...(questionId === undefined ? {} : { questionId }) })
    },
  })
  return { guards, hibernated, notices }
}

function seedFocus(h: ReturnType<typeof harness>, id: string) {
  return createActorFocus(h.db, {
    id,
    title: id,
    goal: `goal ${id}`,
    cwd: "/tmp",
    sessionDir: join(h.home, "focus", id, "pi"),
    now: "2026-01-01T00:00:00.000Z",
  })
}

test("createFocusToolGuards stops an over-budget focus without an open question", async () => {
  const h = harness()
  try {
    const id = "foc-budget-stop"
    seedFocus(h, id)
    const { guards, hibernated, notices } = guardFor(h)
    await guards.onBudgetExceeded(id)({
      exceeded: true,
      scope: "focus_steps",
      reason: "focus steps 3 reached limit 3",
    })
    const record = getActorFocus(h.db, id)
    assert.equal(record?.actorState, "stopped")
    assert.equal(record?.reason, "focus steps 3 reached limit 3")
    const row = h.db
      .prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?")
      .get(id) as Record<string, unknown>
    assert.equal(row.state, "blocked")
    assert.equal(row.actor_state, "stopped")
    assert.equal(row.blocked_by, null)
    const view = actorViewPatch(h.db, id)
    assert.equal(view.state, "stopped")
    assert.equal(view.actorState, "stopped")
    assert.deepEqual(hibernated, [id])
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.kind, "budget_exceeded")
    assert.equal(notices[0]?.focusId, id)
    assert.equal(notices[0]?.questionId, undefined)
    assert.match(notices[0]?.text ?? "", /budget exceeded/u)
  } finally {
    await h.close()
  }
})

test("createFocusToolGuards parks an over-budget focus on its open question and answering wakes it", async () => {
  const h = harness()
  try {
    const id = "foc-budget-ask"
    seedFocus(h, id)
    const question = createQuestion(h.db, { text: "Continue after budget?", focusId: id })
    const { guards, hibernated, notices } = guardFor(h)
    await guards.onBudgetExceeded(id)({
      exceeded: true,
      scope: "focus_tokens",
      reason: "focus tokens 100 reached limit 100",
    })
    const record = getActorFocus(h.db, id)
    assert.equal(record?.actorState, "waiting_human")
    assert.equal(record?.reason, "focus tokens 100 reached limit 100")
    const row = h.db
      .prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?")
      .get(id) as Record<string, unknown>
    assert.equal(row.state, "blocked")
    assert.equal(row.actor_state, "waiting_human")
    assert.deepEqual(JSON.parse(String(row.blocked_by)), [
      { kind: "user", id: question.id, note: "Continue after budget?" },
    ])
    assert.deepEqual(hibernated, [id])
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.kind, "waiting_human")
    assert.equal(notices[0]?.focusId, id)
    assert.equal(notices[0]?.questionId, question.id)
    assert.match(notices[0]?.text ?? "", /focus tokens 100/u)
    const view = actorViewPatch(h.db, id)
    assert.equal(view.state, "blocked")
    assert.equal(view.actorState, "waiting_human")
    const answered = await h.service.answerQuestionAndWake(id, question.id, "yes continue")
    assert.equal(answered.ok, true, answered.ok ? "" : answered.error)
    assert.equal(getActorFocus(h.db, id)?.actorState, "active")
    assert.equal(getQuestion(h.db, question.id)?.status, "answered")
    assert.ok(h.notices.some((notice) => notice.kind === "answered" && notice.focusId === id))
  } finally {
    await h.close()
  }
})

test("a budget-stopped focus leaves active and reattach lists, refuses plain sends, and reopens explicitly", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({
      title: "budget service",
      goal: "burn the step budget",
      stages: ["计划", "实现"],
      maxSteps: 1,
    })
    const blocked = await h.tool(focus.id, "dispatch_subagent").execute({ task: "work" }, CTX)
    assert.equal(blocked.ok, false)
    assert.match(blocked.output, /预算熔断/u)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "stopped")
    assert.ok(h.notices.some((notice) => notice.kind === "budget_exceeded" && notice.focusId === focus.id))
    assert.ok(h.runtime.eventsOf(focus.id).some((event) => event.kind === "hibernated"))
    assert.equal(listActiveFocusActors(h.db).some((record) => record.id === focus.id), false)
    h.runtime.simulateRestart()
    const beforeMessages = h.runtime.messagesOf(focus.id).length
    assert.deepEqual(await h.service.reattachActive(), [])
    assert.equal(h.runtime.messagesOf(focus.id).length, beforeMessages)
    const send = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "hello" })
    assert.equal(send.ok, false)
    if (!send.ok) {
      assert.match(send.error, /stopped/u)
      assert.match(send.error, /reopen/u)
    }
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "stopped")
    const reopened = await h.service.reopenFocus(focus.id, "continue after budget")
    assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.equal(listActiveFocusActors(h.db).some((record) => record.id === focus.id), true)
    assert.ok(h.notices.some((notice) => notice.kind === "reopened" && notice.focusId === focus.id))
  } finally {
    await h.close()
  }
})

test("migration 68 stops waiting_human rows without a human wait and keeps real waits", () => {
  const db = openMemoryDb(":memory:")
  try {
    const stamp = "2026-01-01T00:00:00.000Z"
    const seed = (id: string) =>
      createActorFocus(db, {
        id,
        title: id,
        goal: `goal ${id}`,
        cwd: "/tmp",
        sessionDir: `/tmp/${id}`,
        now: stamp,
      })
    seed("foc-mig-stopped")
    updateActorFocusState(db, "foc-mig-stopped", "waiting_human", {
      reason: "legacy wait",
      why: "legacy wait",
      blockedBy: null,
    })
    seed("foc-mig-open-question")
    const question = createQuestion(db, { text: "Which branch?", focusId: "foc-mig-open-question" })
    updateActorFocusState(db, "foc-mig-open-question", "waiting_human", {
      reason: "need input",
      why: "need input",
      blockedBy: [{ kind: "user", id: question.id, note: question.text }],
    })
    seed("foc-mig-user-ref")
    updateActorFocusState(db, "foc-mig-user-ref", "waiting_human", {
      reason: "need input",
      why: "need input",
      blockedBy: [{ kind: "user", id: "user-ref", note: "waiting on user" }],
    })
    migrateFocusStoppedState(db)
    const stopped = db
      .prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?")
      .get("foc-mig-stopped") as Record<string, unknown>
    assert.equal(stopped.actor_state, "stopped")
    assert.equal(stopped.state, "blocked")
    assert.equal(stopped.blocked_by, null)
    assert.equal(getActorFocus(db, "foc-mig-stopped")?.actorState, "stopped")
    const openWait = db
      .prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?")
      .get("foc-mig-open-question") as Record<string, unknown>
    assert.equal(openWait.actor_state, "waiting_human")
    assert.equal(openWait.state, "blocked")
    assert.equal(JSON.parse(String(openWait.blocked_by))[0].id, question.id)
    assert.equal(getActorFocus(db, "foc-mig-open-question")?.actorState, "waiting_human")
    const userWait = db
      .prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?")
      .get("foc-mig-user-ref") as Record<string, unknown>
    assert.equal(userWait.actor_state, "waiting_human")
    assert.equal(userWait.state, "blocked")
    assert.equal(JSON.parse(String(userWait.blocked_by))[0].id, "user-ref")
    assert.equal(getActorFocus(db, "foc-mig-user-ref")?.actorState, "waiting_human")
  } finally {
    db.close()
  }
})
