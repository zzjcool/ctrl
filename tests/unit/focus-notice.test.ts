import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { Session, makeFocusNotice, makeUserMessage, resolvePaths } from "../../src/engine/log.ts"
import { importEvents } from "../../src/engine/durable/import.ts"
import { isSessionEventShape } from "../../src/kernel/events/schema.ts"
import {
  FOCUS_NOTICE_KINDS,
  cleanNoticeSummary,
  extractReadableSummary,
  focusNoticeBody,
  focusNoticeLine,
  isFocusNoticeData,
  structuredNoticeSummary,
} from "../../src/kernel/events/notice.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { eventBody } from "../../src/memory/index-text.ts"
import { projectCards } from "../../src/server/cards.ts"
import { conversationEvents } from "../../src/server/route-shared.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const ENVELOPE = { id: "evt-1", seq: 7, ts: "2026-12-01T00:00:00.000Z" }

const NOTICE = {
  focusId: "foc-81",
  kind: "done" as const,
  title: "拆除主对话互卡",
  summary: "worker 回来时只追加一条 focus_notice",
  jobId: "20261201T000000Z-ab12cd",
  proposalId: "20261201-000000",
  evidence: ["worker finished", "exit exited 0"],
}

function event(data: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...ENVELOPE, ...extra, type: "focus_notice", data }
}

async function sessionHome(): Promise<{ home: string; session: Session }> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-notice-"))
  dirs.push(home)
  await mkdir(path.dirname(resolvePaths(home).eventsFile("main")), { recursive: true })
  return { home, session: new Session("main", home) }
}

test("every focus notice kind is accepted and nothing else is", () => {
  assert.deepEqual([...FOCUS_NOTICE_KINDS], ["done", "review", "blocked_user", "failed", "dropped"])
  for (const kind of FOCUS_NOTICE_KINDS) {
    assert.equal(isSessionEventShape(event({ ...NOTICE, kind })), true, `${kind} is a notice kind`)
  }
  assert.equal(isFocusNoticeData({ ...NOTICE, kind: "cheerful" }), false)
  assert.equal(isSessionEventShape(event({ ...NOTICE, kind: "cheerful" })), false)
})

test("a notice without the fields the console renders is refused", () => {
  const cases: Array<[string, unknown]> = [
    ["no focus id", { ...NOTICE, focusId: undefined }],
    ["a blank focus id", { ...NOTICE, focusId: "   " }],
    ["a numeric focus id", { ...NOTICE, focusId: 7 }],
    ["no kind", { ...NOTICE, kind: undefined }],
    ["no title", { ...NOTICE, title: undefined }],
    ["a numeric title", { ...NOTICE, title: 7 }],
    ["no summary", { ...NOTICE, summary: undefined }],
    ["a numeric job id", { ...NOTICE, jobId: 7 }],
    ["evidence that is not a list", { ...NOTICE, evidence: "worker finished" }],
    ["evidence holding a number", { ...NOTICE, evidence: ["ok", 3] }],
    ["not an object", "focus_notice"],
    ["null", null],
  ]
  for (const [label, data] of cases) {
    assert.equal(isSessionEventShape(event(data)), false, label)
  }
})

test("the optional references ride along without being required", () => {
  const minimal = { focusId: "foc-1", kind: "review", title: "t", summary: "s" }
  assert.equal(isSessionEventShape(event(minimal)), true, "a notice needs only the four fields")
  assert.equal(isSessionEventShape(event({ ...minimal, evidence: [] })), true)
  assert.equal(isSessionEventShape(event({ ...minimal, questionId: "q-1" })), true)
})

test("the notice renders as one readable line carrying its references", () => {
  assert.equal(
    focusNoticeLine(NOTICE),
    "[focus foc-81 done] 拆除主对话互卡 — worker 回来时只追加一条 focus_notice · " +
      "job 20261201T000000Z-ab12cd · proposal 20261201-000000 · worker finished · exit exited 0",
  )
  const bare = { focusId: "foc-1", kind: "failed" as const, title: "t", summary: "s" }
  assert.equal(focusNoticeLine(bare), "[focus foc-1 failed] t — s")
})

test("appending a notice writes one golden event into the log", async () => {
  const { home, session } = await sessionHome()
  const written = session.appendFocusNotice(NOTICE)
  assert.equal(written.type, "focus_notice")
  assert.equal(written.seq, 0)
  const reread = new Session("main", home).events()
  assert.equal(reread.length, 1)
  const only = reread[0]
  assert.equal(only?.type, "focus_notice")
  assert.deepEqual(only === undefined ? {} : only.data, NOTICE)
  assert.deepEqual(makeFocusNotice(NOTICE).type, "focus_notice")
})

test("the cards view projects a notice instead of dropping it", async () => {
  const { session } = await sessionHome()
  const written = session.appendFocusNotice(NOTICE)
  const cards = projectCards([written])
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card?.kind, "focus_notice")
  assert.deepEqual(card, {
    kind: "focus_notice",
    seq: written.seq,
    seqs: [written.seq],
    ts: written.ts,
    focusId: "foc-81",
    noticeKind: "done",
    title: "拆除主对话互卡",
    summary: "worker 回来时只追加一条 focus_notice",
    jobId: "20261201T000000Z-ab12cd",
    proposalId: "20261201-000000",
    evidence: ["worker finished", "exit exited 0"],
  })
})

test("the conversation view keeps the notice instead of hiding it like job noise", async () => {
  const { session } = await sessionHome()
  const written = session.appendFocusNotice(NOTICE)
  const draft = makeUserMessage("[ctrl] worker finished")
  ;(draft.data as { kind?: string }).kind = "job"
  session.append(draft)
  const kept = conversationEvents(session.events())
  assert.deepEqual(kept.map((entry: SessionEvent) => entry.type), ["focus_notice"], "only the tagged job message is noise")
  assert.equal(kept[0]?.seq, written.seq)
})

test("the durable import turns a notice into readable context for the next turn", async () => {
  const { session } = await sessionHome()
  const written = session.appendFocusNotice(NOTICE)
  const imported = importEvents([written])
  assert.equal(imported.stats.focusNotice, 1, "the notice is counted on its own")
  assert.equal(imported.stats.skippedUnknown, 0, "a notice is never treated as an unknown event")
  assert.equal(imported.entries.length, 1)
  const entry = imported.entries[0]
  assert.equal(entry?.type, "system")
  assert.equal(entry?.seq, written.seq)
  assert.equal(entry?.type === "system" ? entry.text : "", focusNoticeLine(NOTICE))
})

test("the event index carries the notice text so search_context can find it", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-notice-index-"))
  dirs.push(home)
  const eventsFile = resolvePaths(home).eventsFile("main")
  await mkdir(path.dirname(eventsFile), { recursive: true })
  const record = { ...ENVELOPE, type: "focus_notice", data: NOTICE }
  await writeFile(eventsFile, `${JSON.stringify(record)}\n`, "utf8")
  assert.equal(eventBody("focus_notice", NOTICE), focusNoticeLine(NOTICE))
  assert.equal(
    focusNoticeBody({ focusId: "foc-1", kind: "done", title: "t", summary: "s", evidence: [3] }),
    "foc-1 done t s",
    "a malformed notice still gives the index the words it does carry",
  )
  const index = createMemoryIndex({ agentHome: home, eventsFile, warn: () => {} })
  index.importEvents()
  const hits = index.search("ab12cd")
  assert.ok(hits.some((hit) => hit.seq === record.seq), "the notice body is searchable")
})

const ASSISTANT_FRAGMENT =
  'assistant: t.ts:120` — `assert.equal(toggleWaiting(), true, "and the hump keeps its dot instead of flipping back to a chevron on a failed read")` - `DESIGN.md:10` — ...'

const LOUD_TAIL = [
  "assistant: l 0` / `# cancelled 0`；`typecheck` → `TYPECHECK_EXIT=0`；`build` → `BUILD_EXIT=0`",
  "- `diff -rq src/web/public dist/web/public` → 无输出，exit 0",
].join("\n")

const CONCLUSION = "main 从 2498e99 fast-forward 到 4e13555"

test("a declared conclusion outranks the noise that came before it", () => {
  const raw = `${LOUD_TAIL}\nFOCUS_OUTCOME: done — ${CONCLUSION}`
  assert.equal(cleanNoticeSummary(raw), CONCLUSION)
  assert.equal(structuredNoticeSummary(raw), CONCLUSION)
})

test("a structured handoff hands over the sentence it carries", () => {
  const raw = 'FOCUS_OUTCOME_JSON: {"outcome":"done","summary":"弧峰加宽并上线红点"}'
  assert.equal(cleanNoticeSummary(raw), "弧峰加宽并上线红点")
})

test("a handoff wrapped across log lines is still read whole", () => {
  const raw = ['FOCUS_OUTCOME_JSON: {"outcome":"done",', '"summary":"弧峰加宽并上线红点"}', ASSISTANT_FRAGMENT].join("\n")
  assert.equal(cleanNoticeSummary(raw), "弧峰加宽并上线红点")
})

test("a structured summary keeps its inline code and its words", () => {
  const raw = 'FOCUS_OUTCOME_JSON: {"outcome":"done","summary":"把 `inbox.ts` 与 `focus.ts` 拆开，卡片只留一行"}'
  const summary = "把 `inbox.ts` 与 `focus.ts` 拆开，卡片只留一行"
  assert.equal(cleanNoticeSummary(raw), summary)
  assert.equal(cleanNoticeSummary(cleanNoticeSummary(raw)), summary, "cleaning twice keeps the sentence whole")
})

test("a terminal fragment is never a conclusion", () => {
  assert.equal(cleanNoticeSummary(ASSISTANT_FRAGMENT), "")
  assert.equal(extractReadableSummary([ASSISTANT_FRAGMENT]), "")
})

test("a colour table is filtered instead of being shown as a result", () => {
  const raw =
    "← LIGHT #A31621 HSL 355 S76 L36 LabHue 31 C64 candy/terra light=7.62 forest light=7.34 dusk light=7.43 candy dE=19 candy …"
  assert.equal(cleanNoticeSummary(raw), "")
  assert.equal(extractReadableSummary([raw]), "")
})

test("a role prefix and its escape codes never reach the user", () => {
  const raw = "\u001b[1massistant: 类型检查已经通过（exit 0）。单元测试仍在运行，等它完成的通知。 当前改动：..."
  const summary = cleanNoticeSummary(raw)
  assert.equal(summary.startsWith("assistant:"), false)
  assert.equal(summary.includes("\u001b"), false)
  assert.match(summary, /类型检查已经通过（exit 0）/u)
  assert.match(summary, /等它完成的通知/u)
  assert.equal(summary.includes("..."), false, "the truncation dots are dropped")
})

test("the last readable line wins over the machine lines before it", () => {
  assert.equal(extractReadableSummary(["@@ -1,3 +1,4 @@", "ok 1 - works", "把卡片改成一行"]), "把卡片改成一行")
})

test("a long line is cut on a boundary, never inside a word", () => {
  const raw =
    "moved the inbox off the main conversation and kept one line of conclusion on the card, then aligned all six focus states"
  const summary = cleanNoticeSummary(raw, 60)
  assert.ok(summary.length <= 60, "the clip honours the budget")
  assert.ok(summary.endsWith("…"), "a clipped line says so")
  const kept = summary.slice(0, -1)
  assert.ok(raw.startsWith(kept), "the kept text is a real prefix")
  assert.ok([" ", ","].includes(raw.charAt(kept.length)), "the cut lands on a boundary")
  assert.equal(cleanNoticeSummary(summary, 60), summary, "cleaning twice changes nothing")
})
