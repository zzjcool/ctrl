import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { createActorFocus, getActorFocus, updateActorFocusStage } from "../../src/memory/focus-actor-ledger.ts"
import { SCHEMA_VERSION, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH, FOCUS_STAGE_MAX_STAGES, FOCUS_STAGE_MAX_STAGES_HARD, FOCUS_STAGE_MIN_STAGES, FOCUS_STAGE_TOOL_NAME } from "../../src/focus/stage.ts"
import { createRemoteFocusTools } from "../../src/runtime/focus-tool-bridge.ts"
import { actorViewPatch } from "../../src/server/focus-actor-routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface StageHarness {
  db: ReturnType<typeof openMemoryDb>
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  home: string
  setNow(value: string): void
  open(title: string): Promise<string>
  tool(focusId: string, name: string): ToolSpec
  stage(focusId: string, args: Record<string, unknown>): Promise<ToolResult>
  close(): void
}

function harness(): StageHarness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-stage-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  let now = "2026-01-01T00:00:00.000Z"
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
    now: () => new Date(now),
  })
  const tools = (focusId: string): ToolSpec[] => service.createToolsForFocus(focusId)
  const findTool = (focusId: string, name: string): ToolSpec => {
    const found = tools(focusId).find((entry) => entry.name === name)
    assert.ok(found, `missing focus tool ${name}`)
    return found
  }
  return {
    db,
    service,
    runtime,
    home,
    setNow(value) {
      now = value
    },
    async open(title) {
      const focus = await service.openFocus({ title, goal: `${title} goal`, stages: ["初始", "结束"] })
      return focus.id
    },
    tool: findTool,
    async stage(focusId, args) {
      return await findTool(focusId, "focus_stage").execute(args, CTX)
    },
    close() {
      service.close()
      db.close()
      rmTreeSync(home)
    },
  }
}

function stagePayload(result: ToolResult): Record<string, unknown> {
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output) as Record<string, unknown>
}

test("focus_stage sets ordered stages, switches current and advances with persisted updates", async () => {
  const h = harness()
  try {
    const id = await h.open("stages")
    h.setNow("2026-01-02T03:04:05.000Z")
    const first = stagePayload(await h.stage(id, { stages: ["  调研  ", "实现", "验收"] }))
    assert.deepEqual(first, {
      stages: ["调研", "实现", "验收"],
      current: "调研",
      index: 1,
      total: 3,
      progress: "1/3 调研",
    })
    let record = getActorFocus(h.db, id)
    assert.deepEqual(record?.stages, ["调研", "实现", "验收"])
    assert.equal(record?.stageCurrent, "调研")
    assert.equal(record?.updatedAt, "2026-01-02T03:04:05.000Z")
    h.setNow("2026-01-03T00:00:00.000Z")
    const second = stagePayload(await h.stage(id, { current: "实现" }))
    assert.equal(second.current, "实现")
    assert.equal(second.index, 2)
    assert.equal(second.progress, "2/3 实现")
    record = getActorFocus(h.db, id)
    assert.equal(record?.stageCurrent, "实现")
    assert.equal(record?.updatedAt, "2026-01-03T00:00:00.000Z")
    const third = stagePayload(await h.stage(id, { advance: true }))
    assert.equal(third.current, "验收")
    assert.equal(third.index, 3)
    assert.equal(third.progress, "3/3 验收")
    const atLast = await h.stage(id, { advance: true })
    assert.equal(atLast.ok, false)
    assert.match(atLast.output, /already at last stage: 3\/3 验收/u)
  } finally {
    h.close()
  }
})

test("focus_stage replacement keeps the current name or its index and falls back to first", async () => {
  const h = harness()
  try {
    const id = await h.open("replace")
    await h.stage(id, { stages: ["调研", "实现", "验收"] })
    await h.stage(id, { current: "实现" })
    const renamed = stagePayload(await h.stage(id, { stages: ["设计", "编码", "上线"] }))
    assert.equal(renamed.current, "编码")
    assert.equal(renamed.index, 2)
    const kept = stagePayload(await h.stage(id, { stages: ["发布", "编码", "归档"] }))
    assert.equal(kept.current, "编码")
    assert.equal(kept.index, 2)
    await h.stage(id, { current: "归档" })
    const overflow = stagePayload(await h.stage(id, { stages: ["收尾", "复盘"] }))
    assert.equal(overflow.current, "收尾")
    assert.equal(overflow.index, 1)
    const withExplicit = stagePayload(await h.stage(id, { stages: ["甲", "乙"], current: "乙" }))
    assert.equal(withExplicit.current, "乙")
    assert.equal(withExplicit.progress, "2/2 乙")
  } finally {
    h.close()
  }
})

test("focus_stage rejects invalid stage lists with constraints and valid-stage errors", async () => {
  const h = harness()
  try {
    const id = await h.open("invalid")
    await h.stage(id, { stages: ["调研", "验收"] })
    const tooManyStages = Array.from({ length: FOCUS_STAGE_MAX_STAGES_HARD + 1 }, (_, index) => `阶段${index}`)
    const tooLongStage = "限".repeat(FOCUS_STAGE_MAX_NAME_HARD + 1)
    const invalid: Array<Record<string, unknown>> = [
      { stages: ["只有一个"] },
      { stages: tooManyStages },
      { stages: ["好", tooLongStage] },
      { stages: ["好", "a*b"] },
      { stages: ["好", "a_b"] },
      { stages: ["好", "a`b"] },
      { stages: ["好", "a#b"] },
      { stages: ["好", "a[b"] },
      { stages: ["好", "a>b"] },
      { stages: ["好", "a|b"] },
      { stages: ["好", "a~b"] },
      { stages: ["好", "好"] },
      { stages: ["好", "   "] },
      { stages: ["好", "a\nb"] },
    ]
    for (const args of invalid) {
      const result = await h.stage(id, args)
      assert.equal(result.ok, false, JSON.stringify(args))
      assert.match(result.output, new RegExp(`${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES}`, "u"))
      assert.match(result.output, new RegExp(`1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters`, "u"))
      assert.match(result.output, new RegExp(`≤${FOCUS_STAGE_MAX_NAME_LENGTH}`, "u"))
      assert.match(result.output, /markdown/u)
      assert.match(result.output, /valid stages/u)
    }
    const record = getActorFocus(h.db, id)
    assert.deepEqual(record?.stages, ["调研", "验收"])
  } finally {
    h.close()
  }
})

test("focus_stage schema and validation errors spell out nominal stage limits and hard fixes", async () => {
  const h = harness()
  try {
    const id = await h.open("actionable")
    const tool = h.tool(id, "focus_stage")
    const properties = tool.parameters.properties as Record<string, Record<string, unknown>>
    const description = `${tool.description} ${String(properties.stages?.description ?? "")}`
    assert.match(description, new RegExp(`${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES}`, "u"))
    assert.match(description, new RegExp(`1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters`, "u"))
    assert.match(description, /中文每字算 1/u)
    assert.match(description, /查现状\/改代码\/验证上线\/回报/u)
    assert.doesNotMatch(description, /验证上线\/报告/u)
    assert.match(description, /合并/u)
    const longName = "查".repeat(FOCUS_STAGE_MAX_NAME_HARD + 1)
    const long = await h.stage(id, { stages: ["查现状", longName] })
    assert.equal(long.ok, false, long.output)
    assert.match(long.output, /stages\[1\].*第 2 项/u)
    assert.ok(long.output.includes(longName), long.output)
    assert.ok(long.output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), long.output)
    assert.ok(long.output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), long.output)
    assert.ok(long.output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), long.output)
    assert.ok(long.output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), long.output)
    assert.match(long.output, /查接口现状/u)
    const countOver = FOCUS_STAGE_MAX_STAGES_HARD + 1
    const many = await h.stage(id, {
      stages: Array.from({ length: countOver }, (_, index) => `阶段${index}`),
    })
    assert.equal(many.ok, false, many.output)
    assert.ok(many.output.includes(`stages 收到 当前 ${countOver} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), many.output)
    assert.ok(many.output.includes(`has ${countOver} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), many.output)
    assert.ok(many.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), many.output)
    assert.match(many.output, /合并相近阶段/u)
    const duplicate = await h.stage(id, { stages: ["调研", "调研"] })
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.output, /stages\[1\].*duplicates/u)
    assert.match(duplicate.output, /不重复的短名/u)
  } finally {
    h.close()
  }
})

test("focus_stage accepts names and counts through the hard buffer and rejects hard+1 at the boundary", async () => {
  const h = harness()
  try {
    const id = await h.open("boundary")
    const atNominal = "查tdmq-cloud 1.8 限流配置验证报告"
    const overNominal = `${atNominal}!`
    const atHard = `${atNominal}${"验".repeat(FOCUS_STAGE_MAX_NAME_HARD - Array.from(atNominal).length)}`
    const overHard = `${atHard}!`
    assert.equal(Array.from(atNominal).length, FOCUS_STAGE_MAX_NAME_LENGTH)
    assert.equal(Array.from(overNominal).length, FOCUS_STAGE_MAX_NAME_LENGTH + 1)
    assert.equal(Array.from(atHard).length, FOCUS_STAGE_MAX_NAME_HARD)
    assert.equal(Array.from(overHard).length, FOCUS_STAGE_MAX_NAME_HARD + 1)
    const acceptedNominal = stagePayload(await h.stage(id, { stages: ["查tdmq-cloud 1.8", atNominal] }))
    assert.deepEqual(acceptedNominal.stages, ["查tdmq-cloud 1.8", atNominal])
    const emojiAtLimit = `${"查".repeat(23)}😀`
    assert.equal(Array.from(emojiAtLimit).length, FOCUS_STAGE_MAX_NAME_LENGTH)
    const emojiAccepted = await h.stage(id, { stages: ["查现状", emojiAtLimit] })
    assert.equal(emojiAccepted.ok, true, emojiAccepted.output)
    const buffered = stagePayload(await h.stage(id, { stages: ["查现状", overNominal] }))
    assert.deepEqual(buffered.stages, ["查现状", overNominal])
    const atHardAccepted = stagePayload(await h.stage(id, { stages: ["查现状", atHard] }))
    assert.deepEqual(atHardAccepted.stages, ["查现状", atHard])
    const rejected = await h.stage(id, { stages: ["查现状", overHard] })
    assert.equal(rejected.ok, false, rejected.output)
    assert.match(rejected.output, /stages\[1\].*第 2 项/u)
    assert.ok(rejected.output.includes(overHard), rejected.output)
    assert.ok(rejected.output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), rejected.output)
    assert.ok(rejected.output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), rejected.output)
    assert.ok(rejected.output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), rejected.output)
    assert.ok(rejected.output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), rejected.output)
    assert.match(rejected.output, /查接口现状/u)
    assert.match(rejected.output, /合并相近阶段/u)
    assert.deepEqual(getActorFocus(h.db, id)?.stages, ["查现状", atHard])

    for (const count of [FOCUS_STAGE_MAX_STAGES + 1, FOCUS_STAGE_MAX_STAGES_HARD]) {
      const stages = Array.from({ length: count }, (_, index) => `阶段${index}`)
      const accepted = stagePayload(await h.stage(id, { stages }))
      assert.equal((accepted.stages as string[]).length, count)
    }
    const countOver = FOCUS_STAGE_MAX_STAGES_HARD + 1
    const rejectedCount = await h.stage(id, {
      stages: Array.from({ length: countOver }, (_, index) => `阶段${index}`),
    })
    assert.equal(rejectedCount.ok, false, rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`stages 收到 当前 ${countOver} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`has ${countOver} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), rejectedCount.output)
    assert.match(rejectedCount.output, /合并相近阶段/u)
  } finally {
    h.close()
  }
})

test("focus_stage validates current, advance, conflicts, unknown keys and missing stages", async () => {
  const h = harness()
  try {
    const emptyId = "foc-stage-empty"
    createActorFocus(h.db, {
      id: emptyId,
      title: "empty",
      goal: "empty goal",
      cwd: "/workspace",
      sessionDir: join(h.home, "focus", emptyId, "pi"),
      checks: [],
      deployRequired: false,
      now: "2026-01-01T00:00:00.000Z",
    })
    const noStages = await h.stage(emptyId, { advance: true })
    assert.equal(noStages.ok, false)
    assert.match(noStages.output, /no stages configured/u)
    const noCurrent = await h.stage(emptyId, { current: "调研" })
    assert.equal(noCurrent.ok, false)
    assert.match(noCurrent.output, /valid stages/u)
    const missing = await h.stage(emptyId, {})
    assert.equal(missing.ok, false)
    assert.match(missing.output, /at least one/u)
    const conflict = await h.stage(emptyId, { current: "调研", advance: false })
    assert.equal(conflict.ok, false)
    assert.match(conflict.output, /mutually exclusive/u)
    const unknown = await h.stage(emptyId, { stages: ["甲", "乙"], nope: 1 })
    assert.equal(unknown.ok, false)
    assert.match(unknown.output, /unexpected parameter\(s\): nope/u)
    const badAdvance = await h.stage(emptyId, { advance: "yes" })
    assert.equal(badAdvance.ok, false)
    assert.match(badAdvance.output, /advance must be a boolean/u)
    const id = await h.open("current")
    await h.stage(id, { stages: ["调研", "实现"] })
    const badCurrent = await h.stage(id, { current: "不存在" })
    assert.equal(badCurrent.ok, false)
    assert.match(badCurrent.output, /valid stages: 调研, 实现/u)
  } finally {
    h.close()
  }
})

test("done and dropped align stageCurrent to the last stage while waiting_human keeps last-known", async () => {
  const h = harness()
  try {
    const doneId = await h.open("done")
    await h.stage(doneId, { stages: ["调研", "实现", "验收"] })
    h.setNow("2026-02-01T00:00:00.000Z")
    const done = await h.service.completeFocusByHuman(doneId, "finished")
    assert.equal(done.ok, true, done.ok ? "" : done.error)
    assert.equal(getActorFocus(h.db, doneId)?.stageCurrent, "验收")
    const doneRow = h.db.prepare("SELECT stage_current, stages FROM focus WHERE id = ?").get(doneId)
    assert.equal(doneRow?.stage_current, "验收")
    assert.deepEqual(JSON.parse(String(doneRow?.stages)), ["调研", "实现", "验收"])
    const droppedId = await h.open("dropped")
    await h.stage(droppedId, { stages: ["计划", "收尾"] })
    const dropped = await h.service.dropFocus(droppedId, "not needed", "human")
    assert.equal(dropped.ok, true, dropped.ok ? "" : dropped.error)
    assert.equal(getActorFocus(h.db, droppedId)?.stageCurrent, "收尾")
    const waitingId = await h.open("waiting")
    await h.stage(waitingId, { stages: ["计划", "实现", "收尾"] })
    const asked = await h.tool(waitingId, "focus_ask_user").execute({ question: "继续吗?" }, CTX)
    assert.equal(asked.ok, true, asked.output)
    assert.equal(getActorFocus(h.db, waitingId)?.actorState, "waiting_human")
    assert.equal(getActorFocus(h.db, waitingId)?.stageCurrent, "计划")
    const active = await h.service.reopenFocus(waitingId)
    assert.equal(active.ok, true, active.ok ? "" : active.error)
    assert.equal(getActorFocus(h.db, waitingId)?.stageCurrent, "计划")
  } finally {
    h.close()
  }
})

test("legacy database upgrades missing stage columns and retains stages after reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-focus-stage-migrate-"))
  const file = join(dir, "memory.db")
  let db: ReturnType<typeof openMemoryDb> | undefined
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    legacy.exec(
      "CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, title TEXT, state TEXT, updated_at TEXT, source TEXT, " +
        "repo TEXT, cwd TEXT, session_dir TEXT, checks TEXT, deploy_required INTEGER NOT NULL DEFAULT 0, " +
        "token_budget INTEGER, max_steps INTEGER, stage_summary TEXT, deliverable TEXT, why TEXT, reason TEXT, " +
        "evidence TEXT, actor_status TEXT, actor_state TEXT, blocked_by TEXT)",
    )
    legacy.exec("CREATE TABLE focus_archive (id TEXT PRIMARY KEY)")
    const stamp = "2026-01-01T00:00:00.000Z"
    const applied = legacy.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (let version = 1; version <= 42; version += 1) applied.run(version, `legacy-${version}`, stamp)
    legacy.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '42')").run()
    legacy.close()
    db = openMemoryDb(file)
    assert.equal(schemaVersion(db), SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 63)
    for (const table of ["focus", "focus_archive"]) {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name ?? ""))
      assert.ok(columns.includes("stages"), `${table} has stages`)
      assert.ok(columns.includes("stage_current"), `${table} has stage_current`)
    }
    createActorFocus(db, {
      id: "foc-legacy-stage",
      title: "legacy",
      goal: "upgrade",
      cwd: "/workspace",
      sessionDir: join(dir, "session"),
      checks: [],
      deployRequired: false,
      now: stamp,
    })
    updateActorFocusStage(db, "foc-legacy-stage", {
      stages: ["设计", "实现"],
      stageCurrent: "实现",
      now: "2026-01-02T00:00:00.000Z",
    })
    db.close()
    db = openMemoryDb(file)
    const record = getActorFocus(db, "foc-legacy-stage")
    assert.deepEqual(record?.stages, ["设计", "实现"])
    assert.equal(record?.stageCurrent, "实现")
  } finally {
    try {
      db?.close()
    } catch {
      db = undefined
    }
    rmTreeSync(dir)
  }
})

test("focus_inspect, /api/v1/focus projection and remote schema expose stage fields", async () => {
  const h = harness()
  try {
    const id = await h.open("projection")
    await h.stage(id, { stages: ["调研", "实现", "验收"] })
    await h.stage(id, { current: "实现" })
    const inspect = createMainFocusTools(h.service).find((tool) => tool.name === "focus_inspect")
    assert.ok(inspect !== undefined)
    const inspected = await inspect.execute({ focus_id: id }, CTX)
    assert.equal(inspected.ok, true, inspected.output)
    const view = JSON.parse(inspected.output) as Record<string, unknown>
    assert.deepEqual(view.stages, ["调研", "实现", "验收"])
    assert.equal(view.stageCurrent, "实现")
    const patch = actorViewPatch(h.db, id)
    assert.deepEqual(patch.stages, ["调研", "实现", "验收"])
    assert.equal(patch.stageCurrent, "实现")
    const plainId = "foc-stage-plain"
    createActorFocus(h.db, {
      id: plainId,
      title: "plain",
      goal: "legacy without stages",
      cwd: "/workspace",
      sessionDir: join(h.home, "focus", plainId, "pi"),
      checks: [],
      deployRequired: false,
      now: "2026-01-01T00:00:00.000Z",
    })
    const plainPatch = actorViewPatch(h.db, plainId)
    assert.equal(Object.hasOwn(plainPatch, "stages"), false)
    assert.equal(Object.hasOwn(plainPatch, "stageCurrent"), false)
    const local = h.tool(id, FOCUS_STAGE_TOOL_NAME)
    const remote = createRemoteFocusTools("foc-remote", async () => ({ ok: true, output: "" })).find(
      (tool) => tool.name === FOCUS_STAGE_TOOL_NAME,
    )
    assert.ok(remote !== undefined)
    assert.deepEqual(remote.parameters, local.parameters)
  } finally {
    h.close()
  }
})
