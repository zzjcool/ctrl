import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"
import { createSession, openSession } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { newJobId, readJob, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { runTurn } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { __resetTaskRegistryForTests } from "../../src/server/task-registry.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { WAKE_PREFIX, createWaker } from "../../src/server/wake.ts"
import type { Waker } from "../../src/server/wake.ts"
import { appSources } from "./app-source.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const dirs: string[] = []
const dbs: DatabaseSync[] = []

beforeEach(() => {
  __resetTaskRegistryForTests()
})

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rmTree(dir)
})

function answer(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "stop",
  }
}

function deferred(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

interface Harness {
  home: string
  db: DatabaseSync
  turns: TurnRegistry
  waker: Waker
  entered: Promise<void>
  release: () => void
  send: (text: string) => boolean
  settleAll: () => Promise<void>
  finishJob: (suffix: string) => JobView
  llmCalls: () => number
  events: () => SessionEvent[]
  notices: () => Extract<SessionEvent, { type: "focus_notice" }>[]
  userTexts: () => string[]
}

async function harness(opts: { holdFirst?: boolean } = {}): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-notice-order-"))
  dirs.push(home)
  createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
  const db = openMemoryDb(":memory:")
  dbs.push(db)

  const turns = new TurnRegistry()
  const enteredGate = deferred()
  const releaseGate = deferred()
  const calls = { count: 0 }
  let jobIndex = 0

  const finishJob = (suffix: string): JobView => {
    const finishedAt = new Date(Date.now() - 1_000 * (jobIndex + 1))
    jobIndex += 1
    const id = newJobId(finishedAt, suffix)
    writeJobMeta(home, {
      id,
      task: "count the files",
      cwd: "/w",
      model: "fake-model",
      thinking: "max",
      startedAt: new Date(finishedAt.getTime() - 1_500).toISOString(),
      pid: process.pid,
      exitedAt: finishedAt.toISOString(),
      code: 0,
    })
    const job = readJob(home, id)
    assert.ok(job, `job ${id} is on disk`)
    return job
  }

  const client: LlmClient = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      calls.count += 1
      const index = calls.count
      enteredGate.open()
      if (opts.holdFirst === true && index === 1) await releaseGate.promise
      return answer(`answer ${index}`)
    },
  }

  const ctx = {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    defaultModel: "fake-model",
    tools: [],
    turns,
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
      recall: () => [],
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => db, importEvents: () => undefined },
    createLlm: () => client,
  } as unknown as AppContext

  const waker = createWaker(ctx)
  ctx.wake = waker

  const send = (text: string): boolean => {
    const log = openSession(LOG_ID, { home })
    return turns.start(LOG_ID, (signal) => runTurn(ctx, log, text, signal, "turn"))
  }

  const settleAll = async (): Promise<void> => {
    for (;;) {
      if (!turns.isRunning(LOG_ID)) return
      await turns.settled(LOG_ID)
    }
  }

  const events = (): SessionEvent[] => openSession(LOG_ID, { home }).events()

  return {
    home,
    db,
    turns,
    waker,
    entered: enteredGate.promise,
    release: () => releaseGate.open(),
    send,
    settleAll,
    finishJob,
    llmCalls: () => calls.count,
    events,
    notices: () =>
      events().filter((event): event is Extract<SessionEvent, { type: "focus_notice" }> => event.type === "focus_notice"),
    userTexts: () =>
      events().flatMap((event) => (event.type === "user_message" ? [event.data.text] : [])),
  }
}

test("two workers that finish inside one turn are announced in finish order, inside that turn", async () => {
  const h = await harness({ holdFirst: true })
  const first = h.finishJob("aa0001")
  const second = h.finishJob("aa0002")

  assert.equal(h.send("count the files"), true, "the user turn starts")
  await h.entered

  h.waker.notify(first)
  h.waker.notify(second)
  assert.equal(h.turns.isRunning(LOG_ID), true, "a notice never interrupts the running turn")
  assert.deepEqual(
    h.notices().map((event) => event.data.jobId),
    [first.id, second.id],
    "both notices are already in the log, in the order the workers finished",
  )
  const noticeSeqs = h.notices().map((event) => event.seq)
  assert.deepEqual(noticeSeqs, [...noticeSeqs].sort((left, right) => left - right), "the log stays ordered")

  const run = h.turns.settled(LOG_ID)
  h.release()
  await run
  await h.settleAll()

  const notices = h.notices()
  assert.equal(notices.length, 2, "the settle appends nothing to the notices")
  assert.equal(h.llmCalls(), 1, "the notice is never turned into a model call")
  const replies = h.events().filter((event) => event.type === "assistant_message")
  assert.equal(replies.length, 1, "the turn answered once")
  assert.ok(
    (replies[0]?.seq ?? -1) > (notices[1]?.seq ?? -1),
    "the notice rows land before the answer the held turn finally writes",
  )
  assert.ok(!h.userTexts().some((text) => text.startsWith(WAKE_PREFIX)), "no [ctrl] wake message is written")
  assert.equal(typeof readJobMeta(h.home, first.id)?.notifiedAt, "string")
  assert.equal(typeof readJobMeta(h.home, second.id)?.notifiedAt, "string")
  h.waker.stop()
})

test("a job notified twice, or again after the turn settled, is announced once", async () => {
  const h = await harness({ holdFirst: true })
  const job = h.finishJob("bb0001")

  assert.equal(h.send("count the files"), true)
  await h.entered

  h.waker.notify(job)
  h.waker.notify(job)
  assert.equal(h.notices().length, 1, "the same job id never becomes two notices")

  const run = h.turns.settled(LOG_ID)
  h.release()
  await run
  await h.settleAll()

  h.waker.notify(job)
  assert.equal(h.notices().length, 1, "a later notify is swallowed by the job mark")
  assert.equal(h.llmCalls(), 1, "no model call was spent on any of the three notifies")
  h.waker.stop()
})

test("a stopped job is never announced, while its neighbour still is", async () => {
  const h = await harness()
  const stopped = h.finishJob("cc0001")
  const other = h.finishJob("cc0002")

  h.waker.suppress(stopped.id)
  h.waker.notify(stopped)
  assert.deepEqual(h.notices(), [], "the user already knows they stopped it")
  assert.equal(readJobMeta(h.home, stopped.id)?.notifiedAt, undefined, "a suppressed job is not marked either")

  h.waker.notify(other)
  assert.deepEqual(
    h.notices().map((event) => event.data.jobId),
    [other.id],
    "suppressing one job does not mute the rest",
  )
  assert.equal(h.llmCalls(), 0, "no notice costs a model call")
  h.waker.stop()
})

test("a stopped waker writes nothing more", async () => {
  const h = await harness()
  const before = h.finishJob("dd0001")
  const afterStop = h.finishJob("dd0002")

  h.waker.notify(before)
  h.waker.stop()
  h.waker.notify(afterStop)

  assert.deepEqual(h.notices().map((event) => event.data.jobId), [before.id], "a stopped waker is silent")
  assert.equal(readJobMeta(h.home, afterStop.id)?.notifiedAt, undefined)
})

test("the settled hook publishes the turn state and never drains a waker", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  const at = source.indexOf("ctx.turns.onSettled(() => {")
  assert.ok(at > 0, "server.ts still wires the settled hook")
  const hook = balancedBlock(source, source.indexOf("{", at))
  assert.match(hook, /publish\("turn\.state"/, "the hook tells the console the slot is free")
  assert.doesNotMatch(hook, /ctx\.wake/, "a notice needs no turn slot, so the hook has no wake work")
  assert.doesNotMatch(hook, /turnQueue/, "the wake queue is gone")
  assert.doesNotMatch(source, /ctx\.wake\?\.drain\(\)/, "nothing drains a waker any more")
  assert.match(
    source,
    /flushPendingWake\(\{[\s\S]*?deliver: \(text\) => deliverPendingNoticeText\(ctx, text\)/,
    "the post-boot pending wake is delivered as a focus notice",
  )
})

function balancedBlock(text: string, open: number): string {
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  assert.fail("the block never closes")
}

const appJs = appSources()

function functionSource(name: string): { text: string; start: number } {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", at)
  return { text: balancedBlock(appJs, open), start }
}

test("a send answered with 409 parks the line in the queue, never as a failed send", () => {
  const send = functionSource("sendMessage")
  const at = appJs.indexOf("if (error && error.status === 409) {", send.start)
  assert.ok(
    at > send.start && at < send.start + send.text.length,
    "sendMessage still handles the 409 a busy server answers with",
  )
  const branch = balancedBlock(appJs, appJs.indexOf("{", at))

  assert.match(branch, /enqueueMessage\(text\)/u, "a busy server parks the line in the queue instead of dropping it")
  assert.equal(branch.includes("失败"), false, "the 409 never reads as a failure")
  assert.equal(branch.includes("throw"), false, "the 409 does not rethrow into the page")
  assert.match(branch, /els\.input\.value = ""/u, "the line leaves the input for the queue bar, so it is typed once")
  assert.equal(/toast\(/u.test(branch), false, "a queued line is not an error and needs no hint")
  assert.equal(
    send.text.includes("发送失败："),
    true,
    "the failure wording stays for the errors that really are failures",
  )
})
