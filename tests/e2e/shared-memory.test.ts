import assert from "node:assert/strict"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { memoryDbPath } from "../../src/memory/db.ts"
import { workerMemoryOrigin } from "../../src/memory/shared-memory.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import sharedMemoryExtension from "../../src/workers/memory-extension.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface ExtensionTool {
  execute(
    toolCallId: string,
    params: unknown,
  ): Promise<{ content: Array<{ type: string; text: string }>; details: { ok: boolean } }>
}

function extensionTools(): Map<string, ExtensionTool> {
  const tools = new Map<string, ExtensionTool>()
  sharedMemoryExtension({
    registerTool(tool) {
      tools.set(tool.name, tool as unknown as ExtensionTool)
    },
  })
  return tools
}

function namedTool(tools: readonly ToolSpec[], name: string): ToolSpec {
  const found = tools.find((tool) => tool.name === name)
  assert.ok(found, `missing tool ${name}`)
  return found
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

async function focusRemember(running: RunningServer, workspace: string, tag: string) {
  const focus = await running.ctx.focusActors!.openFocus({
    title: "shared memory focus",
    goal: "prove main focus worker share one memory library",
    cwd: workspace,
  })
  const focusTools = running.ctx.focusActors!.createToolsForFocus(focus.id)
  const result = await namedTool(focusTools, "remember").execute(
    { kind: "lesson", text: `focus writes ${tag}focusalpha`, tags: ["e2e"], salience: 0.8 },
    CTX,
  )
  assert.equal(result.ok, true, result.output)
  const entry = JSON.parse(result.output) as { id: string; origin?: string }
  assert.equal(entry.origin, `focus:${focus.id}`)
  return { focus, focusTools, entry }
}

function assertDbRows(dbPath: string, ids: readonly string[], origins: readonly string[]): void {
  const direct = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const placeholders = ids.map(() => "?").join(", ")
    const rows = direct
      .prepare(`SELECT id, origin FROM memories WHERE id IN (${placeholders})`)
      .all(...ids) as Array<Record<string, unknown>>
    assert.deepEqual(rows.map((row) => String(row.origin)).sort(), [...origins].sort())
    assert.equal(rows.length, ids.length)
  } finally {
    direct.close()
  }
}

test("main, focus and worker share one memory db end to end", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-shared-memory-e2e-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-shared-memory-e2e-work-"))
  const savedDb = process.env.CTRL_MEMORY_DB
  const savedOrigin = process.env.CTRL_MEMORY_ORIGIN
  const running = await startServer({
    root,
    agent: "sharedmem",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    focusRuntime: new FakeFocusActorRuntime(),
  })
  try {
    const dbPath = memoryDbPath(running.ctx.agentHome)
    assert.equal(existsSync(dbPath), true, `memory db missing at ${dbPath}`)
    const tag = `e2e${Date.now().toString(36)}`
    const { focus, focusTools, entry: focusEntry } = await focusRemember(running, workspace, tag)

    process.env.CTRL_MEMORY_DB = dbPath
    process.env.CTRL_MEMORY_ORIGIN = workerMemoryOrigin("e2e-job-1")
    const workerTools = extensionTools()
    const workerRemember = await workerTools.get("remember")!.execute("call-worker-remember", {
      kind: "event",
      text: `worker writes ${tag}workeralpha`,
      tags: ["e2e"],
    })
    assert.equal(workerRemember.details.ok, true, workerRemember.content[0]?.text)
    const workerEntry = JSON.parse(workerRemember.content[0]!.text) as { id: string; origin?: string }
    assert.equal(workerEntry.origin, "worker:e2e-job-1")

    const mainEntry = running.ctx.agentMemory.remember({
      kind: "decision",
      text: `main writes ${tag}mainalpha`,
      tags: ["e2e"],
      salience: 0.9,
    })
    assert.equal(mainEntry.origin, "main")

    const mainRecall = namedTool(running.ctx.tools, "recall")
    const mainSeesFocus = await mainRecall.execute({ mode: "grep", pattern: `${tag}focusalpha` }, CTX)
    assert.ok(mainSeesFocus.output.includes(focusEntry.id), mainSeesFocus.output)
    const mainSeesWorker = await mainRecall.execute({ mode: "grep", pattern: `${tag}workeralpha` }, CTX)
    assert.ok(mainSeesWorker.output.includes(workerEntry.id), mainSeesWorker.output)
    const mainRead = await mainRecall.execute({ mode: "read", ids: [focusEntry.id, workerEntry.id] }, CTX)
    assert.match(mainRead.output, new RegExp(`origin focus:${focus.id}`, "u"))
    assert.match(mainRead.output, /origin worker:e2e-job-1/u)

    const focusRecall = await namedTool(focusTools, "recall").execute(
      { mode: "grep", pattern: `${tag}mainalpha` },
      CTX,
    )
    assert.ok(focusRecall.output.includes(mainEntry.id), focusRecall.output)
    const workerRecall = await workerTools.get("recall")!.execute("call-worker-recall", {
      mode: "grep",
      pattern: `${tag}mainalpha`,
    })
    assert.ok((workerRecall.content[0]?.text ?? "").includes(mainEntry.id), workerRecall.content[0]?.text)

    assertDbRows(
      dbPath,
      [mainEntry.id, focusEntry.id, workerEntry.id],
      [`focus:${focus.id}`, "main", "worker:e2e-job-1"],
    )
  } finally {
    restoreEnv("CTRL_MEMORY_DB", savedDb)
    restoreEnv("CTRL_MEMORY_ORIGIN", savedOrigin)
    await running.close()
    rmTreeSync(root)
    rmTreeSync(workspace)
  }
})
