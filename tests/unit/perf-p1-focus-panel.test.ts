import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { writeJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { recordLlmRequest } from "../../src/memory/llm-requests.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { unversion } from "../../src/shared/protocol.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

interface Fixture {
  richId: string
  fullText: string
  longTask: string
  shortTask: string
  longEvidence: string
  anotherEvidence: string
  shortEvidence: string
  longDeliverable: string
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-perf-focus-panel-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {},
  } as unknown as IncomingMessage
}

async function call(h: Harness, target: string, method = "GET"): Promise<Reply> {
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
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
  const url = new URL(target, "http://127.0.0.1")
  url.pathname = unversion(url.pathname).pathname
  const segments = url.pathname.split("/").filter((part) => part !== "")
  await handleMemoryRoutes(fakeRequest(), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function itemOf(reply: Reply, id: string): Record<string, any> | undefined {
  return (reply.json.items as Array<Record<string, any>>).find((item) => item.id === id)
}

const PANEL_USAGE_KEYS = [
  "avgMs",
  "cacheRate",
  "cachedTokens",
  "calls",
  "completionTokens",
  "durationMs",
  "errorCalls",
  "okCalls",
  "promptTokens",
  "steps",
  "totalTokens",
  "ttftMs",
]

function seedRecords(h: Harness, fixture: Fixture): void {
  createActorFocus(h.db, {
    id: fixture.richId,
    title: "rich panel focus",
    goal: fixture.fullText,
    cwd: h.home,
    sessionDir: path.join(h.home, fixture.richId, "pi"),
    checks: [],
    deployRequired: false,
    now: "2026-12-15T10:00:00.000Z",
  })
  updateActorFocusState(h.db, fixture.richId, "active", {
    evidence: [fixture.longEvidence, fixture.shortEvidence, fixture.anotherEvidence],
    deliverable: fixture.longDeliverable,
    now: "2026-12-15T10:00:01.000Z",
  })
  const ts = new Date().toISOString()
  recordLlmRequest(h.db, {
    id: "perf-panel-llm-1",
    ts,
    kind: "focus_actor",
    agentKind: "focus",
    focusId: fixture.richId,
    jobId: "20261215T100000Z-aaaaaa",
    model: "model-a",
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 30,
    thoughtTokens: 5,
    durationMs: 400,
  })
  recordLlmRequest(h.db, {
    id: "perf-panel-llm-2",
    ts,
    kind: "worker",
    agentKind: "worker",
    focusId: fixture.richId,
    jobId: "20261215T100001Z-bbbbbb",
    model: "model-b",
    inputTokens: 200,
    outputTokens: 50,
    cachedTokens: 250,
    thoughtTokens: 10,
    durationMs: 600,
    ttftMs: 120,
  })
  recordLlmRequest(h.db, {
    id: "perf-panel-llm-3",
    ts,
    kind: "focus_compaction",
    agentKind: "compaction",
    focusId: fixture.richId,
    model: "model-a",
    inputTokens: 50,
    outputTokens: 10,
    cachedTokens: 50,
    thoughtTokens: 1,
    durationMs: 200,
    ok: false,
    error: "failed",
  })
}

function seedJobs(h: Harness, fixture: Fixture): void {
  writeJobMeta(h.home, {
    id: "20261215T100000Z-aaaaaa",
    task: fixture.longTask,
    cwd: h.home,
    model: "fake-model",
    thinking: "high",
    pid: 0,
    startedAt: "2026-12-15T10:00:00.000Z",
    focusId: fixture.richId,
  })
  writeJobMeta(h.home, {
    id: "20261215T100001Z-bbbbbb",
    task: fixture.shortTask,
    cwd: h.home,
    model: "fake-model",
    thinking: "high",
    pid: 0,
    startedAt: "2026-12-15T10:00:01.000Z",
    focusId: fixture.richId,
  })
}

function seeded(): { h: Harness; fixture: Fixture } {
  const h = harness()
  const fixture: Fixture = {
    richId: "foc-panel-rich",
    fullText: `完整文本 ${"文".repeat(220)}`,
    longTask: `长任务 ${"t".repeat(140)}`,
    shortTask: "短任务保持原文",
    longEvidence: `证据 ${"e".repeat(180)}`,
    anotherEvidence: `第二条 ${"v".repeat(150)}`,
    shortEvidence: "短证据",
    longDeliverable: `交付 ${"d".repeat(520)}`,
  }
  seedRecords(h, fixture)
  seedJobs(h, fixture)
  upsertFocus(h.db, { id: "foc-panel-plain", text: "没有证据的条目", state: "open", now: new Date("2026-12-15T10:00:02.000Z") })
  return { h, fixture }
}

test("focus panel trims heavy fields while keeping field names, job keys, short texts and full item text", async () => {
  const { h, fixture } = seeded()
  try {
    const panel = await call(h, "/api/v1/focus?view=panel&finished=0")
    assert.equal(panel.status, 200)
    const rich = itemOf(panel, fixture.richId)
    assert.ok(rich)
    assert.equal(rich.text, fixture.fullText)
    assert.equal(rich.deliverable, `${fixture.longDeliverable.slice(0, 240)}…`)
    assert.equal(rich.deliverable.length, 241)
    assert.ok(Array.isArray(rich.evidence))
    assert.equal(rich.evidence.length, 3)
    assert.equal(rich.evidence[0], `${fixture.longEvidence.slice(0, 80)}…`)
    assert.equal(rich.evidence[0].length, 81)
    assert.equal(rich.evidence[1], fixture.shortEvidence)
    assert.equal(rich.evidence[2], `${fixture.anotherEvidence.slice(0, 80)}…`)
    assert.ok(rich.usage)
    assert.deepEqual(Object.keys(rich.usage).sort(), PANEL_USAGE_KEYS)
    assert.equal(rich.usage.calls, 3)
    assert.equal(rich.usage.errorCalls, 1)
    assert.equal(rich.usage.okCalls, 2)
    assert.equal(Object.hasOwn(rich.usage, "byAgent"), false)
    assert.equal(Object.hasOwn(rich.usage, "models"), false)
    assert.equal(Object.hasOwn(rich.usage, "thoughtTokens"), false)
    assert.ok(Array.isArray(rich.jobs))
    assert.equal(rich.jobs.length, 2)
    const longJob = rich.jobs.find((job: Record<string, unknown>) => job.id === "20261215T100000Z-aaaaaa")
    const shortJob = rich.jobs.find((job: Record<string, unknown>) => job.id === "20261215T100001Z-bbbbbb")
    assert.ok(longJob)
    assert.ok(shortJob)
    for (const job of [longJob, shortJob]) {
      assert.deepEqual(Object.keys(job).sort(), ["elapsedMs", "id", "startedAt", "state", "task"])
    }
    assert.equal(longJob.task, `${fixture.longTask.slice(0, 80)}…`)
    assert.equal(longJob.task.length, 81)
    assert.equal(shortJob.task, fixture.shortTask)
    assert.equal(shortJob.task.endsWith("…"), false)
    const plain = itemOf(panel, "foc-panel-plain")
    assert.ok(plain)
    assert.equal(Object.hasOwn(plain, "evidence"), false)
    assert.equal(plain.text, "没有证据的条目")
  } finally {
    h.close()
  }
})

test("plain focus lists and single reads keep the full evidence, deliverable, usage and jobs", async () => {
  const { h, fixture } = seeded()
  try {
    const list = await call(h, "/api/v1/focus?all=1&limit=all")
    assert.equal(list.status, 200)
    const full = itemOf(list, fixture.richId)
    assert.ok(full)
    assert.deepEqual(full.evidence, [fixture.longEvidence, fixture.shortEvidence, fixture.anotherEvidence])
    assert.equal(full.deliverable, fixture.longDeliverable)
    assert.ok(Array.isArray(full.usage.byAgent))
    assert.ok(Array.isArray(full.usage.models))
    assert.equal(Object.hasOwn(full.usage, "thoughtTokens"), true)
    assert.equal(full.jobs.find((job: Record<string, unknown>) => job.id === "20261215T100000Z-aaaaaa").task, fixture.longTask)
    const single = await call(h, `/api/v1/focus/${fixture.richId}`)
    assert.equal(single.status, 200)
    assert.deepEqual(single.json.item.evidence, [fixture.longEvidence, fixture.shortEvidence, fixture.anotherEvidence])
    assert.equal(single.json.item.deliverable, fixture.longDeliverable)
    assert.equal(single.json.item.text, fixture.fullText)
    assert.ok(Array.isArray(single.json.item.usage.byAgent))
    assert.ok(Array.isArray(single.json.item.usage.models))
    assert.equal(single.json.item.jobs.find((job: Record<string, unknown>) => job.id === "20261215T100000Z-aaaaaa").task, fixture.longTask)
  } finally {
    h.close()
  }
})
