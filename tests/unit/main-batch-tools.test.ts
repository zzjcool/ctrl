import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import {
  FOCUS_DROP_BATCH_LIMIT,
  FOCUS_INSPECT_BATCH_LIMIT,
  FOCUS_OPEN_BATCH_LIMIT,
  FOCUS_OPEN_BATCH_LIMIT_HARD,
  createMainFocusTools,
} from "../../src/focus/main-tools.ts"
import { createMainRoleCapabilityTools } from "../../src/focus/main-role-capability-tools.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { planNoticeReport } from "../../src/kernel/queue/inbox.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { readJob, writeJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { actorViewPatch } from "../../src/server/focus-actor-routes.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  service: ReturnType<typeof createFocusActorService>
  roles: ReturnType<typeof createRoleService>
  capabilities: ReturnType<typeof createCapabilityService>
  tools: ToolSpec[]
  home: string
  tool(name: string): ToolSpec
  open(title: string, stages?: string[]): Promise<string>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-main-batch-tools-"))
  const config = resolveFocusPiConfig({ ctrlRoot: home, env: {} })
  ensureCtrlPiAgentDir(config)
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  const roles = createRoleService({ db, config })
  const capabilities = createCapabilityService({ db, config })
  const tools = createMainFocusTools(service)
  return {
    db,
    service,
    roles,
    capabilities,
    tools,
    home,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
    async open(title, stages) {
      const focus = await service.openFocus({ title, goal: `${title} goal`, stages: stages ?? ["计划", "实现"] })
      return focus.id
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function focusIdsIn(output: string): string[] {
  return [...output.matchAll(/opened focus (\S+?):/gu)].map((match) => match[1] ?? "")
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

function findTool(tools: ToolSpec[], name: string): ToolSpec {
  const tool = tools.find((candidate) => candidate.name === name)
  assert.ok(tool !== undefined, `missing tool ${name}`)
  return tool
}

function seedJob(home: string, id: string, extra: Partial<Parameters<typeof writeJobMeta>[1]> = {}): void {
  writeJobMeta(home, {
    id,
    task: `task ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 0,
    ...extra,
  })
}

test("focus_open items opens several independent focuses in one call", async () => {
  const h = harness()
  try {
    const result = await h.tool("focus_open").execute(
      {
        items: [
          { title: "first", goal: "do first", stages: ["计划", "实现"] },
          { title: "second", goal: "do second", stages: ["调研", "验收"], token_budget: 300 },
        ],
      },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 2 focus_open: 2 ok, 0 failed/u)
    const ids = focusIdsIn(result.output)
    assert.equal(ids.length, 2)
    const first = getActorFocus(h.db, ids[0] ?? "")
    const second = getActorFocus(h.db, ids[1] ?? "")
    assert.equal(first?.title, "first")
    assert.deepEqual(first?.stages, ["计划", "实现"])
    assert.equal(second?.title, "second")
    assert.equal(second?.tokenBudget, 300)
  } finally {
    h.close()
  }
})

test("focus_open items validates every item before opening any focus", async () => {
  const h = harness()
  try {
    const missing = await h.tool("focus_open").execute(
      {
        items: [
          { title: "valid", goal: "would open", stages: ["计划", "实现"] },
          { title: "no stages", goal: "must reject" },
        ],
      },
      CTX,
    )
    assert.equal(missing.ok, false)
    assert.match(missing.output, /items\[1\].*stages 必填/u)
    assert.equal(h.service.inspectFocus().length, 0, "an invalid item opens no focus at all")
    const badStages = await h.tool("focus_open").execute(
      {
        items: [
          { title: "valid", goal: "would open", stages: ["计划", "实现"] },
          { title: "bad stages", goal: "must reject", stages: ["single"] },
        ],
      },
      CTX,
    )
    assert.equal(badStages.ok, false)
    assert.match(badStages.output, /valid stages/u)
    assert.equal(h.service.inspectFocus().length, 0)
  } finally {
    h.close()
  }
})

test("focus_open rejects mixed single fields with items and batch overflow", async () => {
  const h = harness()
  try {
    const mixed = await h.tool("focus_open").execute(
      {
        title: "single",
        goal: "mixed",
        stages: ["计划", "实现"],
        items: [{ title: "batch", goal: "mixed", stages: ["计划", "实现"] }],
      },
      CTX,
    )
    assert.equal(mixed.ok, false)
    assert.match(mixed.output, /either single-focus fields or items, not both/u)
    const overflowCount = FOCUS_OPEN_BATCH_LIMIT_HARD + 1
    const overflowItems = Array.from({ length: overflowCount }, (_, index) => ({
      title: `job-${index}`,
      goal: `goal-${index}`,
      stages: ["计划", "实现"],
    }))
    const overflow = await h.tool("focus_open").execute({ items: overflowItems }, CTX)
    assert.equal(overflow.ok, false, overflow.output)
    assert.ok(overflow.output.includes(`items 收到 当前 ${overflowCount} 项，超过上限（提示上限 ${FOCUS_OPEN_BATCH_LIMIT} 项，实际可接受至 ${FOCUS_OPEN_BATCH_LIMIT_HARD} 项；超出 1 项）`), overflow.output)
    assert.ok(overflow.output.includes(`has ${overflowCount} entries, hint max ${FOCUS_OPEN_BATCH_LIMIT}, hard max ${FOCUS_OPEN_BATCH_LIMIT_HARD}`), overflow.output)
    assert.ok(overflow.output.includes(`每批 ≤${FOCUS_OPEN_BATCH_LIMIT} 个`), overflow.output)
    assert.ok(overflow.output.includes(`容错上限 ${FOCUS_OPEN_BATCH_LIMIT_HARD} 个`), overflow.output)
    assert.equal(h.service.inspectFocus().length, 0)
    for (const count of [FOCUS_OPEN_BATCH_LIMIT + 1, FOCUS_OPEN_BATCH_LIMIT_HARD]) {
      const buffered = await h.tool("focus_open").execute(
        {
          items: Array.from({ length: count }, (_, index) => ({
            title: `buffered-${count}-${index}`,
            goal: `goal-${count}-${index}`,
            stages: ["计划", "实现"],
          })),
        },
        CTX,
      )
      assert.equal(buffered.ok, true, buffered.output)
      assert.match(buffered.output, new RegExp(`batch ${count} focus_open: ${count} ok, 0 failed`, "u"))
    }
    assert.equal(h.service.inspectFocus().length, FOCUS_OPEN_BATCH_LIMIT + 1 + FOCUS_OPEN_BATCH_LIMIT_HARD)
  } finally {
    h.close()
  }
})

test("focus_open items isolates a per-item failure from the rest of the batch", async () => {
  const h = harness()
  try {
    const result = await h.tool("focus_open").execute(
      {
        items: [
          { title: "good", goal: "open me", stages: ["计划", "实现"] },
          { title: "bad role", goal: "fail me", stages: ["计划", "实现"], role: "ghost-role" },
        ],
      },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 2 focus_open: 1 ok, 1 failed/u)
    assert.match(result.output, /#2 failed: role not found: ghost-role/u)
    assert.equal(h.service.inspectFocus().length, 1)
  } finally {
    h.close()
  }
})

test("focus_inspect focus_ids reads a subset and reports missing ids", async () => {
  const h = harness()
  try {
    const first = await h.open("first")
    const second = await h.open("second")
    const third = await h.open("third")
    const inspect = h.tool("focus_inspect")
    const subset = await inspect.execute({ focus_ids: [first, third, "foc-missing"] }, CTX)
    assert.equal(subset.ok, true, subset.output)
    const parsed = JSON.parse(subset.output) as { focuses: Array<{ id: string }>; missing?: string[] }
    assert.deepEqual(
      parsed.focuses.map((item) => item.id).sort(),
      [first, third].sort(),
    )
    assert.deepEqual(parsed.missing, ["foc-missing"])
    assert.equal(parsed.focuses.some((item) => item.id === second), false)
    const allMissing = await inspect.execute({ focus_ids: ["foc-missing"] }, CTX)
    assert.equal(allMissing.ok, false)
    assert.match(allMissing.output, /not found/u)
    const overflow = Array.from({ length: FOCUS_INSPECT_BATCH_LIMIT + 1 }, (_, index) => `foc-${index}`)
    const rejected = await inspect.execute({ focus_ids: overflow }, CTX)
    assert.equal(rejected.ok, false)
    assert.match(rejected.output, new RegExp(`at most ${FOCUS_INSPECT_BATCH_LIMIT}`, "u"))
  } finally {
    h.close()
  }
})

test("focus_drop focus_ids drops several focuses and isolates partial failure", async () => {
  const h = harness()
  try {
    const first = await h.open("first")
    const second = await h.open("second")
    const keep = await h.open("keep")
    const drop = h.tool("focus_drop")
    const result = await drop.execute(
      { focus_ids: [first, "foc-missing", second], reason: "batch cleanup" },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 3 focus_drop: 2 ok, 1 failed/u)
    assert.match(result.output, new RegExp(`#1 ok dropped focus ${first}: batch cleanup`, "u"))
    assert.match(result.output, /#2 failed: focus foc-missing not found/u)
    assert.equal(getActorFocus(h.db, first)?.actorState, "dropped")
    assert.equal(getActorFocus(h.db, second)?.actorState, "dropped")
    assert.equal(getActorFocus(h.db, keep)?.actorState, "active")
    const overflow = Array.from({ length: FOCUS_DROP_BATCH_LIMIT + 1 }, (_, index) => `foc-${index}`)
    const rejected = await drop.execute({ focus_ids: overflow, reason: "too many" }, CTX)
    assert.equal(rejected.ok, false)
    assert.match(rejected.output, new RegExp(`at most ${FOCUS_DROP_BATCH_LIMIT}`, "u"))
  } finally {
    h.close()
  }
})

test("job_status ids renders multiple jobs and reports a missing id", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-main-batch-jobs-"))
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createJobTools({ runner, agentHome: home })
    const status = findTool(tools, "job_status")
    const first = "20260101T000000Z-aaaaaa"
    const second = "20260101T000001Z-bbbbbb"
    const missing = "20260101T000002Z-cccccc"
    seedJob(home, first, { task: "first task", exitedAt: "2026-01-01T00:00:02.000Z", code: 0 })
    seedJob(home, second, { task: "second task", exitedAt: "2026-01-01T00:00:03.000Z", code: 0 })
    const result = await status.execute({ ids: [first, second, missing] }, CTX)
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 3 job_status: 2 ok, 1 failed/u)
    assert.ok(result.output.includes(`#1 ${first}`))
    assert.ok(result.output.includes("task: first task"))
    assert.ok(result.output.includes(`task: second task`))
    assert.match(result.output, new RegExp(`#3 ${missing} failed: no such job: ${missing}`, "u"))
    const single = await status.execute({ id: missing }, CTX)
    assert.equal(single.ok, false)
    assert.equal(single.output, `no such job: ${missing}`)
    const listed = await status.execute({}, CTX)
    assert.equal(listed.ok, true)
    assert.ok(listed.output.includes(first))
    assert.ok(listed.output.includes(second))
  } finally {
    rmTreeSync(home)
  }
})

test("job_stop ids stops several jobs and isolates partial failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-main-batch-stop-"))
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createJobTools({ runner, agentHome: home })
    const stop = findTool(tools, "job_stop")
    const first = "20260101T000000Z-aaaaaa"
    const second = "20260101T000001Z-bbbbbb"
    const missing = "20260101T000002Z-cccccc"
    seedJob(home, first, { queuedAt: 1_700_000_000_000, startedAt: undefined, model: "", thinking: "" })
    seedJob(home, second, { queuedAt: 1_700_000_000_001, startedAt: undefined, model: "", thinking: "" })
    const result = await stop.execute({ ids: [first, missing, second] }, CTX)
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 3 job_stop: 2 ok, 1 failed/u)
    assert.match(result.output, new RegExp(`#1 ${first} ok:`, "u"))
    assert.match(result.output, new RegExp(`#2 ${missing} failed: no such job: ${missing}`, "u"))
    assert.match(result.output, new RegExp(`#3 ${second} ok:`, "u"))
    assert.equal(readJob(home, first)?.state, "killed")
    assert.equal(readJob(home, second)?.state, "killed")
    const overflow = Array.from({ length: 17 }, (_, index) => `20260101T000000Z-${String(index).padStart(6, "0")}`)
    const rejected = await stop.execute({ ids: overflow }, CTX)
    assert.equal(rejected.ok, false)
    assert.match(rejected.output, /at most 16/u)
  } finally {
    rmTreeSync(home)
  }
})

test("role_capability stays sequential because it writes state", () => {
  const h = harness()
  try {
    const tools = createMainRoleCapabilityTools(h.capabilities, h.roles)
    assert.deepEqual(tools.map((tool) => tool.name), ["role_capability"])
    const tool = findTool(tools, "role_capability")
    assert.notEqual(tool.parallel, true)
  } finally {
    h.close()
  }
})

test("notice report rules name the current focus and job tools only", () => {
  const plan = planNoticeReport([
    {
      id: "e1",
      seq: 7,
      ts: "2026-01-01T00:00:00.000Z",
      focusId: "foc-1",
      kind: "failed",
      title: "failed job",
      summary: "the worker failed",
    },
  ])
  assert.ok(plan?.report !== undefined)
  const text = plan.report.text
  assert.match(text, /focus_inspect/u)
  assert.match(text, /focus_message/u)
  assert.match(text, /focus_update/u)
  assert.match(text, /ids/u)
  assert.match(text, /focus_ids/u)
  for (const retired of ["focus_list", "focus_amend", "focus_set"]) {
    assert.equal(text.includes(retired), false, `${retired} is retired from the notice rules`)
  }
})

test("focus_open key reuses a live focus instead of creating a duplicate", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const first = await open.execute(
      { title: "runnel ui", goal: "first pass", stages: ["计划", "实现"], key: "runnel-ui-a" },
      CTX,
    )
    assert.equal(first.ok, true, first.output)
    const firstId = first.output.match(/opened focus (\S+?):/u)?.[1]
    assert.ok(firstId)
    const second = await open.execute(
      { title: "duplicate", goal: "second pass", stages: ["计划", "实现"], key: "runnel-ui-a" },
      CTX,
    )
    assert.equal(second.ok, true, second.output)
    assert.match(
      second.output,
      new RegExp(`reused existing focus ${firstId}: runnel ui \\(state: active, key: runnel-ui-a\\)`, "u"),
    )
    assert.equal(h.service.listFocusRecords().length, 1)
    assert.equal(getActorFocus(h.db, firstId ?? "")?.key, "runnel-ui-a")
  } finally {
    h.close()
  }
})

test("focus_open depends_on queues downstream work until prerequisites land done", async () => {
  const h = harness()
  try {
    const prerequisite = await h.open("prerequisite")
    const opened = await h.tool("focus_open").execute(
      { title: "downstream", goal: "wait for upstream", stages: ["计划", "实现"], depends_on: [prerequisite] },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const queuedId = opened.output.match(/queued focus (\S+?): downstream/u)?.[1]
    assert.ok(queuedId, opened.output)
    assert.match(opened.output, new RegExp(`waiting on ${prerequisite}`, "u"))
    const record = getActorFocus(h.db, queuedId ?? "")
    assert.equal(record?.actorState, "queued")
    assert.deepEqual(record?.dependsOn, [prerequisite])
  } finally {
    h.close()
  }
})

test("focus_open items runs a multi-wave key and depends_on DAG in one call", async () => {
  const h = harness()
  try {
    const result = await h.tool("focus_open").execute(
      {
        items: [
          { title: "wave2A", goal: "work a", stages: ["计划", "实现"], key: "pkg-a" },
          { title: "wave2B", goal: "work b", stages: ["计划", "实现"], key: "pkg-b" },
          {
            title: "wave3",
            goal: "integrate",
            stages: ["计划", "实现"],
            key: "pkg-int",
            depends_on: ["pkg-a", "pkg-b"],
          },
        ],
      },
      CTX,
    )
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /batch 3 focus_open: 3 ok, 0 failed/u)
    const ids = focusIdsIn(result.output)
    assert.equal(ids.length, 2, result.output)
    const idA = ids[0] ?? ""
    const idB = ids[1] ?? ""
    assert.equal(getActorFocus(h.db, idA)?.actorState, "active")
    assert.equal(getActorFocus(h.db, idB)?.actorState, "active")
    const queuedId = result.output.match(/queued focus (\S+?): wave3/u)?.[1]
    assert.ok(queuedId, result.output)
    assert.match(result.output, new RegExp(`waiting on ${idA}, ${idB}`, "u"))
    assert.equal(getActorFocus(h.db, queuedId ?? "")?.actorState, "queued")
    assert.deepEqual(getActorFocus(h.db, queuedId ?? "")?.dependsOn, [idA, idB])
    const view = actorViewPatch(h.db, queuedId ?? "")
    assert.equal(view.key, "pkg-int")
    assert.deepEqual(view.dependsOn, [idA, idB])
    assert.deepEqual(view.waitingOn, [idA, idB])
    const doneA = await h.service.completeFocusByHuman(idA, "A done")
    assert.equal(doneA.ok, true)
    assert.equal(getActorFocus(h.db, queuedId ?? "")?.actorState, "queued")
    assert.deepEqual(actorViewPatch(h.db, queuedId ?? "").waitingOn, [idB])
    const doneB = await h.service.completeFocusByHuman(idB, "B done")
    assert.equal(doneB.ok, true)
    await waitFor(() => getActorFocus(h.db, queuedId ?? "")?.actorState === "active", "wave3 to auto-start")
    assert.equal(getActorFocus(h.db, queuedId ?? "")?.actorState, "active")
  } finally {
    h.close()
  }
})

test("focus_update depends_on empty array clears dependencies and promotes a queued focus", async () => {
  const h = harness()
  try {
    const prerequisite = await h.open("prerequisite")
    const opened = await h.tool("focus_open").execute(
      { title: "waiting", goal: "needs promote", stages: ["计划", "实现"], depends_on: [prerequisite] },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const queuedId = opened.output.match(/queued focus (\S+?): waiting/u)?.[1]
    assert.ok(queuedId, opened.output)
    assert.equal(getActorFocus(h.db, queuedId ?? "")?.actorState, "queued")
    const updated = await h.tool("focus_update").execute(
      { focus_id: queuedId, depends_on: [] },
      CTX,
    )
    assert.equal(updated.ok, true, updated.output)
    assert.match(updated.output, new RegExp(`updated focus ${queuedId}`, "u"))
    await waitFor(() => getActorFocus(h.db, queuedId ?? "")?.actorState === "active", "promoted focus to start")
    assert.equal(getActorFocus(h.db, queuedId ?? "")?.dependsOn, undefined)
  } finally {
    h.close()
  }
})
