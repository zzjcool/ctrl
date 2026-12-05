import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { jobsDir } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const DAY_MS = 24 * 60 * 60 * 1000

const LEDGER_START = "2026-01-01T00:00:00.000Z"

const HISTORY_ID = "20251201T000000Z-histor"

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
      startedAt: LEDGER_START,
      elapsedMs: 0,
      updatedAt: LEDGER_START,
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
  makeJobDir(HISTORY_ID, "history", 25 * DAY_MS)
})

after(async () => {
  await fixture.running.close()
  rmSync(fixture.root, { recursive: true, force: true })
  rmSync(fixture.workspace, { recursive: true, force: true })
})

test("GET /api/jobs/orphans separates pre-ledger history from unrecorded dirs", async () => {
  const reply = await send("GET", "/api/jobs/orphans")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.deepEqual(Object.keys(reply.json).sort(), [
    "ledgerStart",
    "orphan",
    "orphanBytes",
    "orphans",
    "preLedger",
    "preLedgerBytes",
    "preLedgerDirs",
    "total",
    "totalBytes",
    "unrecorded",
    "unrecordedBytes",
  ])
  assert.equal(reply.json.total, 4)
  assert.equal(reply.json.totalBytes, 10 + 4 + 6 + 7)
  assert.equal(reply.json.ledgerStart, LEDGER_START)
  assert.equal(reply.json.preLedger, 1)
  assert.equal(reply.json.preLedgerBytes, 7)
  assert.deepEqual(reply.json.preLedgerDirs, [{ id: HISTORY_ID, bytes: 7, mtimeMs: reply.json.preLedgerDirs[0].mtimeMs }])
  assert.equal(reply.json.unrecorded, 2)
  assert.equal(reply.json.unrecordedBytes, 4 + 6)
  assert.equal(reply.json.orphan, 2, "orphan counts the unrecorded dirs only")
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

test("GET /api/jobs/orphans caps the lists without changing the totals", async () => {
  const one = await send("GET", "/api/jobs/orphans?limit=1")
  assert.equal(one.status, 200)
  assert.equal(one.json.orphans.length, 1)
  assert.equal(one.json.preLedgerDirs.length, 1)
  assert.equal(one.json.orphan, 2)
  assert.equal(one.json.orphanBytes, 10)
  const junk = await send("GET", "/api/jobs/orphans?limit=notanumber")
  assert.equal(junk.status, 200)
  assert.equal(junk.json.orphans.length, 2, "a broken limit falls back to the default")
})

test("POST /api/jobs/orphans archives the pre-ledger ids it is given, and only those", async () => {
  const reply = await send("POST", "/api/jobs/orphans", {
    ids: [HISTORY_ID, "20260102T000000Z-orphan", "20260101T000000Z-keepdb", "20260103T000000Z-fresh1"],
  })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.deepEqual(Object.keys(reply.json).sort(), [
    "archive",
    "archived",
    "bytes",
    "entries",
    "manifest",
    "skipped",
  ])
  assert.deepEqual(reply.json.archived, [HISTORY_ID])
  assert.equal(reply.json.bytes, 7)
  assert.equal(reply.json.entries, 2, "the directory and its out.log")
  assert.match(String(reply.json.archive), /^\d{8}T\d{6}Z-\d+\.tar\.gz$/)
  assert.equal(reply.json.manifest, String(reply.json.archive).replace(/\.tar\.gz$/, ".manifest.json"))
  const reasons = new Map<string, string>(
    reply.json.skipped.map((entry: string) => [entry.split(":")[0], entry]),
  )
  assert.match(String(reasons.get("20260102T000000Z-orphan")), /review it by hand/)
  assert.match(String(reasons.get("20260101T000000Z-keepdb")), /still in the jobs table/)
  assert.match(String(reasons.get("20260103T000000Z-fresh1")), /less than 7 days/)

  const archived = path.join(jobsDir(agentHome()), HISTORY_ID)
  assert.equal(existsSync(archived), false, "the archived directory left the jobs dir")
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260102T000000Z-orphan")), true, "an unrecorded dir needs a human")
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260101T000000Z-keepdb")), true)
  assert.equal(existsSync(path.join(jobsDir(agentHome()), "20260103T000000Z-fresh1")), true)

  const archiveRoot = path.join(agentHome(), "jobs-archive")
  const names = readdirSync(archiveRoot).sort()
  assert.deepEqual(names, [String(reply.json.archive), String(reply.json.manifest)].sort())
  const listing = execFileSync("tar", ["-tzf", path.join(archiveRoot, String(reply.json.archive))], {
    encoding: "utf8",
  })
  assert.match(listing, new RegExp(`${HISTORY_ID}/out\\.log`))
  const manifest = JSON.parse(readFileSync(path.join(archiveRoot, String(reply.json.manifest)), "utf8"))
  assert.equal(manifest.ledgerStart, LEDGER_START)
  assert.equal(manifest.entries.length, 1)
  assert.equal(manifest.entries[0].id, HISTORY_ID)
  assert.equal(manifest.entries[0].verified, true)
  assert.equal(manifest.entries[0].bytes, 7)
  assert.equal(manifest.entries[0].entries, 2)
})

test("POST /api/jobs/orphans/restore puts an archived job back where it came from", async () => {
  const listing = await send("GET", "/api/jobs/orphans")
  assert.equal(listing.json.preLedger, 0, "the history dir is archived")

  const names = readdirSync(path.join(agentHome(), "jobs-archive")).sort()
  const archive = names.find((name) => name.endsWith(".tar.gz")) ?? ""
  const reply = await send("POST", "/api/jobs/orphans/restore", { archive })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.deepEqual(reply.json, { archive, restored: [HISTORY_ID], skipped: [] })
  assert.equal(readFileSync(path.join(jobsDir(agentHome()), HISTORY_ID, "out.log"), "utf8"), "history")

  const again = await send("POST", "/api/jobs/orphans/restore", { archive })
  assert.equal(again.status, 200)
  assert.deepEqual(again.json.restored, [])
  assert.deepEqual(again.json.skipped, [`${HISTORY_ID}: already on disk`])

  const missing = await send("POST", "/api/jobs/orphans/restore", { archive: "20260101T000000Z-9.tar.gz" })
  assert.equal(missing.status, 404)
  const nonsense = await send("POST", "/api/jobs/orphans/restore", { archive: "../escape.tar.gz" })
  assert.equal(nonsense.status, 400)
  const noBody = await send("POST", "/api/jobs/orphans/restore", {})
  assert.equal(noBody.status, 400)
  const wrongMethod = await send("GET", "/api/jobs/orphans/restore")
  assert.equal(wrongMethod.status, 405)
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
  assert.equal(existsSync(kept), true, "a refused call never archives anything")
})

test("DELETE /api/jobs/orphans is not a removal", async () => {
  const kept = makeJobDir("20260105T000000Z-keepme", "keep", 20 * DAY_MS)
  const reply = await send("DELETE", "/api/jobs/orphans", { ids: ["20260105T000000Z-keepme"] })
  assert.equal(reply.status, 405)
  assert.match(String(reply.json.error), /method DELETE not allowed/)
  assert.equal(existsSync(kept), true)
})
