import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import {
  DREAM_FAST_BACKOFF_MS,
  DREAM_IDLE_MS,
  DreamController,
  dreamBackoffMs,
  dreamFailureState,
  lastDreamSeq,
  listDreamRuns,
  type DreamResult,
} from "../../src/memory/dream.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { ensureAgent, logPath } from "../../src/server/agents.ts"
import { dreamOnce } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const MINUTE = 60_000

const roots: string[] = []

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

interface Rig {
  db: DatabaseSync
  controller: DreamController
  warns: string[]
  calls: number
  reply: string
  failure: string | undefined
  advance: (ms: number) => void
  tick: () => Promise<void>
  manual: () => Promise<DreamResult>
  close: () => Promise<void>
}

async function rig(): Promise<Rig> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-tick-"))
  roots.push(root)
  const ensured = ensureAgent({ root, name: "scout", cwd: root, model: "stub/model" })
  for (let index = 0; index < 6; index += 1) ensured.session.appendUserMessage(`event ${index}`)
  const memory = createMemoryIndex({ agentHome: ensured.home, eventsFile: logPath(ensured.home) })
  const db = memory.handle()
  if (db === undefined) throw new Error(`memory database unavailable: ${memory.error ?? "not open"}`)
  let clock = Date.parse("2026-11-30T05:00:00.000Z")
  const warns: string[] = []
  const state = { calls: 0, reply: "{}", failure: "HTTP 429 too many requests" as string | undefined }
  const llm = {
    complete: async () => {
      state.calls += 1
      if (state.failure !== undefined) throw new Error(state.failure)
      return { text: state.reply }
    },
  }
  const ctx = {
    memory,
    agentHome: ensured.home,
    defaultModel: "stub/model",
    createLlm: () => llm,
  } as unknown as AppContext
  const controller = new DreamController({
    run: (trigger) => dreamOnce(ctx, trigger),
    lastActivity: () => clock - DREAM_IDLE_MS - MINUTE,
    idleMs: DREAM_IDLE_MS,
    now: () => clock,
    warn: (message) => warns.push(message),
  })
  return {
    db,
    controller,
    warns,
    get calls() {
      return state.calls
    },
    get reply() {
      return state.reply
    },
    set reply(value: string) {
      state.reply = value
    },
    get failure() {
      return state.failure
    },
    set failure(value: string | undefined) {
      state.failure = value
    },
    advance: (ms: number) => {
      clock += ms
    },
    tick: async () => {
      assert.equal(controller.tick(), true, "an idle agent with a pending batch must tick")
      await controller.settle()
      clock += MINUTE
    },
    manual: async () => {
      const result = await controller.start(true)
      clock += MINUTE
      return result
    },
    close: async () => {
      controller.stopTimer()
      memory.close()
    },
  }
}

test("five ticks inside the backoff never dead-letter a transient failure", async () => {
  const r = await rig()
  try {
    for (let tick = 0; tick < 5; tick += 1) await r.tick()

    assert.equal(r.calls, 1, "the tick is gated by retry_after, exactly one model call in five minutes")
    const state = dreamFailureState(r.db)
    assert.equal(state.count, 1, "one failure, not five")
    assert.ok(state.retryAfter !== undefined, "the failure state still holds a retry_after")
    assert.equal(dreamBackoffMs(1), 5 * MINUTE, "the first retry is five minutes out")
    assert.equal(lastDreamSeq(r.db), -1, "the events are still waiting, not skipped")
    assert.equal(
      r.warns.some((message) => message.includes("dead-letter")),
      false,
      `a rate limit must not dead-letter: ${JSON.stringify(r.warns)}`,
    )
  } finally {
    await r.close()
  }
})

test("an unusable model reply takes the quick lane instead of the 275 minute ladder", async () => {
  const r = await rig()
  try {
    r.failure = undefined
    r.reply = "not json at all"
    for (let tick = 0; tick < 5; tick += 1) await r.tick()

    assert.equal(r.calls, 1, "an unparseable reply is recorded as a failure, not retried on the next tick")
    const state = dreamFailureState(r.db)
    assert.equal(state.count, 1)
    assert.equal(state.kind, "unusable-json", "the failure is classified, not lumped in with rate limits")
    const run = listDreamRuns(r.db)[0]
    assert.match(String(run?.error), /did not return a usable JSON object/)
    assert.equal(lastDreamSeq(r.db), -1, "the events are still waiting, not skipped")
    assert.equal(
      Date.parse(String(state.retryAfter)) - Date.parse(String(run?.endedAt)),
      DREAM_FAST_BACKOFF_MS,
      "the quick lane retries in a minute, not the five minute first rung",
    )
    assert.ok(
      Date.parse(String(state.retryAfter)) - Date.parse(String(run?.endedAt)) < dreamBackoffMs(1),
      "the unusable reply never waits on the transient ladder",
    )
    assert.equal(
      r.warns.some((message) => message.includes("dead-letter")),
      false,
      `one unusable reply is a soft failure: ${JSON.stringify(r.warns)}`,
    )
  } finally {
    await r.close()
  }
})

test("a manual trigger is the only path that forces past the backoff", async () => {
  const r = await rig()
  try {
    await r.tick()
    assert.equal(r.calls, 1)
    assert.equal(dreamFailureState(r.db).count, 1)

    r.failure = undefined
    const before = r.calls
    const result = await r.manual()
    assert.ok(r.calls > before, "the explicit trigger reaches the model while the backoff is running")
    assert.equal(result.skipped, undefined, "the manual run is not gated")
    assert.equal(lastDreamSeq(r.db), 6, "the batch landed on the manual retry")
    assert.equal(dreamFailureState(r.db).count, 0, "a success clears the failure state")
  } finally {
    await r.close()
  }
})
