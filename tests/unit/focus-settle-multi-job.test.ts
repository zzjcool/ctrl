import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import { updateJobMeta, writeJobMeta, writeJobOutcome } from "../../src/jobs/store.ts"
import type { JobState, JobView } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  attachTicketJob,
  getFocus,
  openDispatchTicket,
  settleDispatchTicket,
  settleTicketIfExited,
} from "../../src/memory/focus.ts"
import { rmTreeSync } from "../support/scratch.ts"

const FIRST_JOB = "20261208T104724Z-aa0001"
const SECOND_JOB = "20261208T104724Z-aa0002"

function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-focus-settle-"))
}

function jobView(id: string, state: JobState, focusId: string, code?: number | null): JobView {
  return {
    id,
    task: `真活 ${id}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "high",
    pid: 1,
    startedAt: "2026-12-08T10:47:24.000Z",
    elapsedMs: 1_000,
    state,
    focusId,
    ...(code === undefined ? {} : { code }),
  }
}

function seedMeta(home: string, id: string, focusId: string): void {
  writeJobMeta(home, {
    id,
    task: `真活 ${id}`,
    cwd: "/tmp",
    model: "fake-model",
    thinking: "high",
    pid: 1,
    startedAt: "2026-12-08T10:47:24.000Z",
    focusId,
  })
}

test("a green exit keeps the focus doing while a sibling job is still running", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "真活：改 focus 结算", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: FIRST_JOB })
    attachTicketJob(db, { focusId: ticket.id, jobId: SECOND_JOB })
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "running", ticket.id)))
    const early = settleDispatchTicket(db, { focusId: ticket.id, jobId: FIRST_JOB, state: "exited", code: 0, declaredOutcome: true })
    assert.equal(early, undefined, "the first job out does not settle the ticket")
    assert.equal(getFocus(db, ticket.id)?.state, "doing", "the ticket waits for the job that is still running")
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "exited", ticket.id, 0)))
    const settled = settleDispatchTicket(db, { focusId: ticket.id, jobId: SECOND_JOB, state: "exited", code: 0, declaredOutcome: true })
    assert.equal(settled?.state, "review", "the last job out hands the declared done to the human")
    assert.equal(getFocus(db, ticket.id)?.state, "review")
  } finally {
    db.close()
  }
})

test("the job being settled never blocks its own ticket", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "只挂一个 job", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: FIRST_JOB })
    syncJobRecord(db, jobRecordFromView(jobView(FIRST_JOB, "running", ticket.id)))
    const settled = settleDispatchTicket(db, { focusId: ticket.id, jobId: FIRST_JOB, state: "exited", code: 0, declaredOutcome: true })
    assert.equal(settled?.state, "review", "a lone job's declared done still needs executable checks")
    assert.ok(settled?.evidence?.some((entry) => typeof entry === "object" && entry.kind === "job" && entry.id === FIRST_JOB))
  } finally {
    db.close()
  }
})

test("a blocked exit is not held back by a sibling job", () => {
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "红了的那个先回话", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: FIRST_JOB })
    attachTicketJob(db, { focusId: ticket.id, jobId: SECOND_JOB })
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "running", ticket.id)))
    const blocked = settleDispatchTicket(db, { focusId: ticket.id, jobId: FIRST_JOB, state: "exited", code: 3 })
    assert.equal(blocked?.state, "blocked", "a failed job still parks the ticket")
    assert.match(blocked?.why ?? "", /exit=3/u)
  } finally {
    db.close()
  }
})

test("settleTicketIfExited holds the ticket while a sibling job is still running", () => {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "真活：跨 20 分钟", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: FIRST_JOB })
    attachTicketJob(db, { focusId: ticket.id, jobId: SECOND_JOB })
    seedMeta(home, FIRST_JOB, ticket.id)
    updateJobMeta(home, FIRST_JOB, { exitedAt: "2026-12-08T10:47:24.000Z", code: 0 })
    writeJobOutcome(home, FIRST_JOB, { state: "done", detail: "真活做完了" })
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "running", ticket.id)))
    const early = settleTicketIfExited(db, { agentHome: home, focusId: ticket.id, jobId: FIRST_JOB })
    assert.equal(early, undefined, "the exited job does not settle the ticket on its own")
    assert.equal(getFocus(db, ticket.id)?.state, "doing")
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "exited", ticket.id, 0)))
    const settled = settleTicketIfExited(db, { agentHome: home, focusId: ticket.id, jobId: FIRST_JOB })
    assert.equal(settled?.state, "review", "once nothing else runs the exited job hands the done to review")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("settleTicketIfExited does nothing while meta.exitedAt is empty", () => {
  const home = scratchHome()
  const db = openMemoryDb(":memory:")
  try {
    const ticket = openDispatchTicket(db, { task: "还没退出的 job", source: "chat" })
    attachTicketJob(db, { focusId: ticket.id, jobId: FIRST_JOB })
    attachTicketJob(db, { focusId: ticket.id, jobId: SECOND_JOB })
    seedMeta(home, FIRST_JOB, ticket.id)
    syncJobRecord(db, jobRecordFromView(jobView(SECOND_JOB, "running", ticket.id)))
    assert.equal(settleTicketIfExited(db, { agentHome: home, focusId: ticket.id, jobId: FIRST_JOB }), undefined)
    assert.equal(getFocus(db, ticket.id)?.state, "doing")
    assert.equal(settleTicketIfExited(db, { agentHome: home, focusId: ticket.id, jobId: "20261208T104724Z-nope00" }), undefined)
    assert.equal(getFocus(db, ticket.id)?.state, "doing")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})
