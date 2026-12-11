import assert from "node:assert/strict"
import { readdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, Session } from "../../src/engine/durable.ts"
import { createSignalShutdown } from "../../src/cli/index.ts"
import { readAgentLock } from "../../src/server/agent-lock.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { __liveSessionCountForTests, openSessionCached } from "../../src/server/session-cache.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "ok",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function boot(agent: string): Promise<RunningServer> {
  return await startServer({
    root: await scratchDir("ctrl-session-close-root-"),
    agent,
    workspace: await scratchDir("ctrl-session-close-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
  })
}

function sessionDir(home: string): string {
  return path.join(home, "sessions", LOG_ID)
}

function watchClose(session: Session, events: string[], label: string): void {
  const original = session.close.bind(session)
  session.close = () => {
    events.push(label)
    original()
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test("stopping the server closes the session once, after the turns and before the database", async () => {
  const running = await boot(`session-close-${Math.random().toString(36).slice(2, 8)}`)
  const events: string[] = []
  const session = openSessionCached(running.ctx.agentHome, LOG_ID)
  watchClose(session, events, "session")
  const memoryClose = running.ctx.memory.close.bind(running.ctx.memory)
  running.ctx.memory.close = () => {
    events.push("memory")
    memoryClose()
  }
  const turnsShutdown = running.ctx.turns.shutdown.bind(running.ctx.turns)
  running.ctx.turns.shutdown = async () => {
    events.push("turns")
    await turnsShutdown()
  }
  try {
    await running.close()
    assert.deepEqual(events, ["turns", "session", "memory"], "close must land between the turns and the database")
    assert.equal(running.server.listening, false, "the socket stops accepting before the session is closed")
    assert.equal(readAgentLock(running.ctx.agentHome), undefined, "the lock is released after the session is closed")
    assert.equal(__liveSessionCountForTests(running.ctx.agentHome), 0, "the session is no longer live")

    await running.close()
    assert.deepEqual(
      events.filter((entry) => entry === "session"),
      ["session"],
      "a repeated close must not close the session again",
    )
    assert.equal(__liveSessionCountForTests(running.ctx.agentHome), 0)
  } finally {
    running.ctx.turns.shutdown = turnsShutdown
    running.ctx.memory.close = memoryClose
  }
})

test("the meta flush timer of a server session is gone once the server closes", async () => {
  const running = await boot(`session-meta-${Math.random().toString(36).slice(2, 8)}`)
  const session = openSessionCached(running.ctx.agentHome, LOG_ID)
  session.appendUserMessage("the first write flushes the meta at once")
  session.appendUserMessage("a second write, inside the one second meta flush window")
  await running.close()

  const dir = sessionDir(running.ctx.agentHome)
  for (const entry of await readdir(dir)) await rm(path.join(dir, entry), { force: true })
  await sleep(1_200)
  assert.deepEqual(
    await readdir(dir),
    [],
    "the pending meta flush dies with the session, so a shutdown rm cannot hit ENOTEMPTY",
  )
})

test("the cli sigterm path closes the session once as well", async () => {
  const running = await boot(`session-signal-${Math.random().toString(36).slice(2, 8)}`)
  const items: string[] = []
  const session = openSessionCached(running.ctx.agentHome, LOG_ID)
  watchClose(session, items, "session")
  const exits = await new Promise<number[]>((resolve) => {
    const shutdown = createSignalShutdown(() => running.close(), {
      exit: (code) => resolve([code]),
      log: () => {},
      fail: () => {},
    })
    shutdown("SIGTERM")
  })
  assert.deepEqual(items, ["session"], "the signal path must close the session exactly once")
  assert.deepEqual(exits, [0], "the process still exits cleanly")
  assert.equal(running.server.listening, false, "the socket is closed by the signal path")
  assert.equal(readAgentLock(running.ctx.agentHome), undefined, "the signal path releases the lock")
})
