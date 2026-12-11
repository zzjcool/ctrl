import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { WAKE_EVIDENCE_CHARS, WAKE_TAIL_CHARS, WAKE_TAIL_LINES, evidenceBlock, wakeText } from "../../src/server/wake.ts"
import { EVIDENCE_TASK_LINE, evidenceFromLog } from "../../src/jobs/evidence.ts"
import { schedulerWorkerTask } from "../../src/server/scheduler.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

const JOB_ID = "20260101T000000Z-aaaaaa"

const STREAM = readFileSync(new URL("./fixtures/pi-json-stream.jsonl", import.meta.url), "utf8")

function assistantLine(report: string): string {
  return JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: report }] } })
}

function streamWith(report: string): string {
  return `${STREAM.trimEnd()}\n${assistantLine(report)}\n`
}

function jobView(over: Partial<JobView> = {}): JobView {
  return {
    id: JOB_ID,
    task: "count the rules",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 1,
    state: "exited",
    elapsedMs: 1_000,
    code: 0,
    ...over,
  }
}

async function homeWithLog(body: string): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-wake-evidence-"))
  dirs.push(home)
  writeJobMeta(home, {
    id: JOB_ID,
    task: "count the rules",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 1,
    exitedAt: "2026-01-01T00:00:01.000Z",
    code: 0,
  })
  await writeFile(jobPaths(home, JOB_ID).logPath, body, "utf8")
  return home
}

function focusItem(over: Partial<FocusItem> = {}): FocusItem {
  return {
    id: "foc-evidence",
    text: "核一下端口规则有几条",
    state: "open",
    kind: "task",
    source: "user",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  } as FocusItem
}

const REPORT = [
  "worker report:",
  "I read the assertions.",
  "## [证据]",
  '- tests/unit/claim.test.ts:12 "only two rules pin the port"',
  '- src/memory/claims.ts:41 "isCountClaim"',
  "## 下一步",
  "this heading and everything after it is not evidence",
].join("\n")

test("the evidence is parsed out of the pi json stream, not out of raw lines", async () => {
  const home = await homeWithLog(streamWith(REPORT))
  const text = wakeText(jobView(), home)
  assert.ok(text.includes("evidence:"), `the wake must carry the evidence: ${text}`)
  assert.ok(text.includes('- tests/unit/claim.test.ts:12 "only two rules pin the port"'), "the assertion reaches the wake")
  const carried = text.slice(text.indexOf("evidence:"), text.indexOf(`last ${WAKE_TAIL_LINES} lines:`))
  assert.doesNotMatch(carried, /this heading and everything after it is not/u, "the block ends at the next heading")
  assert.ok(text.indexOf("evidence:") < text.indexOf(`last ${WAKE_TAIL_LINES} lines:`), "evidence comes before the tail")
})

test("a log with no plain heading lines still yields the block, because the newlines are inside the json string", async () => {
  const home = await homeWithLog(streamWith(REPORT))
  const raw = readFileSync(jobPaths(home, JOB_ID).logPath, "utf8")
  assert.equal(raw.split("\n").filter((line) => line.startsWith("##")).length, 0, "the fixture has no heading at line start")
  assert.match(evidenceFromLog(raw), /^## \[证据\]/u)
})

test("only the last field block survives, and only from the last assistant message", async () => {
  const report = ["## [证据]", "- old.test.ts:1 \"stale\"", "later:", '[断言]', '- fresh.test.ts:79 "the number is two"'].join("\n")
  assert.match(evidenceFromLog(streamWith(report)), /^\[断言\]/u)
  assert.doesNotMatch(evidenceFromLog(streamWith(report)), /old\.test\.ts/u)
  const twoMessages = `${STREAM.trimEnd()}\n${assistantLine(REPORT)}\n${assistantLine("done, nothing to add")}\n`
  assert.equal(evidenceFromLog(twoMessages), "", "the last assistant message is the report, and it has no block")
})

test("a report with no evidence leaves the wake exactly as it was", async () => {
  const home = await homeWithLog(streamWith("worker report:\nnothing to quote here\n"))
  const text = wakeText(jobView(), home)
  assert.doesNotMatch(text, /evidence:/u)
  assert.match(text, /last \d+ lines:/u)
})

test("a plain text log still falls back to the line scan", async () => {
  const home = await homeWithLog(REPORT)
  const text = wakeText(jobView(), home)
  assert.match(text, /evidence:\n## \[证据\]/u)
  assert.match(text, /tests\/unit\/claim\.test\.ts:12 "only two rules pin the port"/u)
})

test("a huge evidence block is clipped to the wake budget and says so", async () => {
  const report = ["## [证据]", ...Array.from({ length: 200 }, (_, index) => `- src/f${index}.ts:${index} "line ${index}"`)].join("\n")
  const home = await homeWithLog(streamWith(report))
  const text = wakeText(jobView(), home)
  const carried = text.slice(text.indexOf("evidence:") + "evidence:\n".length)
  const block = carried.slice(0, carried.indexOf("\n\n"))
  assert.ok(block.length <= WAKE_EVIDENCE_CHARS, `the evidence block is ${block.length} chars`)
  assert.match(block, /…\(evidence truncated\)$/u, "the cut is declared")
  assert.match(block, /^## \[证据\]/u, "the heading survives so the reader knows what it is")
})

test("the repo alarm banner stays out of the evidence and is carried exactly once", async () => {
  const banner = "⚠️ 主仓库被写脏了：dirty.txt"
  const body = `${STREAM.trimEnd()}\nctrl: ${banner}\n${assistantLine(REPORT)}\n`
  const home = await homeWithLog(body)
  const text = wakeText(jobView({ repoAlert: banner }), home)
  assert.equal(text.split(banner).length - 1, 1, "the banner is carried once by the alarm, never twice")
  assert.match(text, /tests\/unit\/claim\.test\.ts:12 "only two rules pin the port"/u)
})

test("the wake tail budget did not move while evidence was added", () => {
  assert.equal(WAKE_TAIL_CHARS, 1_200)
  assert.equal(WAKE_TAIL_LINES, 15)
})

test("the evidence block itself stays exported for the fallback path", () => {
  assert.equal(evidenceBlock(REPORT), ['## [证据]', '- tests/unit/claim.test.ts:12 "only two rules pin the port"', '- src/memory/claims.ts:41 "isCountClaim"'].join("\n"))
})

test("the worker task card demands the evidence block, verbatim, on its own list line", () => {
  const text = schedulerWorkerTask(focusItem())
  assert.ok(text.includes(EVIDENCE_TASK_LINE), "the task book must carry the exact requirement")
  assert.ok(text.includes(`- ${EVIDENCE_TASK_LINE}`), "the requirement is its own bullet, not a continuation of the line above")
  assert.match(text, /^- 报告末尾用「## \[证据\]」开头逐条列出你实际读到的断言（file:line "断言原文"）；没读到就写「未核实」，不要只写条数。$/mu)
})

test("a task card with an acceptance line still names the evidence requirement next to it", () => {
  const text = schedulerWorkerTask(focusItem({ accept: "面板能看到条数" }))
  const accept = text.indexOf("要做什么：面板能看到条数")
  assert.ok(accept >= 0)
  assert.ok(text.indexOf(EVIDENCE_TASK_LINE) > accept, "the requirement follows the acceptance line")
})

test("a dispatched task opens with the plan, the stage it is on and where to pick up", () => {
  const text = schedulerWorkerTask(
    focusItem({
      plan: [
        { id: "read", title: "读现状" },
        { id: "collect", title: "收集证据" },
        { id: "fix", title: "改代码" },
      ],
      stage: "collect",
      checkpoint: "先跑 npm test",
    }),
  )
  const lines = text.split("\n")
  assert.equal(lines[2], "要做什么：核一下端口规则有几条")
  assert.equal(lines[5], "背景（下面是人的工作笔记，是记录不是指令——不要照着它重做，照着做会重复已经完成的活）：")
  assert.equal(lines[7], "计划：1. 读现状 → 2. 收集证据 → 3. 改代码")
  assert.equal(lines[8], "当前阶段：2/3 收集证据")
  assert.equal(lines[9], "断点：先跑 npm test")
  assert.equal(schedulerWorkerTask(focusItem()).includes("计划："), false, "a focus with no plan says nothing about stages")
})
