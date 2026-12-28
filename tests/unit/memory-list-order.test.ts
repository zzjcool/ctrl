import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory, setMemoryState } from "../../src/memory/memories.ts"
import { addMemoryPointer, migrateMemoryPointers, updateMemoryPointer } from "../../src/memory/pointers.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { HttpError } from "../../src/server/http.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface OrderFixture {
  db: DatabaseSync
  oldIds: string[]
  rawIds: string[]
  pointerId: string
  newestId: string
}

function oldStamp(index: number): Date {
  return new Date(Date.UTC(2026, 11, 1, 0, 0, index))
}

function seedFixture(): OrderFixture {
  const db = openMemoryDb(":memory:")
  const oldIds: string[] = []
  for (let index = 0; index < 101; index += 1) {
    const memory = addMemory(db, {
      text: `迁移旧记忆 ${index}`,
      sourceSeqs: [index, index + 1],
      now: oldStamp(index),
    }).memory
    oldIds.push(memory.id)
    if (index >= 78) setMemoryState(db, memory.id, "live", {}, oldStamp(index))
  }
  migrateMemoryPointers(db)
  const rawIds: string[] = []
  const fresh: Array<[Date, string]> = [
    [new Date("2026-12-28T03:46:48.413Z"), "ctrl 上传附件须保留原始文件名"],
    [new Date("2026-12-28T03:46:48.406Z"), "ctrl 角色是能力与可运行机器的统一绑定"],
    [new Date("2026-12-28T03:46:48.400Z"), "触发器采用单工具多 action 设计"],
    [new Date("2026-12-28T03:46:48.388Z"), "发送消息后不要强制滚动到底部"],
    [new Date("2026-12-25T15:36:08.705Z"), "用户偏好：每日日程提醒最终交付使用卡片"],
  ]
  for (const [now, text] of fresh) rawIds.push(addMemory(db, { text, now }).memory.id)
  const pointer = addMemoryPointer(db, {
    refs: [12, 13],
    note: "原生指针",
    now: new Date("2026-12-27T10:00:00.000Z"),
  })
  return { db, oldIds, rawIds, pointerId: pointer.id, newestId: rawIds[0] ?? "" }
}

async function getMemories(db: DatabaseSync, query: string): Promise<{ status: number; json: Record<string, any> }> {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-memory-order-"))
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
  const url = new URL(`http://127.0.0.1/api/v1/memories${query}`)
  const ctx = { agentHome: home, memory: { handle: () => db } } as unknown as AppContext
  try {
    await handleMemoryRoutes({} as IncomingMessage, raw as unknown as ServerResponse, ctx, url, "GET", ["", "memories"])
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    status = error.status
    payload = JSON.stringify({ error: error.message })
  } finally {
    rmTreeSync(home)
  }
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function latestStamp(row: Record<string, any>): string {
  const created = String(row.createdAt ?? "")
  const updated = String(row.updatedAt ?? "")
  return updated > created ? updated : created
}

test("default all=1 list merges migrated pointers and new raw memories in latest-time order", async () => {
  const fixture = seedFixture()
  try {
    const listed = await getMemories(fixture.db, "?limit=20&all=1")
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const memories = listed.json.memories as Array<Record<string, any>>
    assert.equal(memories.length, 20)
    assert.equal(new Set(memories.map((row) => row.id)).size, memories.length, "no duplicate ids")
    for (const id of fixture.rawIds) {
      assert.ok(memories.some((row) => row.id === id), `new raw ${id} is in the default top 20`)
    }
    const native = memories.find((row) => row.id === fixture.pointerId)
    assert.equal(native?.kind, "pointer")
    assert.deepEqual(native?.refs, [12, 13])
    const migratedId = fixture.oldIds[99]
    const migrated = memories.filter((row) => row.id === migratedId)
    assert.equal(migrated.length, 1, "the migrated id appears once")
    assert.equal(migrated[0]?.kind, "pointer")
    assert.deepEqual(migrated[0]?.refs, [99, 100])
    const stamps = memories.map(latestStamp)
    for (let index = 1; index < stamps.length; index += 1) {
      assert.ok((stamps[index - 1] ?? "") >= (stamps[index] ?? ""), "rows are ordered by latest time")
    }
    const pointers = listed.json.pointers as Array<Record<string, any>>
    assert.ok(pointers.some((row) => row.id === fixture.pointerId))
    const pointerIds = new Set(pointers.map((row) => row.id))
    assert.ok(memories.filter((row) => row.pointer === true).every((row) => pointerIds.has(row.id)))
  } finally {
    fixture.db.close()
  }
})

test("limit defaults to 20 while limit=1 takes the newest raw and limit=100 fills the page", async () => {
  const fixture = seedFixture()
  try {
    const defaulted = await getMemories(fixture.db, "")
    assert.equal(defaulted.json.memories.length, 20)
    assert.equal(defaulted.json.count, 20)
    const one = await getMemories(fixture.db, "?limit=1")
    assert.equal(one.json.memories.length, 1)
    assert.equal(one.json.memories[0]?.id, fixture.newestId)
    const hundred = await getMemories(fixture.db, "?limit=100")
    assert.equal(hundred.json.memories.length, 100)
    assert.equal(hundred.json.count, 100)
    const capped = await getMemories(fixture.db, "?limit=500")
    assert.equal(capped.json.memories.length, 100)
    const all = await getMemories(fixture.db, "?limit=20&all=1")
    assert.equal(all.json.memories[0]?.id, fixture.newestId)
    assert.equal(all.json.memories.length, 20)
  } finally {
    fixture.db.close()
  }
})

test("state=raw returns every raw memory as ordinary rows and never pointers", async () => {
  const fixture = seedFixture()
  try {
    const listed = await getMemories(fixture.db, "?state=raw&limit=100")
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const memories = listed.json.memories as Array<Record<string, any>>
    assert.equal(memories.length, 83, "78 old raw plus 5 new raw")
    assert.equal(listed.json.count, 83)
    assert.equal(listed.json.pointers, undefined)
    assert.ok(memories.every((row) => row.state === "raw" && row.kind !== "pointer" && row.pointer !== true))
    const ids = new Set(memories.map((row) => row.id))
    assert.ok(fixture.rawIds.every((id) => ids.has(id)))
    assert.equal(ids.has(fixture.oldIds[0]), true, "migrated raw rows stay visible under state=raw")
    const defaultRaw = await getMemories(fixture.db, "?state=raw")
    assert.equal(defaultRaw.json.memories.length, 20)
    const searched = await getMemories(fixture.db, `?state=raw&query=${encodeURIComponent("日程")}`)
    assert.equal(searched.json.memories.some((row: Record<string, any>) => row.id === fixture.rawIds[4]), true)
  } finally {
    fixture.db.close()
  }
})

test("query search finds new raw memories, pointer refs and migrated pointer notes", async () => {
  const fixture = seedFixture()
  try {
    const terms: Array<[string, string]> = [
      ["日程", fixture.rawIds[4] ?? ""],
      ["附件", fixture.rawIds[0] ?? ""],
      ["角色", fixture.rawIds[1] ?? ""],
    ]
    for (const [term, id] of terms) {
      const listed = await getMemories(fixture.db, `?query=${encodeURIComponent(term)}`)
      assert.equal(listed.status, 200)
      assert.equal(listed.json.memories.some((row: Record<string, any>) => row.id === id), true, `query ${term}`)
    }
    const byRef = await getMemories(fixture.db, "?query=12")
    assert.equal(byRef.json.memories.some((row: Record<string, any>) => row.id === fixture.pointerId), true)
    const oldMatch = await getMemories(fixture.db, `?query=${encodeURIComponent("迁移旧记忆 99")}`)
    const legacy = oldMatch.json.memories.find((row: Record<string, any>) => row.id === fixture.oldIds[99])
    assert.equal(legacy?.kind, "pointer")
  } finally {
    fixture.db.close()
  }
})

test("same timestamps keep a deterministic tie-break and updated pointers sort by updatedAt", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const stamp = new Date("2026-12-20T00:00:00.000Z")
    const raw = addMemory(db, { text: "同一时刻的普通记忆", now: stamp }).memory
    const freshPointer = addMemoryPointer(db, { refs: [1], note: "同一时刻的指针", now: stamp })
    const updatedPointer = addMemoryPointer(db, {
      refs: [2],
      note: "稍后更新",
      now: new Date("2026-12-19T00:00:00.000Z"),
    })
    updateMemoryPointer(db, updatedPointer.id, { note: "稍后更新的标注" }, new Date("2026-12-21T00:00:00.000Z"))
    const first = await getMemories(db, "?limit=10")
    const second = await getMemories(db, "?limit=10")
    const firstIds = (first.json.memories as Array<Record<string, any>>).map((row) => String(row.id))
    const secondIds = (second.json.memories as Array<Record<string, any>>).map((row) => String(row.id))
    assert.deepEqual(firstIds, secondIds)
    assert.equal(firstIds.length, 3)
    assert.equal(firstIds[0], updatedPointer.id)
    assert.deepEqual(firstIds.slice(1), [raw.id, freshPointer.id].sort())
  } finally {
    db.close()
  }
})
