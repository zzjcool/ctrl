import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { writeFocusNotice } from "../../src/server/focus-notice.ts"
import { cancelInboxMessage, drainInbox, readInboxState } from "../../src/server/inbox.ts"
import { NOTICE_REPORT_MESSAGE_KIND } from "../../src/server/route-shared.ts"
import type { FocusNoticeData } from "../../src/kernel/events/notice.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { serviceNoticeData } from "../../src/server/focus-runtime-wiring.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { noticeWriter } from "../../src/server/wake.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptedReply {
  text?: string
  hold?: Promise<void>
}

interface ScriptedLlm {
  client: LlmClient
  calls: LlmCompleteRequest[]
  remaining(): number
}

function scriptedLlm(script: ScriptedReply[]): ScriptedLlm {
  const queue = [...script]
  const calls: LlmCompleteRequest[] = []
  return {
    calls,
    remaining: () => queue.length,
    client: {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        calls.push(request)
        const reply = queue.shift() ?? { text: "(no further script)" }
        if (reply.hold !== undefined) await reply.hold
        return {
          text: reply.text ?? "",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        }
      },
    },
  }
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
  root: string
  workspace: string
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startCtrl(options: { script: ScriptedReply[]; root?: string; workspace?: string; agent?: string }): Promise<Fixture> {
  const root = options.root ?? (await scratchDir("ctrl-notice-report-root-"))
  const workspace = options.workspace ?? (await scratchDir("ctrl-notice-report-work-"))
  const llm = scriptedLlm(options.script)
  const running = await startServer({
    root,
    agent: options.agent ?? "reporter",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => llm.client,
  })
  return { running, llm, root, workspace }
}

async function api(fixture: Fixture, method: string, requestPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${fixture.running.url}${requestPath}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json }
}

interface Stream {
  events: SessionEvent[]
  total: number
  turn: { running: boolean; aborted?: boolean }
}

async function events(fixture: Fixture, query = "?since=0"): Promise<Stream> {
  const reply = await api(fixture, "GET", `/api/agent/events${query}`)
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json as Stream
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(value).slice(0, 400)})`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function userMessages(snapshot: Stream): Array<Extract<SessionEvent, { type: "user_message" }>> {
  return snapshot.events.filter((event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message")
}

function noticeReports(snapshot: Stream): Array<Extract<SessionEvent, { type: "user_message" }>> {
  return userMessages(snapshot).filter((event) => (event.data as { kind?: unknown }).kind === NOTICE_REPORT_MESSAGE_KIND)
}

function assistantTexts(snapshot: Stream): string[] {
  return snapshot.events.flatMap((event) => (event.type === "assistant_message" ? [event.data.text] : []))
}

function lastUserText(request: LlmCompleteRequest): string {
  const last = request.messages[request.messages.length - 1]
  return last === undefined ? "" : String(last.content)
}

function transcript(request: LlmCompleteRequest): string {
  return request.messages.map((message) => String(message.content)).join("\n")
}

function focusNotice(focusId: string, extra: Partial<FocusNoticeData> = {}): FocusNoticeData {
  return {
    focusId,
    kind: "done",
    title: `交付 ${focusId}`,
    summary: `${focusId} 已交付`,
    evidence: [`exit exited 0`],
    ...extra,
  }
}

function writeNotice(fixture: Fixture, notice: FocusNoticeData): SessionEvent {
  const result = writeFocusNotice(noticeWriter(fixture.running.ctx), notice)
  assert.equal(result.kind, "written", `the notice for ${notice.focusId} reached the log`)
  return result.kind === "written" ? result.event : (undefined as never)
}

function debounceMs(fixture: Fixture, value: number): void {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db !== undefined)
  setSettings(db, { noticeReportDebounceMs: value })
}

function settledTurn(fixture: Fixture, predicate: (snapshot: Stream) => boolean, label: string): Promise<Stream> {
  return waitFor(() => events(fixture), (snapshot) => !snapshot.turn.running && predicate(snapshot), label)
}

let fixtures: Fixture[] = []

before(() => {
  fixtures = []
})

after(async () => {
  for (const fixture of fixtures) await fixture.running.close()
  clearSettingsCache()
  for (const dir of scratch) await rmTree(dir)
})

function keep(fixture: Fixture): Fixture {
  fixtures.push(fixture)
  return fixture
}

test("one finished focus wakes a single report turn whose trigger stays out of the conversation", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "已经把结果验收完了，下一步要不要部署？" }] }))
  debounceMs(fixture, 0)
  const written = writeNotice(fixture, focusNotice("foc-single", { jobId: "20260101T000000Z-aaaaaa" }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("已经把结果验收完了，下一步要不要部署？"),
    "the report turn never answered",
  )
  assert.equal(fixture.llm.calls.length, 1, "one notice costs one model call")
  assert.equal(fixture.llm.remaining(), 0, "the script was consumed by exactly one report turn")
  const reportPrompt = lastUserText(fixture.llm.calls[0] as LlmCompleteRequest)
  assert.match(reportPrompt, /自动验收汇报/u)
  assert.match(reportPrompt, /foc-single/u)
  assert.match(reportPrompt, /jobId: 20260101T000000Z-aaaaaa/u)
  assert.match(reportPrompt, /但若这次交付完成了用户已批准多阶段任务的全部前置子项/u)
  assert.match(reportPrompt, /本轮直接调用 focus_open \/ focus_message 推进下一步/u)
  assert.match(reportPrompt, /切勿只在正文预告/u)
  assert.match(reportPrompt, /若下一步属于用户已批准的后续阶段且前置已齐备/u)
  assert.equal(reportPrompt.includes("finalReply:"), false)
  const reports = noticeReports(done)
  assert.equal(reports.length, 1, "the report turn leaves exactly one internal trigger row")
  assert.equal(((reports[0] as Extract<SessionEvent, { type: "user_message" }>).data as { kind?: unknown }).kind, NOTICE_REPORT_MESSAGE_KIND)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq, "the cursor stops at the reported notice")
  assert.equal(readInboxState(fixture.running.ctx).notices.length, 0, "nothing stays unreported")

  const conversation = await events(fixture, "?since=0&view=conversation")
  assert.equal(noticeReports(conversation).length, 0, "the internal trigger never reaches the conversation view")
  assert.equal(
    userMessages(conversation).length,
    0,
    "the timeline goes from the notice row straight to the assistant answer",
  )
  assert.ok(assistantTexts(conversation).includes("已经把结果验收完了，下一步要不要部署？"))
})

test("a trigger focus finalReply reaches the report prompt intact and is delivered verbatim", async () => {
  const card = [
    "```intelligent-ui",
    "## 📅 每日日程提醒",
    "",
    '{@body const [tab, setTab] = useState("今天")}',
    '<metric label="未来三天安排" value={3} unit="项"/>',
    '<tabs tabs={["今天", "明天", "后天"]} value={tab} onChange={setTab}/>',
    '{#if tab === "今天"}',
    '<alert tone="info" title="今天">18:30 航班</alert>',
    "{:else}",
    '<alert tone="info" title="其他">无安排</alert>',
    "{/if}",
    '<row><badge tone="success">只读查询</badge></row>',
    "```",
  ].join("\n")
  const fixture = keep(await startCtrl({ script: [{ text: card }] }))
  debounceMs(fixture, 0)
  const written = writeNotice(fixture, focusNotice("foc-trigger-card", {
    title: "每日日程提醒",
    summary: "已生成卡片",
    finalReply: card,
  }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes(card),
    "the report turn never delivered finalReply",
  )
  assert.equal(fixture.llm.calls.length, 1, "the finalReply never costs a second turn")
  const reportPrompt = lastUserText(fixture.llm.calls[0] as LlmCompleteRequest)
  assert.ok(reportPrompt.includes(card), "the complete closed intelligent-ui fence reaches the report prompt")
  assert.match(reportPrompt, /finalReply:/u)
  assert.match(reportPrompt, /原样交付/u)
  assert.match(reportPrompt, /禁止省略、改写、拆散或压缩/u)
  const conversation = await events(fixture, "?since=0&view=conversation")
  assert.ok(assistantTexts(conversation).includes(card), "the delivered assistant reply keeps the card intact")
  const noticesInLog = conversation.events.filter((event) => event.type === "focus_notice")
  assert.equal(noticesInLog.length, 1, "the existing notice row stays in the timeline once")
  const noticeData = noticesInLog[0]?.type === "focus_notice" ? noticesInLog[0].data : undefined
  assert.equal(noticeData?.finalReply, card)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq)
})

test("a trigger focus deliverable becomes the notice finalReply that wakes main", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "卡片已交付" }] }))
  debounceMs(fixture, 0)
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db)
  const card = [
    "```intelligent-ui",
    "## 今日日程",
    "",
    '{@body const [tab, setTab] = useState("今天")}',
    '<metric label="未来三天安排" value={2} unit="项"/>',
    '<tabs tabs={["今天", "明天"]} value={tab} onChange={setTab}/>',
    '{#if tab === "今天"}',
    '<alert tone="info" title="今天">18:30 航班</alert>',
    "{:else}",
    '<alert tone="info" title="明天">无安排</alert>',
    "{/if}",
    "```",
  ].join("\n")
  createActorFocus(db, {
    id: "foc-trigger-delivered",
    title: "每日日程提醒",
    goal: "生成卡片",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.workspace, "sessions", "foc-trigger-delivered"),
    triggerId: "trg-daily",
    triggerName: "每日日程提醒",
  })
  updateActorFocusState(db, "foc-trigger-delivered", "done", { deliverable: `说明\n${card}` })
  const notice = serviceNoticeData({
    focusId: "foc-trigger-delivered",
    kind: "done",
    text: "focus foc-trigger-delivered done: 卡片已生成",
    at: "2026-12-27T00:20:00.000Z",
  }, db)
  assert.ok(notice)
  assert.equal(notice.finalReply, `说明\n${card}`)
  const written = writeNotice(fixture, notice)
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("卡片已交付"),
    "the trigger focus report never answered",
  )
  const reportPrompt = lastUserText(fixture.llm.calls[0] as LlmCompleteRequest)
  assert.ok(reportPrompt.includes(card), "the full card reached main's report prompt")
  assert.match(reportPrompt, /原样交付/u)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq)
  assert.equal(done.events.some((event) => event.type === "focus_notice" && event.data?.finalReply === `说明\n${card}`), true)
})

test("three notices inside the debounce window merge into one report turn", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "三个 Focus 都验收过了。" }] }))
  debounceMs(fixture, 400)
  writeNotice(fixture, focusNotice("foc-a", { title: "甲" }))
  writeNotice(fixture, focusNotice("foc-b", { title: "乙" }))
  const third = writeNotice(fixture, focusNotice("foc-c", { title: "丙" }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("三个 Focus 都验收过了。"),
    "the merged report never answered",
  )
  assert.equal(fixture.llm.calls.length, 1, "three notices in one window cost one model call")
  const reports = noticeReports(done)
  assert.equal(reports.length, 1, "one merged trigger row")
  const text = String((reports[0] as Extract<SessionEvent, { type: "user_message" }>).data.text)
  for (const focusId of ["foc-a", "foc-b", "foc-c"]) assert.ok(text.includes(focusId), `${focusId} is listed in the merged prompt`)
  assert.match(text, /3 条终态结果/u)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, third.seq, "one cursor move covers the whole batch")
})

test("a human message always wins and carries the notice into its own turn", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "看到了，交付已经在上下文里。" }] }))
  debounceMs(fixture, 2_000)
  const written = writeNotice(fixture, focusNotice("foc-human", { title: "人类优先" }))
  const session = openSession(LOG_ID, { home: fixture.running.ctx.agentHome })
  const human = session.appendUserMessage("人类先说话")
  drainInbox(fixture.running.ctx)
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("看到了，交付已经在上下文里。"),
    "the human turn never answered",
  )
  assert.equal(fixture.llm.calls.length, 1, "the notice never buys a second turn behind the human")
  assert.equal(lastUserText(fixture.llm.calls[0] as LlmCompleteRequest).includes("人类先说话"), true)
  assert.ok(transcript(fixture.llm.calls[0] as LlmCompleteRequest).includes("[focus foc-human done]"), transcript(fixture.llm.calls[0] as LlmCompleteRequest).slice(0, 1200))
  assert.equal(noticeReports(done).length, 0, "no report trigger is written when the human turn absorbs the notice")
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq, "the cursor moved with the human batch")
  assert.equal(written.seq < human.seq, true)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(fixture.llm.calls.length, 1, "the empty notice track starts nothing afterwards")
})

test("a notice written after the human message is reported after that turn, never swallowed", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "先回答人类" }, { text: "再补上验收汇报" }] }))
  debounceMs(fixture, 2_000)
  const session = openSession(LOG_ID, { home: fixture.running.ctx.agentHome })
  const human = session.appendUserMessage("人类已经先说了一句")
  const written = writeNotice(fixture, focusNotice("foc-late", { title: "晚到的通知" }))
  assert.equal(human.seq < written.seq, true)
  drainInbox(fixture.running.ctx)
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("再补上验收汇报"),
    "the late notice never got its report turn",
  )
  assert.equal(fixture.llm.calls.length, 2, "the human turn could not see the late notice, so it gets its own report")
  assert.match(lastUserText(fixture.llm.calls[0] as LlmCompleteRequest), /人类已经先说了一句/u)
  assert.match(lastUserText(fixture.llm.calls[1] as LlmCompleteRequest), /foc-late/u)
  assert.equal(noticeReports(done).length, 1)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq)
})

test("messages sent while the report turn runs are accepted, not preempting, and drain right after", async () => {
  let releaseReport: () => void = () => undefined
  const reportHeld = new Promise<void>((resolve) => {
    releaseReport = resolve
  })
  const fixture = keep(await startCtrl({ script: [{ text: "汇报还在写", hold: reportHeld }, { text: "人类插话已经答上" }] }))
  debounceMs(fixture, 0)
  writeNotice(fixture, focusNotice("foc-running", { title: "运行中的汇报" }))
  await waitFor(() => events(fixture), (snapshot) => snapshot.turn.running, "the report turn never started")
  const sent = await api(fixture, "POST", "/api/v1/agent/messages", { text: "人类插话" })
  assert.equal(sent.status, 202, JSON.stringify(sent.json))
  assert.equal((await events(fixture)).turn.running, true, "the report turn is never aborted by the new message")
  assert.equal((await api(fixture, "GET", "/api/v1/agent/inbox")).json.pending, 1, "the message waits its turn")
  releaseReport()
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("人类插话已经答上"),
    "the queued human message never ran",
  )
  assert.equal(fixture.llm.calls.length, 2, "one report, then one human turn")
  assert.match(lastUserText(fixture.llm.calls[0] as LlmCompleteRequest), /自动验收汇报/u)
  assert.ok(lastUserText(fixture.llm.calls[1] as LlmCompleteRequest).includes("人类插话"), "the queued message is the next input")
  assert.equal(noticeReports(done).length, 1, "the human turn is a plain message, not another report")
  assert.equal((await api(fixture, "GET", "/api/v1/agent/inbox")).json.pending, 0)
})

test("a restart keeps the reported cursor and never replays a notice it already reported", async () => {
  const first = keep(await startCtrl({ script: [{ text: "第一次汇报" }] }))
  debounceMs(first, 0)
  const written = writeNotice(first, focusNotice("foc-restart", { title: "重启后不重播" }))
  await settledTurn(first, (snapshot) => assistantTexts(snapshot).includes("第一次汇报"), "the first report never answered")
  assert.equal(readInboxState(first.running.ctx).reportedNoticeSeq, written.seq)
  await first.running.close()
  fixtures = fixtures.filter((fixture) => fixture !== first)

  const second = keep(await startCtrl({ script: [{ text: "不该出现的第二次汇报" }], root: first.root, workspace: first.workspace, agent: "reporter" }))
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(second.llm.calls.length, 0, "the reported notice is not replayed after a restart")
  const snapshot = await events(second)
  assert.equal(noticeReports(snapshot).length, 1, "the log still holds the original report row only")
  assert.equal(readInboxState(second.running.ctx).reportedNoticeSeq, written.seq, "the persisted cursor wins over the log tail")
})

test("a notice the crash left unreported is reported once after the restart", async () => {
  const first = keep(await startCtrl({ script: [] }))
  debounceMs(first, 0)
  const session = openSession(LOG_ID, { home: first.running.ctx.agentHome })
  session.appendFocusNotice(focusNotice("foc-crashed", { title: "崩溃前写下的通知" }))
  await first.running.close()
  fixtures = fixtures.filter((fixture) => fixture !== first)

  const second = keep(
    await startCtrl({ script: [{ text: "重启后补上的验收汇报" }], root: first.root, workspace: first.workspace, agent: "reporter" }),
  )
  const done = await settledTurn(
    second,
    (snapshot) => assistantTexts(snapshot).includes("重启后补上的验收汇报"),
    "the unreported notice was not picked up after the restart",
  )
  assert.equal(second.llm.calls.length, 1)
  assert.match(lastUserText(second.llm.calls[0] as LlmCompleteRequest), /foc-crashed/u)
  assert.equal(noticeReports(done).length, 1)
})

test("a cancelled message in the log tail never costs the report its hidden trigger row", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "撤回之后照样汇报" }] }))
  debounceMs(fixture, 600)
  const written = writeNotice(fixture, focusNotice("foc-cancel-tail", { title: "撤回后的汇报" }))
  const session = openSession(LOG_ID, { home: fixture.running.ctx.agentHome })
  const dropped = session.appendUserMessage("这条请求会被撤回")
  cancelInboxMessage(fixture.running.ctx, dropped.seq)
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("撤回之后照样汇报"),
    "the report behind the cancelled tail never ran",
  )
  assert.equal(fixture.llm.calls.length, 1)
  const reports = noticeReports(done)
  assert.equal(reports.length, 1, "the report still owns one kinded trigger row")
  assert.equal(((reports[0] as Extract<SessionEvent, { type: "user_message" }>).data as { kind?: unknown }).kind, NOTICE_REPORT_MESSAGE_KIND)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq)
  assert.equal(userMessages(done).some((event) => event.data.text === "这条请求会被撤回"), true, "the withdrawn row stays in the raw log only")
})

test("an aborted report turn moves the cursor so it cannot report the same notice twice", async () => {
  let releaseReport: () => void = () => undefined
  const reportHeld = new Promise<void>((resolve) => {
    releaseReport = resolve
  })
  const fixture = keep(await startCtrl({ script: [{ text: "被停止的汇报", hold: reportHeld }, { text: "停止后的人类消息" }] }))
  debounceMs(fixture, 0)
  const written = writeNotice(fixture, focusNotice("foc-abort", { title: "被停止的汇报" }))
  await waitFor(() => events(fixture), (snapshot) => snapshot.turn.running, "the report turn never started")
  assert.equal((await api(fixture, "POST", "/api/v1/agent/abort")).status, 200)
  releaseReport()
  await waitFor(() => events(fixture), (snapshot) => !snapshot.turn.running, "the aborted turn never settled")
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq, "the aborted batch is not retried")
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(fixture.llm.calls.length, 1, "the same notice does not loop into another report turn")
  assert.equal((await api(fixture, "POST", "/api/v1/agent/messages", { text: "停止后的人类消息" })).status, 202)
  await settledTurn(fixture, (snapshot) => assistantTexts(snapshot).includes("停止后的人类消息"), "the human message after the stop never ran")
  assert.equal(fixture.llm.calls.length, 2)
  assert.ok(lastUserText(fixture.llm.calls[1] as LlmCompleteRequest).includes("停止后的人类消息"))
})

test("repeated done notices for one focus collapse to the latest state and stay in the timeline", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "同一条 Focus 只汇报最新一次。" }] }))
  debounceMs(fixture, 400)
  const first = writeNotice(fixture, focusNotice("foc-repeat", { title: "第一版", summary: "空交付", jobId: "job-repeat-1" }))
  const second = writeNotice(fixture, focusNotice("foc-repeat", { title: "第二版", summary: "补齐说明", jobId: "job-repeat-2" }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("同一条 Focus 只汇报最新一次。"),
    "the deduped report never answered",
  )
  assert.equal(fixture.llm.calls.length, 1, "two done rows of one focus cost one model call")
  const reports = noticeReports(done)
  assert.equal(reports.length, 1, "one merged trigger row")
  const text = String((reports[0] as Extract<SessionEvent, { type: "user_message" }>).data.text)
  assert.equal(text.includes("第一版"), false, "the superseded notice is not reported")
  assert.equal(text.includes("空交付"), false)
  assert.equal(text.includes("第二版"), true)
  assert.equal(text.includes("补齐说明"), true)
  assert.match(text, /1 条终态结果/u)
  const noticesInLog = done.events.filter((event) => event.type === "focus_notice")
  assert.deepEqual(noticesInLog.map((event) => event.seq), [first.seq, second.seq], "both terminal rows stay in the log and timeline")
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, second.seq)
})

test("a reopened focus's later done wakes another report turn", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "第一次汇报" }, { text: "重开后的第二次汇报" }] }))
  debounceMs(fixture, 0)
  const first = writeNotice(fixture, focusNotice("foc-reopen-done", { title: "第一轮完成", summary: "初版交付", jobId: "job-reopen-1" }))
  await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("第一次汇报"),
    "the first report never answered",
  )
  const second = writeNotice(fixture, focusNotice("foc-reopen-done", { title: "重开后再交付", summary: "已按反馈重做", jobId: "job-reopen-2" }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("重开后的第二次汇报"),
    "the reopened focus's second done never got a report turn",
  )
  assert.equal(fixture.llm.calls.length, 2, "the new done after reopen starts a second report turn")
  assert.match(lastUserText(fixture.llm.calls[1] as LlmCompleteRequest), /重开后再交付/u)
  assert.match(lastUserText(fixture.llm.calls[1] as LlmCompleteRequest), /已按反馈重做/u)
  const reports = noticeReports(done)
  assert.equal(reports.length, 2, "both done deliveries own a report trigger row")
  assert.equal(reports[1]?.seq !== undefined && reports[1].seq > reports[0]!.seq, true, "the second trigger follows the first")
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, second.seq)
  assert.deepEqual(
    done.events.filter((event) => event.type === "focus_notice").map((event) => event.seq),
    [first.seq, second.seq],
    "both done rows remain visible in the timeline",
  )
})

test("a window with one repeated focus and two other focuses keeps every distinct focus", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "三个 Focus 的结果都在这里。" }] }))
  debounceMs(fixture, 400)
  writeNotice(fixture, focusNotice("foc-same", { title: "重复的", summary: "旧状态", jobId: "job-same-1" }))
  const latest = writeNotice(fixture, focusNotice("foc-same", { title: "重复的", summary: "最新状态", jobId: "job-same-2" }))
  const other = writeNotice(fixture, focusNotice("foc-other", { title: "另一条", kind: "failed", summary: "检查失败" }))
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("三个 Focus 的结果都在这里。"),
    "the mixed batch never answered",
  )
  assert.equal(fixture.llm.calls.length, 1)
  const text = String((noticeReports(done)[0] as Extract<SessionEvent, { type: "user_message" }>).data.text)
  assert.match(text, /2 条终态结果/u)
  assert.equal(text.includes("foc-same"), true)
  assert.equal(text.includes("foc-other"), true)
  assert.equal(text.includes("最新状态"), true)
  assert.equal(text.includes("旧状态"), false)
  assert.match(text, /title: 另一条/u)
  assert.match(text, /kind: failed/u)
  assert.match(text, /summary: 检查失败/u)
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, other.seq)
  assert.equal(other.seq > latest.seq, true)
})

test("a human message still bypasses the notice window immediately", async () => {
  const fixture = keep(await startCtrl({ script: [{ text: "先回答人类，通知稍后处理" }] }))
  debounceMs(fixture, 5_000)
  const written = writeNotice(fixture, focusNotice("foc-waiting", { title: "等窗口的通知" }))
  const session = openSession(LOG_ID, { home: fixture.running.ctx.agentHome })
  session.appendUserMessage("我现在就要回答")
  drainInbox(fixture.running.ctx)
  const done = await settledTurn(
    fixture,
    (snapshot) => assistantTexts(snapshot).includes("先回答人类，通知稍后处理"),
    "the human message waited for the notice window",
  )
  assert.equal(fixture.llm.calls.length, 1)
  assert.equal(lastUserText(fixture.llm.calls[0] as LlmCompleteRequest).includes("我现在就要回答"), true)
  assert.equal(noticeReports(done).length, 0, "the human turn absorbs the pending notice, no separate report")
  assert.equal(readInboxState(fixture.running.ctx).reportedNoticeSeq, written.seq)
})
