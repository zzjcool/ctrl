import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { INSPECT_SECTION_DEFAULT_LIMIT, INSPECT_SECTION_MAX_LIMIT } from "../../src/focus/inspect-view.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { appendFocusMessage, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface InspectPage {
  id: string
  section: string
  offset: number
  limit: number
  totalChars: number
  returnedChars: number
  hasMore: boolean
  nextOffset: number | null
  next?: { focus_id: string; section: string; offset: number; limit: number }
  text?: string
  deliverable?: { offset: number; text: string }
  evidence?: Array<{ index: number; offset: number; text: string }>
  evidenceCount?: number
  note?: string
}

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  tools: ToolSpec[]
  tool(name: string): ToolSpec
  seedReport(deliverable: string, evidence: string[]): Promise<string>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-inspect-paging-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  const tools = createMainFocusTools(service)
  return {
    db,
    tools,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
    async seedReport(deliverable, evidence) {
      const opened = await tools.find((entry) => entry.name === "focus_open")!.execute(
        { title: "long report", goal: "G".repeat(4000), stages: ["调研", "实现"] },
        CTX,
      )
      assert.equal(opened.ok, true, opened.output)
      const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
      updateActorFocusState(db, focusId, "done", {
        deliverable,
        evidence,
        stageSummary: "S".repeat(500),
        now: new Date().toISOString(),
      })
      return focusId
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function parsePage(result: { ok: boolean; output: string }, what: string): InspectPage {
  assert.equal(result.ok, true, `${what}: ${result.output}`)
  assert.ok(result.output.length <= 8_000, `${what} output ${result.output.length} chars exceeds 8000`)
  return JSON.parse(result.output) as InspectPage
}

async function collectPages(tool: ToolSpec, base: Record<string, unknown>, what: string): Promise<InspectPage[]> {
  const pages: InspectPage[] = []
  let offset = 0
  for (let index = 0; index < 200; index += 1) {
    const result = await tool.execute({ ...base, offset }, CTX)
    const page = parsePage(result, `${what} page ${index}`)
    pages.push(page)
    assert.equal(page.offset, offset, `${what} offset echo`)
    assert.ok(page.returnedChars >= 0 && page.returnedChars <= page.limit, `${what} returnedChars`)
    if (page.section === "deliverable") {
      assert.equal(Array.from(page.text ?? "").length, page.returnedChars, `${what} text chars`)
    }
    assert.equal(page.nextOffset, page.hasMore ? page.offset + page.returnedChars : null, `${what} nextOffset`)
    if (!page.hasMore) return pages
    assert.ok(page.nextOffset !== null && page.nextOffset > offset, `${what} advances`)
    assert.equal(page.next?.offset, page.nextOffset, `${what} next args offset`)
    assert.equal(page.next?.focus_id, page.id, `${what} next args focus_id`)
    offset = page.nextOffset
  }
  assert.fail(`${what} did not finish within 200 pages`)
}

function evidenceFromPages(pages: readonly InspectPage[]): string[] {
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

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
}

function expectedEvidenceChars(evidence: readonly string[]): number {
  return evidence.reduce((sum, item) => sum + Array.from(item).length, 0)
}

test("focus_inspect single view keeps a fitting report complete without paging noise", async () => {
  const h = harness()
  try {
    const deliverable = `交付😀${"D".repeat(300)}`
    const evidence = [`E1 ${"甲".repeat(800)}`, `E2👨‍👩‍👧‍👦${"乙".repeat(800)}`]
    const id = await h.seedReport(deliverable, evidence)
    const inspect = h.tool("focus_inspect")
    for (const args of [{ focus_id: id }, { focus_id: id, detail: "full" }]) {
      const view = parsePage(await inspect.execute(args, CTX), "single") as unknown as Record<string, any>
      assert.ok(JSON.stringify(view).length <= 7_400)
      assert.equal(view.deliverable, deliverable)
      assert.deepEqual(view.evidence, evidence)
      assert.equal(view.reportPaging, undefined)
      assert.ok(String(view.goal).length < 4000)
    }
    const summary = parsePage(await inspect.execute({ focus_id: id, detail: "summary" }, CTX), "summary") as unknown as Record<string, any>
    assert.equal(summary.goal, undefined)
    assert.equal(summary.evidence, undefined)
    assert.ok(String(summary.deliverablePreview).startsWith("交付😀"))
  } finally {
    h.close()
  }
})


test("focus_inspect keeps a roomy report complete by compacting goal and messages", async () => {
  const h = harness()
  try {
    const deliverable = `交付${"D".repeat(490)}`
    const evidence = Array.from({ length: 25 }, (_, index) => `EV-${index} ${"证".repeat(190)}`)
    const id = await h.seedReport(deliverable, evidence)
    for (let index = 0; index < 8; index += 1) {
      appendFocusMessage(h.db, {
        focusId: id,
        sender: "system",
        mode: "normal",
        text: `msg-${index} ${"M".repeat(700)}`,
        now: new Date().toISOString(),
      })
    }
    const result = await h.tool("focus_inspect").execute({ focus_id: id }, CTX)
    const view = parsePage(result, "roomy report") as unknown as Record<string, any>
    assert.ok(result.output.length <= 7_400, `output ${result.output.length} chars`)
    assert.equal(view.deliverable, deliverable)
    assert.deepEqual(view.evidence, evidence)
    assert.equal(view.reportPaging, undefined)
    assert.equal(String(view.goal).includes("省略"), true)
    assert.ok((view.messages as unknown[]).length <= 5)
  } finally {
    h.close()
  }
})

test("focus_inspect clipped view exposes explicit paging args instead of opaque ellipses", async () => {
  const h = harness()
  try {
    const deliverable = `${"D".repeat(5000)}TAIL-D`
    const evidence = Array.from({ length: 16 }, (_, index) => `EV-${index} ${"E".repeat(500)}`)
    const id = await h.seedReport(deliverable, evidence)
    const inspect = h.tool("focus_inspect")
    for (const detail of [undefined, "full"]) {
      const result = await inspect.execute({ focus_id: id, ...(detail === undefined ? {} : { detail }) }, CTX)
      const view = parsePage(result, "clipped") as unknown as Record<string, any>
      assert.ok(result.output.length <= 7_400)
      assert.ok(String(view.deliverable).includes("focus_inspect(section=\"deliverable\""))
      assert.ok((view.evidence as string[]).some((item) => item.includes("focus_inspect(section=\"evidence\"")))
      assert.equal(view.reportPaging.deliverable.totalChars, Array.from(deliverable).length)
      assert.equal(view.reportPaging.evidence.totalChars, expectedEvidenceChars(evidence))
      assert.equal(view.reportPaging.evidence.evidenceCount, evidence.length)
      assert.deepEqual(view.reportPaging.evidence.next, {
        focus_id: id,
        section: "evidence",
        offset: 0,
        limit: INSPECT_SECTION_DEFAULT_LIMIT,
      })
      assert.match(String(view.reportPaging.deliverable.hint), /focus_inspect\(/u)
    }
    const listed = parsePage(await inspect.execute({}, CTX), "list") as unknown as unknown[]
    assert.ok(Array.isArray(listed) && listed.length === 1)
    const batch = parsePage(await inspect.execute({ focus_ids: [id] }, CTX), "batch") as unknown as Record<string, any>
    assert.equal(batch.focuses[0].evidence, undefined)
    assert.equal(batch.focuses[0].reportPaging, undefined)
    const fullBatch = parsePage(await inspect.execute({ focus_ids: [id], detail: "full" }, CTX), "full batch") as unknown as Record<string, any>
    assert.ok(Array.isArray(fullBatch.focuses))
  } finally {
    h.close()
  }
})

test("section=deliverable pages Unicode text losslessly with totalChars and nextOffset", async () => {
  const h = harness()
  try {
    const deliverable = `开始😀${"中文字符\n\"\\😀".repeat(120)}结尾`
    const id = await h.seedReport(deliverable, ["e1"])
    const inspect = h.tool("focus_inspect")
    const pages = await collectPages(inspect, { focus_id: id, section: "deliverable", limit: 37 }, "deliverable")
    assert.ok(pages.length > 1)
    assert.equal(pages[0]?.section, "deliverable")
    assert.equal(pages[0]?.totalChars, Array.from(deliverable).length)
    for (const page of pages) {
      assert.ok((page.text ?? "").length > 0)
      assert.ok(Array.from(page.text ?? "").length <= 37)
      assert.equal(hasLoneSurrogate(page.text ?? ""), false)
    }
    assert.equal(pages.map((page) => page.text ?? "").join(""), deliverable)
    const past = parsePage(await inspect.execute({ focus_id: id, section: "deliverable", offset: 99999 }, CTX), "past")
    assert.equal(past.text, "")
    assert.equal(past.returnedChars, 0)
    assert.equal(past.hasMore, false)
    assert.equal(past.nextOffset, null)
    assert.match(String(past.note), /past the end/u)
  } finally {
    h.close()
  }
})

test("evidence and report paging reconstruct multi-entry reports losslessly", async () => {
  const h = harness()
  try {
    const deliverable = `交付😀${"D".repeat(90)}`
    const evidence = [
      `第一条 ${"甲".repeat(70)}`,
      "第二条\n含换行😀\"引号\"",
      `长条目 ${"乙😀".repeat(80)}`,
      "最后一条",
    ]
    const id = await h.seedReport(deliverable, evidence)
    const inspect = h.tool("focus_inspect")
    const evidencePages = await collectPages(inspect, { focus_id: id, section: "evidence", limit: 23 }, "evidence")
    assert.ok(evidencePages.length > 1)
    assert.equal(evidencePages[0]?.totalChars, expectedEvidenceChars(evidence))
    assert.equal(evidencePages[0]?.evidenceCount, evidence.length)
    for (const page of evidencePages) {
      for (const item of page.evidence ?? []) assert.equal(hasLoneSurrogate(item.text), false)
    }
    assert.deepEqual(evidenceFromPages(evidencePages), evidence)
    const reportPages = await collectPages(inspect, { focus_id: id, limit: 41 }, "report default")
    assert.ok(reportPages.length > 1)
    assert.equal(reportPages[0]?.section, "report")
    assert.equal(reportPages[0]?.totalChars, Array.from(deliverable).length + expectedEvidenceChars(evidence))
    assert.equal(reportPages.map((page) => page.deliverable?.text ?? "").join(""), deliverable)
    assert.deepEqual(evidenceFromPages(reportPages), evidence)
    const explicit = parsePage(await inspect.execute({ focus_id: id, section: "report", limit: 41 }, CTX), "report explicit")
    assert.equal(explicit.section, "report")
    assert.equal(explicit.offset, 0)
  } finally {
    h.close()
  }
})

test("focus_inspect paging rejects malformed parameters and non-single targets", async () => {
  const h = harness()
  try {
    const id = await h.seedReport("deliverable", ["evidence"])
    const inspect = h.tool("focus_inspect")
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ focus_id: id, section: "everything" }, /section must be/u],
      [{ focus_id: id, section: "evidence", offset: -1 }, /offset must be/u],
      [{ focus_id: id, section: "evidence", offset: 1.5 }, /offset must be/u],
      [{ focus_id: id, section: "evidence", offset: "0" }, /offset must be/u],
      [{ focus_id: id, section: "evidence", limit: 0 }, /limit must be/u],
      [{ focus_id: id, section: "evidence", limit: INSPECT_SECTION_MAX_LIMIT + 1 }, /limit must be/u],
      [{ focus_id: id, section: "evidence", limit: "100" }, /limit must be/u],
      [{ focus_ids: [id], section: "evidence" }, /single focus_id/u],
      [{ limit: 100 }, /single focus_id/u],
      [{ focus_id: id, section: "evidence", detail: "summary" }, /detail=summary/u],
      [{ focus_id: id, section: "evidence", nope: 1 }, /unexpected parameter/u],
      [{ focus_id: "foc-missing", section: "report" }, /not found/u],
    ]
    for (const [args, pattern] of cases) {
      const result = await inspect.execute(args, CTX)
      assert.equal(result.ok, false, JSON.stringify(args))
      assert.match(result.output, pattern)
    }
  } finally {
    h.close()
  }
})

test("section paging fits escape-heavy content under the 8000 char harness cap", async () => {
  const h = harness()
  try {
    const deliverable = "\"\\\n😀甲".repeat(2000)
    const id = await h.seedReport(deliverable, ["e"])
    const inspect = h.tool("focus_inspect")
    const pages = await collectPages(inspect, { focus_id: id, section: "deliverable", limit: 6000 }, "escaped")
    assert.ok(pages.length > 1)
    assert.ok((pages[0]?.returnedChars ?? 0) < 6000)
    assert.equal(pages[0]?.totalChars, Array.from(deliverable).length)
    assert.equal(pages.map((page) => page.text ?? "").join(""), deliverable)
    for (const page of pages) assert.ok(page.returnedChars <= page.limit)
  } finally {
    h.close()
  }
})

test("focus_inspect schema and description advertise section, offset and limit paging", () => {
  const h = harness()
  try {
    const tool = h.tool("focus_inspect")
    const schema = tool.parameters as {
      additionalProperties?: boolean
      properties?: Record<string, Record<string, unknown>>
    }
    assert.equal(schema.additionalProperties, false)
    assert.match(tool.description, /reportPaging/u)
    assert.match(tool.description, /section/u)
    assert.match(tool.description, /offset/u)
    assert.match(tool.description, /limit/u)
    assert.match(tool.description, /totalChars/u)
    assert.match(tool.description, /nextOffset/u)
    assert.match(tool.description, /hasMore/u)
    assert.deepEqual(schema.properties?.section?.enum, ["report", "deliverable", "evidence"])
    assert.equal(schema.properties?.offset?.minimum, 0)
    assert.equal(schema.properties?.limit?.minimum, 1)
    assert.equal(schema.properties?.limit?.maximum, INSPECT_SECTION_MAX_LIMIT)
  } finally {
    h.close()
  }
})
