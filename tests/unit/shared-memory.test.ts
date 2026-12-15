import assert from "node:assert/strict"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { ensureMemoryOriginColumn, memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { getMemory } from "../../src/memory/memories.ts"
import { createRecallTool } from "../../src/memory/recall.ts"
import {
  createSharedRememberTool,
  focusMemoryOrigin,
  RECALL_TOOL_NAME,
  REMEMBER_TOOL_NAME,
  rememberSharedMemory,
  workerMemoryOrigin,
} from "../../src/memory/shared-memory.ts"
import type { WorkerHandle, WorkerSpawnSpec } from "../../src/ports/worker.ts"
import { memoryExtensionPath } from "../../src/workers/embedded-pi.ts"
import sharedMemoryExtension from "../../src/workers/memory-extension.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface ExtensionTool {
  name: string
  execute(toolCallId: string, params: unknown): Promise<{ content: Array<{ type: string; text: string }>; details: { ok: boolean } }>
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

function captureHandle(): WorkerHandle {
  return {
    jobId: "captured",
    pid: process.pid,
    steerable: false,
    submit: () => undefined,
    control: () => undefined,
    steer: async () => ({ ok: false, reason: "not-steerable" }),
    abort: async () => ({ ok: false, reason: "not-steerable" }),
    onFrame: () => () => undefined,
    close: async () => undefined,
  }
}

test("main, focus and worker origins write one memory db and read each other back", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-shared-memory-"))
  try {
    const file = memoryDbPath(home)
    const db = openMemoryDb(file)
    const main = createSqliteAgentMemory({ db, origin: "main" })
    const mainEntry = main.remember({ kind: "decision", text: "共享记忆 alpha 来自 main", tags: ["shared"], salience: 0.9 })
    const focusEntry = rememberSharedMemory(
      db,
      { kind: "lesson", text: "共享记忆 beta 来自 focus", tags: ["shared"], salience: 0.7 },
      { origin: focusMemoryOrigin("foc-42") },
    )
    const workerEntry = rememberSharedMemory(
      db,
      { kind: "skill", text: "共享记忆 gamma 来自 worker", tags: ["shared"], salience: 0.5 },
      { origin: workerMemoryOrigin("job-77") },
    )
    assert.equal(getMemory(db, mainEntry.id)?.origin, "main")
    assert.equal(getMemory(db, focusEntry.id)?.origin, "focus:foc-42")
    assert.equal(getMemory(db, workerEntry.id)?.origin, "worker:job-77")

    const recall = createRecallTool({ db })
    const listed = await recall.execute({ mode: "ls", limit: 50 }, CTX)
    assert.equal(listed.ok, true, listed.output)
    for (const needle of [mainEntry.id, focusEntry.id, workerEntry.id, "origin=main", "origin=focus:foc-42", "origin=worker:job-77"]) {
      assert.ok(listed.output.includes(needle), `${needle} missing from recall ls:\n${listed.output}`)
    }
    const read = await recall.execute({ mode: "read", ids: [focusEntry.id] }, CTX)
    assert.match(read.output, /origin focus:foc-42/u)
    db.close()

    const reopened = openMemoryDb(file)
    const recallAgain = createRecallTool({ db: reopened })
    for (const [needle, id] of [["共享记忆 alpha", mainEntry.id], ["共享记忆 beta", focusEntry.id], ["共享记忆 gamma", workerEntry.id]] as const) {
      const found = await recallAgain.execute({ mode: "grep", pattern: needle }, CTX)
      assert.equal(found.ok, true, found.output)
      assert.ok(found.output.includes(id), `${needle} should read back from ${file}:\n${found.output}`)
    }
    reopened.close()
  } finally {
    rmTreeSync(home)
  }
})

test("the worker pi extension remembers with its env origin and recalls what main wrote", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-worker-memory-"))
  const savedDb = process.env.CTRL_MEMORY_DB
  const savedOrigin = process.env.CTRL_MEMORY_ORIGIN
  try {
    const file = memoryDbPath(home)
    const db = openMemoryDb(file)
    const mainEntry = createSqliteAgentMemory({ db, origin: "main" }).remember({
      kind: "fact",
      text: "main 写下的共享事实 delta",
      tags: ["main"],
    })
    db.close()

    process.env.CTRL_MEMORY_DB = file
    process.env.CTRL_MEMORY_ORIGIN = workerMemoryOrigin("job-42")
    const tools = extensionTools()
    assert.deepEqual([...tools.keys()].sort(), [RECALL_TOOL_NAME, REMEMBER_TOOL_NAME].sort())

    const remembered = await tools.get(REMEMBER_TOOL_NAME)?.execute("call-remember", {
      kind: "event",
      text: "worker 写下的共享事件 epsilon",
      tags: ["worker"],
      salience: 0.65,
    })
    assert.ok(remembered !== undefined)
    assert.equal(remembered.details.ok, true, remembered.content[0]?.text)
    const entry = JSON.parse(remembered.content[0]?.text ?? "{}") as { id: string; origin?: string; kind: string }
    assert.equal(entry.kind, "event")
    assert.equal(entry.origin, "worker:job-42")

    const rememberedMain = await tools.get(RECALL_TOOL_NAME)?.execute("call-recall", {
      mode: "grep",
      pattern: "共享事实 delta",
    })
    assert.ok(rememberedMain !== undefined)
    assert.ok((rememberedMain.content[0]?.text ?? "").includes(mainEntry.id), rememberedMain.content[0]?.text)

    const verify = openMemoryDb(file)
    const mainRecall = createRecallTool({ db: verify })
    const seen = await mainRecall.execute({ mode: "grep", pattern: "共享事件 epsilon" }, CTX)
    assert.ok(seen.output.includes(entry.id), seen.output)
    const row = getMemory(verify, entry.id)
    assert.equal(row?.origin, "worker:job-42")
    assert.equal(row?.importance, 0.65)
    assert.deepEqual(row?.tags, ["worker"])
    verify.close()
  } finally {
    if (savedDb === undefined) delete process.env.CTRL_MEMORY_DB
    else process.env.CTRL_MEMORY_DB = savedDb
    if (savedOrigin === undefined) delete process.env.CTRL_MEMORY_ORIGIN
    else process.env.CTRL_MEMORY_ORIGIN = savedOrigin
    rmTreeSync(home)
  }
})

test("shared remember keeps the engine validation semantics and refuses an unproven count", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db, origin: "focus:foc-validation" })
    const badKind = await tool.execute({ kind: "bogus", text: "x" }, CTX)
    assert.equal(badKind.ok, false)
    assert.equal(badKind.output, "remember requires a valid kind and text")
    const empty = await tool.execute({ kind: "fact", text: "   " }, CTX)
    assert.equal(empty.ok, false)
    assert.equal(empty.output, "remember requires text that says something; an empty memory is not stored")
    const count = await tool.execute({ kind: "fact", text: "这里只有 2 条规则钉住端口分配" }, CTX)
    assert.equal(count.ok, false)
    assert.match(count.output, /a count is a claim/u)
  } finally {
    db.close()
  }
})

test("a duplicate shared write keeps every writer origin instead of overwriting it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const first = rememberSharedMemory(db, { kind: "fact", text: "the shared sidecar caches the cwd" }, { origin: "main" })
    const second = rememberSharedMemory(
      db,
      { kind: "fact", text: "The Shared Sidecar Caches The Cwd." },
      { origin: "focus:foc-9" },
    )
    assert.equal(second.id, first.id)
    assert.equal(getMemory(db, first.id)?.origin, "main,focus:foc-9")
  } finally {
    db.close()
  }
})

test("a worker spawn carries the shared memory extension and the shared db env", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-worker-memory-spawn-"))
  const cwd = mkdtempSync(path.join(tmpdir(), "ctrl-worker-memory-work-"))
  const captured: WorkerSpawnSpec[] = []
  const runner = new JobRunner({
    agentHome: home,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
    workerFactory: (spec) => {
      captured.push(spec)
      return captureHandle()
    },
  })
  try {
    const reply = runner.delegate({ task: "write a shared memory", cwd }, cwd)
    assert.equal(reply.ok, true, reply.output)
    const id = reply.id as string
    const spec = captured[0]
    assert.ok(spec !== undefined)
    const extensionIndex = spec.args.indexOf("--extension")
    assert.ok(extensionIndex >= 0, spec.args.join(" "))
    const extension = spec.args[extensionIndex + 1]
    assert.equal(extension, memoryExtensionPath())
    assert.equal(existsSync(extension ?? ""), true)
    assert.equal(spec.env?.CTRL_MEMORY_DB, memoryDbPath(home))
    assert.equal(spec.env?.CTRL_MEMORY_ORIGIN, `worker:${id}`)
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    runner.detachAll()
    rmTreeSync(home)
    rmTreeSync(cwd)
  }
})

test("the memory-origin migration adds the column to an existing memories table once", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(
      "CREATE TABLE memories (id TEXT PRIMARY KEY, kind TEXT, text TEXT NOT NULL, tags TEXT, importance REAL, " +
        "state TEXT, into_id TEXT, reason TEXT, source_from INTEGER, source_to INTEGER, normalized_hash TEXT, " +
        "pinned INTEGER, created_at TEXT, updated_at TEXT, access_count INTEGER, last_recalled_at TEXT)",
    )
    db.exec(
      "INSERT INTO memories(id, kind, text, tags, importance, state, normalized_hash, created_at, updated_at) " +
        "VALUES ('mem-old', 'fact', 'legacy row', '[]', 0.5, 'raw', 'h', '2026-01-01', '2026-01-01')",
    )
    ensureMemoryOriginColumn(db)
    ensureMemoryOriginColumn(db)
    const columns = (db.prepare("PRAGMA table_info(memories)").all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name ?? ""),
    )
    assert.equal(columns.filter((name) => name === "origin").length, 1)
    const row = db.prepare("SELECT origin FROM memories WHERE id = 'mem-old'").get() as Record<string, unknown> | undefined
    assert.equal(row?.origin, null)
  } finally {
    db.close()
  }
})
