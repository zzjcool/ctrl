import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { createTools } from "../../src/tools/index.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

interface Page {
  id: string
  section: string
  offset: number
  totalChars: number
  returnedChars: number
  hasMore: boolean
  nextOffset: number | null
  deliverable?: { offset: number; text: string }
  evidence?: Array<{ index: number; offset: number; text: string }>
  text?: string
}

interface Fixture {
  tools: ToolSpec[]
  inspect: ToolSpec
  focusId: string
  deliverable: string
  evidence: string[]
  db: ReturnType<typeof openMemoryDb>
  index: ReturnType<typeof createMemoryIndex>
  home: string
  close(): void
}

async function fixture(): Promise<Fixture> {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-contract-inspect-paging-"))
  const db = openMemoryDb(":memory:")
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
  const runtime = new FakeFocusActorRuntime()
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  const tools = createTools({
    agentHome: home,
    runner,
    memory: index,
    sessionId: "main",
    attachments: new ImageAttachments(),
    focusActors: service,
  })
  const open = tools.find((tool) => tool.name === "focus_open")
  const inspect = tools.find((tool) => tool.name === "focus_inspect")
  assert.ok(open !== undefined && inspect !== undefined)
  const opened = await open.execute({ title: "long submitted report", goal: "G".repeat(3000), stages: ["调研", "实现"] }, CTX)
  assert.equal(opened.ok, true, opened.output)
  const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
  const deliverable = `交付😀${"D".repeat(5200)}\n示例 JSON: {"字段":"完整值"}`
  const evidence = Array.from({ length: 18 }, (_, i) => `证据${i} ${"中😀文".repeat(260)} tail-${i}`)
  const submit = service.createToolsForFocus(focusId).find((tool) => tool.name === "focus_submit_completion")
  assert.ok(submit !== undefined)
  const done = await submit.execute({ summary: "long report done", deliverable, evidence }, CTX)
  assert.equal(done.ok, true, done.output)
  assert.equal(getActorFocus(db, focusId)?.deliverable, deliverable)
  assert.deepEqual(getActorFocus(db, focusId)?.evidence, evidence)
  return {
    tools,
    inspect,
    focusId,
    deliverable,
    evidence,
    db,
    index,
    home,
    close() {
      index.close()
      db.close()
      rmTreeSync(home)
    },
  }
}

function evidenceFromPages(pages: readonly Page[]): string[] {
  const pieces = new Map<number, Array<{ offset: number; text: string }>>()
  for (const page of pages) {
    for (const item of page.evidence ?? []) {
      const list = pieces.get(item.index) ?? []
      list.push({ offset: item.offset, text: item.text })
      pieces.set(item.index, list)
    }
  }
  return [...pieces.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, entries]) => entries.sort((left, right) => left.offset - right.offset).map((entry) => entry.text).join(""))
}

async function pageReport(inspect: ToolSpec, focusId: string, limit: number): Promise<Page[]> {
  const pages: Page[] = []
  let offset = 0
  for (let index = 0; index < 100; index += 1) {
    const result = await inspect.execute({ focus_id: focusId, section: "report", offset, limit }, CTX)
    assert.equal(result.ok, true, result.output)
    assert.ok(result.output.length <= 8_000, `page ${index} is ${result.output.length} chars`)
    const page = JSON.parse(result.output) as Page
    pages.push(page)
    if (!page.hasMore) return pages
    assert.equal(page.nextOffset, page.offset + page.returnedChars)
    assert.ok(page.nextOffset !== null && page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.fail("report paging did not finish")
}

test("focus_inspect reads a long submitted report losslessly in pages under the harness cap", async () => {
  const f = await fixture()
  try {
    const pages = await pageReport(f.inspect, f.focusId, 2500)
    assert.ok(pages.length > 1)
    assert.equal(pages[0]?.totalChars, Array.from(f.deliverable).length + f.evidence.reduce((sum, item) => sum + Array.from(item).length, 0))
    assert.equal(pages.map((page) => page.deliverable?.text ?? "").join(""), f.deliverable)
    assert.deepEqual(evidenceFromPages(pages), f.evidence)
    assert.equal(getActorFocus(f.db, f.focusId)?.actorState, "done")
  } finally {
    f.close()
  }
})

test("focus_inspect default and batch views stay under 8000 chars with paging hints", async () => {
  const f = await fixture()
  try {
    const single = await f.inspect.execute({ focus_id: f.focusId }, CTX)
    assert.equal(single.ok, true, single.output)
    assert.ok(single.output.length <= 8_000, `default view ${single.output.length} chars`)
    const view = JSON.parse(single.output) as Record<string, any>
    assert.ok(view.reportPaging?.deliverable?.next?.section === "deliverable")
    assert.equal(view.reportPaging?.evidence?.evidenceCount, f.evidence.length)
    assert.ok(String(view.deliverable).includes("section=\"deliverable\""))
    const batch = await f.inspect.execute({ focus_ids: [f.focusId] }, CTX)
    assert.equal(batch.ok, true, batch.output)
    assert.ok(batch.output.length <= 8_000)
    const listed = JSON.parse(batch.output) as { focuses: Array<Record<string, unknown>> }
    assert.equal(listed.focuses[0]?.evidence, undefined)
    assert.equal(listed.focuses[0]?.reportPaging, undefined)
    const fullBatch = await f.inspect.execute({ focus_ids: [f.focusId], detail: "full" }, CTX)
    assert.equal(fullBatch.ok, true, fullBatch.output)
    assert.ok(fullBatch.output.length <= 8_000)
  } finally {
    f.close()
  }
})
