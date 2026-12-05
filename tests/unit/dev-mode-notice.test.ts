import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession, openSession } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { DEV_MODE_NOTICE_MARK, DEV_MODE_TOOL_NAMES, devModeNotice } from "../../src/server/dev-mode-notice.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const ABSENCE = /\b(do not (?:edit|run|read|access|see|execute)|cannot (?:edit|run|read|access|see|execute)|(?:has|have) no|lack(?:s)?)\b/iu

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, unknown>
}

interface Harness {
  home: string
  db: DatabaseSync
  call: (method: string, body?: unknown) => Promise<Reply>
  notices: () => string[]
}

function harness(home: string, db: DatabaseSync): Harness {
  createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "fake-model" })
  const call = async (method: string, body?: unknown): Promise<Reply> => {
    let status = 0
    let payload = ""
    const raw = {
      writableEnded: false,
      writeHead(code: number) {
        status = code
        return raw
      },
      end(chunk?: string) {
        payload = typeof chunk === "string" ? chunk : ""
        raw.writableEnded = true
        return raw
      },
    }
    const ctx = {
      agentHome: home,
      memory: { handle: () => db },
    } as unknown as AppContext
    await handleApiRequest(fakeRequest(method, "/api/dev-mode", body), raw as unknown as ServerResponse, ctx)
    return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
  }
  const notices = (): string[] =>
    openSession(LOG_ID, { home })
      .events()
      .filter((event) => event.type === "user_message")
      .map((event) => String((event.data as { text?: unknown }).text ?? ""))
      .filter((text) => text.includes(DEV_MODE_NOTICE_MARK))
  return { home, db, call, notices }
}

async function newHarness(): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dev-mode-notice-"))
  return harness(home, openMemoryDb(":memory:"))
}

test("the dev mode notice names every tool the switch adds", () => {
  for (const devMode of [true, false]) {
    const text = devModeNotice(devMode)
    for (const name of DEV_MODE_TOOL_NAMES) assert.ok(text.includes(name), `${name} is named when devMode=${devMode}`)
    assert.ok(text.includes("dev-mode"), text)
    assert.equal(ABSENCE.exec(text), null, text)
  }
  assert.notEqual(devModeNotice(true), devModeNotice(false))
  assert.match(devModeNotice(true), /已开/u)
  assert.match(devModeNotice(false), /已关/u)
})

test("flipping dev mode on writes one notice into the log the agent replays", async () => {
  const fixture = await newHarness()
  try {
    const on = await fixture.call("POST", { devMode: true })
    assert.equal(on.status, 200)
    assert.deepEqual(on.json, { devMode: true })
    const written = fixture.notices()
    assert.equal(written.length, 1, written.join("\n"))
    const text = written[0] as string
    for (const name of DEV_MODE_TOOL_NAMES) assert.ok(text.includes(name), text)
    assert.match(text, /已开/u)
  } finally {
    fixture.db.close()
  }
})

test("posting the value the switch already holds writes nothing", async () => {
  const fixture = await newHarness()
  try {
    await fixture.call("POST", { devMode: false })
    assert.deepEqual(fixture.notices(), [], "a no-op flip is not news")
    await fixture.call("POST", { devMode: true })
    assert.equal(fixture.notices().length, 1)
    await fixture.call("POST", { devMode: true })
    assert.equal(fixture.notices().length, 1, "the same value twice is still one notice")
  } finally {
    fixture.db.close()
  }
})

test("flipping dev mode off says the tool surface went back, and names what the switch carries", async () => {
  const fixture = await newHarness()
  try {
    await fixture.call("POST", { devMode: true })
    const off = await fixture.call("POST", { devMode: false })
    assert.deepEqual(off.json, { devMode: false })
    const written = fixture.notices()
    assert.equal(written.length, 2)
    const text = written[1] as string
    assert.match(text, /已关/u)
    for (const name of DEV_MODE_TOOL_NAMES) assert.ok(text.includes(name), text)
    assert.equal(ABSENCE.exec(text), null, text)
  } finally {
    fixture.db.close()
  }
})

test("a rejected body leaves no notice behind", async () => {
  const fixture = await newHarness()
  try {
    const bad = await fixture.call("POST", { devMode: "yes" })
    assert.equal(bad.status, 400)
    assert.deepEqual(fixture.notices(), [])
  } finally {
    fixture.db.close()
  }
})
