import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { LlmHttpError } from "../../src/engine/llm.ts"
import { parseArgs } from "../../src/cli/index.ts"
import { writeMeta } from "../../src/memory/db.ts"
import {
  DREAM_FAST_BACKOFF_MS,
  DREAM_IDLE_MS,
  DREAM_POISON_FAST_FAIL_LIMIT,
  META_DREAM_FAIL_COUNT,
  META_DREAM_FAIL_FROM_SEQ,
  META_DREAM_FAIL_KIND,
  META_DREAM_BATCH_SCALE,
  META_DREAM_RETRY_AFTER,
  DreamController,
  dreamBackoffMs,
  dreamErrorKind,
  dreamFailureState,
  lastDreamSeq,
  runDream,
  type DreamLlm,
  type DreamResult,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { ensureAgent, logPath } from "../../src/server/agents.ts"

const MINUTE = 60_000

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function prose(seq: number): LogEvent {
  return { seq, ts: "2026-11-30T05:00:00.000Z", type: "user_message", data: { text: `event ${seq}` } }
}

const EVENTS = Array.from({ length: 4 }, (_, seq) => prose(seq))

type Behaviour = { fail: Error } | { text: string }

interface Script {
  llm: DreamLlm
  calls: number
}

function scripted(behaviours: Behaviour[]): Script {
  const script: Script = {
    calls: 0,
    llm: {
      async complete() {
        const behaviour = behaviours[Math.min(script.calls, behaviours.length - 1)]
        script.calls += 1
        if (behaviour === undefined) throw new Error("the script has no behaviour left")
        if ("fail" in behaviour) throw behaviour.fail
        return { text: behaviour.text }
      },
    },
  }
  return script
}

interface Rig {
  db: DatabaseSync
  warns: string[]
  advance: (ms: number) => void
  dream: (llm: DreamLlm, force?: boolean) => Promise<DreamResult>
  close: () => void
}

async function rig(): Promise<Rig> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-lane-"))
  dirs.push(home)
  const db = openMemoryDbFor(home)
  let clock = Date.parse("2026-11-30T05:00:00.000Z")
  const warns: string[] = []
  return {
    db,
    warns,
    advance: (ms: number) => {
      clock += ms
    },
    dream: async (llm: DreamLlm, force = false) =>
      await runDream({
        db,
        agentHome: home,
        events: EVENTS,
        llm,
        now: () => new Date((clock += 1_000)),
        warn: (message) => warns.push(message),
        ...(force ? { force: true } : {}),
      }),
    close: () => db.close(),
  }
}

function openMemoryDbFor(home: string): DatabaseSync {
  const memory = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.log") })
  const db = memory.handle()
  if (db === undefined) throw new Error(`memory database unavailable: ${memory.error ?? "not open"}`)
  return db
}

interface Lane {
  db: DatabaseSync
  warns: string[]
  results: DreamResult[]
  lastSeq: number
  calls: number
  tick: () => Promise<void>
  elapsedMs: () => number
  close: () => Promise<void>
}

async function lane(reply: string, failure: Error | undefined): Promise<Lane> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-lane-tick-"))
  dirs.push(root)
  const ensured = ensureAgent({ root, name: "scout", cwd: root, model: "stub/model" })
  let lastSeq = -1
  for (let index = 0; index < EVENTS.length; index += 1) {
    lastSeq = ensured.session.appendUserMessage(`event ${index}`).seq
  }
  const memory = createMemoryIndex({ agentHome: ensured.home, eventsFile: logPath(ensured.home) })
  const db = memory.handle()
  if (db === undefined) throw new Error(`memory database unavailable: ${memory.error ?? "not open"}`)
  memory.importEvents()
  let clock = Date.parse("2026-11-30T05:00:00.000Z")
  const startedAt = clock
  const warns: string[] = []
  const results: DreamResult[] = []
  const state = { calls: 0, reply, failure }
  const llm: DreamLlm = {
    async complete() {
      state.calls += 1
      if (state.failure !== undefined) throw state.failure
      return { text: state.reply }
    },
  }
  const controller = new DreamController({
    run: async (trigger) => {
      const result = await runDream({
        db,
        agentHome: ensured.home,
        incremental: true,
        llm,
        now: () => new Date(clock),
        warn: (message) => warns.push(message),
        ...(trigger.force ? { force: true } : {}),
      })
      results.push(result)
      return result
    },
    lastActivity: () => clock - DREAM_IDLE_MS - MINUTE,
    idleMs: DREAM_IDLE_MS,
    now: () => clock,
    warn: (message) => warns.push(message),
  })
  return {
    db,
    warns,
    results,
    lastSeq,
    get calls() {
      return state.calls
    },
    tick: async () => {
      assert.equal(controller.tick(), true, "an idle agent with a pending batch must tick")
      await controller.settle()
      clock += MINUTE
    },
    elapsedMs: () => clock - startedAt,
    close: async () => {
      controller.stopTimer()
      memory.close()
    },
  }
}

interface FakeLlm {
  url: string
  requests: number
  close: () => Promise<void>
}

function startFakeLlm(): Promise<FakeLlm> {
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests += 1
    request.resume()
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      )
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        get requests() {
          return requests
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CLI_SCRIPT = path.join(repoRoot, "src/cli/index.ts")
const CLI_DEADLINE_MS = 60_000

interface CliRun {
  code: number | null
  stdout: string
  stderr: string
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI_SCRIPT, ...args], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const deadline = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`ctrl did not exit within ${CLI_DEADLINE_MS}ms for ${args.join(" ")}`))
    }, CLI_DEADLINE_MS)
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("close", (code) => {
      clearTimeout(deadline)
      resolve({ code, stdout, stderr })
    })
  })
}

test("a transient failure really is retried once its backoff has expired", async () => {
  const r = await rig()
  try {
    const failing = scripted([{ fail: new Error("HTTP 502 upstream") }])
    const failed = await r.dream(failing.llm)
    assert.equal(failed.failures, 1)
    assert.equal(failing.calls, 1, "one call per attempt, no hidden retry loop")
    const state = dreamFailureState(r.db)
    assert.equal(state.kind, "transient", "an upstream 502 is a transient failure")
    assert.ok(state.retryAfter !== undefined)
    assert.equal(Date.parse(String(state.retryAfter)) - Date.parse(String(failed.endedAt)), dreamBackoffMs(1))

    r.advance(dreamBackoffMs(1) - MINUTE)
    const early = scripted([{ text: "{}" }])
    const blocked = await r.dream(early.llm)
    assert.equal(blocked.skipped, true, "inside the backoff the batch is left alone")
    assert.equal(blocked.failures, 1)
    assert.equal(early.calls, 0, "no model call before the backoff expires")
    assert.equal(lastDreamSeq(r.db), -1, "the events are still waiting")

    r.advance(2 * MINUTE)
    const late = scripted([{ text: "{}" }])
    const retried = await r.dream(late.llm)
    assert.equal(retried.skipped, undefined, "an expired backoff lets the retry through")
    assert.equal(retried.error, undefined)
    assert.equal(late.calls, 1, "the expiry is what triggers the retry, not a manual force")
    assert.equal(lastDreamSeq(r.db), EVENTS.length - 1, "the retry advances the watermark")
    assert.equal(dreamFailureState(r.db).count, 0, "the success clears the failure state")
  } finally {
    r.close()
  }
})

test("an unusable JSON reply clears the poison batch inside ten minutes, not 275", async () => {
  const laneRig = await lane("not json at all", undefined)
  try {
    let first: DreamResult | undefined
    let dead: DreamResult | undefined
    for (let minute = 0; minute < 10 && dead === undefined; minute += 1) {
      await laneRig.tick()
      const latest = laneRig.results.at(-1)
      if (first === undefined) first = latest
      if (latest?.poisonSkipped === true) dead = latest
    }

    assert.ok(first !== undefined, "the first tick must reach the model")
    assert.equal(first.failures, 1, "the first unusable reply is a soft failure")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), DREAM_FAST_BACKOFF_MS)
    assert.ok(
      Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)) <= 10 * MINUTE,
      "the quick lane schedules its retry inside ten minutes",
    )

    assert.ok(
      dead !== undefined,
      `an unusable reply must dead-letter well inside ten minutes: ${laneRig.warns.join(" | ")}`,
    )
    assert.match(
      String(dead.error),
      new RegExp(`dead-letter: skipped poison range seq 1\\.\\.4 after ${DREAM_POISON_FAST_FAIL_LIMIT} consecutive unusable-json failures`),
    )
    assert.ok(laneRig.elapsedMs() <= 10 * MINUTE, `clearing the batch took ${laneRig.elapsedMs() / MINUTE} virtual minutes`)
    assert.equal(laneRig.calls, 2, "one failure plus one quick-lane retry, then the poison range is skipped")
    assert.equal(lastDreamSeq(laneRig.db), laneRig.lastSeq, "the watermark moved past the poison range")
    assert.equal(dreamFailureState(laneRig.db).count, 0, "a dead-letter clears the counters")

    const ladder = dreamBackoffMs(1) + dreamBackoffMs(2) + dreamBackoffMs(3) + dreamBackoffMs(4)
    assert.equal(ladder, 275 * MINUTE, "the full ladder is what used to cost 275 minutes")
    assert.ok(laneRig.elapsedMs() < ladder)
  } finally {
    await laneRig.close()
  }
})

test("a non-retryable model error takes the quick lane instead of the ladder", async () => {
  const r = await rig()
  try {
    const llm = scripted([
      { fail: new LlmHttpError(404, "http://llm/v1/chat/completions", "model 'deepseek-typo' not found") },
    ])
    const first = await r.dream(llm.llm)
    assert.equal(first.failures, 1)
    assert.equal(first.poisonSkipped, undefined)
    assert.equal(dreamFailureState(r.db).kind, "permanent", "a 404 is not going to heal on its own")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), DREAM_FAST_BACKOFF_MS)

    r.advance(DREAM_FAST_BACKOFF_MS)
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, true, "the second same-kind permanent failure dead-letters")
    assert.match(String(second.error), /after 2 consecutive permanent failures/)
    assert.equal(llm.calls, 2)
    assert.equal(lastDreamSeq(r.db), EVENTS.length - 1)
    assert.equal(dreamFailureState(r.db).count, 0)
  } finally {
    r.close()
  }
})

test("the quick lane needs the same failure category twice", async () => {
  const r = await rig()
  try {
    const llm = scripted([
      { text: "not json at all" },
      { fail: new LlmHttpError(429, "http://llm/v1/chat/completions", "slow down") },
    ])
    const first = await r.dream(llm.llm)
    assert.equal(dreamFailureState(r.db).kind, "unusable-json")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), DREAM_FAST_BACKOFF_MS)

    r.advance(DREAM_FAST_BACKOFF_MS)
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, undefined, "a different category must not dead-letter the range")
    assert.equal(second.failures, 2)
    assert.equal(dreamFailureState(r.db).kind, "transient")
    assert.equal(
      Date.parse(String(second.retryAfter)) - Date.parse(String(second.endedAt)),
      dreamBackoffMs(2),
      "the transient ladder resumes on its own rungs",
    )
    assert.equal(lastDreamSeq(r.db), -1, "the events still wait")
  } finally {
    r.close()
  }
})

test("a rate limit is not retried and never dead-letters inside the ladder", async () => {
  const laneRig = await lane("{}", new LlmHttpError(429, "http://llm/v1/chat/completions", "slow down"))
  try {
    for (let minute = 0; minute < 5; minute += 1) await laneRig.tick()

    assert.equal(laneRig.calls, 1, "five virtual minutes inside the five minute backoff mean one call")
    const ran = laneRig.results.filter((item) => item.skipped !== true)
    assert.equal(ran.length, 1, "the other ticks are gated without a model call")
    assert.equal(ran[0]?.failures, 1)
    assert.equal(dreamFailureState(laneRig.db).kind, "transient")
    assert.equal(laneRig.results.some((item) => item.poisonSkipped === true), false)
    assert.equal(lastDreamSeq(laneRig.db), -1, "the events still wait, nothing was poisoned away")
    assert.equal(
      laneRig.warns.some((message) => message.includes("dead-letter")),
      false,
      `a rate limit must not dead-letter: ${JSON.stringify(laneRig.warns)}`,
    )
  } finally {
    await laneRig.close()
  }
})

test("dreamErrorKind only quick-lanes failures that cannot heal themselves", () => {
  assert.equal(dreamErrorKind(new Error("fetch failed")), "transient")
  assert.equal(dreamErrorKind(new LlmHttpError(429, "http://llm/v1/chat/completions", "slow down")), "transient")
  assert.equal(dreamErrorKind(new LlmHttpError(502, "http://llm/v1/chat/completions", "bad gateway")), "transient")
  assert.equal(dreamErrorKind(new LlmHttpError(401, "http://llm/v1/chat/completions", "invalid api key")), "permanent")
  assert.equal(
    dreamErrorKind(new LlmHttpError(400, "http://llm/v1/chat/completions", "unknown model 'deepseek-typo'")),
    "permanent",
  )
  assert.equal(
    dreamErrorKind(
      new LlmHttpError(400, "http://llm/v1/chat/completions", "This model's maximum context length is 8192 tokens"),
    ),
    "transient",
    "an oversized prompt heals when the ladder halves the batch",
  )
  const wrapped = new Error("LLM request failed after 2 attempts: HTTP 404 from http://llm/v1", {
    cause: new LlmHttpError(404, "http://llm/v1/chat/completions", "model not found"),
  })
  assert.equal(dreamErrorKind(wrapped), "permanent", "the classifier follows the cause chain")
})

test("ctrl dream --force is the manual escape hatch and nothing else takes --force", () => {
  const flags = parseArgs(["dream", "--force", "--agent", "scout"])
  assert.equal(flags.mode, "dream")
  assert.equal(flags.force, true)
  assert.equal(parseArgs(["dream"]).force, false, "the command does not force past the backoff by accident")
  assert.throws(() => parseArgs(["--force"]), /--force is only for dream/)
  assert.throws(() => parseArgs(["--force=1"]), /--force takes no value/)
  assert.throws(() => parseArgs(["agent", "list", "--force"]), /--force is only for dream/)
})

test("ctrl dream --force reaches the model while the backoff is still running", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-cli-force-"))
  const fake = await startFakeLlm()
  try {
    const ensured = ensureAgent({ root, name: "scout", cwd: root, model: "stub/model" })
    for (let index = 0; index < 3; index += 1) ensured.session.appendUserMessage(`event ${index}`)
    const memory = createMemoryIndex({ agentHome: ensured.home, eventsFile: logPath(ensured.home) })
    const db = memory.handle()
    if (db === undefined) throw new Error(`memory database unavailable: ${memory.error ?? "not open"}`)
    writeMeta(db, META_DREAM_FAIL_COUNT, "1")
    writeMeta(db, META_DREAM_FAIL_FROM_SEQ, "0")
    writeMeta(db, META_DREAM_RETRY_AFTER, new Date(Date.now() + 30 * MINUTE).toISOString())
    writeMeta(db, META_DREAM_BATCH_SCALE, "100")
    writeMeta(db, META_DREAM_FAIL_KIND, "unusable-json")
    memory.close()

    const env = { ...process.env, PI_DURABLE_BASE_URL: fake.url, PI_DURABLE_API_KEY: "test-key" }
    const args = ["dream", "--agent", "scout", "--root", root]

    const gated = await runCli(args, env)
    assert.equal(gated.code, 0, gated.stderr)
    assert.match(
      gated.stdout,
      /waiting out its backoff .*ctrl dream --force runs it now/,
      "a gated run has to name the escape hatch instead of pretending nothing is pending",
    )
    assert.equal(fake.requests, 0, "the model is not called while the backoff holds")

    const forced = await runCli([...args, "--json", "--force"], env)
    assert.equal(forced.code, 0, forced.stderr)
    const result = JSON.parse(forced.stdout) as DreamResult
    assert.equal(result.skipped, undefined, "--force is the escape hatch a running server is not required for")
    assert.equal(result.error, undefined)
    assert.equal(fake.requests, 1, "--force reached the model exactly once")
    assert.ok(result.batchEvents > 0, "the pending events were consolidated")
  } finally {
    await fake.close()
    await rm(root, { recursive: true, force: true })
  }
})

const LLM_ENDPOINT = "http://llm/v1/chat/completions"

function insufficientQuota(status: number): LlmHttpError {
  return new LlmHttpError(
    status,
    LLM_ENDPOINT,
    JSON.stringify({ error: { message: "You exceeded your current quota", type: "insufficient_quota" } }),
  )
}

test("a spent quota keeps the whole batch on the long ladder", async () => {
  const r = await rig()
  try {
    const quota = insufficientQuota(429)
    const llm = scripted([{ fail: quota }])
    const first = await r.dream(llm.llm)
    assert.equal(first.poisonSkipped, undefined)
    assert.equal(first.batchEvents, EVENTS.length, "the first failure still had the whole batch")
    assert.equal(
      Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)),
      dreamBackoffMs(1),
      "a spent quota waits on the transient ladder, not the 60 second quick lane",
    )

    r.advance(dreamBackoffMs(1))
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, undefined, "a repeated quota failure must never dead-letter the batch")
    assert.equal(second.failures, 2)
    assert.equal(second.batchEvents, EVENTS.length, "the second failure still had the whole batch")
    assert.equal(
      Date.parse(String(second.retryAfter)) - Date.parse(String(second.endedAt)),
      dreamBackoffMs(2),
      "the second quota failure climbs the ladder instead of dropping to the quick lane",
    )
    assert.equal(lastDreamSeq(r.db), -1, "the watermark did not move, every event is still pending")
    assert.equal(
      r.warns.some((message) => message.includes("dead-letter")),
      false,
      `a spent quota must not drop the range: ${JSON.stringify(r.warns)}`,
    )

    r.advance(dreamBackoffMs(2))
    const healed = scripted([{ text: "{}" }])
    const after = await r.dream(healed.llm)
    assert.equal(after.error, undefined, "topping the account up lets the same batch through")
    assert.equal(after.batchEvents, EVENTS.length, "the batch was still there to consolidate, all of it")
    assert.equal(after.poisonSkipped, undefined)
    assert.equal(lastDreamSeq(r.db), EVENTS.length - 1)

    assert.equal(
      dreamErrorKind(quota),
      "transient",
      "quota exhaustion heals when the account is topped up, so it is not permanent",
    )
    assert.equal(
      dreamErrorKind(new LlmHttpError(402, LLM_ENDPOINT, "额度已用尽，请充值后再试")),
      "transient",
      "the body marker is the same signal as the engine's quota kind",
    )
    assert.equal(
      dreamErrorKind({ retryable: false, kind: "quota", message: "HTTP 429 from x", body: "" }),
      "transient",
      "the quota kind outranks the 429 default even after the body was clipped away",
    )
  } finally {
    r.close()
  }
})

test("a rate limit is still transient after the quota carve-out", async () => {
  const r = await rig()
  try {
    const limited = new LlmHttpError(
      429,
      LLM_ENDPOINT,
      JSON.stringify({ error: { message: "Rate limit reached", type: "rate_limit_error" } }),
    )
    assert.equal(dreamErrorKind(limited), "transient")
    const llm = scripted([{ fail: limited }])
    const first = await r.dream(llm.llm)
    assert.equal(dreamFailureState(r.db).kind, "transient")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), dreamBackoffMs(1))

    r.advance(dreamBackoffMs(1))
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, undefined)
    assert.equal(second.failures, 2)
    assert.equal(lastDreamSeq(r.db), -1, "a rate limit leaves the batch pending")
  } finally {
    r.close()
  }
})

test("an unparseable reply or body is still permanent", async () => {
  assert.equal(
    dreamErrorKind(new LlmHttpError(400, LLM_ENDPOINT, "upstream said no")),
    "permanent",
    "an error body that is not quota and not retryable cannot heal on its own",
  )

  const r = await rig()
  try {
    const llm = scripted([{ text: "not json at all" }])
    const first = await r.dream(llm.llm)
    assert.equal(dreamFailureState(r.db).kind, "unusable-json")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), DREAM_FAST_BACKOFF_MS)

    r.advance(DREAM_FAST_BACKOFF_MS)
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, true, "the permanent lane still clears an unusable reply")
    assert.match(String(second.error), /after 2 consecutive unusable-json failures/)
    assert.match(String(second.error), new RegExp(`\\(${EVENTS.length} event\\(s\\) dropped`))
    assert.equal(lastDreamSeq(r.db), EVENTS.length - 1)
  } finally {
    r.close()
  }
})

test("a dead token still converges: 401 and 403 stay permanent", async () => {
  const badKey = JSON.stringify({
    error: { message: "Invalid API key", type: "invalid_request_error", code: "invalid_api_key" },
  })
  for (const status of [401, 403]) {
    assert.equal(
      dreamErrorKind(new LlmHttpError(status, LLM_ENDPOINT, badKey)),
      "permanent",
      `HTTP ${status} must converge instead of retrying a dead token forever`,
    )
  }

  const r = await rig()
  try {
    const llm = scripted([{ fail: new LlmHttpError(401, LLM_ENDPOINT, badKey) }])
    const first = await r.dream(llm.llm)
    assert.equal(dreamFailureState(r.db).kind, "permanent")
    assert.equal(Date.parse(String(first.retryAfter)) - Date.parse(String(first.endedAt)), DREAM_FAST_BACKOFF_MS)

    r.advance(DREAM_FAST_BACKOFF_MS)
    const second = await r.dream(llm.llm)
    assert.equal(second.poisonSkipped, true, "the permanent quick lane still dead-letters, it was not gutted")
    assert.match(String(second.error), /after 2 consecutive permanent failures/)
    assert.match(
      String(second.error),
      new RegExp(
        `skipped poison range seq 0\\.\\.${EVENTS.length - 1} after 2 consecutive permanent failures ` +
          `\\(${EVENTS.length} event\\(s\\) dropped`,
      ),
      "the detail names how many events went and the seq range they covered",
    )
    assert.equal(lastDreamSeq(r.db), EVENTS.length - 1)
  } finally {
    r.close()
  }
})
