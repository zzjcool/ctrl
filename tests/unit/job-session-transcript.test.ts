import assert from "node:assert/strict"
import type { ServerResponse } from "node:http"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { TRANSCRIPT_PAGE_BYTES, TRANSCRIPT_PAGE_ENTRIES, jobTranscriptDelta, jobTranscriptPage } from "../../src/jobs/session-transcript.ts"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import { handleJobsRoute } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
const started = new Date("2026-12-16T16:00:00.000Z")
const ID = "20261216T160000Z-trans1"

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

function jsonl(lines: unknown[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`
}

function user(text: string, ts: string): Record<string, unknown> {
  return { type: "message", timestamp: ts, message: { role: "user", content: [{ type: "text", text }] } }
}

function assistant(content: unknown[], ts: string): Record<string, unknown> {
  return { type: "message", timestamp: ts, message: { role: "assistant", content } }
}

function toolResult(callId: string, toolName: string, text: string, ts: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "message",
    timestamp: ts,
    message: {
      role: "toolResult",
      toolCallId: callId,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      ...extra,
    },
  }
}

async function homeWithSession(lines: unknown[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-job-transcript-"))
  scratch.push(dir)
  await mkdir(jobPaths(dir, ID).piDir, { recursive: true })
  writeJobMeta(dir, {
    id: ID,
    task: "检查对话",
    cwd: "/tmp",
    model: "fake",
    thinking: "off",
    startedAt: started.toISOString(),
    pid: process.pid,
    exitedAt: started.toISOString(),
    code: 0,
  })
  await writeFile(path.join(jobPaths(dir, ID).piDir, "session.jsonl"), jsonl(lines))
  return dir
}

interface Captured {
  status: number
  body: Record<string, any>
}

function fakeResponse(): { response: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, body: {} }
  const response = {
    writableEnded: false,
    writeHead(status: number) {
      captured.status = status
      return response
    },
    end(body: string) {
      captured.body = body === "" ? {} : (JSON.parse(body) as Record<string, any>)
      response.writableEnded = true
      return response
    },
  }
  return { response: response as unknown as ServerResponse, captured }
}

async function detail(agentHome: string, query: string): Promise<Captured> {
  const { response, captured } = fakeResponse()
  const url = new URL(`http://127.0.0.1/api/v1/jobs/${ID}${query}`)
  await handleJobsRoute(response, { agentHome } as unknown as AppContext, "GET", ID, url)
  return captured
}

test("a worker session becomes ordered turns with full message, thinking, args and tool output", async () => {
  const longOutput = `文件内容开始\n${"文".repeat(8_000)}\nEND_TOOL_OUTPUT`
  const longArg = "路".repeat(3_000)
  const longAnswer = `## 结论\n\n- 第一项\n- 第二项\n\n${"答".repeat(4_000)}\nEND_ANSWER`
  const agentHome = await homeWithSession([
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-16T16:00:00.000Z", cwd: "/work" },
    { type: "message", timestamp: "2026-12-16T16:00:00.010Z", message: { role: "system", content: "prompt" } },
    user("请检查仓库结构", "2026-12-16T16:00:01.000Z"),
    assistant(
      [
        { type: "thinking", thinking: "先读文件" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "/tmp/a.ts", nested: longArg } },
      ],
      "2026-12-16T16:00:02.000Z",
    ),
    toolResult("call-1", "read", longOutput, "2026-12-16T16:00:02.050Z", { durationMs: 42 }),
    assistant([{ type: "text", text: longAnswer }], "2026-12-16T16:00:03.000Z"),
    user("继续补充", "2026-12-16T16:00:04.000Z"),
    assistant([{ type: "text", text: "第二轮回答" }], "2026-12-16T16:00:05.000Z"),
  ])
  const page = jobTranscriptPage(agentHome, ID)
  assert.ok(page !== undefined)
  assert.equal(page.turns.length, 2, "each user message starts a turn")
  assert.deepEqual(page.turns[0]?.entries.map((entry) => entry.kind), ["user", "thinking", "tool", "assistant"])
  assert.deepEqual(page.turns[1]?.entries.map((entry) => entry.kind), ["user", "assistant"])
  assert.equal(page.turns[0]?.entries[0]?.text, "请检查仓库结构")
  assert.equal(page.turns[0]?.entries[1]?.text, "先读文件")
  const tool = page.turns[0]?.entries[2]
  assert.equal(tool?.name, "read")
  assert.equal((tool?.args as Record<string, unknown>).path, "/tmp/a.ts")
  assert.equal(String((tool?.args as Record<string, unknown>).nested).length, 3_000, "arguments are not clipped")
  assert.equal(tool?.output, longOutput, "tool output is full, not clipped to a short summary")
  assert.equal(tool?.durationMs, 42)
  assert.equal(tool?.isError, undefined)
  const answer = page.turns[0]?.entries[3]?.text ?? ""
  assert.equal(answer, longAnswer, "assistant text keeps every character and its trailing marker")
  assert.equal(page.turns[1]?.entries[1]?.text, "第二轮回答")
  assert.equal(page.hasMore, false)
  assert.equal(page.before, null)
})

test("the job detail route carries the same structured transcript beside the old log fields", async () => {
  const longOutput = `开始\n${"出".repeat(2_000)}\nEND`
  const agentHome = await homeWithSession([
    user("看文件", "2026-12-16T16:00:01.000Z"),
    assistant([{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat a" } }], "2026-12-16T16:00:02.000Z"),
    toolResult("c1", "bash", longOutput, "2026-12-16T16:00:02.100Z"),
    assistant([{ type: "text", text: "完成\n\n" + "末".repeat(1_500) + "\nEND_ROUTE" }], "2026-12-16T16:00:03.000Z"),
  ])
  const reply = await detail(agentHome, "")
  assert.equal(reply.status, 200)
  assert.equal(typeof reply.body.log, "string", "the legacy log field stays for old clients")
  assert.equal(typeof reply.body.lines, "number")
  assert.equal(typeof reply.body.hasMore, "boolean")
  const turns = reply.body.transcript?.turns as Array<Record<string, any>>
  assert.equal(turns.length, 1)
  const entries = turns[0]?.entries as Array<Record<string, any>>
  const tool = entries.find((entry) => entry.kind === "tool")
  assert.equal(tool?.output, longOutput, "the route sends the whole tool result")
  const answer = entries.find((entry) => entry.kind === "assistant")
  assert.match(String(answer?.text), /END_ROUTE$/, "the route sends the whole assistant message")
})

test("paging cuts between whole entries and never splits a single huge message", async () => {
  const many = [
    user("开始", "2026-12-16T16:00:00.000Z"),
    ...Array.from({ length: TRANSCRIPT_PAGE_ENTRIES + 20 }, (_, index) =>
      assistant([{ type: "text", text: `第 ${index + 1} 条` }], "2026-12-16T16:00:01.000Z"),
    ),
  ]
  const firstHome = await homeWithSession(many)
  const tail = jobTranscriptPage(firstHome, ID)
  assert.ok(tail !== undefined)
  const tailEntries = tail.turns.flatMap((turn) => turn.entries)
  assert.equal(tailEntries.length, TRANSCRIPT_PAGE_ENTRIES, "one page holds at most the configured entry count")
  assert.equal(tail.hasMore, true)
  assert.equal(tail.before, tailEntries[0]?.seq)
  assert.equal(tail.turns[0]?.partial, true, "a page that starts mid-turn says so instead of inventing a user row")
  const older = jobTranscriptPage(firstHome, ID, tail.before ?? 0)
  assert.ok(older !== undefined)
  assert.equal(older.hasMore, false)
  assert.equal(older.before, null)
  const all = [...older.turns.flatMap((turn) => turn.entries), ...tailEntries]
  assert.equal(all.length, many.length)
  assert.deepEqual(all.map((entry) => entry.seq), Array.from({ length: many.length }, (_, index) => index))

  const hugeText = "A".repeat(TRANSCRIPT_PAGE_BYTES + 100_000)
  const hugeHome = await homeWithSession([
    user("看大消息", "2026-12-16T16:00:00.000Z"),
    assistant([{ type: "text", text: hugeText }], "2026-12-16T16:00:01.000Z"),
  ])
  const huge = jobTranscriptPage(hugeHome, ID)
  assert.ok(huge !== undefined)
  const hugeEntries = huge.turns.flatMap((turn) => turn.entries)
  assert.equal(hugeEntries.length, 1, "a single entry larger than the byte budget is still kept whole")
  assert.equal(hugeEntries[0]?.text, hugeText, "the huge message is not cut in the middle")
  assert.equal(huge.hasMore, true)
  assert.equal(huge.before, 1)
  const hugeOlder = jobTranscriptPage(hugeHome, ID, 1)
  assert.deepEqual(hugeOlder?.turns.flatMap((turn) => turn.entries).map((entry) => entry.text), ["看大消息"])
})

test("transcript pages and deltas expose a lightweight revision and latest sequence", async () => {
  const agentHome = await homeWithSession([
    user("第一问", "2026-12-16T16:00:01.000Z"),
    assistant([{ type: "text", text: "第一答" }], "2026-12-16T16:00:02.000Z"),
    user("第二问", "2026-12-16T16:00:03.000Z"),
    assistant([{ type: "text", text: "第二答" }], "2026-12-16T16:00:04.000Z"),
  ])
  const page = jobTranscriptPage(agentHome, ID)
  assert.ok(page !== undefined)
  assert.equal(page.latestSeq, 3)
  assert.equal(typeof page.revision, "string")
  assert.ok(page.revision.length > 0)
  const again = jobTranscriptPage(agentHome, ID)
  assert.equal(again?.revision, page.revision, "the same transcript keeps the same revision")
  const delta = jobTranscriptDelta(agentHome, ID, 2)
  assert.ok(delta !== undefined)
  assert.equal(delta.delta, true)
  assert.equal(delta.since, 2)
  assert.equal(delta.hasMore, false)
  assert.equal(delta.before, null)
  assert.equal(delta.totalEntries, 4)
  assert.equal(delta.totalTurns, 2)
  assert.equal(delta.latestSeq, 3)
  assert.equal(delta.revision, page.revision)
  assert.deepEqual(delta.turns.flatMap((turn) => turn.entries).map((entry) => entry.seq), [2, 3])
  const midTurn = jobTranscriptDelta(agentHome, ID, 1)
  assert.ok(midTurn !== undefined)
  assert.equal(midTurn.since, 1)
  assert.equal(midTurn.turns[0]?.partial, true)
  assert.deepEqual(midTurn.turns.flatMap((turn) => turn.entries).map((entry) => entry.seq), [1, 2, 3])
  const clampedLow = jobTranscriptDelta(agentHome, ID, -5)
  assert.equal(clampedLow?.since, 0)
  assert.equal(clampedLow?.turns.flatMap((turn) => turn.entries).length, 4)
  const clampedHigh = jobTranscriptDelta(agentHome, ID, 99)
  assert.ok(clampedHigh !== undefined)
  assert.equal(clampedHigh.since, 4)
  assert.deepEqual(clampedHigh.turns, [])
  assert.equal(clampedHigh.totalEntries, 4)
  assert.equal(clampedHigh.totalTurns, 2)
  assert.equal(clampedHigh.latestSeq, 3)
  assert.equal(clampedHigh.revision, page.revision)
  assert.equal(jobTranscriptDelta(agentHome, "20261216T160000Z-missing", 0), undefined)
  const appended = await homeWithSession([
    user("第一问", "2026-12-16T16:00:01.000Z"),
    assistant([{ type: "text", text: "第一答" }], "2026-12-16T16:00:02.000Z"),
    user("第二问", "2026-12-16T16:00:03.000Z"),
    assistant([{ type: "text", text: "第二答更长" }], "2026-12-16T16:00:04.000Z"),
  ])
  const changed = jobTranscriptPage(appended, ID)
  assert.ok(changed !== undefined)
  assert.notEqual(changed.revision, page.revision, "a changed transcript gets a new revision")
})

test("the detail route returns only a delta transcript when transcriptSince is present", async () => {
  const agentHome = await homeWithSession([
    user("第一问", "2026-12-16T16:00:01.000Z"),
    assistant([{ type: "text", text: "第一答" }], "2026-12-16T16:00:02.000Z"),
    user("第二问", "2026-12-16T16:00:03.000Z"),
    assistant([{ type: "text", text: "第二答" }], "2026-12-16T16:00:04.000Z"),
  ])
  const delta = await detail(agentHome, "?transcriptSince=2&transcriptBefore=1")
  assert.equal(delta.status, 200)
  assert.deepEqual(Object.keys(delta.body).sort(), ["job", "lines", "transcript"])
  assert.equal(delta.body.log, undefined)
  assert.equal(delta.body.tail, undefined)
  assert.equal(delta.body.truncated, undefined)
  assert.equal(delta.body.offset, undefined)
  assert.equal(delta.body.hasMore, undefined)
  assert.equal(delta.body.transcript.delta, true)
  assert.equal(delta.body.transcript.since, 2)
  assert.deepEqual(
    delta.body.transcript.turns.flatMap((turn: { entries: Array<{ seq: number }> }) => turn.entries.map((entry) => entry.seq)),
    [2, 3],
  )
  const full = await detail(agentHome, "")
  assert.equal(full.body.log !== undefined, true)
  assert.equal(full.body.tail !== undefined, true)
  assert.equal(full.body.transcript.delta, undefined)
  assert.equal(full.body.transcript.latestSeq, 3)
  assert.equal(full.body.transcript.revision, delta.body.transcript.revision)
  const invalid = await detail(agentHome, "?transcriptSince=abc")
  assert.equal(invalid.body.log !== undefined, true)
  assert.equal(invalid.body.transcript.delta, undefined)
})
