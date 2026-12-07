import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { agentsMdPath } from "../../src/memory/agents-md.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { insertMemoryProposal } from "../../src/memory/compaction-proposals.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { apiRequest, type GatewayReply } from "../support/http-gateway.ts"

const AGENT = "memory-proposals"

let running: RunningServer

let root = ""

let workspace = ""

interface Seeded {
  id: string
  state: string
}

function seedMemory(text: string, kind: string = "fact"): Seeded {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    const written = addMemory(db, { text, kind })
    return { id: written.memory.id, state: written.memory.state }
  } finally {
    db.close()
  }
}

function seedProposal(input: {
  op: string
  targets: string[]
  evidence: string[]
  payload: Record<string, unknown>
}): string {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    const proposal = insertMemoryProposal(db, {
      op: input.op,
      targets: input.targets,
      evidence: input.evidence,
      payload: input.payload,
      now: new Date("2026-12-08T10:00:00.000Z"),
    })
    return proposal.id
  } finally {
    db.close()
  }
}

function withDb<T>(read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(running.ctx.agentHome))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function memoryState(id: string): string {
  return withDb((db) => String(db.prepare("SELECT state FROM memories WHERE id = ?").get(id)?.state ?? "missing"))
}

function api(method: string, requestPath: string, body?: unknown): Promise<GatewayReply> {
  return apiRequest(running.port, method, requestPath, body)
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-proposals-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-proposals-work-"))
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

test("the list names the pending proposals and filters by status", async () => {
  const target = seedMemory("deploy runs npm run deploy from /srv/app on port 8080")
  const id = seedProposal({
    op: "retire",
    targets: [target.id],
    evidence: [target.id],
    payload: { ids: [target.id], evidence: [target.id], note: "superseded by the new deploy page" },
  })
  const listed = await api("GET", "/api/memory-proposals?status=pending")
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.json.count >= 1, true)
  assert.equal(listed.json.pending, listed.json.count, "every listed proposal is pending")
  const found = listed.json.proposals.find((proposal: any) => proposal.id === id)
  assert.ok(found !== undefined, "the seeded proposal is in the list")
  assert.equal(found.op, "retire")
  assert.equal(found.status, "pending")
  assert.deepEqual(found.targets, [target.id])
  assert.equal(found.paste, null, "a retire proposal has nothing to paste")
  const refused = await api("GET", "/api/memory-proposals?status=whatever")
  assert.equal(refused.status, 400, refused.text)
  assert.match(String(refused.json.error), /status must be one of pending, approved, rejected/u)
})

test("approving a retire runs the op once and answers the same settled proposal on the second call", async () => {
  const target = seedMemory("the old cache TTL is 300 seconds", "lesson")
  const id = seedProposal({
    op: "retire",
    targets: [target.id],
    evidence: [target.id],
    payload: { ids: [target.id], evidence: [target.id] },
  })
  const first = await api("POST", `/api/memory-proposals/${id}/approve`)
  assert.equal(first.status, 200, first.text)
  assert.equal(first.json.proposal.status, "approved")
  assert.equal(first.json.alreadyDecided, false)
  assert.equal(first.json.result.op, "retire")
  assert.deepEqual(first.json.result.targets, [target.id])
  assert.equal(memoryState(target.id), "retired", "the memory really moved")
  const opRows = withDb(
    (db) =>
      db.prepare("SELECT actor, op, proposal_id FROM memory_ops WHERE proposal_id = ?").all(id) as Array<Record<string, unknown>>,
  )
  assert.equal(opRows.length, 1, "one approval writes one op")
  assert.equal(opRows[0]?.actor, "human", "the approval is audited as a human act")
  assert.equal(opRows[0]?.op, "retire")

  const second = await api("POST", `/api/memory-proposals/${id}/approve`)
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.alreadyDecided, true, "the second call is answered from the settled proposal")
  assert.equal(second.json.proposal.status, "approved")
  assert.equal(second.json.result, null, "it does not run the op again")
  const after = withDb(
    (db) => Number(db.prepare("SELECT count(*) AS n FROM memory_ops WHERE proposal_id = ?").get(id)?.n ?? 0),
  )
  assert.equal(after, 1, "still exactly one op row")
})

test("a rejected proposal answers its settled status on the second call instead of a 409", async () => {
  const target = seedMemory("an unrelated raw memory kept for this test")
  const id = seedProposal({
    op: "retire",
    targets: [target.id],
    evidence: [target.id],
    payload: { ids: [target.id], evidence: [target.id] },
  })
  const rejected = await api("POST", `/api/memory-proposals/${id}/reject`, { note: "not yet" })
  assert.equal(rejected.status, 200, rejected.text)
  assert.equal(rejected.json.proposal.status, "rejected")
  assert.equal(rejected.json.proposal.note, "not yet")
  assert.equal(memoryState(target.id), "raw", "a rejection changes no memory")
  const again = await api("POST", `/api/memory-proposals/${id}/reject`)
  assert.equal(again.status, 200, again.text)
  assert.equal(again.json.alreadyDecided, true, "a second reject is answered from the settled proposal")
  assert.equal(again.json.proposal.status, "rejected", "the reply says what the proposal really is")
  assert.equal(again.json.result, null)
  const approveAfter = await api("POST", `/api/memory-proposals/${id}/approve`)
  assert.equal(approveAfter.status, 200, approveAfter.text)
  assert.equal(approveAfter.json.alreadyDecided, true)
  assert.equal(approveAfter.json.proposal.status, "rejected", "an approve cannot revive a rejection")
  assert.equal(memoryState(target.id), "raw")
})

test("a decision is never retired, not even by an approval", async () => {
  const decision = seedMemory("we deploy on Friday afternoons only because the vendor window is then", "decision")
  const id = seedProposal({
    op: "retire",
    targets: [decision.id],
    evidence: [decision.id],
    payload: { ids: [decision.id], evidence: [decision.id] },
  })
  const refused = await api("POST", `/api/memory-proposals/${id}/approve`)
  assert.equal(refused.status, 409, refused.text)
  assert.match(String(refused.json.error), /decision: decisions are never retired, not even by a human/u)
  assert.equal(memoryState(decision.id), "raw", "the decision is untouched")
  const listed = await api("GET", "/api/memory-proposals?status=rejected")
  const refusedProposal = listed.json.proposals.find((proposal: any) => proposal.id === id)
  assert.ok(refusedProposal !== undefined, "a refused approval settles the proposal as rejected")
  assert.match(String(refusedProposal.note), /approval refused/u)
})

test("an agents_md proposal hands the section and the text to the human and writes no file", async () => {
  const evidence = seedMemory("the recovery steps live in DESIGN.md")
  const text = "部署前先跑 npm run typecheck，再跑 npm test。"
  const id = seedProposal({
    op: "promote",
    targets: [],
    evidence: [evidence.id],
    payload: { target: "agents_md", section: "部署", text, evidence: [evidence.id] },
  })
  const listed = await api("GET", "/api/memory-proposals?status=pending")
  const proposal = listed.json.proposals.find((entry: any) => entry.id === id)
  assert.ok(proposal !== undefined)
  assert.deepEqual(proposal.paste, { section: "部署", text }, "the panel gets what the human has to paste")

  const approved = await api("POST", `/api/memory-proposals/${id}/approve`)
  assert.equal(approved.status, 200, approved.text)
  assert.equal(approved.json.proposal.status, "approved")
  assert.deepEqual(approved.json.paste, { section: "部署", text }, "the reply repeats the paste text")
  assert.equal(existsSync(agentsMdPath(running.ctx.agentHome)), false, "AGENTS.md belongs to the human: no agent writes it")
})

test("an unknown proposal is a 404, a bad id is a 400 and the wrong method is a 405", async () => {
  const missing = await api("POST", "/api/memory-proposals/mprop-unknown/approve")
  assert.equal(missing.status, 404, missing.text)
  assert.match(String(missing.json.error), /no memory proposal mprop-unknown/u)
  const longId = "m".repeat(120)
  const bad = await api("POST", `/api/memory-proposals/${longId}/approve`)
  assert.equal(bad.status, 400, bad.text)
  const wrongMethod = await api("GET", "/api/memory-proposals/mprop-unknown/approve")
  assert.equal(wrongMethod.status, 405, wrongMethod.text)
  assert.equal(wrongMethod.headers.allow, "POST")
  const noAction = await api("POST", "/api/memory-proposals/mprop-unknown")
  assert.equal(noAction.status, 404, noAction.text)
  const wrongWord = await api("POST", "/api/memory-proposals/mprop-unknown/apply")
  assert.equal(wrongWord.status, 404, "an action nobody serves is a missing path, not a method problem")
  const wrongMethodOnKnown = await api("PUT", "/api/memory-proposals/mprop-unknown/reject")
  assert.equal(wrongMethodOnKnown.status, 405, wrongMethodOnKnown.text)
  assert.equal(wrongMethodOnKnown.headers.allow, "POST", "the allow header names the method the action really takes")
})

test("the pending count is one number read from the table, so an approved proposal does not inflate it", async () => {
  const snapshot = (await api("GET", "/api/memory-proposals")).json
  const before = snapshot.pending
  const totalBefore = snapshot.count
  const first = seedMemory("pending count target one: the sweep starts at 03:00")
  seedProposal({ op: "retire", targets: [first.id], evidence: [first.id], payload: { ids: [first.id], evidence: [first.id] } })
  const second = seedMemory("pending count target two: the sweep writes /var/log/sweep.log")
  seedProposal({ op: "retire", targets: [second.id], evidence: [second.id], payload: { ids: [second.id], evidence: [second.id] } })
  const third = seedMemory("pending count approved target: npm run typecheck runs tsc --noEmit")
  const approvedId = seedProposal({
    op: "promote",
    targets: [],
    evidence: [third.id],
    payload: { target: "agents_md", section: "部署", text: "先跑 npm test", evidence: [third.id] },
  })
  const approved = await api("POST", `/api/memory-proposals/${approvedId}/approve`)
  assert.equal(approved.status, 200, approved.text)
  assert.equal(approved.json.proposal.status, "approved")

  const listed = await api("GET", "/api/memory-proposals?status=pending")
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.json.count, before + 2, "the two still pending proposals are listed")
  assert.equal(listed.json.pending, before + 2, "and the count agrees with the list")
  const all = await api("GET", "/api/memory-proposals")
  assert.equal(all.json.count, totalBefore + 3, "the unfiltered list carries every proposal")
  assert.equal(all.json.pending, before + 2, "the pending count ignores the approved one")
  const panel = await api("GET", "/api/observe?fresh=1")
  assert.equal(panel.status, 200, panel.text)
  assert.equal(panel.json.memory.compaction.pendingProposals, before + 2, "the panel reads the same single count")
})
