import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { archiveSettledFocus } from "../../src/memory/focus-archive.ts"
import {
  createActorFocus,
  updateActorFocusProgress,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../../src/memory/focus-actor-ledger.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import type { Role } from "../../src/shared/role-types.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "role-focuses-contract-token"
const SECRET_PROMPT = "TOP_SECRET_ROLE_SYSTEM_PROMPT"
const ARCHIVED_ID = "foc-contract-archived"

const ORDERED_IDS = [
  "foc-contract-legacy",
  "foc-contract-waiting",
  "foc-contract-running",
  "foc-contract-queued",
  "foc-contract-done",
  "foc-contract-open",
  ARCHIVED_ID,
]

const ITEM_KEYS = [
  "actorState",
  "actorStatus",
  "id",
  "roleId",
  "roleName",
  "state",
  "summary",
  "title",
  "updatedAt",
]

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let running: RunningServer
let root = ""
let workspace = ""
let cookie = ""
let role: Role

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

function send(
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
  authenticated: boolean = true,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
        method,
        path: requestPath,
        headers: {
          ...(authenticated ? { cookie } : {}),
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
          ...headers,
        },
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
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function addActor(
  db: NonNullable<ReturnType<RunningServer["ctx"]["memory"]["handle"]>>,
  id: string,
  title: string,
  now: string,
  extra: Record<string, unknown> = {},
): void {
  createActorFocus(db, {
    id,
    title,
    goal: `SECRET_GOAL_${id}`,
    cwd: workspace,
    sessionDir: path.join(root, "focus", id),
    roleId: role.id,
    roleName: role.name,
    roleSnapshot: role,
    now,
    ...extra,
  })
}

function seedFocuses(): void {
  const db = running.ctx.memory.handle()
  assert.ok(db)
  addActor(db, "foc-contract-open", "Open task", "2026-12-15T01:00:00.000Z")
  addActor(db, "foc-contract-running", "Running task", "2026-12-15T04:00:00.000Z")
  updateActorFocusStatus(db, "foc-contract-running", "running")
  updateActorFocusProgress(db, "foc-contract-running", {
    stageSummary: "running progress",
    now: "2026-12-15T04:00:00.000Z",
  })
  addActor(db, "foc-contract-waiting", "Waiting task", "2026-12-15T05:00:00.000Z")
  const waitingQuestion = createQuestion(db, {
    text: "need human",
    options: ["yes", "no"],
    focusId: "foc-contract-waiting",
    now: new Date("2026-12-15T04:59:00.000Z"),
  })
  updateActorFocusState(db, "foc-contract-waiting", "waiting_human", {
    reason: waitingQuestion.text,
    deliverable: "deliverable line one\nline two",
    blockedBy: [{ kind: "user", id: waitingQuestion.id, note: waitingQuestion.text }],
    now: "2026-12-15T05:00:00.000Z",
  })
  addActor(db, "foc-contract-queued", "Queued task", "2026-12-15T03:00:00.000Z", { actorState: "queued" })
  addActor(db, "foc-contract-done", "Done task", "2026-12-15T02:00:00.000Z")
  updateActorFocusState(db, "foc-contract-done", "done", { now: "2026-12-15T02:00:00.000Z" })
  db.prepare(
    "INSERT INTO focus (id, title, text, state, updated_at, source, role_id, role_name, actor_state, actor_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "foc-contract-legacy",
    "Legacy task",
    "legacy text",
    "blocked",
    "2026-12-15T06:00:00.000Z",
    "focus_actor",
    null,
    role.name,
    null,
    null,
  )
  addActor(db, ARCHIVED_ID, "Archived task", "2026-01-01T00:00:00.000Z")
  updateActorFocusState(db, ARCHIVED_ID, "done", { now: "2026-01-01T00:00:00.000Z" })
  const archived = archiveSettledFocus(db, { now: new Date("2026-02-15T00:00:00.000Z"), olderThanDays: 1 })
  assert.deepEqual(archived.archived, [ARCHIVED_ID])
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-role-focuses-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-role-focuses-contract-work-"))
  running = await startServer({
    root,
    agent: "role-focuses-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {}, false)
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  const raw = Array.isArray(header) ? String(header[0]) : String(header)
  cookie = raw.split(";")[0] ?? ""
  assert.match(cookie, /^ctrl_session=/u)
  const created = await send("POST", "/api/v1/roles", {
    name: "contract-role",
    description: "contract description",
    systemPrompt: SECRET_PROMPT,
  })
  assert.equal(created.status, 201, created.text)
  role = created.json as Role
  seedFocuses()
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

test("role focuses routes require auth and reject bad methods, missing roles and deep paths", async () => {
  const anonymousVersioned = await send("GET", `/api/v1/roles/${role.id}/focuses`, undefined, {}, false)
  assert.equal(anonymousVersioned.status, 401, anonymousVersioned.text)
  assert.deepEqual(anonymousVersioned.json, { error: "unauthorized" })
  const anonymousLegacy = await send("GET", `/api/roles/${role.id}/focuses`, undefined, {}, false)
  assert.equal(anonymousLegacy.status, 401, anonymousLegacy.text)
  const postVersioned = await send("POST", `/api/v1/roles/${role.id}/focuses`, {})
  assert.equal(postVersioned.status, 405, postVersioned.text)
  const putLegacy = await send("PUT", `/api/roles/${role.id}/focuses`, {})
  assert.equal(putLegacy.status, 405, putLegacy.text)
  const missingVersioned = await send("GET", "/api/v1/roles/role-missing/focuses")
  assert.equal(missingVersioned.status, 404, missingVersioned.text)
  assert.equal(typeof missingVersioned.json.error, "string")
  const missingLegacy = await send("GET", "/api/roles/role-missing/focuses")
  assert.equal(missingLegacy.status, 404, missingLegacy.text)
  const options = await send("GET", "/api/v1/roles/options")
  assert.equal(options.status, 200, options.text)
  const byId = await send("GET", `/api/v1/roles/${role.id}`)
  assert.equal(byId.status, 200, byId.text)
  const extra = await send("GET", `/api/v1/roles/${role.id}/extra`)
  assert.equal(extra.status, 404, extra.text)
  const optionsFocuses = await send("GET", "/api/v1/roles/options/focuses")
  assert.equal(optionsFocuses.status, 404, optionsFocuses.text)
})

test("role focuses query parameters reject invalid limit and offset values", async () => {
  const badQueries = [
    "limit=0",
    "limit=101",
    "limit=-1",
    "limit=abc",
    "limit=1.5",
    "limit=",
    "offset=-1",
    "offset=abc",
    "offset=1.5",
    "offset=",
    "limit=1&offset=-2",
  ]
  for (const query of badQueries) {
    const versioned = await send("GET", `/api/v1/roles/${role.id}/focuses?${query}`)
    assert.equal(versioned.status, 400, `${query}: ${versioned.text}`)
    assert.equal(typeof versioned.json.error, "string")
    const legacy = await send("GET", `/api/roles/${role.id}/focuses?${query}`)
    assert.equal(legacy.status, 400, `${query}: ${legacy.text}`)
    assert.equal(typeof legacy.json.error, "string")
  }
})

test("versioned and legacy role focus lists share structure, ordering and sanitized fields", async () => {
  const versioned = await send("GET", `/api/v1/roles/${role.id}/focuses`)
  assert.equal(versioned.status, 200, versioned.text)
  const legacy = await send("GET", `/api/roles/${role.id}/focuses`)
  assert.equal(legacy.status, 200, legacy.text)
  assert.deepEqual(legacy.json, versioned.json)
  const body = versioned.json
  assert.deepEqual(body.role, { id: role.id, name: role.name })
  assert.equal(body.total, ORDERED_IDS.length)
  assert.equal(body.limit, 20)
  assert.equal(body.offset, 0)
  assert.equal(body.hasMore, false)
  assert.deepEqual(body.items.map((item: any) => item.id), ORDERED_IDS)
  const byId: Record<string, any> = Object.fromEntries(body.items.map((item: any) => [item.id, item]))
  assert.equal(byId["foc-contract-running"].state, "doing")
  assert.equal(byId["foc-contract-running"].actorStatus, "running")
  assert.equal(byId["foc-contract-running"].summary, "running progress")
  assert.equal(byId["foc-contract-waiting"].state, "blocked")
  assert.equal(byId["foc-contract-waiting"].actorState, "waiting_human")
  assert.equal(byId["foc-contract-waiting"].summary, "deliverable line one line two")
  assert.equal(byId["foc-contract-queued"].state, "queued")
  assert.equal(byId["foc-contract-open"].state, "waiting")
  assert.equal(byId["foc-contract-done"].state, "done")
  assert.equal(byId[ARCHIVED_ID].state, "done")
  assert.equal(byId["foc-contract-legacy"].state, "stopped")
  assert.equal(byId["foc-contract-legacy"].actorState, "stopped")
  assert.equal(byId["foc-contract-legacy"].actorStatus, "idle")
  assert.equal(byId["foc-contract-legacy"].roleId, role.id)
  assert.equal(byId["foc-contract-legacy"].roleName, role.name)
  for (const item of body.items) {
    assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS)
  }
  assert.equal(versioned.text.includes(SECRET_PROMPT), false)
  assert.equal(versioned.text.includes("SECRET_GOAL"), false)
  assert.equal(versioned.text.includes("roleSnapshot"), false)
  assert.equal(versioned.text.includes("systemPrompt"), false)
  assert.equal(versioned.text.includes("checks"), false)
  assert.equal(versioned.text.includes("messages"), false)
})

test("role focus lists paginate with limit, offset, total and hasMore", async () => {
  const page = await send("GET", `/api/v1/roles/${role.id}/focuses?limit=2&offset=1`)
  assert.equal(page.status, 200, page.text)
  assert.equal(page.json.total, ORDERED_IDS.length)
  assert.equal(page.json.limit, 2)
  assert.equal(page.json.offset, 1)
  assert.equal(page.json.hasMore, true)
  assert.deepEqual(page.json.items.map((item: any) => item.id), ["foc-contract-waiting", "foc-contract-running"])
  const legacyPage = await send("GET", `/api/roles/${role.id}/focuses?limit=2&offset=1`)
  assert.equal(legacyPage.status, 200, legacyPage.text)
  assert.deepEqual(legacyPage.json, page.json)
  const tail = await send("GET", `/api/v1/roles/${role.id}/focuses?limit=3&offset=5`)
  assert.equal(tail.status, 200, tail.text)
  assert.equal(tail.json.total, ORDERED_IDS.length)
  assert.equal(tail.json.limit, 3)
  assert.equal(tail.json.offset, 5)
  assert.equal(tail.json.hasMore, false)
  assert.deepEqual(tail.json.items.map((item: any) => item.id), ["foc-contract-open", ARCHIVED_ID])
  const high = await send("GET", `/api/v1/roles/${role.id}/focuses?limit=100&offset=0`)
  assert.equal(high.status, 200, high.text)
  assert.equal(high.json.limit, 100)
  assert.equal(high.json.items.length, ORDERED_IDS.length)
  assert.equal(high.json.hasMore, false)
  const beyond = await send("GET", `/api/v1/roles/${role.id}/focuses?limit=1&offset=7`)
  assert.equal(beyond.status, 200, beyond.text)
  assert.deepEqual(beyond.json.items, [])
  assert.equal(beyond.json.total, ORDERED_IDS.length)
  assert.equal(beyond.json.offset, 7)
  assert.equal(beyond.json.hasMore, false)
})

test("archived focuses stay readable through the focus GET fallback while unknown ids remain 404", async () => {
  const archived = await send("GET", `/api/v1/focus/${ARCHIVED_ID}`)
  assert.equal(archived.status, 200, archived.text)
  assert.equal(archived.json.item.id, ARCHIVED_ID)
  assert.equal(archived.json.item.state, "done")
  assert.equal(archived.json.item.roleId, role.id)
  assert.equal(archived.json.item.roleName, role.name)
  assert.equal(archived.text.includes(SECRET_PROMPT), false)
  assert.equal(archived.text.includes("roleSnapshot"), false)
  const legacy = await send("GET", `/api/focus/${ARCHIVED_ID}`)
  assert.equal(legacy.status, 200, legacy.text)
  assert.equal(legacy.json.item.id, ARCHIVED_ID)
  assert.equal(legacy.json.item.roleId, role.id)
  assert.equal(legacy.json.item.roleName, role.name)
  const missing = await send("GET", "/api/v1/focus/foc-contract-missing")
  assert.equal(missing.status, 404, missing.text)
  const missingLegacy = await send("GET", "/api/focus/foc-contract-missing")
  assert.equal(missingLegacy.status, 404, missingLegacy.text)
})

test("focus list, panel, detail and archive expose role metadata without leaking the snapshot", async () => {
  for (const path of ["/api/v1/focus?limit=all", "/api/focus?all=1&limit=all", "/api/v1/focus?view=panel", "/api/focus?archived=1"]) {
    const reply = await send("GET", path)
    assert.equal(reply.status, 200, `${path}: ${reply.text}`)
    const byId: Record<string, any> = Object.fromEntries((reply.json.items as any[]).map((item) => [item.id, item]))
    const expected = path.includes("archived=1") ? ARCHIVED_ID : "foc-contract-running"
    assert.equal(byId[expected]?.roleId, role.id, `${path} ${expected} roleId`)
    assert.equal(byId[expected]?.roleName, role.name, `${path} ${expected} roleName`)
    assert.equal(reply.text.includes(SECRET_PROMPT), false, `${path} leaked prompt`)
    assert.equal(reply.text.includes("roleSnapshot"), false, `${path} leaked snapshot`)
    assert.equal(reply.text.includes("role_snapshot_json"), false, `${path} leaked snapshot column`)
  }
  const legacyList = await send("GET", "/api/focus?limit=all")
  const legacyItem = (legacyList.json.items as any[]).find((item) => item.id === "foc-contract-legacy")
  assert.equal(legacyItem.roleName, role.name)
  const detailPaths = [`/api/v1/focus/foc-contract-running`, "/api/focus/foc-contract-running", `/api/v1/focus/${ARCHIVED_ID}`, `/api/focus/${ARCHIVED_ID}`]
  for (const path of detailPaths) {
    const reply = await send("GET", path)
    assert.equal(reply.status, 200, `${path}: ${reply.text}`)
    assert.equal(reply.json.item.roleId, role.id, `${path} roleId`)
    assert.equal(reply.json.item.roleName, role.name, `${path} roleName`)
    assert.equal(reply.text.includes(SECRET_PROMPT), false, `${path} leaked prompt`)
    assert.equal(reply.text.includes("roleSnapshot"), false, `${path} leaked snapshot`)
  }
  const db = running.ctx.memory.handle()
  assert.ok(db)
  createActorFocus(db, {
    id: "foc-contract-no-role",
    title: "No role task",
    goal: "no role",
    cwd: workspace,
    sessionDir: path.join(root, "focus", "foc-contract-no-role"),
    now: "2026-12-15T07:00:00.000Z",
  })
  const plainList = await send("GET", "/api/v1/focus?limit=all")
  const plain = (plainList.json.items as any[]).find((item) => item.id === "foc-contract-no-role")
  assert.equal(plain.roleId, undefined)
  assert.equal(plain.roleName, undefined)
  const plainDetail = await send("GET", "/api/v1/focus/foc-contract-no-role")
  assert.equal(plainDetail.json.item.roleId, undefined)
  assert.equal(plainDetail.json.item.roleName, undefined)
})
