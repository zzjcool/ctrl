import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { insertHostSample } from "../../src/memory/store-metrics.ts"
import { completeFocus, upsertFocus } from "../../src/memory/focus.ts"
import { syncJobRecord } from "../../src/jobs/records.ts"
import { addMemory, setMemoryState } from "../../src/memory/memories.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { git } from "../../src/selfedit/git.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

import { apiRequest, type GatewayReply } from "../support/http-gateway.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "counts"

const KEYS = ["focus", "workers", "changes", "memories", "focusUnread", "focusRunning", "focusQueued", "workerRunning", "workerTotal"]

let running: RunningServer

let root = ""

let workspace = ""

let repo = ""

async function mustGit(args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(directory: string): Promise<void> {
  repo = directory
  await mustGit(["init", "-q", "-b", "main"])
  await mustGit(["config", "user.email", "contract@example.com"])
  await mustGit(["config", "user.name", "contract"])
  await mustGit(["config", "commit.gpgsign", "false"])
  await writeFile(path.join(directory, "README.md"), "# counts\n", "utf8")
  await mustGit(["add", "-A"])
  await mustGit(["commit", "-q", "-m", "init"])
}

function seed(work: (db: ReturnType<typeof openMemoryDb>) => void): void {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    work(db)
  } finally {
    db.close()
  }
}

function counts(method = "GET", requestPath = "/api/counts"): Promise<GatewayReply> {
  return apiRequest(running.port, method, requestPath)
}

function reading(body: unknown, key: string): { count: number | null; known: boolean } {
  const payload = body as Record<string, Record<string, unknown>>
  return payload[key] as { count: number | null; known: boolean }
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-counts-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-counts-work-"))
  const repoDir = await mkdtemp(path.join(tmpdir(), "ctrl-counts-repo-"))
  await makeRepo(repoDir)
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: repoDir, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "counts-contract-key",
      PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1",
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(repo)
})

test("GET /api/counts answers the rail numbers and status counters in one reply", async () => {
  seed((db) => {
    createQuestion(db, { text: "先做哪一个？" })
    upsertFocus(db, { text: "收口侧栏计数", state: "open" })
    upsertFocus(db, { text: "已经放弃的那条", state: "dropped" })
    createProposal(db, { id: "prop-open-1", branch: "b1", base: "main", task: "one", status: "open" })
    createProposal(db, { id: "prop-open-2", branch: "b2", base: "main", task: "two", status: "open" })
    createProposal(db, { id: "prop-applied", branch: "b3", base: "main", task: "three", status: "applied" })
    addMemory(db, { text: "计数要从一个回复里来" })
    addMemory(db, { text: "未知不能写成 0" })
    addMemory(db, { text: "记忆 0 条时按钮留空" })
  })

  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)

  assert.equal(Object.hasOwn(reply.json, "inbox"), false, "the inbox row left the rail, so the reply carries no inbox reading at all")
  assert.equal(reading(reply.json, "focus").count, 1, "the dropped focus row is not open work")
  assert.equal(reading(reply.json, "workers").count, 0, "no worker is running")
  assert.equal(reading(reply.json, "changes").count, 2, "only the open change proposals are waiting for a decision")
  assert.equal(reading(reply.json, "memories").count, 3)
  assert.equal(reading(reply.json, "focusUnread").count, 0, "nothing was delivered to the user, so nothing is unread")
  assert.equal(reading(reply.json, "focusRunning").count, 0, "no focus actor is active")
  assert.equal(reading(reply.json, "focusQueued").count, 0, "no focus actor is waiting for a slot")
  assert.equal(reading(reply.json, "workerRunning").count, 0, "no leaf worker is running")
  assert.equal(reading(reply.json, "workerTotal").count, 0, "no leaf worker is running or queued")

  for (const key of KEYS) {
    const entry = reading(reply.json, key)
    assert.equal(entry.known, true, `${key} was measured, so it must say so`)
    assert.equal(Number.isInteger(entry.count), true, `${key} carries a number`)
  }
})

test("every number arrives as a reading, never as a bare count", async () => {
  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), [...KEYS].sort(), "the reply carries exactly the rail numbers and status counters")
  for (const key of KEYS) {
    const entry = (reply.json as Record<string, unknown>)[key]
    assert.equal(typeof entry, "object", `${key} must not be a bare number: a number cannot say "I do not know"`)
    assert.deepEqual(
      Object.keys(entry as Record<string, unknown>).sort(),
      ["count", "known"],
      `${key} carries a count and whether that count is real`,
    )
  }
})

test("POST /api/counts is not taken by the GET branch", async () => {
  const reply = await counts("POST")
  assert.equal(reply.status, 405, reply.text)
  assert.equal((reply.json as Record<string, unknown>).focus, undefined, "a read-only reply must not answer a write")
  assert.match(String((reply.json as Record<string, unknown>).error), /method POST not allowed/)
})

test("a source that cannot be read is unknown while the other three keep their numbers", async () => {
  seed((db) => {
    db.exec("DROP TABLE memories")
  })
  const reply = await counts()
  assert.equal(reply.status, 200, reply.text)
  const memories = reading(reply.json, "memories")
  assert.equal(memories.known, false, "the memories table could not be read, so the memory count is not known")
  assert.equal(memories.count, null, "an unknown count carries no number at all, so nothing can paint a 0")
  for (const key of ["focus", "workers", "changes", "focusUnread"]) {
    assert.equal(reading(reply.json, key).known, true, `${key} was still readable and must keep its number`)
  }
})

test("all=1 returns every memory state, and an explicit state wins over it", async () => {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    db.exec("DROP TABLE IF EXISTS memories")
  } finally {
    db.close()
  }
  seed((db) => {
    addMemory(db, { text: "a fresh raw memory" })
    const live = addMemory(db, { text: "a fresh live memory" })
    setMemoryState(db, live.memory.id, "live")
    const deleted = addMemory(db, { text: "a deleted memory" })
    setMemoryState(db, deleted.memory.id, "deleted")
  })

  const active = await apiRequest(running.port, "GET", "/api/memories")
  assert.equal(active.status, 200, active.text)
  assert.equal(active.json.count, 2, "the default listing stays raw plus live")

  const all = await apiRequest(running.port, "GET", "/api/memories?all=1")
  assert.equal(all.status, 200, all.text)
  assert.equal(all.json.count, 3, "all=1 reaches the inactive rows the drawer hides by default")
  assert.deepEqual(all.json.memories.map((row: any) => row.state).sort(), ["deleted", "live", "raw"])

  const stateAll = await apiRequest(running.port, "GET", "/api/memories?state=all")
  assert.equal(stateAll.status, 200, stateAll.text)
  assert.equal(stateAll.json.count, 3, "state=all says the same thing as all=1")

  const deletedOnly = await apiRequest(running.port, "GET", "/api/memories?all=1&state=deleted")
  assert.equal(deletedOnly.status, 200, deletedOnly.text)
  assert.equal(deletedOnly.json.count, 1, "an explicit state is narrower than all=1")
})

test("GET /api/agent says the memory count is unknown when the table cannot be read", async () => {
  seed((db) => {
    db.exec("DROP TABLE memories")
  })
  const reply = await apiRequest(running.port, "GET", "/api/agent")
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.memory.memories, null, "an unreadable memory table carries no number, so the panel shows a dash")
  assert.equal(typeof reply.json.memory.focusOpen, "number", "the focus reading still answers")
})

test("GET /api/host answers the machine sample and today's focus and worker counts", async () => {
  const now = new Date()
  seed((db) => {
    const focus = upsertFocus(db, { text: "contract: one resolution today", accept: "the test calls it done" })
    completeFocus(db, focus.id, now)
    syncJobRecord(db, {
      id: "contract-host-job-1",
      state: "exited",
      task: "contract host worker",
      cwd: "/tmp",
      model: "",
      startedAt: now.toISOString(),
      code: 0,
      elapsedMs: 1,
      updatedAt: now.toISOString(),
    })
  })
  const reply = await apiRequest(running.port, "GET", "/api/host")
  assert.equal(reply.status, 200, reply.text)
  const payload = reply.json as Record<string, any>
  assert.equal(typeof payload.generatedAt, "string")
  assert.ok(payload.sample !== null, "the machine sample is always present")
  assert.ok(payload.sample.memory === null || typeof payload.sample.memory.percent === "number", "memory is a percent when it can be read")
  assert.ok(typeof payload.sample.process.rssBytes === "number" && payload.sample.process.rssBytes > 0, "ctrl's own resident memory is on the sample")
  assert.ok(typeof payload.sample.process.heapUsedBytes === "number" && payload.sample.process.heapUsedBytes > 0, "and its heap is read beside it")
  assert.equal(typeof payload.sample.process.externalBytes, "number")
  assert.ok(payload.today.focus.done >= 1, "the done landing recorded a state event")
  assert.ok(payload.today.workers.total >= 1, "the jobs ledger answers today's dispatch")
  assert.ok(payload.today.workers.succeeded >= 1)
  const versioned = await apiRequest(running.port, "GET", "/api/v1/host")
  assert.equal(versioned.status, 200, versioned.text)
})

test("GET /api/host/history answers persisted samples the server records on its own", async () => {
  const persistedAt = new Date(Date.now() - 10_000).toISOString()
  seed((db) => {
    insertHostSample(db, {
      at: persistedAt,
      cpu: { percent: 42, cores: 2 },
      memory: { usedBytes: 512, totalBytes: 1024, percent: 50 },
      network: { rxBytesPerSec: 1200, txBytesPerSec: 300 },
      process: { rssBytes: 2048, heapUsedBytes: 1024, externalBytes: 128 },
    })
  })
  const reply = await apiRequest(running.port, "GET", "/api/host/history")
  assert.equal(reply.status, 200, reply.text)
  const payload = reply.json as Record<string, any>
  assert.equal(payload.intervalMs, 1_000, "a point is one second of the machine")
  assert.equal(payload.capacity, 3_600, "the response keeps the history capacity")
  assert.ok(Array.isArray(payload.points), "the history is a list of samples")
  assert.ok(payload.points.length >= 1, "the server samples with no page open, so a page always opens on history")
  assert.ok(payload.points.some((point: Record<string, any>) => point.at === persistedAt), "a persisted sample survives into history")
  const newest = payload.points[payload.points.length - 1]
  assert.equal(typeof newest.at, "string", "each point carries the moment it was read")
  assert.ok(Object.hasOwn(newest, "memory"), "and the readings a sample carries, nulls included")
  if (newest.memory !== null) {
    assert.ok(typeof newest.memory.totalBytes === "number" && newest.memory.totalBytes > 0, "each point carries total memory so a page can draw a percent without another request")
    assert.ok(typeof newest.memory.percent === "number", "and the server's own percent agrees with used over total")
  }
  assert.ok(typeof newest.process.rssBytes === "number" && newest.process.rssBytes > 0, "every history point carries ctrl's own resident memory")
  const ahead = new Date(Date.now() + 60_000).toISOString()
  const empty = await apiRequest(running.port, "GET", `/api/host/history?since=${encodeURIComponent(ahead)}`)
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.json.points, [], "a tab that is already current asks for nothing new")
  const limited = await apiRequest(running.port, "GET", "/api/host/history?limit=2")
  assert.equal(limited.status, 200, limited.text)
  assert.equal(limited.json.points.length, 2, "a page that draws sixty points asks for sixty, not the whole hour")
  const limitedTimes = limited.json.points.map((point: Record<string, any>) => String(point.at ?? ""))
  assert.equal(Date.parse(limitedTimes[0]) < Date.parse(limitedTimes[1]), true, "the latest persisted points come back oldest to newest")
  assert.equal(Date.parse(limitedTimes[1]) >= Date.parse(payload.points[payload.points.length - 1].at), true, "the limited page reaches at least as new as the full read")
  assert.equal((await apiRequest(running.port, "GET", "/api/host/history?limit=0")).status, 400, "zero points is not a page")
  const bogus = await apiRequest(running.port, "GET", "/api/host/history?since=not-a-time")
  assert.equal(bogus.status, 400, "a stamp the server cannot read is refused, not answered with the whole hour")
  const versioned = await apiRequest(running.port, "GET", "/api/v1/host/history")
  assert.equal(versioned.status, 200, versioned.text)
})
