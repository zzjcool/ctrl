import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { jobsDir } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const DAY_MS = 24 * 60 * 60 * 1000

interface Reply {
  status: number
  json: any
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
}

let fixture: Fixture

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

function send(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return fetch(`${fixture.running.url}${requestPath}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }).then(async (response) => ({ status: response.status, json: await response.json() }))
}

function setAge(target: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs)
  utimesSync(target, at, at)
}

function agentHome(): string {
  return fixture.running.ctx.agentHome
}

function makeJobDir(id: string, payload: string, ageMs: number): string {
  const dir = path.join(jobsDir(agentHome()), id)
  mkdirSync(dir, { recursive: true })
  const log = path.join(dir, "out.log")
  writeFileSync(log, payload)
  setAge(log, ageMs)
  setAge(dir, ageMs)
  return dir
}

function writeJobRow(id: string): void {
  const db = openMemoryDb(memoryDbPath(agentHome()))
  try {
    syncJobRecord(db, {
      id,
      state: "exited",
      task: "orphan contract fixtures",
      cwd: "/w",
      model: "m",
      startedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 0,
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
  } finally {
    db.close()
  }
}

before(async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-orphans-contract-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-orphans-contract-work-"))
  const running = await startServer({
    root,
    agent: "orphans",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    maxSteps: 2,
    dream: false,
    createLlm: idleLlm,
  })
  fixture = { running, root, workspace }
  mkdirSync(jobsDir(root), { recursive: true })
  writeJobRow("20260101T000000Z-keepdb")
  makeJobDir("20260101T000000Z-keepdb", "0123456789", 30 * DAY_MS)
  makeJobDir("20260102T000000Z-orphan", "abcd", 20 * DAY_MS)
  makeJobDir("20260103T000000Z-fresh1", "cdefgh", 60 * 60_000)
})

after(async () => {
  await fixture.running.close()
  rmSync(fixture.root, { recursive: true, force: true })
  rmSync(fixture.workspace, { recursive: true, force: true })
})

test("GET /api/jobs/orphans previews the orphans and deletes nothing", async () => {
  const reply = await send("GET", "/api/jobs/orphans")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.deepEqual(Object.keys(reply.json).sort(), ["orphan", "orphanBytes", "orphans", "total", "totalBytes"])
  assert.equal(reply.json.total, 3)
  assert.equal(reply.json.orphan, 2)
  assert.equal(reply.json.totalBytes, 10 + 4 + 6)
  assert.equal(reply.json.orphanBytes, 4 + 6)
  assert.deepEqual(
    reply.json.orphans.map((entry: { id: string }) => entry.id),
    ["20260103T000000Z-fresh1", "20260102T000000Z-orphan"],
  )
  for (const entry of reply.json.orphans) {
    assert.deepEqual(Object.keys(entry).sort(), ["bytes", "id", "mtimeMs"])
  }
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260102T000000Z-orphan")), true)
})

test("GET /api/jobs/orphans caps the list without changing the totals", async () => {
  const one = await send("GET", "/api/jobs/orphans?limit=1")
  assert.equal(one.status, 200)
  assert.equal(one.json.orphans.length, 1)
  assert.equal(one.json.orphan, 2)
  assert.equal(one.json.orphanBytes, 10)
  const junk = await send("GET", "/api/jobs/orphans?limit=notanumber")
  assert.equal(junk.status, 200)
  assert.equal(junk.json.orphans.length, 2, "a broken limit falls back to the default")
})

test("POST /api/jobs/orphans removes only the ids it is given", async () => {
  const reply = await send("POST", "/api/jobs/orphans", {
    ids: ["20260102T000000Z-orphan", "20260101T000000Z-keepdb", "20260103T000000Z-fresh1"],
  })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.deepEqual(reply.json, {
    removed: ["20260102T000000Z-orphan"],
    skipped: ["20260101T000000Z-keepdb: still in the jobs table", "20260103T000000Z-fresh1: modified less than 7 days ago"],
  })
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260102T000000Z-orphan")), false)
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260101T000000Z-keepdb")), true)
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260103T000000Z-fresh1")), true)
})

test("POST /api/jobs/orphans refuses every call that does not name real job ids", async () => {
  const kept = makeJobDir("20260104T000000Z-keepme", "keep", 20 * DAY_MS)
  const many = Array.from({ length: 201 }, (_unused, index) => `20260101T000000Z-${index.toString(36).padStart(6, "0")}`)
  const bodies: unknown[] = [
    {},
    { ids: [] },
    { ids: "20260104T000000Z-keepme" },
    { ids: ["../escape"] },
    { ids: ["/etc/passwd"] },
    { ids: ["20260104T000000Z-keepme", 42] },
    { ids: many },
  ]
  for (const body of bodies) {
    const reply = await send("POST", "/api/jobs/orphans", body)
    assert.equal(reply.status, 400, `body ${JSON.stringify(body).slice(0, 80)} must be refused`)
    assert.equal(typeof reply.json.error, "string")
  }
  assert.equal(existsSync(kept), true, "a refused call never deletes anything")
})

test("DELETE /api/jobs/orphans is not a removal", async () => {
  const kept = makeJobDir("20260105T000000Z-keepme", "keep", 20 * DAY_MS)
  const reply = await send("DELETE", "/api/jobs/orphans", { ids: ["20260105T000000Z-keepme"] })
  assert.equal(reply.status, 405)
  assert.match(String(reply.json.error), /method DELETE not allowed/)
  assert.equal(existsSync(kept), true)
})
