import assert from "node:assert/strict"
import { test } from "node:test"
import { CORE_MEMORY_TOOL_NAMES } from "../../src/engine/tools.ts"
import { buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createRecallTool } from "../../src/memory/recall.ts"
import { REMEMBER_TOOL_DESCRIPTION } from "../../src/memory/remember-tool.ts"
import { rememberSharedMemory } from "../../src/memory/shared-memory.ts"
import { agentSystemPrompt, renderToolInventory, toolNamesForPrompt } from "../../src/server/system-prompt.ts"

const SECRET_EXAMPLE = /(?:sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|(?:token|secret)\s*[:=]\s*\S+)/iu

test("main persona states the proactive remember discipline", () => {
  const prompt = agentSystemPrompt({ name: "main", cwd: "/srv/ctrl" })
  assert.match(prompt, /Long-term memory discipline/u)
  for (const needle of [
    "长期偏好",
    "决定",
    "纠正",
    "教训",
    "关键事实",
    "环境约定",
    "remember",
    "refs + note",
    "kind + text",
    "confirm it first",
    "proactively call remember",
    "临时琐事",
    "一次性任务细节",
    "密钥/token/口令/敏感凭证",
    "不要过度调用或重复写入",
    "写完无需长篇宣告",
  ]) {
    assert.ok(prompt.includes(needle), `main prompt states ${needle}`)
  }
  assert.equal(SECRET_EXAMPLE.test(prompt), false, "the discipline carries no secret example")
})

test("remember is advertised in the main tool inventory and available", () => {
  const prompt = agentSystemPrompt({ name: "main", cwd: "/srv/ctrl" })
  assert.ok(toolNamesForPrompt().includes("remember"), "the prompt inventory names remember")
  assert.ok(CORE_MEMORY_TOOL_NAMES.includes("remember"), "the core memory toolset carries remember")
  const inventory = renderToolInventory()
  assert.ok(inventory.includes("- remember —"), inventory)
  assert.ok(prompt.includes(inventory), "the persona prints the inventory once")
  assert.match(REMEMBER_TOOL_DESCRIPTION, /refs/u)
  assert.match(REMEMBER_TOOL_DESCRIPTION, /kind/u)
})

test("focus prompt carries consistent remember guidance", () => {
  const focus = buildFocusSystemPrompt()
  const main = agentSystemPrompt({ name: "main", cwd: "/srv/ctrl" })
  for (const needle of [
    "历史检索",
    "remember",
    "refs",
    "note",
    "kind+text",
    "focus:<id>",
    "确认后再写",
    "临时琐事",
    "一次性任务细节",
    "敏感凭证",
    "过度调用",
    "重复写入",
    "长篇宣告",
  ]) {
    assert.ok(focus.includes(needle), `focus prompt states ${needle}`)
  }
  for (const shared of ["remember", "refs", "note", "临时琐事", "敏感凭证"]) {
    assert.ok(main.includes(shared), `main prompt shares ${shared}`)
  }
  assert.equal(SECRET_EXAMPLE.test(focus), false, "the focus prompt carries no secret example")
})

test("a remembered fact is discoverable through recall", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const entry = rememberSharedMemory(
      db,
      { kind: "preference", text: "长期偏好：回复保持简洁", tags: ["discipline"], salience: 0.8 },
      { origin: "main" },
    )
    const tool = createRecallTool({ db })
    const ctx = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }
    const read = await tool.execute({ mode: "read", ids: [entry.id] }, ctx)
    assert.equal(read.ok, true, read.output)
    assert.ok(read.output.includes(entry.id), read.output)
    const grep = await tool.execute({ mode: "grep", pattern: "长期偏好" }, ctx)
    assert.equal(grep.ok, true, grep.output)
    assert.ok(grep.output.includes(entry.id), grep.output)
  } finally {
    db.close()
  }
})
