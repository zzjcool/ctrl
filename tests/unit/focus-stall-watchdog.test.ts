import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { FocusStallTracker, stalledNoticeText, sweepStalledFocusActors } from "../../src/focus/watchdog.ts"
import type { StallWatchFocus } from "../../src/focus/watchdog.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { FocusActorEvent, FocusActorRuntime } from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const RUNNING: StallWatchFocus = { id: "foc-1", actorState: "active", actorStatus: "running" }

function fakeClock(start = 1_000_000): { now: () => Date; advance: (ms: number) => void } {
  let clock = start
  return {
    now: () => new Date(clock),
    advance: (ms: number) => {
      clock += ms
    },
  }
}

test("a running focus with no observed activity is never reported", () => {
  const tracker = new FocusStallTracker()
  const alerts: string[] = []
  const stale = { ...RUNNING, updatedAt: "2020-01-01T00:00:00.000Z" } as StallWatchFocus
  tracker.sweep({
    focuses: [stale],
    stallMs: 60_000,
    now: 10_000_000,
    onStalled: (focus) => {
      alerts.push(focus.id)
    },
  })
  assert.equal(alerts.length, 0, "a stale database updatedAt is not activity")
})

test("one stalled notice per silent episode, re-armed only after new activity", () => {
  const tracker = new FocusStallTracker()
  const alerts: Array<[string, number, number | undefined]> = []
  const sweep = (now: number): void => {
    tracker.sweep({
      focuses: [{ ...RUNNING, steps: 4 }],
      stallMs: 900_000,
      now,
      onStalled: (focus, silentMs, steps) => {
        alerts.push([focus.id, silentMs, steps])
      },
    })
  }
  tracker.touch("foc-1", 1_000_000)
  sweep(1_899_999)
  assert.equal(alerts.length, 0)
  sweep(1_900_001)
  assert.deepEqual(alerts, [["foc-1", 900_001, 4]])
  sweep(2_500_000)
  sweep(5_000_000)
  assert.equal(alerts.length, 1, "no repeat while the focus stays silent")
  tracker.touch("foc-1", 5_000_000)
  sweep(5_900_001)
  assert.equal(alerts.length, 2)
})

test("a growing step count counts as progress even without actor events", () => {
  const tracker = new FocusStallTracker()
  const alerts: string[] = []
  const sweep = (now: number, steps: number): void => {
    tracker.sweep({
      focuses: [{ ...RUNNING, steps }],
      stallMs: 900_000,
      now,
      onStalled: (focus) => {
        alerts.push(focus.id)
      },
    })
  }
  tracker.touch("foc-1", 1_000_000)
  sweep(1_500_000, 10)
  sweep(2_100_000, 11)
  assert.equal(alerts.length, 0)
  sweep(2_999_999, 11)
  assert.equal(alerts.length, 0)
  sweep(3_000_001, 11)
  assert.deepEqual(alerts, ["foc-1"])
})

test("an executing tool suppresses the stall until it returns", () => {
  const tracker = new FocusStallTracker()
  const alerts: string[] = []
  tracker.touch("foc-1", 0)
  tracker.toolStart("foc-1", 1_000)
  tracker.sweep({
    focuses: [RUNNING],
    stallMs: 900_000,
    now: 20_000_000,
    onStalled: (focus) => {
      alerts.push(focus.id)
    },
  })
  assert.equal(alerts.length, 0, "a tool still running is not a stall")
  tracker.toolEnd("foc-1", 20_000_000)
  tracker.sweep({
    focuses: [RUNNING],
    stallMs: 900_000,
    now: 20_900_001,
    onStalled: (focus) => {
      alerts.push(focus.id)
    },
  })
  assert.deepEqual(alerts, ["foc-1"])
})

test("waiting on a subagent or worker is not a stall", () => {
  const alerts: string[] = []
  const base = {
    stallMs: 60_000,
    now: 10_000_000,
    alreadyNotified: () => false,
    markNotified: () => undefined,
    clearNotified: () => undefined,
    onStalled: (focus: StallWatchFocus) => {
      alerts.push(focus.id)
    },
  }
  const waiting = { ...RUNNING, lastEventAt: 0, activeSubagents: 2 }
  sweepStalledFocusActors({ ...base, focuses: [waiting] })
  assert.equal(alerts.length, 0)
  sweepStalledFocusActors({ ...base, focuses: [{ ...RUNNING, lastEventAt: 0, activeSubagents: 0 }] })
  assert.deepEqual(alerts, ["foc-1"])
})

test("idle and waiting-human focuses are not stalls", () => {
  const alerts: string[] = []
  const base = {
    stallMs: 60_000,
    now: 10_000_000,
    alreadyNotified: () => false,
    markNotified: () => undefined,
    clearNotified: () => undefined,
    onStalled: (focus: StallWatchFocus) => {
      alerts.push(focus.id)
    },
  }
  sweepStalledFocusActors({
    ...base,
    focuses: [
      { id: "foc-idle", actorState: "active", actorStatus: "idle", lastEventAt: 0 },
      { id: "foc-human", actorState: "waiting_human", actorStatus: "running", lastEventAt: 0 },
    ],
  })
  assert.equal(alerts.length, 0)
})

interface Harness {
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  guardrails: FocusGuardrails
  db: ReturnType<typeof openMemoryDb>
  home: string
  notices: FocusNotice[]
  events: FocusActorEvent[]
  close(): void
}

function harness(clock: { now: () => Date }): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-stall-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  const events: FocusActorEvent[] = []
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
    autoSettleOnIdle: false,
    now: clock.now,
    onNotice: (notice) => {
      notices.push(notice)
    },
    onEvent: (event) => {
      events.push(event)
    },
  })
  return {
    service,
    runtime,
    guardrails,
    db,
    home,
    notices,
    events,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function stalledNotices(notices: readonly FocusNotice[]): FocusNotice[] {
  return notices.filter((notice) => notice.kind === "stalled")
}

test("service reports a stalled focus with its step count, once per silent episode", async () => {
  const clock = fakeClock()
  const h = harness(clock)
  try {
    let emitFn: ((kind: FocusActorEvent["kind"], data?: Record<string, unknown>) => void) | undefined
    const gate = new Promise<void>(() => undefined)
    h.runtime.setDefaultScript((_id, _message, emit) => {
      emitFn = emit
      return gate
    })
    const focus = await h.service.openFocus({ title: "stall", goal: "hold running", stages: ["计划", "实现", "验收"] })
    assert.ok(emitFn)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 0)
    emitFn("tool_call", { toolCallId: "t1", toolName: "bash" })
    clock.advance(20 * 60_000)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 0, "a running tool keeps the focus alive")
    emitFn("tool_result", { toolCallId: "t1", toolName: "bash" })
    clock.advance(15 * 60_000 + 1)
    h.service.sweepStalled(900_000)
    const stalled = stalledNotices(h.notices)
    assert.equal(stalled.length, 1)
    assert.equal(stalled[0]?.focusId, focus.id)
    assert.match(stalled[0]?.text ?? "", /无任何新进展/u)
    assert.match(stalled[0]?.text ?? "", /step 停在 1/u)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 1, "no repeat while silent")
    emitFn("tool_call", { toolCallId: "t2", toolName: "bash" })
    emitFn("tool_result", { toolCallId: "t2", toolName: "bash" })
    clock.advance(15 * 60_000 + 1)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 2, "activity re-arms the watcher")
  } finally {
    h.close()
  }
})

test("service does not report a focus waiting on its subagent", async () => {
  const clock = fakeClock()
  const h = harness(clock)
  try {
    let emitFn: ((kind: FocusActorEvent["kind"], data?: Record<string, unknown>) => void) | undefined
    const gate = new Promise<void>(() => undefined)
    h.runtime.setDefaultScript((_id, _message, emit) => {
      emitFn = emit
      return gate
    })
    const focus = await h.service.openFocus({ title: "wait", goal: "wait for subagent", stages: ["计划", "实现", "验收"] })
    assert.ok(emitFn)
    assert.equal(h.guardrails.scopes.acquire(focus.id, "job-wait").ok, true)
    clock.advance(30 * 60_000)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 0)
    h.guardrails.scopes.release(focus.id, "job-wait")
    emitFn("tool_call", { toolCallId: "t1", toolName: "bash" })
    emitFn("tool_result", { toolCallId: "t1", toolName: "bash" })
    clock.advance(15 * 60_000 + 1)
    h.service.sweepStalled(900_000)
    assert.equal(stalledNotices(h.notices).length, 1)
  } finally {
    h.close()
  }
})

test("tracker records the last tool, scrubs secrets, and reports it in the stall notice", () => {
  const tracker = new FocusStallTracker()
  const secretCommand = `curl -H "Authorization: Bearer abcdef123456" "https://example.test/?token=tok_secret_value" ${"x".repeat(220)}`
  tracker.recordTool("foc-1", 1_000, "bash", { command: secretCommand })
  assert.equal(tracker.pendingTools("foc-1"), 1)
  tracker.toolEnd("foc-1", 1_000 + 37 * 60_000, "bash")
  assert.equal(tracker.pendingTools("foc-1"), 0)
  const lastTool = tracker.lastTool("foc-1")
  assert.ok(lastTool)
  assert.equal(lastTool.toolName, "bash")
  assert.equal(lastTool.running, false)
  assert.equal(lastTool.durationMs, 37 * 60_000)
  assert.doesNotMatch(lastTool.summary, /abcdef123456|tok_secret_value/u)
  assert.match(lastTool.summary, /Authorization: \*\*\*/u)
  assert.match(lastTool.summary, /token=\*\*\*/u)
  assert.match(lastTool.summary, /截断/u)
  const text = stalledNoticeText("foc-1", 20 * 60_000, 900_000, 4, lastTool)
  assert.match(text, /无任何新进展（step 停在 4）/u)
  assert.match(text, /stall 阈值 15 分钟/u)
  assert.match(text, /最后工具：bash（运行 37 分钟）：curl -H/u)
  assert.match(text, /focus_message\(mode=redirect\)/u)
  const legacy = stalledNoticeText("foc-2", 20 * 60_000, 900_000, 4)
  assert.match(legacy, /无任何新进展（step 停在 4）/u)
  assert.doesNotMatch(legacy, /最后工具/u)
})

function replayingRuntime(base: FakeFocusActorRuntime, backlog: readonly FocusActorEvent[]): FocusActorRuntime {
  return {
    async open(spec) {
      return await base.open(spec)
    },
    async attach(focusId) {
      const handle = await base.attach(focusId)
      if (handle === undefined) return undefined
      return {
        focusId: handle.focusId,
        send: (message) => handle.send(message),
        abort: (reason) => handle.abort(reason),
        hibernate: () => handle.hibernate(),
        status: () => handle.status(),
        usage: () => handle.usage(),
        onEvent: (listener) => {
          for (const event of backlog) listener(event)
          return handle.onEvent(listener)
        },
      }
    },
    async listActive() {
      return await base.listActive()
    },
    async close() {
      await base.close()
    },
  }
}

test("reattach replay keeps a pending tool and reports its command after it returns", async () => {
  const clock = fakeClock()
  const h = harness(clock)
  try {
    let emitFn: ((kind: FocusActorEvent["kind"], data?: Record<string, unknown>) => void) | undefined
    const gate = new Promise<void>(() => undefined)
    h.runtime.setDefaultScript((_id, _message, emit) => {
      emitFn = emit
      return gate
    })
    const focus = await h.service.openFocus({ title: "replay", goal: "keep pending tool", stages: ["计划", "实现", "验收"] })
    assert.ok(emitFn)
    clock.advance(16 * 60_000)
    const backlog: FocusActorEvent[] = [
      {
        focusId: focus.id,
        seq: 999,
        kind: "tool_call",
        at: clock.now().toISOString(),
        data: { toolCallId: "t-stuck", toolName: "bash", args: { command: "grep -rn pending src/focus" } },
      },
    ]
    const notices2: FocusNotice[] = []
    const service2 = createFocusActorService({
      db: h.db,
      agentHome: h.home,
      defaultWorkspace: "/workspace",
      runtime: replayingRuntime(h.runtime, backlog),
      guardrails: h.guardrails,
      verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
      dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
      readSubagents: () => [],
      stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
      autoSettleOnIdle: false,
      now: clock.now,
      onNotice: (notice) => {
        notices2.push(notice)
      },
    })
    await service2.reattachActive()
    clock.advance(20 * 60_000)
    service2.sweepStalled(900_000)
    assert.equal(stalledNotices(notices2).length, 0, "replayed pending tool suppresses the stall")
    emitFn("tool_result", { toolCallId: "t-stuck", toolName: "bash" })
    clock.advance(15 * 60_000 + 1)
    service2.sweepStalled(900_000)
    const stalled = stalledNotices(notices2)
    assert.equal(stalled.length, 1)
    assert.match(stalled[0]?.text ?? "", /最后工具：bash（运行 \d+ 分钟）：grep -rn pending src\/focus/u)
  } finally {
    h.close()
  }
})

test("a restarted service does not alarm from the stale database updatedAt", async () => {
  const clock = fakeClock()
  const h = harness(clock)
  try {
    const gate = new Promise<void>(() => undefined)
    h.runtime.setDefaultScript(() => gate)
    const focus = await h.service.openFocus({ title: "reattach", goal: "keep running", stages: ["计划", "实现", "验收"] })
    clock.advance(40 * 60_000)
    const notices2: FocusNotice[] = []
    const service2 = createFocusActorService({
      db: h.db,
      agentHome: h.home,
      defaultWorkspace: "/workspace",
      runtime: h.runtime,
      guardrails: h.guardrails,
      verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
      dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
      readSubagents: () => [],
      stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
      autoSettleOnIdle: false,
      now: clock.now,
      onNotice: (notice) => {
        notices2.push(notice)
      },
    })
    service2.sweepStalled(900_000)
    assert.equal(stalledNotices(notices2).length, 0, "nothing observed yet")
    await service2.reattachActive()
    service2.sweepStalled(900_000)
    assert.equal(stalledNotices(notices2).length, 0, "reattach seeds activity, stale updatedAt is ignored")
    clock.advance(15 * 60_000 + 1)
    service2.sweepStalled(900_000)
    assert.equal(stalledNotices(notices2).length, 1)
    assert.equal(stalledNotices(notices2)[0]?.focusId, focus.id)
  } finally {
    h.close()
  }
})
