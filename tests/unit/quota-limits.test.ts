import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import type { ChecksGateVerdict, SubagentDispatchRequest } from "../../src/focus/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { createJobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { listQuestions } from "../../src/memory/questions.ts"
import { countDispatchEvents, listDispatchEvents, recordDispatchEvent } from "../../src/memory/store-dispatch.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { buildMetricsSeries } from "../../src/server/metrics-series.ts"
import { readRangeStats } from "../../src/server/today-stats.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

function passingVerdict(): ChecksGateVerdict {
  return {
    passed: true,
    outcomes: [{ check: { kind: "command", run: "npm test" }, met: true, detail: "ok" }],
    evidence: ["check:command:ok"],
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (read()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await tick()
  }
}

function makeService(dispatchReply?: (input: SubagentDispatchRequest) => { ok: boolean; jobId?: string; output?: string; state?: string }) {
  const home = mkdtempSync(join(tmpdir(), "ctrl-quota-limits-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const notices: FocusNotice[] = []
  const dispatches: SubagentDispatchRequest[] = []
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: home,
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => passingVerdict(),
    dispatchSubagent: async (input) => {
      dispatches.push(input)
      return dispatchReply?.(input) ?? { ok: true, jobId: `job-${dispatches.length}`, output: "started" }
    },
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
    notices,
    dispatches,
    service,
    async close() {
      await service.close().catch(() => undefined)
      db.close()
      clearSettingsCache()
      rmTreeSync(home)
    },
  }
}

test("dispatch events persist with timestamps and feed exact range and bucket counts", () => {
  const db = openMemoryDb(":memory:")
  try {
    recordDispatchEvent(db, {
      kind: "focus",
      focusId: "foc-1",
      jobId: "job-1",
      at: "2026-05-04T16:26:02.000Z",
      meta: { trigger: "open" },
    })
    recordDispatchEvent(db, {
      kind: "worker",
      focusId: "foc-1",
      jobId: "job-w1",
      at: "2026-05-04T16:26:02.100Z",
    })
    recordDispatchEvent(db, {
      kind: "worker",
      focusId: "foc-1",
      jobId: "job-w2",
      at: "2026-05-04T16:26:02.200Z",
      meta: { state: "queued" },
    })
    recordDispatchEvent(db, {
      kind: "focus",
      focusId: "foc-2",
      at: "2026-05-04T16:27:01.000Z",
      meta: { trigger: "queue" },
    })
    recordDispatchEvent(db, {
      kind: "worker",
      focusId: "foc-2",
      jobId: "job-old",
      at: "2026-05-04T16:10:00.000Z",
    })

    assert.equal(countDispatchEvents(db, "focus", "2026-05-04T16:26:00.000Z", "2026-05-04T16:26:05.000Z"), 1)
    assert.equal(countDispatchEvents(db, "worker", "2026-05-04T16:26:00.000Z", "2026-05-04T16:26:05.000Z"), 2)
    assert.equal(countDispatchEvents(db, "focus", "2026-05-04T16:26:05.000Z", "2026-05-04T16:28:00.000Z"), 1)
    const stored = listDispatchEvents(db, {
      kind: "worker",
      since: "2026-05-04T16:26:00.000Z",
      until: "2026-05-04T16:28:00.000Z",
    })
    assert.deepEqual(stored.map((event) => event.jobId), ["job-w1", "job-w2"])
    assert.equal(stored.every((event) => Number.isFinite(Date.parse(event.at))), true, "every dispatch event keeps its timestamp")
    assert.equal(stored[1]?.meta?.state, "queued")

    const range = readRangeStats(db, "2026-05-04T16:25:00.000Z", "2026-05-04T16:30:00.000Z")
    assert.equal(range.focus.dispatched, 2, "focus dispatches in range")
    assert.equal(range.workers.dispatched, 2, "worker dispatches in range, old row excluded")

    const metrics = buildMetricsSeries(db, { range: "5m", now: new Date("2026-05-04T16:30:00.000Z") })
    const focusSeries = metrics.series.find((item) => item.key === "dispatch.focus")
    const workerSeries = metrics.series.find((item) => item.key === "dispatch.workers")
    assert.ok(focusSeries !== undefined && workerSeries !== undefined)
    assert.equal(focusSeries.label, "派发 Focus")
    assert.equal(workerSeries.label, "派发 Worker")
    assert.equal(focusSeries.unit, "count")
    assert.deepEqual(focusSeries.dims, { source: "dispatch", metric: "dispatch.focus", kind: "focus" })
    const valueAt = (series: typeof focusSeries, iso: string) => {
      const at = Date.parse(iso)
      return series.points.find((point) => point.ts <= at && at < point.ts + metrics.bucketMs)?.value
    }
    assert.equal(valueAt(focusSeries, "2026-05-04T16:26:02.000Z"), 1)
    assert.equal(valueAt(focusSeries, "2026-05-04T16:27:01.000Z"), 1)
    assert.equal(valueAt(workerSeries, "2026-05-04T16:26:02.100Z"), 2)
    assert.equal(valueAt(workerSeries, "2026-05-04T16:25:55.000Z"), 0)
    assert.equal(focusSeries.points.reduce((sum, point) => sum + (point.value ?? 0), 0), metrics.counts.dispatch.focus)
    assert.equal(workerSeries.points.reduce((sum, point) => sum + (point.value ?? 0), 0), metrics.counts.dispatch.workers)
    assert.equal(metrics.counts.dispatch.focus, 2)
    assert.equal(metrics.counts.dispatch.workers, 2)
  } finally {
    db.close()
  }
})

test("the focus concurrency limit queues new focuses and starts the next one when a slot frees", async () => {
  const h = makeService()
  try {
    setSettings(h.db, { focusMaxConcurrent: 1 })
    const first = await h.service.openFocus({ title: "first", goal: "do first", stages: ["计划", "实现", "验收"] })
    assert.equal(first.actorState, "active")
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 1)

    const second = await h.service.openFocus({ title: "second", goal: "do second", stages: ["计划", "实现", "验收"] })
    assert.equal(second.actorState, "queued")
    assert.equal(getActorFocus(h.db, first.id)?.actorState, "active")
    assert.equal(h.service.inspectFocus(second.id)?.queuePosition, 1)
    assert.equal(h.runtime.messagesOf(second.id).length, 0, "the queued focus has no actor session yet")
    assert.ok(h.notices.some((notice) => notice.kind === "queued" && notice.focusId === second.id))
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 1)

    const followUp = await h.service.sendMessage({
      focusId: second.id,
      sender: "main",
      text: "follow up while queued",
      mode: "normal",
    })
    assert.equal(followUp.ok, true, followUp.ok ? "" : followUp.error)
    if (followUp.ok) assert.equal(followUp.ack?.ok === true ? followUp.ack.disposition : "", "queued")
    assert.equal(h.runtime.messagesOf(second.id).length, 0)
    assert.equal(listFocusMessages(h.db, second.id, 20).some((message) => message.text === "follow up while queued"), true)

    const dropped = await h.service.dropFocus(first.id, "slot free", "human")
    assert.equal(dropped.ok, true, dropped.ok ? "" : dropped.error)
    await waitFor(() => getActorFocus(h.db, second.id)?.actorState === "active", "queued focus to start automatically")
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 2, "promotion records the real start")
    assert.equal(h.runtime.messagesOf(second.id).some((message) => message.text === "follow up while queued"), true, "a queued message replays when the focus starts")
    assert.ok(h.notices.some((notice) => notice.kind === "opened" && notice.focusId === second.id))
    assert.equal(h.service.inspectFocus(second.id)?.queuePosition, undefined)
  } finally {
    await h.close()
  }
})

test("a waiting_human focus frees its slot for the next queued focus", async () => {
  const h = makeService()
  try {
    setSettings(h.db, { focusMaxConcurrent: 1 })
    const first = await h.service.openFocus({ title: "ask", goal: "ask user", stages: ["计划", "实现"] })
    const second = await h.service.openFocus({ title: "wait", goal: "run later", stages: ["计划", "实现"] })
    assert.equal(second.actorState, "queued")
    const ask = h.service.createToolsForFocus(first.id).find((tool) => tool.name === "focus_ask_user")
    assert.ok(ask !== undefined)
    const result = await ask.execute({ question: "which branch?", options: ["main", "staging"] }, CTX)
    assert.equal(result.ok, true, result.output)
    assert.equal(getActorFocus(h.db, first.id)?.actorState, "waiting_human")
    await waitFor(() => getActorFocus(h.db, second.id)?.actorState === "active", "queued focus after waiting_human")
    assert.equal(h.runtime.messagesOf(second.id).length > 0, true)
  } finally {
    await h.close()
  }
})

test("every worker dispatch through focus tools writes one worker dispatch event", async () => {
  const h = makeService((input) => ({ ok: true, jobId: `job-${input.task}`, output: "accepted", state: "queued" }))
  try {
    const focus = await h.service.openFocus({ title: "dispatch", goal: "delegate", stages: ["计划", "实现"] })
    const tools = new Map(h.service.createToolsForFocus(focus.id).map((tool) => [tool.name, tool]))
    const one = await tools.get("dispatch_subagent")?.execute({ task: "one" }, CTX)
    assert.equal(one?.ok, true, one?.output)
    const batch = await tools.get("dispatch_workers")?.execute({ tasks: [{ task: "two" }, { task: "three" }] }, CTX)
    assert.equal(batch?.ok, true, batch?.output)
    const events = listDispatchEvents(h.db, { kind: "worker" })
    assert.equal(events.length, 3)
    assert.deepEqual(events.map((event) => event.focusId), [focus.id, focus.id, focus.id])
    assert.equal(events.every((event) => event.meta?.state === "queued"), true)
    assert.equal(countDispatchEvents(h.db, "worker", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 3)
  } finally {
    await h.close()
  }
})

test("a message that wakes a settled focus records one focus dispatch event", async () => {
  const h = makeService()
  try {
    const focus = await h.service.openFocus({ title: "wake", goal: "wake me", stages: ["计划", "实现"] })
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 1)
    assert.equal((await h.service.dropFocus(focus.id, "done for now", "human")).ok, true)
    const woken = await h.service.sendMessage({
      focusId: focus.id,
      sender: "main",
      text: "new instruction",
      mode: "normal",
      reopen: true,
    })
    assert.equal(woken.ok, true, woken.ok ? "" : woken.error)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 2)
  } finally {
    await h.close()
  }
})

test("counts reports running and queued focuses plus running and total leaf workers", async () => {
  const h = makeService()
  try {
    const active = createActorFocus(h.db, { id: "foc-count-active", title: "active", goal: "run", cwd: h.home, sessionDir: join(h.home, "a") })
    const idle = createActorFocus(h.db, { id: "foc-count-idle", title: "idle", goal: "idle", cwd: h.home, sessionDir: join(h.home, "idle") })
    updateActorFocusStatus(h.db, active.id, "running")
    const waiting = createActorFocus(h.db, { id: "foc-count-wait", title: "wait", goal: "queue", cwd: h.home, sessionDir: join(h.home, "b") })
    updateActorFocusState(h.db, waiting.id, "queued", { now: new Date().toISOString(), queuedAt: new Date().toISOString() })
    assert.equal(active.actorState, "active")
    assert.equal(idle.actorState, "active")
    const runningId = createJobPaths(h.home).id
    const queuedId = createJobPaths(h.home).id
    writeJobMeta(h.home, { id: runningId, task: "running", cwd: h.home, model: "", thinking: "", startedAt: new Date().toISOString(), pid: process.pid, focusId: active.id })
    writeJobMeta(h.home, { id: queuedId, task: "queued", cwd: h.home, model: "", thinking: "", pid: 0, queuedAt: Date.now(), focusId: active.id })
    const ctx = {
      memory: { handle: () => h.db },
      agentHome: h.home,
      jobs: { liveJobIds: () => new Set([runningId]) },
      liveJobs: { jobs: () => [] },
    } as unknown as AppContext
    const counts = readCounts(ctx)
    assert.deepEqual(counts.focusRunning, { count: 1, known: true }, "only the running active focus counts; idle active does not")
    assert.deepEqual(counts.focusQueued, { count: 1, known: true })
    assert.deepEqual(counts.workerRunning, { count: 1, known: true })
    assert.deepEqual(counts.workerTotal, { count: 2, known: true }, "running plus queued leaf workers")
  } finally {
    await h.close()
  }
})

test("answering a question that wakes a focus records one focus dispatch event", async () => {
  const h = makeService()
  try {
    const focus = await h.service.openFocus({ title: "answer", goal: "ask", stages: ["计划", "实现"] })
    const ask = h.service.createToolsForFocus(focus.id).find((tool) => tool.name === "focus_ask_user")
    assert.ok(ask !== undefined)
    const reply = await ask.execute({ question: "which env?", options: ["prod", "dev"] }, CTX)
    assert.equal(reply.ok, true, reply.output)
    const question = listQuestions(h.db, { focusId: focus.id })[0]
    assert.ok(question !== undefined)
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 1)
    const woken = await h.service.answerQuestionAndWake(focus.id, question.id, "prod", "human")
    assert.equal(woken.ok, true, woken.ok ? "" : woken.error)
    assert.equal(countDispatchEvents(h.db, "focus", "0000-01-01T00:00:00.000Z", "9999-12-31T00:00:00.000Z"), 2)
  } finally {
    await h.close()
  }
})
