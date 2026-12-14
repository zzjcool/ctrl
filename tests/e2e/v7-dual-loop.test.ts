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
