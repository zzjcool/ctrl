import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { META_DEV_MODE, openMemoryDb, readDevMode, readMeta, writeDevMode } from "../../src/memory/db.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { SelfEditGate } from "../../src/selfedit/gate.ts"
import { createTools } from "../../src/tools/index.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const SELF_EDIT_TOOLS = ["self_edit", "apply_proposal", "reverify_proposal"]

const SHARED_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "codemode",
  "delegate",
  "job_status",
  "job_continue",
  "job_diff",
  "job_cleanup",
  "job_stop",
  "search_context",
  "recall",
  "focus_set",
  "focus_list",
  "memory_pin",
  "memory_rollback",
  "ask_user",
  "remember",
  "view_image",
  "preview",
  "tool_help",
]

function fakeGate(): SelfEditGate {
  const stub = {
    start: async () => ({ ok: true, output: "started" }),
    apply: async () => {
      throw new Error("unused")
    },
    scheduleRestart: () => {},
  }
  return stub as unknown as SelfEditGate
}

async function toolNames(devMode: boolean | undefined): Promise<string[]> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dev-mode-"))
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      selfEdit: fakeGate(),
      ...(devMode === undefined ? {} : { devMode }),
    })
    return tools.map((tool) => tool.name)
  } finally {
    index.close()
  }
}

function fakeMemoryIndex(db: DatabaseSync): AppContext["memory"] {
  return { handle: () => db } as unknown as AppContext["memory"]
}

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const text =
    body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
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

async function callDevMode(db: DatabaseSync, method: string, body?: unknown): Promise<Reply> {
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
  const ctx = { memory: fakeMemoryIndex(db) } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, "/api/dev-mode", body), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("dev mode off keeps the self-edit tools out of the tool list", async () => {
  const names = await toolNames(false)
  for (const name of SELF_EDIT_TOOLS) {
    assert.equal(names.includes(name), false, `${name} must not be advertised while dev mode is off`)
  }
})

test("dev mode on advertises the self-edit tools", async () => {
  const names = await toolNames(true)
  for (const name of SELF_EDIT_TOOLS) {
    assert.equal(names.includes(name), true, `${name} must be advertised while dev mode is on`)
  }
})

test("createTools keeps the tool set when devMode is not passed at all", async () => {
  const names = await toolNames(undefined)
  for (const name of SELF_EDIT_TOOLS) {
    assert.equal(names.includes(name), true, `${name} must stay for callers that do not pass devMode`)
  }
})

test("the tool set is the prompt inventory plus the three dev-mode tools", async () => {
  const off = await toolNames(false)
  const on = await toolNames(true)
  assert.deepEqual([...off].sort(), [...SHARED_TOOLS].sort(), "dev mode off advertises exactly the shared inventory")
  assert.deepEqual([...on].sort(), [...SHARED_TOOLS, ...SELF_EDIT_TOOLS].sort())
  assert.equal(off.length, 22)
  assert.equal(on.length, 25)
})

test("the shared tools survive either dev mode", async () => {
  const off = await toolNames(false)
  const on = await toolNames(true)
  for (const name of SHARED_TOOLS) {
    assert.equal(off.includes(name), true, `${name} must stay while dev mode is off`)
    assert.equal(on.includes(name), true, `${name} must stay while dev mode is on`)
  }
  assert.equal(off.includes("self_edit"), false)
  assert.equal(on.includes("self_edit"), true)
})

test("dev mode defaults to off and a fresh database has no dev_mode key", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(readDevMode(db), false)
    assert.equal(readMeta(db, META_DEV_MODE), undefined)
  } finally {
    db.close()
  }
})

test("writeDevMode stores 1 and 0 under dev_mode", () => {
  const db = openMemoryDb(":memory:")
  try {
    writeDevMode(db, true)
    assert.equal(readMeta(db, META_DEV_MODE), "1")
    assert.equal(readDevMode(db), true)

    writeDevMode(db, false)
    assert.equal(readMeta(db, META_DEV_MODE), "0")
    assert.equal(readDevMode(db), false)
  } finally {
    db.close()
  }
})

test("readDevMode answers false when there is no database", () => {
  assert.equal(readDevMode(undefined), false)
})

test("GET /api/dev-mode reports the stored flag and POST flips it", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const before = await callDevMode(db, "GET")
    assert.equal(before.status, 200)
    assert.deepEqual(before.json, { devMode: false })

    const on = await callDevMode(db, "POST", { devMode: true })
    assert.equal(on.status, 200)
    assert.deepEqual(on.json, { devMode: true })
    assert.equal(readDevMode(db), true)

    const after = await callDevMode(db, "GET")
    assert.deepEqual(after.json, { devMode: true })

    const off = await callDevMode(db, "POST", { devMode: false })
    assert.deepEqual(off.json, { devMode: false })
    assert.equal(readDevMode(db), false)
  } finally {
    db.close()
  }
})

test("POST /api/dev-mode rejects a body that is not a boolean flag", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const bad = [
      {},
      { devMode: "yes" },
      { devMode: 1 },
      { devMode: null },
      { dev_mode: true },
      [true],
      "not json at all {",
    ]
    for (const body of bad) {
      const reply = await callDevMode(db, "POST", body)
      assert.equal(reply.status, 400, `body ${JSON.stringify(body)} must be a 400`)
      assert.equal(typeof reply.json.error, "string")
    }
    assert.equal(readDevMode(db), false, "a rejected body must not write the flag")
  } finally {
    db.close()
  }
})

test("the dev mode endpoint answers 405 for methods it does not serve", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const reply = await callDevMode(db, "DELETE")
    assert.equal(reply.status, 405)
  } finally {
    db.close()
  }
})
