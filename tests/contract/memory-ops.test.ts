import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { applyCompactionOp } from "../../src/memory/compaction-exec.ts"
import { auditMemoryOp, newCompactionOpId } from "../../src/memory/compaction-ops.ts"
import { memoryDbPath, openMemoryDb, writeMeta } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { apiRequest, type GatewayReply } from "../support/http-gateway.ts"

const AGENT = "memory-ops"

const NOW = new Date("2026-12-08T10:00:00.000Z")

let running: RunningServer

let root = ""

let workspace = ""

function withDb<T>(read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function seedRaw(text: string): string {
  return withDb((db) => addMemory(db, { text, now: NOW }).memory.id)
}

function keepOp(id: string): string {
  return withDb((db) => {
    const applied = applyCompactionOp(db, { op: "keep", ids: [id] }, { actor: "compactor", now: NOW })
    assert.equal(applied.ok, true)
    const row = db.prepare("SELECT id FROM memory_ops WHERE op = 'keep' ORDER BY rowid DESC LIMIT 1").get()
    return String(row?.id ?? "")
  })
}

function memoryState(id: string): string {
  return withDb((db) => String(db.prepare("SELECT state FROM memories WHERE id = ?").get(id)?.state ?? "missing"))
}

function api(method: string, requestPath: string, body?: unknown): Promise<GatewayReply> {
  return apiRequest(running.port, method, requestPath, body)
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-memory-ops-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-memory-ops-work-"))
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    maxSteps: 2,
    dream: false,
    scheduler: { enabled: false },
    selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "observe-contract-key",
      PI_DURABLE_BASE_URL: "http://127.0.0.1:9/v1",
      PI_DURABLE_MODEL: "fake-model",
    },
  })
})

after(async () => {
  await running.close()
  await rm(root, { recursive: true, force: true })
  await rm(workspace, { recursive: true, force: true })
})

test("a memory lists the ops that touched it, and an untouched one says so with an empty list", async () => {
  const touched = seedRaw("the cache TTL is 300 seconds in src/cache/ttl.ts")
  const opId = keepOp(touched)
  const history = await api("GET", `/api/memories/${touched}/ops`)
  assert.equal(history.status, 200, history.text)
  assert.equal(history.json.id, touched)
  assert.equal(history.json.count, 1)
  const op = history.json.ops[0]
  assert.equal(op.id, opId)
  assert.equal(op.op, "keep")
  assert.equal(op.actor, "compactor")
  assert.equal(op.accepted, true)
  assert.equal(op.rollbackable, true)
  assert.equal(op.rolledBackAt, null)
  assert.deepEqual(op.targets, [touched])

  const untouched = seedRaw("a row nothing has folded yet")
  const empty = await api("GET", `/api/memories/${untouched}/ops`)
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.json.ops, [])
  assert.equal(empty.json.count, 0)

  const missing = await api("GET", "/api/memories/mem-does-not-exist/ops")
  assert.equal(missing.status, 404, missing.text)
  const wrongMethod = await api("POST", `/api/memories/${touched}/ops`)
  assert.equal(wrongMethod.status, 405, wrongMethod.text)
  assert.equal(wrongMethod.headers.allow, "GET")
})

test("a human rollback undoes one op, audits itself as human, and is refused the second time", async () => {
  const id = seedRaw("deploy runs npm run deploy from /srv/app on port 8080")
  const opId = keepOp(id)
  assert.equal(memoryState(id), "live")
  const reply = await api("POST", `/api/memory-ops/${opId}/rollback`)
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.rollback.opId, opId)
  assert.equal(reply.json.rollback.replayed, 1)
  assert.equal(reply.json.rollback.ok, true)
  assert.equal(memoryState(id), "raw", "the keep op is undone")

  const audit = withDb(
    (db) => db.prepare("SELECT actor, op, targets FROM memory_ops WHERE op = 'rollback'").all() as Array<Record<string, unknown>>,
  )
  assert.equal(audit.length, 1)
  assert.equal(audit[0]?.actor, "human", "the panel rollback is a human act, not an agent one")
  assert.deepEqual(JSON.parse(String(audit[0]?.targets ?? "[]")), [opId])

  const history = await api("GET", `/api/memories/${id}/ops`)
  const rolled = history.json.ops.find((op: any) => op.id === opId)
  assert.equal(typeof rolled.rolledBackAt, "string", "the history shows when the op was undone")
  assert.equal(Number.isFinite(Date.parse(rolled.rolledBackAt)), true, "the stamp is a real instant")
  assert.equal(rolled.rollbackable, false, "a rolled back op cannot be replayed again")

  const again = await api("POST", `/api/memory-ops/${opId}/rollback`)
  assert.equal(again.status, 409, again.text)
  assert.match(String(again.json.error), /was already rolled back/u)
})

test("a rejected op, a rollback op and an unknown op each answer with their own refusal", async () => {
  const id = seedRaw("a row with a rejected op")
  const rejected = withDb((db) => {
    db.prepare(
      "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason, proposal_id) " +
        "VALUES ('mop-rejected-1', NULL, ?, 'keep', 'compactor', ?, NULL, '[]', '[]', 0, ?, NULL)",
    ).run(NOW.toISOString(), JSON.stringify([id]), `${id} is neither in this batch nor recalled this round`)
    return "mop-rejected-1"
  })
  const refused = await api("POST", `/api/memory-ops/${rejected}/rollback`)
  assert.equal(refused.status, 409, refused.text)
  assert.match(String(refused.json.error), /was rejected, so there is nothing to undo/u)

  const unknown = await api("POST", "/api/memory-ops/mop-nobody/rollback")
  assert.equal(unknown.status, 404, unknown.text)
  assert.match(String(unknown.json.error), /no memory op mop-nobody/u)

  const wrongMethod = await api("GET", "/api/memory-ops/mop-nobody/rollback")
  assert.equal(wrongMethod.status, 405, wrongMethod.text)
  assert.equal(wrongMethod.headers.allow, "POST")

  const badId = await api("POST", `/api/memory-ops/${"x".repeat(120)}/rollback`)
  assert.equal(badId.status, 400, badId.text)
})

test("a rollback that an earlier rollback already recorded is named as a rollback op", async () => {
  const id = seedRaw("a row whose rollback is itself a row")
  const opId = keepOp(id)
  const first = await api("POST", `/api/memory-ops/${opId}/rollback`)
  assert.equal(first.status, 200, first.text)
  const rollbackRow = withDb((db) => String(db.prepare("SELECT id FROM memory_ops WHERE op = 'rollback'").get()?.id ?? ""))
  const refused = await api("POST", `/api/memory-ops/${rollbackRow}/rollback`)
  assert.equal(refused.status, 400, refused.text)
  assert.match(String(refused.json.error), /is a rollback/u)
})

test("a row that moved on since the op cannot be rolled back, and the conflict is spelled out", async () => {
  const id = seedRaw("the cache TTL is 300 seconds")
  const opId = keepOp(id)
  withDb((db) => db.prepare("UPDATE memories SET state = 'retired' WHERE id = ?").run(id))
  const refused = await api("POST", `/api/memory-ops/${opId}/rollback`)
  assert.equal(refused.status, 409, refused.text)
  assert.match(String(refused.json.error), /conflict/u)
  assert.equal(memoryState(id), "retired", "a conflicting rollback leaves the row alone")
})

test("an op older than the rows memory_ops keeps is refused instead of pretending it never existed", async () => {
  const id = seedRaw("a row for the trimmed op id")
  keepOp(id)
  const stamp = (1_600_000_000_000).toString(36)
  const trimmedId = `mop-${stamp}-abcd`
  withDb((db) => writeMeta(db, "memory_ops_trimmed", "5"))
  const refused = await api("POST", `/api/memory-ops/${trimmedId}/rollback`)
  assert.equal(refused.status, 404, refused.text)
  assert.match(String(refused.json.error), /older than the 500 rows memory_ops keeps/u)
  assert.match(String(refused.json.error), /trimmed away/u)
})

const OP_KEYS = [
  "accepted",
  "actor",
  "at",
  "createdId",
  "id",
  "op",
  "rejectReason",
  "rollbackable",
  "rolledBackAt",
  "runId",
  "targets",
]

const SECRET_TEXT = "the op history secret row keeps its text on the server"

function auditHistoryRow(target: string, offset: number, accepted: boolean): string {
  const opId = newCompactionOpId(new Date(NOW.getTime() + offset))
  withDb((db) => {
    auditMemoryOp(db, {
      id: opId,
      at: new Date(NOW.getTime() + offset).toISOString(),
      op: "keep",
      actor: "compactor",
      targets: [target],
      before: [],
      after: [],
      accepted,
      ...(accepted ? {} : { rejectReason: "not unprocessed raw of this batch", rejectCode: "visibility" as never }),
    })
  })
  return opId
}

test("the ops of a row are newest first, carry no text or snapshots, and honour a bounded limit", async () => {
  const id = seedRaw(SECRET_TEXT)
  const oldest = auditHistoryRow(id, 0, true)
  const middle = auditHistoryRow(id, 1000, false)
  const newest = auditHistoryRow(id, 2000, true)

  const all = await api("GET", `/api/memories/${id}/ops`)
  assert.equal(all.status, 200, all.text)
  assert.deepEqual(all.json.ops.map((op: any) => op.id), [newest, middle, oldest], "the newest op leads")
  for (const op of all.json.ops) {
    assert.deepEqual(Object.keys(op).sort(), OP_KEYS, "the op view carries exactly its own fields")
    assert.equal("before" in op, false, "the before snapshot never leaves the server")
    assert.equal("after" in op, false, "the after snapshot never leaves the server")
    assert.equal("text" in op, false, "the retired text never leaves the server")
    assert.equal(JSON.stringify(op).includes(SECRET_TEXT.slice(0, 30)), false, "and nothing smuggles the text in another field")
  }

  const two = await api("GET", `/api/memories/${id}/ops?limit=2`)
  assert.equal(two.status, 200, two.text)
  assert.equal(two.json.count, 2)
  assert.deepEqual(two.json.ops.map((op: any) => op.id), [newest, middle], "the limit cuts from the oldest end")

  const capped = await api("GET", `/api/memories/${id}/ops?limit=50`)
  assert.equal(capped.status, 200, `the documented maximum is accepted: ${capped.text}`)
  for (const bad of ["0", "51", "abc", "2.5", "-1"]) {
    const refused = await api("GET", `/api/memories/${id}/ops?limit=${bad}`)
    assert.equal(refused.status, 400, `limit=${bad} must be refused`)
    assert.match(String(refused.json.error), /limit must be an integer between 1 and 50/u)
  }
})

test("a row a merge created lists the op that made it, and rolling that op back removes it", async () => {
  const first = seedRaw("deploy runs npm run deploy from /srv/app on port 8080")
  const second = seedRaw("deploy uses npm run deploy inside /srv/app, port 8080")
  const createdId = withDb((db) => {
    const applied = applyCompactionOp(
      db,
      { op: "merge", ids: [first, second], text: "deploy runs npm run deploy from /srv/app on port 8080" },
      { actor: "compactor", now: NOW },
    )
    assert.equal(applied.ok, true)
    return applied.ok ? applied.createdId ?? "" : ""
  })
  assert.notEqual(createdId, "")
  const history = await api("GET", `/api/memories/${createdId}/ops`)
  assert.equal(history.status, 200, history.text)
  assert.equal(history.json.count, 1, "the new row lists the op that created it, not an empty history")
  const created = history.json.ops[0]
  assert.equal(created.op, "merge")
  assert.equal(created.createdId, createdId)
  assert.equal(created.rollbackable, true, "and that op is the one that can undo the creation")
  assert.deepEqual(created.targets, [first, second])

  const rolled = await api("POST", `/api/memory-ops/${created.id}/rollback`)
  assert.equal(rolled.status, 200, rolled.text)
  assert.deepEqual(rolled.json.rollback.deleted, [createdId])
  assert.equal(memoryState(first), "raw")
  assert.equal(memoryState(second), "raw")
  const gone = await api("GET", `/api/memories/${createdId}/ops`)
  assert.equal(gone.status, 404, gone.text)
})
