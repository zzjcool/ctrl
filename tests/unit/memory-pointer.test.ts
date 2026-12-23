import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { buildTools } from "../../src/engine/tools.ts"
import { createSqliteAgentMemory } from "../../src/memory/agent-memory.ts"
import { MEMORY_MIGRATIONS, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, countMemories, getMemory, updateMemory } from "../../src/memory/memories.ts"
import {
  MAX_MEMORY_POINTER_REFS,
  MAX_MEMORY_POINTER_REFS_HARD,
  addMemoryPointer,
  countMemoryPointers,
  getMemoryPointer,
  migrateMemoryPointers,
  updateMemoryPointer,
} from "../../src/memory/pointers.ts"
import { createRecallTool } from "../../src/memory/recall.ts"
import { parseRememberArgs } from "../../src/memory/remember-tool.ts"
import { createSharedRememberTool } from "../../src/memory/shared-memory.ts"
import { createMemoryPinTool } from "../../src/memory/tools.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { HttpError } from "../../src/server/http.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 0 }

function fakeRequest(body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

async function callApi(
  db: DatabaseSync,
  method: string,
  query: string,
  body?: unknown,
  id?: string,
): Promise<{ status: number; json: Record<string, any> }> {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-pointer-api-"))
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const segments = id === undefined ? ["", "memories"] : ["", "memories", id]
  const url = new URL(`http://127.0.0.1/api/v1/memories${query}`)
  const ctx = { agentHome: home, memory: { handle: () => db } } as unknown as AppContext
  try {
    await handleMemoryRoutes(fakeRequest(body), raw as unknown as ServerResponse, ctx, url, method, segments)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    status = error.status
    payload = JSON.stringify({ error: error.message })
  } finally {
    rmTreeSync(home)
  }
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

test("migration 57 backfills old memories into pointers idempotently and keeps the old rows", () => {
  const migration = MEMORY_MIGRATIONS.find((entry) => entry.version === 57)
  assert.ok(migration !== undefined, "migration 57 is registered")
  const db = openMemoryDb(":memory:")
  try {
    const small = addMemory(db, { text: "范围短的老记忆", tags: ["legacy"], sourceSeqs: [2, 4], origin: "main" }).memory
    updateMemory(db, small.id, { pinned: true })
    const large = addMemory(db, { text: "范围长的老记忆", sourceSeqs: [0, 100] }).memory
    const bare = addMemory(db, { text: "没有来源的老记忆" }).memory
    migrateMemoryPointers(db)
    migrateMemoryPointers(db)
    assert.equal(countMemoryPointers(db), 3, "a second migration adds nothing")
    assert.equal(countMemories(db, []), 3, "the old memories stay readable")
    const shortPointer = getMemoryPointer(db, small.id)
    assert.equal(shortPointer?.legacyId, small.id)
    assert.deepEqual(shortPointer?.refs, [2, 3, 4])
    assert.equal(shortPointer?.note, "范围短的老记忆")
    assert.deepEqual(shortPointer?.tags, ["legacy"])
    assert.equal(shortPointer?.pinned, true)
    assert.equal(shortPointer?.origin, "main")
    assert.deepEqual(getMemoryPointer(db, large.id)?.refs, [0, 100])
    assert.deepEqual(getMemoryPointer(db, bare.id)?.refs, [])
    assert.equal(getMemory(db, small.id)?.text, "范围短的老记忆")
  } finally {
    db.close()
  }
})

test("remember with refs writes a pointer row while legacy kind+text stays on memories", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const at = new Date("2026-12-08T09:00:00.000Z")
    const memory = createSqliteAgentMemory({ db, now: () => at, origin: "focus:f1" })
    const entry = memory.remember({
      kind: "fact",
      text: "",
      refs: [4, 9],
      note: "一句话标注",
      tags: ["ptr", "ptr", "ops"],
      pinned: true,
    })
    assert.equal(entry.state, "pointer")
    assert.equal(entry.pointer, true)
    assert.equal(entry.pinned, true)
    assert.deepEqual(entry.refs, [4, 9])
    assert.equal(entry.note, "一句话标注")
    assert.equal(entry.seq, 9)
    assert.equal(entry.salience, 1)
    assert.equal(entry.ts, at.toISOString())
    assert.equal(getMemory(db, entry.id), undefined)
    const pointer = getMemoryPointer(db, entry.id)
    assert.equal(pointer?.origin, "focus:f1")
    assert.deepEqual(pointer?.tags, ["ptr", "ops"])

    const shared = createSharedRememberTool({ db, origin: "worker:job-7", now: () => at })
    const pointerReply = await shared.execute({ refs: [1, 2], note: "共享指针", tags: ["shared"], pin: true }, CTX)
    assert.equal(pointerReply.ok, true, pointerReply.output)
    const pointerEntry = JSON.parse(pointerReply.output) as Record<string, any>
    assert.equal(pointerEntry.pointer, true)
    assert.deepEqual(pointerEntry.refs, [1, 2])
    assert.equal(pointerEntry.pinned, true)
    assert.equal(pointerEntry.state, "pointer")

    const legacyReply = await shared.execute({ kind: "fact", text: "旧模式的事实", tags: ["legacy"], salience: 0.6 }, CTX)
    assert.equal(legacyReply.ok, true, legacyReply.output)
    const legacyEntry = JSON.parse(legacyReply.output) as Record<string, any>
    assert.equal(legacyEntry.state, "raw")
    assert.equal(legacyEntry.pointer, undefined)
    assert.equal(getMemory(db, legacyEntry.id)?.text, "旧模式的事实")
    assert.equal(getMemoryPointer(db, legacyEntry.id), undefined)
  } finally {
    db.close()
  }
})

test("remember refs rejects malformed references with current value, limit and example", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = buildTools().find((entry) => entry.name === "remember")
    assert.ok(tool !== undefined)
    const ctx = { ...CTX, remember: createSqliteAgentMemory({ db }).remember }
    for (let count = MAX_MEMORY_POINTER_REFS + 1; count <= MAX_MEMORY_POINTER_REFS_HARD; count += 1) {
      const parsed = parseRememberArgs({
        refs: Array.from({ length: count }, (_, index) => index),
        note: `边界 ${count}`,
      })
      assert.equal(parsed.ok, true, `refs=${count} must be accepted`)
    }
    const shared = createSharedRememberTool({ db })
    const atHard = await shared.execute(
      { refs: Array.from({ length: MAX_MEMORY_POINTER_REFS_HARD }, (_, index) => index), note: "上限指针" },
      CTX,
    )
    assert.equal(atHard.ok, true, atHard.output)
    assert.equal(
      (JSON.parse(atHard.output) as Record<string, any>).refs.length,
      MAX_MEMORY_POINTER_REFS_HARD,
    )
    const overflowCount = MAX_MEMORY_POINTER_REFS_HARD + 1
    const tooMany = await tool.execute(
      { refs: Array.from({ length: overflowCount }, (_, index) => index), note: "过多" },
      ctx,
    )
    assert.equal(tooMany.ok, false)
    assert.match(
      tooMany.output,
      new RegExp(
        `remember: refs 当前 ${overflowCount} 项，超过上限（提示上限 ${MAX_MEMORY_POINTER_REFS} 项，实际可接受至 ${MAX_MEMORY_POINTER_REFS_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      tooMany.output,
      new RegExp(`has ${overflowCount} entries, hint max ${MAX_MEMORY_POINTER_REFS}, hard max ${MAX_MEMORY_POINTER_REFS_HARD}`),
    )
    assert.match(
      tooMany.output,
      new RegExp(`请保留最重要的 ≤${MAX_MEMORY_POINTER_REFS} 个 seq（容错上限 ${MAX_MEMORY_POINTER_REFS_HARD} 个`),
    )
    assert.match(tooMany.output, /示例 \[12, 13\]/u)
    const duplicate = await tool.execute({ refs: [5, 5], note: "重复" }, ctx)
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.output, /重复/u)
    assert.match(duplicate.output, /示例/u)
    const negative = await tool.execute({ refs: [-1], note: "负数" }, ctx)
    assert.equal(negative.ok, false)
    assert.match(negative.output, /当前 -1/u)
    assert.match(negative.output, /非负整数/u)
  } finally {
    db.close()
  }
})

test("memory_pin pins and unpins a pointer while keeping the old memory output shape", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const pointer = addMemoryPointer(db, { refs: [3, 7], note: "要钉住的指针" })
    const tool = createMemoryPinTool({ db })
    const pinned = await tool.execute({ id: pointer.id }, CTX)
    assert.equal(pinned.ok, true, pinned.output)
    const payload = JSON.parse(pinned.output) as Record<string, any>
    assert.equal(payload.pointer, true)
    assert.deepEqual(payload.refs, [3, 7])
    assert.equal(payload.pinned, true)
    assert.equal(getMemoryPointer(db, pointer.id)?.pinned, true)
    const unpinned = await tool.execute({ id: pointer.id, pinned: false }, CTX)
    assert.equal(unpinned.ok, true, unpinned.output)
    assert.equal((JSON.parse(unpinned.output) as Record<string, any>).pinned, false)
    assert.equal(updateMemoryPointer(db, pointer.id, { pinned: true })?.pinned, true)

    const old = addMemory(db, { text: "旧记忆钉住" }).memory
    const oldPinned = await tool.execute({ id: old.id }, CTX)
    assert.equal(oldPinned.ok, true, oldPinned.output)
    assert.deepEqual(JSON.parse(oldPinned.output), { id: old.id, pinned: true, state: "raw" })
  } finally {
    db.close()
  }
})

test("API lists pointers plus uncovered old memories, matches refs, updates and deletes pointers", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const migrated = addMemory(db, { text: "迁移老行", sourceSeqs: [2, 4] }).memory
    migrateMemoryPointers(db)
    const uncovered = addMemory(db, { text: "未覆盖旧行" }).memory
    const created = await callApi(db, "POST", "", { refs: [12, 13], note: "API 指针", tags: ["api"], pin: true })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    const pointerId = String(created.json.memory?.id ?? "")
    assert.ok(pointerId !== "")
    assert.equal(created.json.memory.pointer, true)
    assert.deepEqual(created.json.memory.refs, [12, 13])

    const listed = await callApi(db, "GET", "")
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const memories = listed.json.memories as Array<Record<string, any>>
    assert.equal(memories.filter((row) => row.id === migrated.id).length, 1, "the migrated old row is not duplicated")
    const migratedRow = memories.find((row) => row.id === migrated.id)
    assert.equal(migratedRow?.kind, "pointer")
    assert.deepEqual(migratedRow?.refs, [2, 3, 4])
    assert.equal(migratedRow?.pointer, true)
    assert.ok(memories.some((row) => row.id === uncovered.id && row.kind === "fact"))
    assert.ok(memories.some((row) => row.id === pointerId && row.kind === "pointer"))

    const byRef = await callApi(db, "GET", "?query=12")
    assert.equal((byRef.json.memories as Array<Record<string, any>>).some((row) => row.id === pointerId), true)

    const patched = await callApi(db, "PATCH", "", { pinned: false, note: "改过的标注", tags: ["v2"] }, pointerId)
    assert.equal(patched.status, 200, JSON.stringify(patched.json))
    assert.equal(patched.json.memory.pinned, false)
    assert.equal(patched.json.memory.note, "改过的标注")
    assert.deepEqual(patched.json.memory.tags, ["v2"])
    assert.equal(getMemoryPointer(db, pointerId)?.pinned, false)

    const deleted = await callApi(db, "DELETE", "", undefined, pointerId)
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json))
    assert.equal(deleted.json.deleted, pointerId)
    assert.equal(getMemoryPointer(db, pointerId), undefined)
    const after = await callApi(db, "GET", "")
    assert.equal((after.json.memories as Array<Record<string, any>>).some((row) => row.id === pointerId), false)
  } finally {
    db.close()
  }
})

test("recall read returns pointer details for pointer ids and migrated legacy ids", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const pointer = addMemoryPointer(db, { refs: [3, 5], note: "读指针标注", tags: ["read"], pinned: true })
    const tool = createRecallTool({ db })
    const read = await tool.execute({ mode: "read", ids: [pointer.id] }, CTX)
    assert.equal(read.ok, true, read.output)
    assert.match(read.output, /\[.* pointer pinned/u)
    assert.match(read.output, /refs: 3, 5/u)
    assert.match(read.output, /tags: read/u)
    assert.match(read.output, /pinned: true/u)
    assert.match(read.output, /note: 读指针标注/u)

    const legacy = addMemory(db, { text: "历史记忆", sourceSeqs: [8, 9] }).memory
    migrateMemoryPointers(db)
    const legacyRead = await tool.execute({ mode: "read", ids: [legacy.id] }, CTX)
    assert.equal(legacyRead.ok, true, legacyRead.output)
    assert.match(legacyRead.output, /pointer/u)
    assert.match(legacyRead.output, /refs: 8, 9/u)
    assert.match(legacyRead.output, /note: 历史记忆/u)
  } finally {
    db.close()
  }
})
