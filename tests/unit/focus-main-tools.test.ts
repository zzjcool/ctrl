import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools, MAIN_FOCUS_TOOL_NAMES } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface MainHarness {
  tools: ToolSpec[]
  runtime: FakeFocusActorRuntime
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
    const extra = await tool.execute({ title: "t", goal: "g", nope: 1 }, CTX)
    assert.equal(extra.ok, false)
    assert.match(extra.output, /unexpected parameter/u)
    const badChecks = await tool.execute({ title: "t", goal: "g", checks: "not-array" }, CTX)
    assert.equal(badChecks.ok, false)
    const badBudget = await tool.execute({ title: "t", goal: "g", token_budget: 0 }, CTX)
    assert.equal(badBudget.ok, false)
    assert.match(badBudget.output, /positive integer/u)
    const opened = await tool.execute(
      {
        title: "build feature",
        goal: "make it work",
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
  } finally {
    h.close()
  }
})

test("focus_message validates mode and delivers messages to the focus actor", async () => {
  const h = harness()
  try {
    const opened = await h.tool("focus_open").execute({ title: "msg", goal: "listen" }, CTX)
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
      { title: "inspect me", goal: "look", token_budget: 500, max_steps: 7 },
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
    const opened = await h.tool("focus_open").execute({ title: "drop me", goal: "stop" }, CTX)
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
