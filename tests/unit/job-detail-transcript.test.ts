import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { documentHandlersOf, ensureElement, fakeElement, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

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
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = "visible"
  for (const handler of documentHandlersOf("visibilitychange")) handler()
}

function setVisibility(state: string): void {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  doc.visibilityState = state
  for (const handler of documentHandlersOf("visibilitychange")) handler()
}

function runningReply(transcript: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...jobReply(transcript, extra), job: { id: JOB_ID, state: "running", ...((extra.job as Record<string, unknown> | undefined) ?? {}) } }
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

test("a hidden job detail pauses polling and becoming visible fetches the incremental tail once", async () => {
  prepare()
  const initial = transcriptPage(
    [
      { seq: 18, role: "user", kind: "user", ts: "2026-12-16T16:55:51.000Z", text: "问题" },
      { seq: 19, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:52.000Z", text: "回答" },
      { seq: 20, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:53.000Z", text: "已有" },
    ],
    { latestSeq: 20, revision: "rev-a" },
  )
  let deltaReply: Record<string, unknown> = {
    turns: [
      {
        index: 1,
        entries: [
          { seq: 20, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:53.000Z", text: "已有" },
          { seq: 21, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:54.000Z", text: "新增" },
        ],
      },
    ],
    hasMore: false,
    before: null,
    totalEntries: 4,
    totalTurns: 1,
    latestSeq: 21,
    revision: "rev-b",
    delta: true,
    since: 4,
  }
  respondWith((call: { path: string }) => {
    if (call.path.includes("?transcriptSince=4")) return reply(runningReply(deltaReply))
    return reply(runningReply(initial))
  })
  drawer.openJobDetail(JOB_ID)
  await settled()
  assert.equal(requests.length, 1)
  const beforeRows = box().querySelectorAll(".job-transcript-row") as FakeElement[]
  assert.equal(beforeRows.length, 3)
  const firstRow = beforeRows[0]
  setVisibility("hidden")
  tick(10000)
  await settled()
  assert.equal(requests.length, 1, "a hidden job detail issues no poll for ten seconds")
  setVisibility("visible")
  await settled()
  assert.equal(requests.length, 2, "becoming visible refreshes at once")
  assert.match(String(requests[1]?.path), /\?transcriptSince=4$/, "the tail request carries the overlap cursor")
  const afterRows = box().querySelectorAll(".job-transcript-row") as FakeElement[]
  assert.equal(afterRows.length, 4, "the delta appends the new entry")
  assert.equal(afterRows[0], firstRow, "unchanged rows keep their DOM node")
  assert.ok(String(afterRows[3]?.querySelector(".prose")?.innerHTML ?? "").includes("新增"), "the new entry is painted")
  tick(2000)
  await settled()
  assert.equal(requests.length, 3, "a running job continues polling after it is visible")
  assert.match(String(requests[2]?.path), /\?transcriptSince=5$/, "the next poll advances the overlap cursor")
  drawJobClose()
})

function drawJobClose(): void {
  drawer.closeJobDetail()
  resetTimers()
}

test("an empty delta or a 304 skips DOM writes and keeps the running poll", async () => {
  prepare()
  const initial = transcriptPage(
    [{ seq: 20, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:53.000Z", text: "已有" }],
    { latestSeq: 20, revision: "rev-a" },
  )
  let next: (() => unknown) | null = null
  respondWith((call: { path: string }) => {
    if (next !== null) return next()
    return reply(runningReply(initial))
  })
  drawer.openJobDetail(JOB_ID)
  await settled()
  const logNode = box()
  const rows = logNode.querySelectorAll(".job-transcript-row") as FakeElement[]
  const turnNode = logNode.querySelector(".job-turn") as FakeElement
  let replaceCalls = 0
  const originalReplace = logNode.replaceChildren
  logNode.replaceChildren = (...nodes: unknown[]) => {
    replaceCalls += 1
    return originalReplace(...nodes)
  }
  const emptyDelta = transcriptPage([], {
    turns: [],
    totalEntries: 1,
    totalTurns: 1,
    latestSeq: 20,
    revision: "rev-a",
    delta: true,
    since: 4,
  })
  next = () => reply(runningReply(emptyDelta))
  tick(2000)
  await settled()
  assert.match(String(requests[1]?.path), /\?transcriptSince=4$/)
  assert.equal(replaceCalls, 0, "an empty delta never replaces the log")
  assert.equal(logNode.querySelector(".job-turn"), turnNode, "the turn node stays mounted")
  assert.equal((logNode.querySelectorAll(".job-transcript-row") as FakeElement[])[0], rows[0], "the row stays mounted")
  const before304 = requests.length
  next = () => reply({}, 304)
  tick(2000)
  await settled()
  assert.ok(requests.length > before304, "the running job still polled after both no-change replies")
  for (const call of requests.slice(before304)) assert.match(String(call.path), /\?transcriptSince=4$/, "the 304 poll keeps the incremental cursor")
  assert.equal(replaceCalls, 0, "a 304 never touches the log DOM")
  assert.equal(logNode.querySelector(".job-turn"), turnNode)
  assert.equal(logNode.querySelectorAll(".ui-retry").length, 0, "a 304 is not painted as a failure")
  const after304 = requests.length
  tick(2000)
  await settled()
  assert.ok(requests.length > after304, "the running poll stays armed after a 304")
  drawJobClose()
})

test("a tail delta patches changed entries without replacing every turn node", async () => {
  prepare()
  const initial = {
    turns: [
      {
        index: 1,
        entries: [
          { seq: 1, role: "user", kind: "user", ts: "2026-12-16T16:55:51.000Z", text: "第一问" },
          { seq: 2, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:52.000Z", text: "第一答" },
        ],
      },
      {
        index: 2,
        entries: [
          { seq: 3, role: "tool", kind: "tool", ts: "2026-12-16T16:55:53.000Z", name: "bash", args: { command: "echo hi" }, output: "旧输出", resultTs: "2026-12-16T16:55:53.100Z", isError: false, durationMs: 5 },
        ],
      },
    ],
    hasMore: false,
    before: null,
    totalEntries: 3,
    totalTurns: 2,
    latestSeq: 3,
    revision: "rev-a",
  }
  let replyDetail: Record<string, unknown> = runningReply(initial)
  respondWith(() => reply(replyDetail))
  drawer.openJobDetail(JOB_ID)
  await settled()
  const logNode = box()
  const turnsBefore = logNode.querySelectorAll(".job-turn") as FakeElement[]
  const firstRow = turnsBefore[0]?.querySelector(".job-transcript-row") as FakeElement
  const oldToolRow = turnsBefore[1]?.querySelector(".job-transcript-row") as FakeElement
  let replaceCalls = 0
  const originalReplace = logNode.replaceChildren
  logNode.replaceChildren = (...nodes: unknown[]) => {
    replaceCalls += 1
    return originalReplace(...nodes)
  }
  const delta = {
    turns: [
      {
        index: 2,
        entries: [
          { seq: 3, role: "tool", kind: "tool", ts: "2026-12-16T16:55:53.000Z", name: "bash", args: { command: "echo hi" }, output: "新输出", resultTs: "2026-12-16T16:55:53.100Z", isError: false, durationMs: 5 },
          { seq: 4, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:54.000Z", text: "继续完成" },
        ],
      },
    ],
    hasMore: false,
    before: null,
    totalEntries: 4,
    totalTurns: 2,
    latestSeq: 4,
    revision: "rev-b",
    delta: true,
    since: 1,
  }
  replyDetail = runningReply(delta)
  tick(2000)
  await settled()
  assert.equal(replaceCalls, 0, "a tail delta never replaces all turns")
  const turnsAfter = logNode.querySelectorAll(".job-turn") as FakeElement[]
  assert.equal(turnsAfter.length, 2)
  assert.equal(turnsAfter[0], turnsBefore[0], "the untouched turn node stays")
  assert.equal(turnsAfter[1], turnsBefore[1], "the changed turn container stays")
  assert.equal((turnsAfter[0]?.querySelector(".job-transcript-row") as FakeElement), firstRow, "the untouched row node stays")
  const rowsAfter = turnsAfter[1]?.querySelectorAll(".job-transcript-row") as FakeElement[]
  assert.equal(rowsAfter.length, 2, "the new entry is appended inside the existing turn")
  assert.notEqual(rowsAfter[0], oldToolRow, "only the changed entry row is replaced")
  assert.ok(flatText(rowsAfter[0]).includes("新输出"), "the tool output update is painted in place")
  assert.match(String(rowsAfter[0]?.querySelector(".tool-out-text")?.textContent ?? ""), /新输出/)
  assert.ok(String(rowsAfter[1]?.querySelector(".prose")?.innerHTML ?? "").includes("继续完成"), "the new assistant entry is appended")
  drawJobClose()
})

test("loading earlier prepends older turn nodes and merges a same-index partial turn in place", async () => {
  prepare()
  const tail = transcriptPage(
    [{ seq: 10, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:52.000Z", text: "后半段回答" }],
    {
      before: 10,
      hasMore: true,
      totalEntries: 3,
      totalTurns: 2,
      latestSeq: 10,
      revision: "rev-a",
      turns: [{ index: 2, partial: true, entries: [{ seq: 10, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:52.000Z", text: "后半段回答" }] }],
    },
  )
  const older = transcriptPage(
    [{ seq: 8, role: "user", kind: "user", ts: "2026-12-16T16:55:50.000Z", text: "第一问" }],
    {
      before: null,
      hasMore: false,
      totalEntries: 3,
      totalTurns: 2,
      latestSeq: 10,
      revision: "rev-a",
      turns: [
        { index: 1, entries: [{ seq: 8, role: "user", kind: "user", ts: "2026-12-16T16:55:50.000Z", text: "第一问" }] },
        { index: 2, entries: [{ seq: 9, role: "user", kind: "user", ts: "2026-12-16T16:55:51.000Z", text: "第二问" }] },
      ],
    },
  )
  respondWith((call: { path: string }) => {
    if (call.path.includes("?transcriptBefore=10")) return reply(jobReply(older, { log: "older", lines: 1 }))
    return reply(jobReply(tail))
  })
  drawer.openJobDetail(JOB_ID)
  await settled()
  const logNode = box()
  const turnNodes = logNode.querySelectorAll(".job-turn") as FakeElement[]
  assert.equal(turnNodes.length, 1)
  const existingTurn = turnNodes[0]
  const existingRow = existingTurn?.querySelector(".job-transcript-row") as FakeElement
  let replaceCalls = 0
  const originalReplace = logNode.replaceChildren
  logNode.replaceChildren = (...nodes: unknown[]) => {
    replaceCalls += 1
    return originalReplace(...nodes)
  }
  let top = 40
  Object.defineProperty(logNode, "scrollHeight", {
    configurable: true,
    get: () => 100 + logNode.querySelectorAll(".job-transcript-row").length * 100,
  })
  Object.defineProperty(logNode, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: unknown) => {
      top = Number(value)
    },
  })
  assert.equal(logNode.scrollHeight, 200)
  const buttons = hint().querySelectorAll(".ui-retry") as FakeElement[]
  ;(buttons[0]?.handlers.get("click") ?? [])[0]?.()
  await settled()
  assert.equal(replaceCalls, 0, "load-earlier prepends nodes instead of replacing the log")
  const turnsAfter = logNode.querySelectorAll(".job-turn") as FakeElement[]
  assert.equal(turnsAfter.length, 2)
  assert.equal(turnsAfter[1], existingTurn, "the existing tail turn node stays in place")
  assert.ok(flatText(turnsAfter[0]).includes("第一问"), "the older turn is prepended as its own node")
  const tailRows = turnsAfter[1]?.querySelectorAll(".job-transcript-row") as FakeElement[]
  assert.equal(tailRows.length, 2, "the same-index partial turn receives older entries")
  assert.equal(tailRows[1], existingRow, "the existing partial turn row keeps its DOM node")
  assert.ok(flatText(tailRows[0]).includes("第二问"), "the older entry sits before the existing entry")
  assert.equal(top, 40 + (400 - 200), "the scroll anchor keeps the reader on the same line")
  assert.equal(String(hint().textContent).trim(), "", "the hint clears when no older page remains")
  drawJobClose()
})

test("the transcript signature never stringifies the full turns", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
  const source = readFileSync(path.join(repoRoot, "src/web/public/job-transcript.js"), "utf8")
  assert.equal(source.includes("JSON.stringify"), false, "job-transcript.js never stringifies whole turns")
  const moduleUrl = new URL("../../src/web/public/job-transcript.js", import.meta.url).href
  const transcriptModule = (await import(moduleUrl)) as Record<string, any>
  const previous = JSON.stringify
  let calls = 0
  JSON.stringify = (...args: unknown[]) => {
    calls += 1
    return (previous as (...values: unknown[]) => string)(...args)
  }
  try {
    const logNode = fakeElement("sig-log")
    const transcript = transcriptModule.jobTranscriptOf({
      transcript: {
        turns: [
          {
            index: 1,
            entries: [
              { seq: 1, role: "user", kind: "user", ts: "2026-12-16T16:55:51.000Z", text: "你好" },
              { seq: 2, role: "assistant", kind: "assistant", ts: "2026-12-16T16:55:52.000Z", text: "你好呀" },
            ],
          },
        ],
        hasMore: false,
        before: null,
        totalEntries: 2,
        totalTurns: 1,
        latestSeq: 2,
        revision: "sig-a",
      },
    })
    transcriptModule.clearJobTranscript()
    transcriptModule.paintJobTranscript({ log: logNode }, "sig-job", transcript, false)
    const outcome = transcriptModule.paintJobTranscript({ log: logNode }, "sig-job", transcript, false)
    assert.equal(outcome, "skip")
  } finally {
    JSON.stringify = previous
  }
  assert.equal(calls, 0, "signing and comparing transcripts never calls JSON.stringify")
})
