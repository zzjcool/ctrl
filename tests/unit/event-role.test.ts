import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, type Session } from "../../src/engine/log.ts"
import { eventRole, eventText, type LogEvent } from "../../src/memory/events.ts"
import { turnSession } from "../../src/server/agent-routes.ts"
import {
  HEARTBEAT_MESSAGE_KIND,
  JOB_MESSAGE_KIND,
  SYSTEM_MESSAGE_KIND,
} from "../../src/server/route-shared.ts"
import type { UsageKind } from "../../src/memory/usage.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function session(): Promise<Session> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-event-role-"))
  dirs.push(home)
  return createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
}

function message(log: Session, origin: UsageKind, text = "a worker reported back"): LogEvent {
  turnSession(log, origin).appendUserMessage(text)
  const events = log.events()
  return events[events.length - 1] as LogEvent
}

function kindOf(event: LogEvent): unknown {
  return (event.data as { kind?: unknown }).kind
}

test("the sink the turn actually uses tags a wake as the worker, not the user", async () => {
  const log = await session()
  const event = message(log, "wake")
  assert.equal(kindOf(event), JOB_MESSAGE_KIND)
  assert.equal(eventRole(event), "worker")
})

test("the same sink tags a heartbeat message, so the role branch is reachable in production", async () => {
  const log = await session()
  const event = message(log, "heartbeat")
  assert.equal(kindOf(event), HEARTBEAT_MESSAGE_KIND)
  assert.equal(eventRole(event), "system")
})

test("the same sink tags a scheduler message as the system talking", async () => {
  const log = await session()
  const event = message(log, "scheduler")
  assert.equal(kindOf(event), SYSTEM_MESSAGE_KIND)
  assert.equal(eventRole(event), "system")
})

test("an ordinary turn carries no kind, so a real user message stays the user", async () => {
  const log = await session()
  const event = message(log, "turn")
  assert.equal(kindOf(event), undefined, "a turn must not be tagged")
  assert.equal(eventRole(event), "user")
})

test("an unknown kind that rides along never rewrites a real user message", async () => {
  const log = await session()
  const event = message(log, "turn")
  const spoofed = { ...event, data: { ...(event.data as object), kind: 7 } }
  assert.equal(eventRole(spoofed), "user")
  assert.equal(eventRole({ ...event, data: { ...(event.data as object), kind: "chat" } }), "user")
})

test("the role change never rewrites the event text the dream reads", async () => {
  const log = await session()
  assert.equal(eventText(message(log, "wake")), "a worker reported back")
  assert.equal(eventText({ ...message(log, "heartbeat"), data: { kind: HEARTBEAT_MESSAGE_KIND, text: "  " } }), undefined)
})

test("the other roles keep the mapping they had before", () => {
  assert.equal(eventRole({ seq: 1, type: "assistant_message", data: { text: "x", kind: "job" } }), "assistant")
  assert.equal(eventRole({ seq: 1, type: "tool_result", data: { output: "x" } }), "tool")
  assert.equal(eventRole({ seq: 1, type: "tool_call", data: { name: "read" } }), "tool_call")
  assert.equal(eventRole({ seq: 1, type: "memory_write", data: { text: "x" } }), "memory")
})
