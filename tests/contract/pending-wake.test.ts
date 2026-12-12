import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { META_PENDING_WAKE, memoryDbPath, openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { PENDING_WAKE_FOCUS_ID } from "../../src/server/focus-notice.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptedLlm {
  client: LlmClient
  calls: LlmCompleteRequest[]
}

function scriptedLlm(replies: string[]): ScriptedLlm {
  const queue = [...replies]
  const calls: LlmCompleteRequest[] = []
  return {
    calls,
    client: {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        calls.push(request)
        return {
          text: queue.shift() ?? "(nothing to do)",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        }
      },
    },
  }
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
}

async function boot(root: string, workspace: string, llm: ScriptedLlm): Promise<Fixture> {
  const running = await startServer({
    root,
    agent: "relay",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => llm.client,
  })
  return { running, llm }
}

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean }
}

async function events(fixture: Fixture): Promise<Stream> {
  const response = await fetch(`${fixture.running.url}/api/agent/events?since=0`)
  assert.equal(response.status, 200)
  return (await response.json()) as Stream
}

interface Notice {
  focusId: string
  kind: string
  title: string
  summary: string
}

function pendingNotices(snapshot: Stream): Notice[] {
  return snapshot.events
    .filter((event): event is Extract<SessionEvent, { type: "focus_notice" }> => event.type === "focus_notice")
    .map((event) => event.data as Notice)
    .filter((notice) => notice.focusId === PENDING_WAKE_FOCUS_ID)
}

function assistantMessages(snapshot: Stream): string[] {
  return snapshot.events
    .filter((event): event is Extract<SessionEvent, { type: "assistant_message" }> => event.type === "assistant_message")
    .map((event) => event.data.text)
}

async function waitFor(
  read: () => Promise<Stream>,
  done: (snapshot: Stream) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snapshot = await read()
    if (done(snapshot)) return snapshot
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(snapshot.events.slice(-3))})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function pendingWake(agentHome: string): string | undefined {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    return readMeta(db, META_PENDING_WAKE)
  } finally {
    db.close()
  }
}

function seedPendingWake(agentHome: string, text: string): void {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    writeMeta(db, META_PENDING_WAKE, text)
  } finally {
    db.close()
  }
}

test("a pending wake planted before boot becomes one focus notice, starts no turn, and is cleared", async () => {
  const root = await scratchDir("ctrl-relay-root-")
  const workspace = await scratchDir("ctrl-relay-work-")
  const text =
    "[ctrl] you applied 20261121-155859. Run the experience script and a live smoke, then report — if it regressed, fix or revert."

  const cold = await boot(root, workspace, scriptedLlm([]))
  const agentHome = cold.running.ctx.agentHome
  assert.equal(pendingWake(agentHome), undefined)
  await cold.running.close()

  seedPendingWake(agentHome, text)
  const first = await boot(root, workspace, scriptedLlm(["ran the experience script, all green"]))
  try {
    const settled = await waitFor(
      () => events(first),
      (snapshot) => pendingNotices(snapshot).length > 0,
      "the pending wake never reached the log",
    )
    const notices = pendingNotices(settled)
    assert.equal(notices.length, 1, "the pending wake is one structured notice")
    const notice = notices[0]
    assert.equal(notice?.focusId, PENDING_WAKE_FOCUS_ID)
    assert.equal(notice?.kind, "review", "a post-apply self-check is something for the agent to review")
    assert.equal(notice?.title, text, "the notice carries the reminder itself")
    assert.ok((notice?.summary ?? "") !== "", "and a summary the console can show")
    assert.deepEqual(assistantMessages(settled), [], "the pending wake starts no assistant turn")
    assert.equal(settled.turn.running, false)
    assert.equal(first.llm.calls.length, 0, "the model is never asked to speak about the pending wake")
    assert.equal(pendingWake(agentHome), undefined, "the delivered notice is cleared from meta")
  } finally {
    await first.running.close()
  }

  const second = await boot(root, workspace, scriptedLlm(["nothing queued"]))
  try {
    await new Promise((resolve) => setTimeout(resolve, 250))
    const snapshot = await events(second)
    assert.equal(pendingNotices(snapshot).length, 1, "the cleared meta writes no second notice")
    assert.deepEqual(assistantMessages(snapshot), [], "and still no turn")
    assert.equal(second.llm.calls.length, 0, "the cleared meta starts no second turn either")
  } finally {
    await second.running.close()
  }
})

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})
