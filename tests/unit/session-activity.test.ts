import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createSession } from "../../src/engine/log.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { lastActivityMs } from "../../src/server/session-activity.ts"

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-session-activity-"))
}

function eventsFile(agentHome: string): string {
  const directory = path.join(agentHome, "sessions", LOG_ID)
  mkdirSync(directory, { recursive: true })
  return path.join(directory, "events.jsonl")
}

test("an agent whose log exists but holds no event has no activity stamp", () => {
  const agentHome = home()
  try {
    writeFileSync(eventsFile(agentHome), "")
    assert.equal(lastActivityMs(agentHome), undefined)
  } finally {
    rmSync(agentHome, { recursive: true, force: true })
  }
})

test("an activity stamp that is not a parseable time is no stamp at all", () => {
  const agentHome = home()
  try {
    writeFileSync(
      eventsFile(agentHome),
      `${JSON.stringify({ seq: 0, ts: "not-a-date", type: "session_created", data: { cwd: "/w", model: "m" } })}\n`,
    )
    assert.equal(lastActivityMs(agentHome), undefined)
  } finally {
    rmSync(agentHome, { recursive: true, force: true })
  }
})

test("a log that cannot be read at all is no stamp at all, not a throw", () => {
  const agentHome = path.join(home(), "nothing-was-ever-created-here")
  try {
    assert.equal(lastActivityMs(agentHome), undefined)
  } finally {
    rmSync(path.dirname(agentHome), { recursive: true, force: true })
  }
})

test("a written session reports the time of its newest event", () => {
  const agentHome = home()
  try {
    const session = createSession({ sessionId: LOG_ID, home: agentHome, cwd: "/w" })
    const stamps = session.meta()
    assert.equal(stamps.eventCount, 1)
    const activity = lastActivityMs(agentHome)
    assert.equal(typeof activity, "number")
    assert.equal(activity, Date.parse(stamps.updatedAt))
  } finally {
    rmSync(agentHome, { recursive: true, force: true })
  }
})
