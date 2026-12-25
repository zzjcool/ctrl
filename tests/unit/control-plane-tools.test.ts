import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { DEFAULT_REASONING_EFFORT, REASONING_EFFORT_VALUES } from "../../src/engine/llm.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createAnswerQuestionTool } from "../../src/memory/answer-question.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { getQuestion, openQuestions } from "../../src/memory/questions.ts"
import { toolNamesForPrompt } from "../../src/server/routes.ts"
import { SETTING_SPECS } from "../../src/settings/registry.ts"
import { CONTROL_PLANE_TOOL_NAMES, createTools } from "../../src/tools/index.ts"
import { TOOL_SUMMARY } from "../../src/tools/summary.ts"

const RETIRED_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "codemode",
  "delegate",
  "job_continue",
  "job_diff",
  "job_cleanup",
  "self_edit",
  "apply_proposal",
  "reverify_proposal",
  "focus_ack",
  "role_list",
  "role_get",
  "role_create",
  "role_update",
  "role_delete",
  "capability_list",
  "capability_get",
  "capability_create",
  "capability_update",
  "capability_delete",
  "capability_probe",
]

const CONTROL_TOOLS = [
  "focus_open",
  "focus_message",
  "focus_update",
  "focus_inspect",
  "focus_drop",
  "role_capability",
  "install_capability",
  "trigger_manage",
  "ask_user",
  "answer_question",
  "job_status",
  "job_stop",
  "proposal_action",
  "recall",
  "search_context",
  "remember",
  "tool_help",
]

function context(originSeqs?: readonly number[]): ToolContext {
  return {
    cwd: "/tmp",
    allowBash: false,
    timeoutMs: 10_000,
    maxOutputChars: 8_000,
    ...(originSeqs === undefined ? {} : { originSeqs }),
  }
}

async function mainTools(): Promise<{ tools: ToolSpec[]; close: () => void }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-control-plane-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
  })
  return { tools, close: () => index.close() }
}

test("the main turn advertises the control plane and none of the retired tools", async () => {
  const { tools, close } = await mainTools()
  try {
    const names = tools.map((tool) => tool.name)
    assert.deepEqual([...names].sort(), [...CONTROL_PLANE_TOOL_NAMES].sort(), names.join(", "))
    assert.deepEqual([...toolNamesForPrompt()].sort(), [...CONTROL_PLANE_TOOL_NAMES].sort())
    assert.deepEqual(Object.keys(TOOL_SUMMARY).sort(), [...CONTROL_PLANE_TOOL_NAMES].sort())
    for (const name of RETIRED_TOOLS) {
      assert.equal(names.includes(name), false, `${name} must never come back to the main turn`)
      assert.equal(toolNamesForPrompt().includes(name), false, `${name} must not ride into the prompt`)
      assert.equal(Object.keys(TOOL_SUMMARY).includes(name), false, `${name} must not keep a prompt summary`)
    }
    for (const name of CONTROL_TOOLS) {
      assert.equal(names.includes(name), true, `${name} is part of the control plane`)
    }
    const parallel = tools.filter((tool) => tool.parallel === true).map((tool) => tool.name).sort()
    assert.deepEqual(parallel, ["focus_inspect", "job_status", "recall", "search_context", "tool_help"])
  } finally {
    close()
  }
})

test("the main conversation keeps thinking at max unless a person overrides it", () => {
  assert.equal(DEFAULT_REASONING_EFFORT, "max")
  assert.deepEqual([...REASONING_EFFORT_VALUES], ["off", "low", "medium", "high", "max"])
  const turn = SETTING_SPECS.find((spec) => spec.key === "turnEffort")
  assert.ok(turn !== undefined, "turnEffort is a setting")
  assert.equal(turn.fallback(), "max", "the stored fallback is max, not a cheaper tier")
})

test("answer_question settles the question and releases the focus that waited for it", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const waiting = upsertFocus(db, { text: "把登录页收尾", title: "登录页", accept: "能登录" })
    const ask = createAskTool({ db })
    const asked = await ask.execute(
      { question: "登录页用深色还是浅色？", focus_id: waiting.id, options: ["深色", "浅色"] },
      context(),
    )
    assert.equal(asked.ok, true, asked.output)
    assert.equal(getFocus(db, waiting.id)?.state, "blocked")
    const [question] = openQuestions(db)
    assert.ok(question !== undefined, asked.output)

    const answered = createAnswerQuestionTool({ db })
    const result = await answered.execute({ question_id: question.id, answer: "深色，底栏跟着变" }, context())
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, new RegExp(`已结算问句 ${question.id}`))
    assert.equal(getQuestion(db, question.id)?.status, "answered")
    const released = getFocus(db, waiting.id)
    assert.equal(released?.state, "open", "the item that waited is dispatched again")
    assert.deepEqual(released?.blockedBy ?? [], [], "the user wait is gone")
    assert.ok((released?.evidence ?? []).some((entry) => String(entry).includes(question.id)), "the answer is the evidence")
  } finally {
    db.close()
  }
})

test("answer_question settles by focus id and lands a decision ticket as done", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const ask = createAskTool({ db })
    const asked = await ask.execute({ question: "这条 v7 分支要不要今天就合？" }, context())
    assert.equal(asked.ok, true, asked.output)
    const [question] = openQuestions(db)
    assert.ok(question !== undefined, asked.output)
    const ticketId = question.focusId
    assert.ok(ticketId !== undefined, "a question opens a decision item")
    assert.equal(getFocus(db, ticketId)?.kind, "decision")

    const answered = createAnswerQuestionTool({ db })
    const result = await answered.execute({ focus_id: ticketId, answer: "今天合" }, context())
    assert.equal(result.ok, true, result.output)
    assert.equal(getQuestion(db, question.id)?.status, "answered")
    assert.equal(getFocus(db, ticketId)?.state, "done", "the decision item converges on its answer")
  } finally {
    db.close()
  }
})

test("focus actor tools degrade to unavailable instead of throwing when no service is wired", async () => {
  const { tools, close } = await mainTools()
  try {
    for (const name of ["focus_open", "focus_message", "focus_update", "focus_inspect", "focus_drop"]) {
      const tool = tools.find((candidate) => candidate.name === name)
      assert.ok(tool !== undefined, `${name} must still be advertised`)
      const result = await tool.execute({}, context())
      assert.equal(result.ok, true, result.output)
      assert.match(result.output, new RegExp(`${name} is unavailable`))
    }
  } finally {
    close()
  }
})
