import assert from "node:assert/strict"
import { test } from "node:test"
import { ensureElement, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const JOB_ID = "20261216T165551Z-tr0001"

function node(id: string): FakeElement {
  return ensureElement(id) as unknown as FakeElement
}

function box(): FakeElement {
  return node("job-detail-log")
}

function hint(): FakeElement {
  return node("job-detail-hint")
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
}

function transcriptPage(entries: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    turns: [
      {
        index: 1,
        ts: "2026-12-16T16:55:51.983Z",
        entries,
      },
    ],
    hasMore: false,
    before: null,
    totalEntries: entries.length,
    totalTurns: 1,
    ...extra,
  }
}

function jobReply(transcript: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    job: { id: JOB_ID, state: "exited", code: 0 },
    log: "n codemode callable list fragment\nthinking: 这不是结构化消息",
    lines: 2,
    truncated: true,
    hasMore: true,
    offset: 0,
    transcript,
    ...extra,
  }
}

const LONG_OUTPUT = `工具输出开头\n${"输".repeat(6_000)}\nEND_TOOL_OUTPUT`
const LONG_ANSWER = `## 结论\n\n- 第一项\n- 第二项\n\n${"答".repeat(3_000)}\nEND_ASSISTANT_TEXT`

function fullTranscript(): Record<string, unknown> {
  return transcriptPage([
    { seq: 0, role: "user", kind: "user", ts: "2026-12-16T16:55:51.983Z", text: "检查仓库结构和对话渲染" },
    { seq: 1, role: "assistant", kind: "thinking", ts: "2026-12-16T16:55:52.000Z", text: "先读文件再下结论" },
    {
      seq: 2,
      role: "tool",
      kind: "tool",
      ts: "2026-12-16T16:55:53.000Z",
      callId: "call-1",
      name: "read",
      args: { path: "src/tools/index.ts" },
      output: LONG_OUTPUT,
      resultTs: "2026-12-16T16:55:53.100Z",
      isError: false,
      durationMs: 9,
    },
    { seq: 3, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:54.000Z", text: LONG_ANSWER },
  ])
}

test("a job with a worker session renders turns with roles, times, markdown, thinking and full tool cards", async () => {
  prepare()
  respondWith(() => reply(jobReply(fullTranscript())))
  drawer.openJobDetail(JOB_ID)
  await settled()
  const turns = box().querySelectorAll(".job-turn") as FakeElement[]
  assert.equal(turns.length, 1, "the turn is its own block")
  const rows = turns[0]?.querySelectorAll(".job-transcript-row") as FakeElement[]
  assert.deepEqual(rows.map((row) => row.dataset.kind), ["user", "thinking", "tool", "assistant"], "messages keep their session order")
  assert.match(String(rows[0]?.className), /row-user/, "the user message uses the conversation user row")
  assert.ok(flatText(rows[0]).includes("检查仓库结构和对话渲染"))
  assert.ok(flatText(rows[0]).includes("user"), "the row names its role")
  assert.equal(String(rows[0]?.querySelector(".row-time")?.textContent ?? "").length > 0, true, "every row carries a time")
  for (const row of rows) {
    assert.ok(String(row.querySelector(".row-time")?.textContent ?? "").length > 0, `row ${row.dataset.kind} has a clock`)
    assert.ok(String(row.querySelector(".focus-agent-sender")?.textContent ?? "").length > 0, `row ${row.dataset.kind} names its role`)
  }
  const thinking = rows[1]?.querySelector(".thinking") as FakeElement | null
  assert.ok(thinking !== null, "thinking uses the shared foldable thinking block")
  assert.equal(thinking?.querySelector(".thinking-text")?.textContent, "先读文件再下结论")
  const card = rows[2]?.querySelector(".tool") as FakeElement | null
  assert.ok(card !== null, "the tool call uses the shared conversation card")
  assert.equal(card?.querySelector(".tool-name")?.textContent, "read")
  assert.equal(card?.querySelector(".tool-args-value")?.textContent, "path: src/tools/index.ts")
  assert.ok(flatText(card).includes("src/tools/index.ts"), "the tool arguments are shown")
  const output = String(card?.querySelector(".tool-out-text")?.textContent ?? "")
  assert.ok(output.includes("END_TOOL_OUTPUT"), "the full tool output reaches the card output row")
  assert.ok(output.length > 6_000, "the tool output is not clipped in the middle")
  assert.equal(card?.querySelector(".tool-pre"), null, "the old plain pre is gone")
  const prose = rows[3]?.querySelector(".prose") as FakeElement | null
  const html = String(prose?.innerHTML ?? "")
  assert.match(html, /<h2>结论<\/h2>/, "assistant markdown headings render as headings")
  assert.ok(html.includes("<li>第一项</li>"), "markdown lists render as lists")
  assert.ok(html.includes("END_ASSISTANT_TEXT"), "the tail of the long answer is still rendered")
  assert.equal(box().querySelectorAll(".job-detail-line").length, 0, "the clipped plain log text is not painted beside the transcript")
  assert.equal(flatText(box()).includes("n codemode callable list fragment"), false, "the raw log fragment stays out of the conversation")
  assert.equal(flatText(hint()).includes("只显示最近的对话"), false, "a complete transcript offers no truncated-log hint")
})

test("a preview tool entry in a transcript uses the B artifact card and preview action", async () => {
  prepare()
  const transcript = transcriptPage([
    {
      seq: 4,
      role: "tool",
      kind: "tool",
      ts: "2026-12-16T16:55:55.000Z",
      callId: "call-2",
      name: "preview",
      args: { name: "report.html" },
      output: "showing report.html (1234 bytes, md) — /api/preview?path=report.html",
      resultTs: "2026-12-16T16:55:55.100Z",
      isError: false,
      durationMs: 4,
    },
  ])
  respondWith(() => reply(jobReply(transcript)))
  drawer.openJobDetail(JOB_ID)
  await settled()
  const row = box().querySelector(".job-transcript-row") as FakeElement
  const card = row.querySelector(".tool") as FakeElement
  assert.equal(card.querySelector(".tool-preview"), null)
  const artifact = card.querySelector(".tool-artifact")
  assert.ok(artifact !== null, "the preview transcript card carries an artifact")
  assert.equal(artifact?.querySelector(".tool-artifact-name")?.textContent, "report.html")
  const previewBtn = card
    .querySelectorAll(".tool-act")
    .find((button) => String(button.dataset.toolAct ?? "") === "preview") as FakeElement | undefined
  assert.ok(previewBtn !== undefined, "the preview action lives in the card footer")
  assert.equal(previewBtn?.hidden, false)
  assert.equal(previewBtn?.disabled, false)
  assert.equal(previewBtn?.getAttribute("aria-label"), "预览 report.html")
})

test("loading older transcript pages prepends whole turns and updates the hint", async () => {
  prepare()
  const tail = transcriptPage(
    [
      { seq: 10, role: "user", kind: "user", ts: "2026-12-16T16:56:00.000Z", text: "后半段问题" },
      { seq: 11, role: "assistant", kind: "assistant", ts: "2026-12-16T16:56:01.000Z", text: "后半段回答" },
    ],
    { before: 10, hasMore: true, turns: [{ index: 2, ts: "2026-12-16T16:56:00.000Z", entries: [
      { seq: 10, role: "user", kind: "user", ts: "2026-12-16T16:56:00.000Z", text: "后半段问题" },
      { seq: 11, role: "assistant", kind: "assistant", ts: "2026-12-16T16:56:01.000Z", text: "后半段回答" },
    ] }] },
  )
  const older = transcriptPage(
    [
      { seq: 8, role: "user", kind: "user", ts: "2026-12-16T16:55:50.000Z", text: "前半段问题" },
      { seq: 9, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:51.000Z", text: "前半段回答" },
    ],
    {
      before: null,
      hasMore: false,
      turns: [{ index: 1, ts: "2026-12-16T16:55:50.000Z", entries: [
        { seq: 8, role: "user", kind: "user", ts: "2026-12-16T16:55:50.000Z", text: "前半段问题" },
        { seq: 9, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:51.000Z", text: "前半段回答" },
      ] }],
    },
  )
  respondWith((call: { path: string }) => {
    if (call.path.includes("?transcriptBefore=10")) return reply(jobReply(older, { log: "older", lines: 1 }))
    return reply(jobReply(tail))
  })
  drawer.openJobDetail(JOB_ID)
  await settled()
  assert.equal(String(hint().textContent).trim().startsWith("只显示最近的对话"), true, "a partial transcript says it shows the recent part")
  const buttons = hint().querySelectorAll(".ui-retry") as FakeElement[]
  assert.equal(buttons.length, 1, "the hint offers loading older turns")
  const handlers = (buttons[0]?.handlers.get("click") ?? []) as Array<() => void>
  handlers[0]()
  await settled()
  assert.equal(
    requests.some((call) => call.path === `/api/v1/jobs/${JOB_ID}?transcriptBefore=10`),
    true,
    "the older request pages by entry cursor, not by cutting characters",
  )
  const turns = box().querySelectorAll(".job-turn") as FakeElement[]
  assert.equal(turns.length, 2, "the older turn sits before the tail turn")
  assert.ok(String(turns[0]?.querySelector(".prose")?.innerHTML ?? "").includes("前半段回答"), "the older page is prepended intact")
  assert.ok(String(turns[1]?.querySelector(".prose")?.innerHTML ?? "").includes("后半段回答"), "the tail page stays in place")
  assert.equal(String(hint().textContent).includes("加载更早"), false, "the hint clears once the start of the conversation is loaded")
  assert.equal(String(hint().textContent).includes("只显示"), false, "no stale truncation note remains")
})
