import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { NOTICE_REPORT_TRIGGER_PREFIX } from "../../src/kernel/queue/inbox.ts"
import { startFakeLlm, type FakeBody, type FakeLlm } from "../support/fake-llm.ts"
import { rmTree } from "../support/scratch.ts"

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const FAKE_WORKER_TS = fileURLToPath(new URL("../../src/ports/fake-worker.ts", import.meta.url))

const SLOW_PI = `#!/bin/sh
printf 'long worker up\\n'
sleep 6
printf 'long worker done\\n'
exit 0
`

const DECLARED_WORKER_OUTCOME = "FOCUS_OUTCOME: done — 收尾证据齐了"

function rpcPi(env: Record<string, string>): string {
  const exported = Object.entries(env)
    .map(([key, value]) => `export ${key}='${value}'\n`)
    .join("")
  return `#!/bin/sh
${exported}exec node --experimental-strip-types "${FAKE_WORKER_TS}" "$@"
`
}

function stepPi(stateDir: string): string {
  return `#!/bin/sh
export FAKE_STATE_DIR='${stateDir}'
dir=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--session-dir" ]; then dir="$a"; fi
  prev="$a"
done
job=$(dirname "$dir")
task=$(sed -n 's/.*"task":"\\([^"]*\\)".*/\\1/p' "$job/meta.json" | head -n 1)
focus=$(printf '%s' "$task" | sed -n 's/.*focus \\(foc-[A-Za-z0-9]*\\).*/\\1/p' | head -n 1)
if [ -z "$focus" ]; then focus="unknown"; fi
count="$FAKE_STATE_DIR/$focus"
step=0
if [ -f "$count" ]; then step=$(cat "$count"); fi
step=$((step + 1))
printf '%s' "$step" > "$count"
case "$step" in
  1) printf '%s\\n' 'FOCUS_OUTCOME_JSON: {"outcome":"next","checkpoint":"阶段一做完","nextTask":"做阶段二","completedStage":"one","nextStage":"two"}' ;;
  2) printf '%s\\n' 'FOCUS_OUTCOME_JSON: {"outcome":"ask_user","question":"阶段二先做哪一半？","options":["先跑测试","先改文档"]}' ;;
  3) printf '%s\\n' 'FOCUS_OUTCOME_JSON: {"outcome":"next","checkpoint":"阶段二的前一半做完","nextTask":"把阶段二收尾","completedStage":"two","nextStage":"two"}' ;;
  *) printf '%s\\n' 'FOCUS_OUTCOME_JSON: {"outcome":"done","summary":"parent finished"}' ;;
esac
exit 0
`
}

let fakeLlm: FakeLlm | undefined

const llms: FakeLlm[] = []

async function startLlm(): Promise<FakeLlm> {
  const llm = await startFakeLlm()
  llms.push(llm)
  fakeLlm = llm
  return llm
}

afterEach(async () => {
  for (const llm of llms.splice(0)) await llm.close()
  fakeLlm = undefined
})

interface Ctrl {
  running: RunningServer
  root: string
  workspace: string
  binDir: string
  stateDir: string
}

const started: Ctrl[] = []

async function makeBin(source: string): Promise<{ binDir: string; piBin: string }> {
  const binDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-bin-"))
  const piBin = path.join(binDir, "pi")
  await writeFile(piBin, source, { mode: 0o755 })
  return { binDir, piBin }
}

async function startCtrl(opts: {
  baseUrl: string
  piBin: string
  shared: { binDir: string; stateDir: string }
  scheduler: boolean
}): Promise<Ctrl> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-work-"))
  const running = await startServer({
    root,
    agent: "v7",
    workspace,
    port: 0,
    host: "127.0.0.1",
    piBin: opts.piBin,
    piProvider: "any-endpoint",
    maxWorkers: 3,
    scheduler: opts.scheduler
      ? { enabled: true, debounceMs: 0, cooldownMs: 0, tickMs: 40, maxAttemptsPerDay: 20 }
      : { enabled: false },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "{{SECRET_ftco0pu0}}",
      PI_DURABLE_BASE_URL: opts.baseUrl,
      PI_DURABLE_MODEL: "fake-model",
      FAKE_STATE_DIR: opts.shared.stateDir,
    },
  })
  const ctrl = { running, root, workspace, binDir: opts.shared.binDir, stateDir: opts.shared.stateDir }
  started.push(ctrl)
  return ctrl
}

afterEach(async () => {
  for (const ctrl of started.splice(0)) {
    for (const id of ctrl.running.ctx.jobs.liveJobIds()) await ctrl.running.ctx.jobs.stop(id)
    await ctrl.running.close()
    await rmTree(ctrl.root)
    await rmTree(ctrl.workspace)
    await rmTree(ctrl.binDir)
    await rmTree(ctrl.stateDir)
  }
})

async function waitFor<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function agentState(port: number): Promise<Record<string, any>> {
  const reply = await request(port, "GET", "/api/v1/agent")
  assert.equal(reply.status, 200, reply.text)
  return reply.json
}

async function inbox(port: number): Promise<Record<string, any>> {
  const reply = await request(port, "GET", "/api/v1/agent/inbox")
  assert.equal(reply.status, 200, reply.text)
  return reply.json
}

async function events(port: number): Promise<Array<Record<string, any>>> {
  const reply = await request(port, "GET", "/api/v1/agent/events?tail=400")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.events as Array<Record<string, any>>
}

async function jobs(port: number): Promise<Array<Record<string, any>>> {
  const reply = await request(port, "GET", "/api/v1/jobs")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.jobs as Array<Record<string, any>>
}

async function focusList(port: number): Promise<Array<Record<string, any>>> {
  const reply = await request(port, "GET", "/api/v1/focus?all=1&limit=all")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.items as Array<Record<string, any>>
}

async function focusOf(port: number, id: string): Promise<Record<string, any> | undefined> {
  return (await focusList(port)).find((item) => item.id === id)
}

async function createFocus(port: number, body: Record<string, unknown>): Promise<Record<string, any>> {
  const reply = await request(port, "POST", "/api/v1/focus", body)
  assert.equal(reply.status, 200, reply.text)
  return reply.json.item as Record<string, any>
}

function lastUserText(body: FakeBody): string {
  const user = body.messages.filter((message) => message.role === "user").at(-1)
  return typeof user?.content === "string" ? user.content : ""
}

test("a held turn never blocks a send: five messages answer 202 and reach the model as one batch", async () => {
  fakeLlm = await startLlm()
  const bin = await makeBin(SLOW_PI)
  const stateDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-state-"))
  const ctrl = await startCtrl({
    baseUrl: fakeLlm.url,
    piBin: bin.piBin,
    shared: { binDir: bin.binDir, stateDir },
    scheduler: false,
  })
  const port = ctrl.running.port

  for (const n of [1, 2, 3]) {
    const reply = ctrl.running.ctx.jobs.delegate({ task: `只读：长任务 ${n}`, cwd: ctrl.workspace }, ctrl.workspace)
    assert.equal(reply.ok, true, reply.output)
  }
  const filled = await waitFor(async () => {
    const running = (await jobs(port)).filter((job) => job.state === "running")
    return running.length === 3 ? running : undefined
  }, "three workers filling the slots")

  fakeLlm.push({ content: "第一轮收到", delayMs: 1200 })
  fakeLlm.push({ content: "合并批收到" })

  const first = await request(port, "POST", "/api/v1/agent/messages", { text: "第一句：先把门打开" })
  assert.equal(first.status, 202, first.text)
  const holdStart = Date.now()
  await waitFor(async () => ((await agentState(port)).turn.running === true ? true : undefined), "the held turn")

  const followUps = ["第二句：再看日志", "第三句：顺便看 worker", "第四句：把 429 记下来", "第五句：别丢需求", "第六句：最后确认"]
  const accepted: number[] = []
  for (const text of followUps) {
    const at = Date.now()
    const reply = await request(port, "POST", "/api/v1/agent/messages", { text })
    assert.equal(reply.status, 202, `"${text}" must be accepted while the turn holds the slot: ${reply.text}`)
    assert.equal(reply.json.accepted, true)
    assert.equal(reply.json.deduped, false)
    accepted.push(Date.now() - at)
  }
  assert.equal(Math.max(...accepted) < 1_000, true, `every send answered in milliseconds, got ${accepted.join(",")}ms`)
  assert.equal(filled.length, 3, "the slots stay full for the whole burst")

  await waitFor(async () => {
    const state = await agentState(port)
    const box = await inbox(port)
    return state.turn.running === false && box.pending === 0 && fakeLlm !== undefined && fakeLlm.bodies.length >= 2 ? true : undefined
  }, "the coalesced batch turn")

  const bodies = fakeLlm.bodies
  const batch = bodies.at(-1) as FakeBody
  const batchText = lastUserText(batch)
  for (const text of followUps) assert.ok(batchText.includes(text), `the batch carries "${text}"`)
  const chatTurns = bodies.filter((body) => !lastUserText(body).startsWith("自动派单"))
  assert.equal(chatTurns.length, 2, "one turn for the first message and one for the whole batch, never six")
  assert.equal(chatTurns[1]?.messages.filter((message) => message.role === "user").length, 2, "the batch is one user message in the model's view")

  const log = await events(port)
  for (const text of ["第一句：先把门打开", ...followUps]) {
    assert.ok(
      log.some((event) => event.type === "user_message" && event.data.text === text),
      `"${text}" keeps its own log event, so a reload restores it`,
    )
  }
  const stillRunning = (await jobs(port)).filter((job) => job.state === "running")
  assert.equal(stillRunning.length, 3, "the chat turn settled while all three workers kept running")
  assert.equal(
    stillRunning.every((entry) => filled.some((job) => job.id === entry.id)),
    true,
    "the same three workers, untouched by the chat",
  )
  assert.equal(Date.now() - holdStart >= 1_000, true, "the first turn really held the first second")
})

test("a live worker takes an amendment through the RPC steer channel and consumes it", async () => {
  fakeLlm = await startLlm()
  const bin = await makeBin(rpcPi({
    FAKE_WORKER_RPC: "1",
    FAKE_WORKER_FIRST_SETTLE_MS: "5000",
    FAKE_WORKER_ECHO_STEER: "1",
    FAKE_WORKER_PROMPT_TEXT: DECLARED_WORKER_OUTCOME,
  }))
  const stateDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-state-"))
  const ctrl = await startCtrl({
    baseUrl: fakeLlm.url,
    piBin: bin.piBin,
    shared: { binDir: bin.binDir, stateDir },
    scheduler: true,
  })
  const port = ctrl.running.port

  const item = await createFocus(port, {
    text: "只读：核对 inbox 的合并逻辑",
    title: "核对合并",
    accept: "看到 steer 回显",
    dispatch_kind: "delegate",
  })
  const id = String(item.id)
  const job = await waitFor(async () => (await jobs(port)).find((entry) => entry.focusId === id && entry.state === "running"), "the dispatched worker")

  const amended = await request(port, "POST", `/api/v1/focus/${id}/amend`, { text: "再确认 429 的计数", mode: "append" })
  assert.equal(amended.status, 200, amended.text)
  assert.equal(amended.json.ok, true)
  assert.equal(amended.json.focusId, id)
  assert.equal(amended.json.steered, true, "the running worker is steerable, so the revision went live")
  assert.equal(amended.json.revision.status, "steered")
  const steered = String(amended.json.jobId)
  assert.notEqual(steered, "", "the reply names the worker that took the text")

  const settled = await waitFor(async () => {
    const focus = await focusOf(port, id)
    return focus?.state === "review" ? focus : undefined
  }, "the focus waiting in review", 20_000)
  assert.match(String(settled.why), /没有可机器执行的检查/u, "the prose accept waits for a human")
  assert.equal(settled.revisions.length, 1)
  assert.equal(settled.revisions[0].status, "consumed", "the worker that landed consumed the revision")
  assert.equal(settled.revisions[0].deliveredJobId, steered)
  assert.equal(settled.lease, null, "the lease is dropped once the worker settles")

  const log = await request(port, "GET", `/api/v1/jobs/${steered}`)
  assert.equal(log.status, 200, log.text)
  assert.match(String(log.json.log), /steer:再确认 429 的计数/u, "the live worker really received the text")

  const late = await request(port, "POST", `/api/v1/focus/${id}/amend`, { text: "补一条再审" })
  assert.equal(late.status, 200, "a review is unsettled, so it still takes a revision")
  assert.equal(late.json.revision.status, "pending", "the late text waits for whoever accepts or re-runs the review")
})

test("a steered revision survives a crashed worker and rides the next dispatch", async () => {
  fakeLlm = await startLlm()
  const bin = await makeBin(
    rpcPi({
      FAKE_WORKER_RPC: "1",
      FAKE_WORKER_FIRST_SETTLE_MS: "9000",
      FAKE_WORKER_CRASH_AFTER: "1500",
      FAKE_WORKER_ECHO_STEER: "1",
    }),
  )
  const stateDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-state-"))
  const ctrl = await startCtrl({
    baseUrl: fakeLlm.url,
    piBin: bin.piBin,
    shared: { binDir: bin.binDir, stateDir },
    scheduler: true,
  })
  const port = ctrl.running.port

  const item = await createFocus(port, {
    text: "只读：核对收件箱的撤销路径",
    title: "核对撤销",
    accept: "崩溃后修订还在",
    dispatch_kind: "delegate",
  })
  const id = String(item.id)
  const job = await waitFor(async () => (await jobs(port)).find((entry) => entry.focusId === id && entry.state === "running"), "the dispatched worker")

  const amended = await request(port, "POST", `/api/v1/focus/${id}/amend`, { text: "再确认重试的计数", mode: "append" })
  assert.equal(amended.status, 200, amended.text)
  assert.equal(typeof amended.json.steered, "boolean", "a revision either reached the worker or waited for the next one")

  const crashed = await waitFor(async () => {
    const jobsNow = await jobs(port)
    const entry = jobsNow.find((candidate) => candidate.id === job.id)
    return entry !== undefined && entry.state !== "running" ? entry : undefined
  }, "the crashed worker")
  assert.notEqual(crashed.state, "running")
  assert.notEqual(crashed.code, 0, "the worker died instead of reporting")

  const requeued = await waitFor(async () => {
    const focus = await focusOf(port, id)
    return focus?.revisions[0]?.status === "pending" ? focus : undefined
  }, "the revision going back to pending")
  assert.notEqual(requeued.state, "done", "a crashed worker never closes the focus")
  assert.equal(requeued.revisions.length, 1, "the demand is kept, not dropped")

  const reopened = await request(port, "POST", "/api/v1/focus", { id, state: "open" })
  assert.equal(reopened.status, 200, reopened.text)
  const next = await waitFor(async () => {
    const jobsNow = await jobs(port)
    return jobsNow.find((entry) => entry.focusId === id && entry.state === "running" && entry.id !== job.id)
  }, "the next dispatch")
  assert.match(String(next.task), /这次必须落实的新增修订/u, "the next worker is told the revision is new work")
  assert.match(String(next.task), /再确认重试的计数/u, "the revision text rides the next dispatch")
})

function seedSteppedFocus(agentHome: string, id: string): void {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    upsertFocus(db, {
      id,
      text: "只读：分两阶段核对双循环",
      title: "分两阶段核对双循环",
      accept: "两个阶段都留证据",
      plan: [
        { id: "one", title: "阶段一" },
        { id: "two", title: "阶段二" },
      ],
      stage: "one",
      state: "open",
    })
  } finally {
    db.close()
  }
}

async function openQuestionOf(port: number, focusId: string): Promise<string> {
  const asked = await request(port, "GET", "/api/v1/questions")
  assert.equal(asked.status, 200, asked.text)
  const question = (asked.json.open as Array<Record<string, any>>).find((entry) => entry.focusId === focusId)
  assert.ok(question !== undefined, `the ask_user outcome opened a real question for ${focusId}`)
  return String(question.id)
}

function assertNotices(log: Array<Record<string, any>>, focusId: string): void {
  const notices = log.filter((event) => event.type === "focus_notice" && event.data.focusId === focusId)
  assert.equal(notices.length >= 1, true, "the question left a structured focus_notice row in the timeline")
  assert.equal(
    notices.every((event) => typeof event.data.kind === "string" && event.data.kind !== ""),
    true,
    "every card names its kind, so the row can be labelled without guessing",
  )
  assert.equal(
    notices.every((event) => typeof event.data.title === "string" && event.data.title !== ""),
    true,
    "every card carries the focus title",
  )
}

function assertNoWakeTurn(log: Array<Record<string, any>>, bodies: FakeBody[]): void {
  const notReport = (text: string): boolean => text.startsWith("[ctrl]") && !text.startsWith(NOTICE_REPORT_TRIGGER_PREFIX)
  assert.equal(
    log.some((event) => event.type === "user_message" && notReport(String(event.data.text ?? ""))),
    false,
    "no worker wake took the main chat: the loop advanced on its own and only a delivery report may speak",
  )
  assert.equal(
    bodies.some((body) => notReport(lastUserText(body))),
    false,
    "the model was never woken by a synthetic worker turn",
  )
  assert.equal(
    log
      .filter((event) => event.type === "user_message" && String(event.data.text ?? "").startsWith(NOTICE_REPORT_TRIGGER_PREFIX))
      .every((event) => event.data.kind === "notice_report"),
    true,
    "every delivery report trigger carries its own kind, so the timeline can hide it",
  )
}

async function restartServer(first: Ctrl, bin: string, stateDir: string, baseUrl: string): Promise<Ctrl> {
  const second = await startServer({
    root: first.root,
    agent: "v7",
    workspace: first.workspace,
    port: 0,
    host: "127.0.0.1",
    piBin: bin,
    piProvider: "any-endpoint",
    maxWorkers: 3,
    scheduler: { enabled: true, debounceMs: 0, cooldownMs: 0, tickMs: 40, maxAttemptsPerDay: 20 },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "{{SECRET_ftco0pu0}}",
      PI_DURABLE_BASE_URL: baseUrl,
      PI_DURABLE_MODEL: "fake-model",
      FAKE_STATE_DIR: stateDir,
    },
  })
  const restarted: Ctrl = { ...first, running: second }
  started.push(restarted)
  return restarted
}

test("the loop advances itself through next and a question, then hands the done to review", async () => {
  fakeLlm = await startLlm()
  const stateDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-state-"))
  const bin = await makeBin(stepPi(stateDir))
  const ctrl = await startCtrl({
    baseUrl: fakeLlm.url,
    piBin: bin.piBin,
    shared: { binDir: bin.binDir, stateDir },
    scheduler: true,
  })
  const port = ctrl.running.port
  const seeded = "foc-v7-steps"
  seedSteppedFocus(ctrl.running.ctx.agentHome, seeded)

  const stepped = await waitFor(async () => {
    const focus = await focusOf(port, seeded)
    return focus?.stage === "two" ? focus : undefined
  }, "the next outcome advancing the stage")
  assert.equal(stepped.relayCount, 1, "the automatic relay is counted")
  assert.match(String(stepped.checkpoint), /阶段一做完/u)

  await waitFor(async () => {
    const focus = await focusOf(port, seeded)
    return focus?.state === "blocked" ? focus : undefined
  }, "the ask_user outcome parking the focus")
  const questionId = await openQuestionOf(port, seeded)
  assert.equal(
    (await jobs(port)).filter((job) => job.focusId === seeded && job.state === "running").length,
    0,
    "nobody runs while the question waits",
  )

  if (fakeLlm !== undefined) fakeLlm.push({ content: "按先跑测试那一半来" })
  const answered = await request(port, "POST", `/api/v1/questions/${questionId}/answer`, { text: "先跑测试" })
  assert.equal(answered.status, 202, answered.text)

  const reopened = await waitFor(async () => {
    const focus = await focusOf(port, seeded)
    return focus !== undefined && focus.state !== "blocked" ? focus : undefined
  }, "the answer reopening the focus", 10_000)
  assert.equal(reopened.why ?? "", "", "the answer clears the park note")
  assert.equal(reopened.stage, "two", "the stage the answer handed back stays in place")

  const finished = await waitFor(async () => {
    const focus = await focusOf(port, seeded)
    return focus?.state === "review" ? focus : undefined
  }, "the loop handing its last done to review after the answer", 30_000)
  assert.match(String(finished.why), /没有可机器执行的检查/u, "the prose accept needs a human before done")
  assert.equal((finished.jobs as Array<Record<string, any>>).length >= 4, true, "each step ran as its own worker job")

  const log = await events(port)
  assertNotices(log, seeded)
  assertNoWakeTurn(log, fakeLlm.bodies)
})

const BEFORE_RESTART = ["重启前的第二句", "重启前的第三句"]

function stampStaleLease(agentHome: string, focusId: string): void {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    db.prepare("UPDATE focus SET state = 'doing', lease_job_id = ?, lease_until = ?, lease_attempt = 1 WHERE id = ?").run(
      "20260101T000000Z-stale1",
      "2026-01-01T00:00:00.000Z",
      focusId,
    )
    db.prepare(
      "INSERT INTO focus_revisions(id, focus_id, kind, status, text, created_at) VALUES (?, ?, 'append', 'pending', ?, ?)",
    ).run("rev-restart-1", focusId, "重启前加的修订", "2026-01-01T00:00:00.000Z")
  } finally {
    db.close()
  }
}

async function fillInboxBeforeRestart(port: number, llm: FakeLlm): Promise<void> {
  llm.push({ content: "第一轮", delayMs: 1500 })
  assert.equal((await request(port, "POST", "/api/v1/agent/messages", { text: "重启前的第一句" })).status, 202)
  await waitFor(async () => ((await agentState(port)).turn.running === true ? true : undefined), "the first turn")
  for (const text of BEFORE_RESTART) {
    assert.equal((await request(port, "POST", "/api/v1/agent/messages", { text })).status, 202)
  }
  await waitFor(async () => ((await inbox(port)).pending === 2 ? true : undefined), "two messages waiting in the inbox")
}

test("a restart picks up the unconsumed inbox, the expired lease and the pending revision", async () => {
  fakeLlm = await startLlm()
  const stateDir = await mkdtemp(path.join(tmpdir(), "ctrl-v7-e2e-state-"))
  const bin = await makeBin(rpcPi({
    FAKE_WORKER_RPC: "1",
    FAKE_WORKER_FIRST_SETTLE_MS: "300",
    FAKE_WORKER_ECHO_STEER: "1",
    FAKE_WORKER_PROMPT_TEXT: DECLARED_WORKER_OUTCOME,
  }))
  const first = await startCtrl({ baseUrl: fakeLlm.url, piBin: bin.piBin, shared: { binDir: bin.binDir, stateDir }, scheduler: false })
  const port = first.running.port
  const item = await createFocus(port, {
    text: "只读：重启后收敛",
    title: "重启后收敛",
    accept: "重启后全部收敛",
    dispatch_kind: "delegate",
  })
  const id = String(item.id)
  await fillInboxBeforeRestart(port, fakeLlm)
  stampStaleLease(first.running.ctx.agentHome, id)

  await first.running.close()
  const restarted = await restartServer(first, bin.piBin, stateDir, fakeLlm.url)
  const nextPort = restarted.running.port

  const drained = await waitFor(async () => {
    const box = await inbox(nextPort)
    return box.pending === 0 ? box : undefined
  }, "the inbox draining after the restart", 30_000)
  assert.equal(drained.consumedSeq > 0, true, "the cursor moved, so nothing is delivered twice")

  const converged = await waitFor(async () => {
    const focus = await focusOf(nextPort, id)
    return focus?.state === "review" ? focus : undefined
  }, "the reclaimed lease handing the done to review", 30_000)
  assert.match(String(converged.why), /没有可机器执行的检查/u, "the prose accept waits for a human")
  assert.equal(converged.lease, null, "the stale lease was reclaimed")
  assert.equal(converged.revisions.length, 1, "the revision the restart found is not dropped")
  assert.equal(converged.revisions[0].status, "consumed", "the worker that ran after the restart consumed it")

  const log = await events(nextPort)
  for (const text of ["重启前的第一句", ...BEFORE_RESTART]) {
    assert.equal(
      log.filter((event) => event.type === "user_message" && event.data.text === text).length,
      1,
      `"${text}" was delivered exactly once`,
    )
  }
})
