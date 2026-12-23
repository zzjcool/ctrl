import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH, FOCUS_STAGE_MAX_STAGES, FOCUS_STAGE_MAX_STAGES_HARD, FOCUS_STAGE_MIN_STAGES } from "../../src/focus/stage.ts"
import { MAX_FOCUS_CHECKS, MAX_FOCUS_CHECKS_HARD, MAX_FOCUS_CHECK_TEXT, MAX_FOCUS_CHECK_TEXT_HARD } from "../../src/kernel/focus/checks.ts"
import { FOCUS_DEPENDS_ON_MAX, FOCUS_DEPENDS_ON_MAX_HARD } from "../../src/kernel/focus/dependencies.ts"
import { FOCUS_KEY_MAX, FOCUS_KEY_MAX_HARD } from "../../src/kernel/focus/rules.ts"
import { MAX_FOCUS_TITLE, MAX_FOCUS_TITLE_HARD } from "../../src/kernel/focus/state.ts"
import { createMainFocusTools, MAIN_FOCUS_TOOL_NAMES } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { appendFocusMessage, getActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface MainHarness {
  tools: ToolSpec[]
  runtime: FakeFocusActorRuntime
  service: ReturnType<typeof createFocusActorService>
  db: ReturnType<typeof openMemoryDb>
  notices: FocusNotice[]
  tool(name: string): ToolSpec
  close(): void
}

function harness(): MainHarness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-main-tools-"))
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
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  const tools = createMainFocusTools(service)
  return {
    tools,
    runtime,
    service,
    db,
    notices,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("createMainFocusTools exposes the five strict control-plane tools", () => {
  const h = harness()
  try {
    assert.deepEqual(
      h.tools.map((tool) => tool.name),
      [...MAIN_FOCUS_TOOL_NAMES],
    )
    assert.deepEqual(
      [...MAIN_FOCUS_TOOL_NAMES],
      ["focus_open", "focus_message", "focus_update", "focus_inspect", "focus_drop"],
    )
    for (const tool of h.tools) {
      assert.equal(typeof tool.execute, "function")
      assert.equal(tool.parameters.additionalProperties, false)
      assert.equal(typeof tool.description, "string")
    }
    const openParameters = h.tool("focus_open").parameters as {
      required?: string[]
      properties?: Record<string, Record<string, unknown>>
    }
    assert.ok(Array.isArray(openParameters.required), "focus_open schema keeps a required list")
    const itemsSchema = openParameters.properties?.items as { items?: { required?: string[] } } | undefined
    assert.ok(
      itemsSchema?.items?.required?.includes("stages"),
      "focus_open items schema requires stages",
    )
  } finally {
    h.close()
  }
})

test("focus_open validates arguments strictly and opens a focus with checks and budgets", async () => {
  const h = harness()
  try {
    const tool = h.tool("focus_open")
    const missing = await tool.execute({ title: "only title" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /goal is required/u)
    const noStages = await tool.execute({ title: "t", goal: "g" }, CTX)
    assert.equal(noStages.ok, false)
    assert.match(noStages.output, /stages 必填/u)
    assert.equal(h.notices.some((item) => item.kind === "opened"), false, "a rejected open creates no focus")
    const extra = await tool.execute({ title: "t", goal: "g", stages: ["计划", "实现"], nope: 1 }, CTX)
    assert.equal(extra.ok, false)
    assert.match(extra.output, /unexpected parameter/u)
    const badChecks = await tool.execute(
      { title: "t", goal: "g", stages: ["计划", "实现"], checks: "not-array" },
      CTX,
    )
    assert.equal(badChecks.ok, false)
    const manualCheck = await tool.execute(
      { title: "t", goal: "g", stages: ["计划", "实现"], checks: [{ kind: "manual" }] },
      CTX,
    )
    assert.equal(manualCheck.ok, false)
    assert.match(manualCheck.output, /kind 必须是 command\/file\/url\/git\/deploy/u)
    const gitWithoutSha = await tool.execute(
      { title: "t", goal: "g", stages: ["计划", "实现"], checks: [{ kind: "git" }] },
      CTX,
    )
    assert.equal(gitWithoutSha.ok, false)
    assert.match(gitWithoutSha.output, /git 需要 sha/u)
    const badBudget = await tool.execute(
      { title: "t", goal: "g", stages: ["计划", "实现"], token_budget: 0 },
      CTX,
    )
    assert.equal(badBudget.ok, false)
    assert.match(badBudget.output, /positive integer/u)
    const opened = await tool.execute(
      {
        title: "build feature",
        goal: "make it work",
        stages: ["调研", "实现", "验收"],
        repo: "ctrl",
        checks: [{ kind: "command", run: "npm test" }],
        deploy_required: false,
        token_budget: 2000,
        max_steps: 12,
      },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const match = opened.output.match(/opened focus (\S+):/u)
    assert.ok(match)
    const record = getActorFocus(h.db, match[1] ?? "")
    assert.equal(record?.title, "build feature")
    assert.equal(record?.goal, "make it work")
    assert.equal(record?.repo, "ctrl")
    assert.equal(record?.tokenBudget, 2000)
    assert.equal(record?.maxSteps, 12)
    assert.deepEqual(record?.checks, [{ kind: "command", run: "npm test" }])
    assert.deepEqual(record?.stages, ["调研", "实现", "验收"])
    assert.equal(record?.stageCurrent, "调研")
  } finally {
    h.close()
  }
})

test("focus_open validation errors include received keys, required fields and truncation recovery hints", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const empty = await open.execute({}, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /received keys: \(none\)/u)
    assert.match(empty.output, /required: title, goal, stages/u)
    assert.match(empty.output, /items\[\]/u)
    assert.match(empty.output, /截断/u)
    assert.match(empty.output, /拆分 items/u)
    const missingGoal = await open.execute({ title: "only title" }, CTX)
    assert.equal(missingGoal.ok, false)
    assert.match(missingGoal.output, /goal is required/u)
    assert.match(missingGoal.output, /received keys: title/u)
    assert.match(missingGoal.output, /required: title, goal, stages/u)
    assert.match(missingGoal.output, /finish_reason=length/u)
    const missingStages = await open.execute({ title: "t", goal: "g" }, CTX)
    assert.equal(missingStages.ok, false)
    assert.match(missingStages.output, /stages 必填/u)
    assert.match(missingStages.output, /received keys: title, goal/u)
    assert.match(missingStages.output, /拆分 items/u)
    const batchMissing = await open.execute({ items: [{ title: "t", goal: "g" }] }, CTX)
    assert.equal(batchMissing.ok, false)
    assert.match(batchMissing.output, /items\[0\].*stages 必填/u)
    assert.match(batchMissing.output, /拆分 items/u)
  } finally {
    h.close()
  }
})

test("focus_open without checks is an explicit report-only focus", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "report", goal: "read only summary", stages: ["调研", "报告"] },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const record = getActorFocus(h.db, focusId)
    assert.deepEqual(record?.checks, [])
    const initial = h.runtime.messagesOf(focusId)[0]?.text ?? ""
    assert.match(initial, /验收检查：无机器检查（report-only/u)
    const emptyChecks = await h.tool("focus_open").execute(
      { title: "report empty", goal: "read only summary", stages: ["调研", "报告"], checks: [] },
      CTX,
    )
    assert.equal(emptyChecks.ok, true, emptyChecks.output)
  } finally {
    h.close()
  }
})

test("focus_open binds stages and focus_update replaces them while preserving the current stage", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "staged work", goal: "follow the stages", stages: [" 调研 ", "实现", "验收"] },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    let record = getActorFocus(h.db, focusId)
    assert.deepEqual(record?.stages, ["调研", "实现", "验收"])
    assert.equal(record?.stageCurrent, "调研")
    const inspect = h.tool("focus_inspect")
    const view = JSON.parse((await inspect.execute({ focus_id: focusId }, CTX)).output) as Record<string, unknown>
    assert.deepEqual(view.stages, ["调研", "实现", "验收"])
    assert.equal(view.stageCurrent, "调研")
    const stageTool = h.service.createToolsForFocus(focusId).find((tool) => tool.name === "focus_stage")
    assert.ok(stageTool !== undefined)
    const moved = await stageTool.execute({ current: "实现" }, CTX)
    assert.equal(moved.ok, true, moved.output)
    const renamed = await h.tool("focus_update").execute(
      { focus_id: focusId, stages: ["设计", "编码", "上线"] },
      CTX,
    )
    assert.equal(renamed.ok, true, renamed.output)
    record = getActorFocus(h.db, focusId)
    assert.deepEqual(record?.stages, ["设计", "编码", "上线"])
    assert.equal(record?.stageCurrent, "编码")
    const kept = await h.tool("focus_update").execute(
      { focus_id: focusId, stages: ["发布", "编码", "归档"] },
      CTX,
    )
    assert.equal(kept.ok, true, kept.output)
    record = getActorFocus(h.db, focusId)
    assert.equal(record?.stageCurrent, "编码")
    const refused = await h.tool("focus_open").execute({ title: "plain", goal: "no stages yet" }, CTX)
    assert.equal(refused.ok, false)
    assert.match(refused.output, /stages 必填/u)
    const fresh = await h.tool("focus_open").execute(
      { title: "fresh", goal: "has stages", stages: ["计划", "收尾"] },
      CTX,
    )
    assert.equal(fresh.ok, true, fresh.output)
    const freshId = fresh.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    assert.equal((await h.tool("focus_update").execute({ focus_id: freshId, stages: ["规划", "收尾"] }, CTX)).ok, true)
    record = getActorFocus(h.db, freshId)
    assert.deepEqual(record?.stages, ["规划", "收尾"])
    assert.equal(record?.stageCurrent, "规划")
  } finally {
    h.close()
  }
})

test("focus_open and shared stage tools describe limits with examples", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const openProperties = open.parameters.properties as Record<string, Record<string, unknown>>
    const itemsSchema = openProperties.items as {
      items?: { properties?: Record<string, Record<string, unknown>> }
    }
    const updateProperties = h.tool("focus_update").parameters.properties as Record<string, Record<string, unknown>>
    const messageProperties = h.tool("focus_message").parameters.properties as Record<string, Record<string, unknown>>
    const descriptions = [
      open.description,
      String(openProperties.stages?.description ?? ""),
      String(itemsSchema.items?.properties?.stages?.description ?? ""),
      String(updateProperties.stages?.description ?? ""),
      String(messageProperties.stages?.description ?? ""),
    ]
    for (const description of descriptions) {
      assert.match(description, new RegExp(`${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES}`, "u"))
      assert.match(description, new RegExp(`1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters`, "u"))
      assert.match(description, /中文每字算 1/u)
      assert.match(description, /查现状\/改代码\/验证上线\/回报/u)
      assert.match(description, /合并/u)
    }
    assert.match(String(openProperties.goal?.description ?? ""), /Default to plain-text deliverables/u)
    assert.match(String(openProperties.goal?.description ?? ""), /small tasks must not write HTML reports/u)
    assert.match(open.description, /Default to plain-text deliverables/u)
  } finally {
    h.close()
  }
})

test("focus_open returns actionable stage errors and accepts buffered stage names", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const stageNominalPlus = "查tdmq-cloud 1.8 限流配置验证报告!"
    const stageOver = `${stageNominalPlus}${"续".repeat(FOCUS_STAGE_MAX_NAME_HARD + 1 - Array.from(stageNominalPlus).length)}`
    assert.equal(Array.from(stageNominalPlus).length, FOCUS_STAGE_MAX_NAME_LENGTH + 1)
    assert.equal(Array.from(stageOver).length, FOCUS_STAGE_MAX_NAME_HARD + 1)
    const long = await open.execute(
      {
        title: "long stage",
        goal: "fix",
        stages: ["查tdmq-cloud 1.8", stageOver, "验收"],
      },
      CTX,
    )
    assert.equal(long.ok, false, long.output)
    assert.match(long.output, /stages\[1\]/u)
    assert.match(long.output, /第 2 项/u)
    assert.ok(long.output.includes(stageOver), long.output)
    assert.ok(long.output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), long.output)
    assert.ok(long.output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), long.output)
    assert.ok(long.output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), long.output)
    assert.ok(long.output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), long.output)
    assert.match(long.output, /查接口现状/u)
    assert.match(long.output, /合并相近阶段/u)
    const many = await open.execute(
      {
        title: "many stages",
        goal: "fix",
        stages: Array.from({ length: FOCUS_STAGE_MAX_STAGES_HARD + 1 }, (_, index) => `阶段${index}`),
      },
      CTX,
    )
    assert.equal(many.ok, false, many.output)
    assert.ok(many.output.includes(`stages 收到 当前 ${FOCUS_STAGE_MAX_STAGES_HARD + 1} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), many.output)
    assert.ok(many.output.includes(`has ${FOCUS_STAGE_MAX_STAGES_HARD + 1} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), many.output)
    assert.ok(many.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), many.output)
    assert.match(many.output, /合并相近阶段/u)
    const legal = await open.execute(
      {
        title: "legal long stages",
        goal: "ship",
        stages: ["查tdmq-cloud 1.8", stageNominalPlus, "验证上线", "报告"],
      },
      CTX,
    )
    assert.equal(legal.ok, true, legal.output)
    const focusId = legal.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    assert.deepEqual(getActorFocus(h.db, focusId)?.stages, [
      "查tdmq-cloud 1.8",
      stageNominalPlus,
      "验证上线",
      "报告",
    ])
  } finally {
    h.close()
  }
})

test("stage name buffer 24→32 is shared by focus_open, items, focus_update and focus_message", async () => {
  const h = harness()
  try {
    const stageNominal = "查tdmq-cloud 1.8 限流配置验证报告"
    const stageNominalPlus = `${stageNominal}!`
    const stageHard = `${stageNominal}${"验".repeat(FOCUS_STAGE_MAX_NAME_HARD - Array.from(stageNominal).length)}`
    const stageOver = `${stageHard}!`
    assert.equal(Array.from(stageNominal).length, FOCUS_STAGE_MAX_NAME_LENGTH)
    assert.equal(Array.from(stageNominalPlus).length, FOCUS_STAGE_MAX_NAME_LENGTH + 1)
    assert.equal(Array.from(stageHard).length, FOCUS_STAGE_MAX_NAME_HARD)
    assert.equal(Array.from(stageOver).length, FOCUS_STAGE_MAX_NAME_HARD + 1)
    const open = h.tool("focus_open")
    const update = h.tool("focus_update")
    const message = h.tool("focus_message")
    const opened = await open.execute(
      { title: "max stage", goal: "ship", stages: ["查tdmq-cloud 1.8", stageNominalPlus] },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    assert.deepEqual(getActorFocus(h.db, focusId)?.stages, ["查tdmq-cloud 1.8", stageNominalPlus])
    const okItem = await open.execute(
      { items: [{ title: "max item", goal: "ship", stages: ["查现状", stageHard] }] },
      CTX,
    )
    assert.equal(okItem.ok, true, okItem.output)
    assert.match(okItem.output, /opened focus/u)
    const okUpdate = await update.execute({ focus_id: focusId, stages: ["查tdmq-cloud 1.8", stageHard] }, CTX)
    assert.equal(okUpdate.ok, true, okUpdate.output)
    assert.deepEqual(getActorFocus(h.db, focusId)?.stages, ["查tdmq-cloud 1.8", stageHard])
    const assertStageOverMessage = (output: string): void => {
      assert.ok(output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), output)
      assert.ok(output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), output)
      assert.ok(output.includes(stageOver), output)
      assert.ok(output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), output)
      assert.ok(output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), output)
      assert.ok(output.includes("查接口现状"), output)
    }
    const overOpen = await open.execute({ title: "over", goal: "ship", stages: ["查现状", stageOver] }, CTX)
    assert.equal(overOpen.ok, false)
    assert.match(overOpen.output, /stages\[1\]/u)
    assertStageOverMessage(overOpen.output)
    const overItem = await open.execute(
      { items: [{ title: "over item", goal: "ship", stages: ["查现状", stageOver] }] },
      CTX,
    )
    assert.equal(overItem.ok, false)
    assert.match(overItem.output, /items\[0\].*stages\[1\]/u)
    assertStageOverMessage(overItem.output)
    const overUpdate = await update.execute({ focus_id: focusId, stages: ["查现状", stageOver] }, CTX)
    assert.equal(overUpdate.ok, false)
    assertStageOverMessage(overUpdate.output)
    const overMessage = await message.execute(
      { focus_id: focusId, text: "next", reopen: true, stages: ["查现状", stageOver] },
      CTX,
    )
    assert.equal(overMessage.ok, false)
    assertStageOverMessage(overMessage.output)
    const dropResult = await h.tool("focus_drop").execute({ focus_id: focusId, reason: "test reopen" }, CTX)
    assert.equal(dropResult.ok, true, dropResult.output)
    const reopened = await message.execute(
      { focus_id: focusId, text: "again", reopen: true, stages: ["查现状", stageHard] },
      CTX,
    )
    assert.equal(reopened.ok, true, reopened.output)
    assert.deepEqual(getActorFocus(h.db, focusId)?.stages, ["查现状", stageHard])
  } finally {
    h.close()
  }
})

test("stage count buffer 6→8 is shared by focus_open", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    for (const count of [FOCUS_STAGE_MAX_STAGES + 1, FOCUS_STAGE_MAX_STAGES_HARD]) {
      const stages = Array.from({ length: count }, (_, index) => `阶段${index}`)
      const accepted = await open.execute({ title: `stages ${count}`, goal: "ship", stages }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
      const acceptedId = accepted.output.match(/opened focus (\S+):/u)?.[1] ?? ""
      assert.equal(getActorFocus(h.db, acceptedId)?.stages?.length, count)
    }
    const countOver = FOCUS_STAGE_MAX_STAGES_HARD + 1
    const rejectedCount = await open.execute(
      {
        title: "too many stages",
        goal: "ship",
        stages: Array.from({ length: countOver }, (_, index) => `阶段${index}`),
      },
      CTX,
    )
    assert.equal(rejectedCount.ok, false, rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`stages 收到 当前 ${countOver} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`has ${countOver} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), rejectedCount.output)
    assert.ok(rejectedCount.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), rejectedCount.output)
    assert.match(rejectedCount.output, /合并相近阶段/u)
  } finally {
    h.close()
  }
})

test("focus_open and focus_update reject invalid stage lists without changing the focus", async () => {
  const h = harness()
  try {
    const tooManyStages = Array.from({ length: FOCUS_STAGE_MAX_STAGES_HARD + 1 }, (_, index) => `阶段${index}`)
    for (const stages of [["只有一个"], tooManyStages, ["好", "a*b"], ["好", "好"], "调研"]) {
      const opened = await h.tool("focus_open").execute({ title: "bad", goal: "bad stages", stages }, CTX)
      assert.equal(opened.ok, false, JSON.stringify(stages))
      assert.match(opened.output, /valid stages/u)
    }
    const opened = await h.tool("focus_open").execute(
      { title: "ok", goal: "keep stages", stages: ["调研", "验收"] },
      CTX,
    )
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const bad = await h.tool("focus_update").execute({ focus_id: focusId, stages: ["好", "a_b"] }, CTX)
    assert.equal(bad.ok, false)
    assert.match(bad.output, /markdown/u)
    const record = getActorFocus(h.db, focusId)
    assert.deepEqual(record?.stages, ["调研", "验收"])
    assert.equal(record?.stageCurrent, "调研")
  } finally {
    h.close()
  }
})

test("focus_message validates mode and delivers messages to the focus actor", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "msg", goal: "listen", stages: ["准备", "回复"] },
      CTX,
    )
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const message = h.tool("focus_message")
    const missing = await message.execute({ focus_id: focusId }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /text is required/u)
    const badMode = await message.execute({ focus_id: focusId, text: "hi", mode: "shout" }, CTX)
    assert.equal(badMode.ok, false)
    assert.match(badMode.output, /mode must be/u)
    const unknown = await message.execute({ focus_id: "foc-missing", text: "hi" }, CTX)
    assert.equal(unknown.ok, false)
    const sent = await message.execute({ focus_id: focusId, text: "keep going", mode: "steer" }, CTX)
    assert.equal(sent.ok, true, sent.output)
    assert.match(sent.output, /delivered to focus/u)
    assert.ok(h.runtime.messagesOf(focusId).some((item) => item.text === "keep going"))
  } finally {
    h.close()
  }
})

test("focus_inspect returns one view or all views with usage, limits and messages", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "inspect me", goal: "look", stages: ["准备", "验收"], token_budget: 500, max_steps: 7 },
      CTX,
    )
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const inspect = h.tool("focus_inspect")
    const all = await inspect.execute({}, CTX)
    assert.equal(all.ok, true)
    const listed = JSON.parse(all.output) as Array<Record<string, unknown>>
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.id, focusId)
    const single = await inspect.execute({ focus_id: focusId }, CTX)
    assert.equal(single.ok, true, single.output)
    const view = JSON.parse(single.output) as Record<string, unknown>
    assert.equal(view.actorState, "active")
    assert.equal(view.actorStatus, "idle")
    assert.equal(view.goal, "look")
    assert.deepEqual(view.activeSubagents, [])
    assert.deepEqual(view.limits, { maxTokens: 500, maxSteps: 7 })
    assert.equal((view.messages as unknown[]).length, 1)
    assert.equal(typeof (view.usage as Record<string, unknown>).steps, "number")
    const missing = await inspect.execute({ focus_id: "foc-nope" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /not found/u)
  } finally {
    h.close()
  }
})

test("focus_drop validates its reason, drops the focus and blocks further messages", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "drop me", goal: "stop", stages: ["准备", "收尾"] },
      CTX,
    )
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const drop = h.tool("focus_drop")
    const noReason = await drop.execute({ focus_id: focusId }, CTX)
    assert.equal(noReason.ok, false)
    assert.match(noReason.output, /reason is required/u)
    const dropped = await drop.execute({ focus_id: focusId, reason: "obsolete" }, CTX)
    assert.equal(dropped.ok, true, dropped.output)
    assert.equal(getActorFocus(h.db, focusId)?.actorState, "dropped")
    assert.equal(getActorFocus(h.db, focusId)?.actorStatus, "hibernated")
    assert.ok(h.notices.some((item) => item.kind === "dropped"))
    const after = await h.tool("focus_message").execute({ focus_id: focusId, text: "wake up" }, CTX)
    assert.equal(after.ok, false)
    assert.match(after.output, /reopen/u)
  } finally {
    h.close()
  }
})

test("focus tools describe when to reuse a settled focus instead of opening a new one", () => {
  const h = harness()
  try {
    const open = h.tool("focus_open").description
    assert.match(open, /reopen/iu, "focus_open says reopening reuses a settled focus")
    assert.match(open, /(done|dropped)/iu, "focus_open names the settled states that can be reused")
    assert.match(open, /(small change|follow-up|reuse|new focus|new work)/iu, "focus_open states the reuse vs new-focus rule")
    const message = h.tool("focus_message").description
    assert.match(message, /reopen=true/u, "focus_message names the reopen flag")
    assert.match(message, /(done or dropped|done\/dropped)/iu, "focus_message names the settled states it can wake")
    assert.match(message, /reuse/iu, "focus_message explains reopening reuses the original agent")
  } finally {
    h.close()
  }
})

test("focus_open and focus_update enforce nominal descriptions and hard rejection for title, checks and check text", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const update = h.tool("focus_update")
    const base = { goal: "limit test", stages: ["调研", "实现"] }
    assert.ok(open.description.includes(`title must be 1–${MAX_FOCUS_TITLE} Unicode characters`), open.description)
    assert.ok(open.description.includes(`up to ${MAX_FOCUS_CHECKS} checks`), open.description)
    assert.ok(open.description.includes(`≤${MAX_FOCUS_CHECK_TEXT} Unicode characters`), open.description)
    assert.ok(update.description.includes(`title 1–${MAX_FOCUS_TITLE} chars`), update.description)

    const titleOver = MAX_FOCUS_TITLE_HARD + 1
    const longTitle = "题".repeat(titleOver)
    const titleOpen = await open.execute({ ...base, title: longTitle }, CTX)
    assert.equal(titleOpen.ok, false, titleOpen.output)
    assert.ok(titleOpen.output.includes(`title 当前 ${titleOver} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 1 字）`), titleOpen.output)
    assert.ok(titleOpen.output.includes(`has ${titleOver} characters, hint max ${MAX_FOCUS_TITLE}, hard max ${MAX_FOCUS_TITLE_HARD}`), titleOpen.output)
    assert.ok(titleOpen.output.includes(`≤${MAX_FOCUS_TITLE} 字`), titleOpen.output)
    assert.ok(titleOpen.output.includes(`容错上限 ${MAX_FOCUS_TITLE_HARD} 字`), titleOpen.output)
    const itemsTitle = await open.execute({ items: [{ ...base, title: longTitle }] }, CTX)
    assert.equal(itemsTitle.ok, false, itemsTitle.output)
    assert.match(itemsTitle.output, /items\[0\]/u)
    assert.ok(itemsTitle.output.includes(`title 当前 ${titleOver} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 1 字）`), itemsTitle.output)

    const checksOver = MAX_FOCUS_CHECKS_HARD + 1
    const thirteen = await open.execute(
      {
        ...base,
        title: "checks",
        checks: Array.from({ length: checksOver }, () => ({ kind: "command", run: "npm test" })),
      },
      CTX,
    )
    assert.equal(thirteen.ok, false, thirteen.output)
    assert.ok(thirteen.output.includes(`checks 收到 当前 ${checksOver} 项，超过上限（提示上限 ${MAX_FOCUS_CHECKS} 项，实际可接受至 ${MAX_FOCUS_CHECKS_HARD} 项；超出 1 项）`), thirteen.output)
    assert.ok(thirteen.output.includes(`has ${checksOver} entries, hint max ${MAX_FOCUS_CHECKS}, hard max ${MAX_FOCUS_CHECKS_HARD}`), thirteen.output)
    assert.ok(thirteen.output.includes(`≤${MAX_FOCUS_CHECKS} 条`), thirteen.output)
    assert.ok(thirteen.output.includes(`容错上限 ${MAX_FOCUS_CHECKS_HARD} 条`), thirteen.output)

    const runOver = MAX_FOCUS_CHECK_TEXT_HARD + 1
    const longRun = await open.execute(
      {
        ...base,
        title: "long run",
        checks: [
          { kind: "command", run: "npm test" },
          { kind: "command", run: "x".repeat(runOver) },
        ],
      },
      CTX,
    )
    assert.equal(longRun.ok, false, longRun.output)
    assert.ok(longRun.output.includes(`checks[1]（第 2 项）：run 当前 ${runOver} 字，超过上限（提示上限 ${MAX_FOCUS_CHECK_TEXT} 字，实际可接受至 ${MAX_FOCUS_CHECK_TEXT_HARD} 字；超出 1 字）`), longRun.output)
    assert.ok(longRun.output.includes(`has ${runOver} characters, hint max ${MAX_FOCUS_CHECK_TEXT}, hard max ${MAX_FOCUS_CHECK_TEXT_HARD}`), longRun.output)
    assert.ok(longRun.output.includes(`≤${MAX_FOCUS_CHECK_TEXT} 字`), longRun.output)
    assert.ok(longRun.output.includes(`容错上限 ${MAX_FOCUS_CHECK_TEXT_HARD} 字`), longRun.output)
    assert.ok(longRun.output.includes(`当前值 ${JSON.stringify("x".repeat(runOver))}`), longRun.output)

    for (const bad of [999, 600_001]) {
      const timeout = await open.execute(
        { ...base, title: "bad timeout", checks: [{ kind: "command", run: "npm test", timeoutMs: bad }] },
        CTX,
      )
      assert.equal(timeout.ok, false, timeout.output)
      assert.match(timeout.output, /timeoutMs 当前/u)
      assert.match(timeout.output, /range 1000–600000/u)
      assert.match(timeout.output, /120000/u)
    }
  } finally {
    h.close()
  }
})

test("focus_open rejects hard+1 key and depends_on counts", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const base = { goal: "limit test", stages: ["调研", "实现"] }
    const keyOver = FOCUS_KEY_MAX_HARD + 1
    const longKey = await open.execute({ ...base, title: "long key", key: "a".repeat(keyOver) }, CTX)
    assert.equal(longKey.ok, false, longKey.output)
    assert.match(longKey.output, /key 归一化后为/u)
    assert.ok(longKey.output.includes(`当前 ${keyOver} 字，超过上限（提示上限 ${FOCUS_KEY_MAX} 字，实际可接受至 ${FOCUS_KEY_MAX_HARD} 字；超出 1 字）`), longKey.output)
    assert.ok(longKey.output.includes(`has ${keyOver} characters, hint max ${FOCUS_KEY_MAX}, hard max ${FOCUS_KEY_MAX_HARD}`), longKey.output)
    assert.ok(longKey.output.includes(`≤${FOCUS_KEY_MAX} 字`), longKey.output)
    assert.ok(longKey.output.includes(`容错上限 ${FOCUS_KEY_MAX_HARD} 字`), longKey.output)
    assert.ok(longKey.output.includes("runnel-ui-a"), longKey.output)

    const dependsOver = FOCUS_DEPENDS_ON_MAX_HARD + 1
    const manyDeps = await open.execute(
      {
        ...base,
        title: "many deps",
        depends_on: Array.from({ length: dependsOver }, (_, index) => `foc-dep-${index}`),
      },
      CTX,
    )
    assert.equal(manyDeps.ok, false, manyDeps.output)
    assert.ok(manyDeps.output.includes(`depends_on 收到 当前 ${dependsOver} 项，超过上限（提示上限 ${FOCUS_DEPENDS_ON_MAX} 项，实际可接受至 ${FOCUS_DEPENDS_ON_MAX_HARD} 项；超出 1 项）`), manyDeps.output)
    assert.ok(manyDeps.output.includes(`has ${dependsOver} entries, hint max ${FOCUS_DEPENDS_ON_MAX}, hard max ${FOCUS_DEPENDS_ON_MAX_HARD}`), manyDeps.output)
    assert.ok(manyDeps.output.includes(`前 ${FOCUS_DEPENDS_ON_MAX} 个`), manyDeps.output)
    assert.ok(manyDeps.output.includes(`容错上限 ${FOCUS_DEPENDS_ON_MAX_HARD} 个`), manyDeps.output)
  } finally {
    h.close()
  }
})

test("focus_open accepts nominal+1..hard title/checks and focus_update rejects hard+1 title", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const update = h.tool("focus_update")
    const titleNominalPlus = "题".repeat(MAX_FOCUS_TITLE + 1)
    const checksNominalPlus = MAX_FOCUS_CHECKS + 1
    const checkTextNominalPlus = MAX_FOCUS_CHECK_TEXT + 1
    const buffered = await open.execute(
      {
        title: titleNominalPlus,
        goal: "nominal+1 ok",
        stages: ["调研", "实现"],
        checks: Array.from({ length: checksNominalPlus }, (_, index) => ({
          kind: "command",
          run: index === 0 ? "x".repeat(checkTextNominalPlus) : "npm test",
          timeoutMs: index === 0 ? 600_000 : 1_000,
        })),
      },
      CTX,
    )
    assert.equal(buffered.ok, true, buffered.output)
    const bufferedId = buffered.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    assert.equal(getActorFocus(h.db, bufferedId)?.title.length, MAX_FOCUS_TITLE + 1)
    assert.equal(getActorFocus(h.db, bufferedId)?.checks.length, checksNominalPlus)
    assert.equal(getActorFocus(h.db, bufferedId)?.checks[0]?.run?.length, checkTextNominalPlus)

    const atHard = await open.execute(
      {
        title: "题".repeat(MAX_FOCUS_TITLE_HARD),
        goal: "hard ok",
        stages: ["调研", "实现"],
        checks: Array.from({ length: MAX_FOCUS_CHECKS_HARD }, (_, index) => ({
          kind: "command",
          run: index === 0 ? "x".repeat(MAX_FOCUS_CHECK_TEXT_HARD) : "npm test",
          timeoutMs: index === 0 ? 600_000 : 1_000,
        })),
      },
      CTX,
    )
    assert.equal(atHard.ok, true, atHard.output)
    const hardId = atHard.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    assert.equal(getActorFocus(h.db, hardId)?.title.length, MAX_FOCUS_TITLE_HARD)
    assert.equal(getActorFocus(h.db, hardId)?.checks.length, MAX_FOCUS_CHECKS_HARD)
    assert.equal(getActorFocus(h.db, hardId)?.checks[0]?.run?.length, MAX_FOCUS_CHECK_TEXT_HARD)

    const updatedHard = await update.execute(
      { focus_id: hardId, title: "更".repeat(MAX_FOCUS_TITLE_HARD) },
      CTX,
    )
    assert.equal(updatedHard.ok, true, updatedHard.output)
    assert.equal(getActorFocus(h.db, hardId)?.title.length, MAX_FOCUS_TITLE_HARD)
    const titleOver = MAX_FOCUS_TITLE_HARD + 1
    const updateTitle = await update.execute({ focus_id: hardId, title: "题".repeat(titleOver) }, CTX)
    assert.equal(updateTitle.ok, false, updateTitle.output)
    assert.ok(updateTitle.output.includes(`title 当前 ${titleOver} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 1 字）`), updateTitle.output)
    assert.ok(updateTitle.output.includes(`has ${titleOver} characters, hint max ${MAX_FOCUS_TITLE}, hard max ${MAX_FOCUS_TITLE_HARD}`), updateTitle.output)
    assert.ok(updateTitle.output.includes(`≤${MAX_FOCUS_TITLE} 字`), updateTitle.output)
    assert.ok(updateTitle.output.includes(`容错上限 ${MAX_FOCUS_TITLE_HARD} 字`), updateTitle.output)
  } finally {
    h.close()
  }
})

test("focus_inspect stays valid and under the 8k budget, keeping deliverable and evidence tails", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "large inspect", goal: "G".repeat(6000), stages: ["调研", "实现"] },
      CTX,
    )
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const tail = "DELIVERABLE-TAIL-9f3a"
    updateActorFocusState(h.db, focusId, "done", {
      deliverable: `${"D".repeat(3000)}${tail}`,
      evidence: [`EVIDENCE-HEAD-${"E".repeat(1200)}`, `EVIDENCE-TAIL-${"T".repeat(400)}`],
      stageSummary: "S".repeat(500),
      now: new Date().toISOString(),
    })
    for (let index = 0; index < 8; index += 1) {
      appendFocusMessage(h.db, {
        focusId,
        sender: "system",
        mode: "normal",
        text: `msg-${index} ${"M".repeat(700)}`,
        now: new Date().toISOString(),
      })
    }
    const inspect = h.tool("focus_inspect")
    const single = await inspect.execute({ focus_id: focusId }, CTX)
    assert.equal(single.ok, true, single.output)
    assert.ok(single.output.length <= 8000, `single view ${single.output.length} chars`)
    const view = JSON.parse(single.output) as Record<string, any>
    assert.equal(view.id, focusId)
    assert.equal(String(view.deliverable).endsWith(tail), true, "deliverable tail kept")
    assert.ok((view.evidence as string[]).some((item) => item.includes("EVIDENCE-TAIL")), "evidence tail kept")
    assert.ok((view.messages as unknown[]).length <= 5, "messages summarized")
    assert.ok((view.goal as string).length < 6000, "goal clipped")

    const listed = await inspect.execute({}, CTX)
    assert.equal(listed.ok, true, listed.output)
    assert.ok(listed.output.length <= 8000, `list ${listed.output.length} chars`)
    const rows = JSON.parse(listed.output) as Array<Record<string, any>>
    assert.equal(rows[0]?.id, focusId)
    assert.equal(rows[0]?.goal, undefined)
    assert.equal(rows[0]?.messages, undefined)
    assert.ok(String(rows[0]?.deliverablePreview ?? "").length <= 260)

    const summary = await inspect.execute({ focus_id: focusId, detail: "summary" }, CTX)
    assert.equal(summary.ok, true, summary.output)
    assert.equal((JSON.parse(summary.output) as Record<string, unknown>).goal, undefined)
    const fullBatch = await inspect.execute({ focus_ids: [focusId], detail: "full" }, CTX)
    assert.equal(fullBatch.ok, true, fullBatch.output)
    assert.ok(fullBatch.output.length <= 8000, `full batch ${fullBatch.output.length} chars`)
    const badDetail = await inspect.execute({ focus_id: focusId, detail: "everything" }, CTX)
    assert.equal(badDetail.ok, false)
    assert.match(badDetail.output, /detail must be "summary" or "full"/u)
  } finally {
    h.close()
  }
})

test("focus_open advertises a 60s timeout and the title error includes excess plus a shortening example", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    assert.equal(open.timeoutMs, 60_000)
    assert.match(open.description, /60s/u)
    const titleLength = MAX_FOCUS_TITLE_HARD + 4
    const refused = await open.execute(
      { title: "题".repeat(titleLength), goal: "g", stages: ["调研", "实现"] },
      CTX,
    )
    assert.equal(refused.ok, false, refused.output)
    assert.ok(refused.output.includes(`title 当前 ${titleLength} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 4 字）`), refused.output)
    assert.ok(refused.output.includes(`has ${titleLength} characters, hint max ${MAX_FOCUS_TITLE}, hard max ${MAX_FOCUS_TITLE_HARD}`), refused.output)
    assert.ok(refused.output.includes(`≤${MAX_FOCUS_TITLE} 字`), refused.output)
    assert.ok(refused.output.includes(`容错上限 ${MAX_FOCUS_TITLE_HARD} 字`), refused.output)
    assert.match(refused.output, /超出 4 字/u)
    assert.match(refused.output, /缩短建议/u)
    assert.match(refused.output, /对象 \+ 动作/u)
  } finally {
    h.close()
  }
})
