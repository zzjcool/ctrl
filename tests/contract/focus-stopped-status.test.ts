import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { MEMORY_MIGRATIONS, SCHEMA_VERSION } from "../../src/memory/db.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import type { Role } from "../../src/shared/role-types.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "focus-stopped-contract-token"
const STOPPED_ID = "foc-contract-budget-stopped"
const WAITING_ID = "foc-contract-human-waiting"
const HISTORY_ID = "foc-contract-history-waiting"
const STOP_REASON = "focus steps 215 reached limit 200"

interface Reply {
  status: number
  text: string
  json: any
}

let running: RunningServer
let root = ""
let workspace = ""
let cookie = ""
let role: Role
let waitingQuestionId = ""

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

async function send(
  method: string,
  requestPath: string,
  body?: unknown,
  authenticated: boolean = true,
): Promise<Reply> {
  const headers: Record<string, string> = {}
  if (authenticated) headers.cookie = cookie
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`${running.url}${requestPath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, text, json }
}

function addActor(
  db: NonNullable<ReturnType<RunningServer["ctx"]["memory"]["handle"]>>,
  id: string,
  title: string,
  now: string,
): void {
  createActorFocus(db, {
    id,
    title,
    goal: `goal ${id}`,
    cwd: workspace,
    sessionDir: path.join(root, "focus", id),
    roleId: role.id,
    roleName: role.name,
    roleSnapshot: role,
    now,
  })
}

function seedFocuses(): void {
  const db = running.ctx.memory.handle()
  assert.ok(db)
  addActor(db, STOPPED_ID, "Budget exhausted task", "2026-12-15T01:00:00.000Z")
  const stopped = updateActorFocusState(db, STOPPED_ID, "stopped", {
    reason: STOP_REASON,
    why: STOP_REASON,
    stageSummary: "stopped at step limit",
    blockedBy: null,
    now: "2026-12-15T01:10:00.000Z",
  })
  assert.equal(stopped?.actorState, "stopped")

  addActor(db, WAITING_ID, "Human waiting task", "2026-12-15T02:00:00.000Z")
  const question = createQuestion(db, {
    text: "要选哪一个？",
    options: ["继续", "停止"],
    focusId: WAITING_ID,
    now: new Date("2026-12-15T02:01:00.000Z"),
  })
  waitingQuestionId = question.id
  const waiting = updateActorFocusState(db, WAITING_ID, "waiting_human", {
    reason: question.text,
    why: question.text,
    stageSummary: question.text,
    blockedBy: [{ kind: "user", id: question.id, note: question.text }],
    now: "2026-12-15T02:02:00.000Z",
  })
  assert.equal(waiting?.actorState, "waiting_human")

  addActor(db, HISTORY_ID, "Historical waiting task", "2026-12-15T03:00:00.000Z")
  db.prepare(
    "UPDATE focus SET actor_state = 'waiting_human', state = 'blocked', blocked_by = NULL, reason = ?, why = ?, stage_summary = ?, updated_at = ? WHERE id = ?",
  ).run(STOP_REASON, STOP_REASON, "historical waiting without question", "2026-12-15T03:05:00.000Z", HISTORY_ID)
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stopped-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stopped-work-"))
  running = await startServer({
    root,
    agent: "focus-stopped-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    triggers: { enabled: false },
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
    focusRuntime: new FakeFocusActorRuntime(),
  })
  const login = await fetch(`${running.url}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  })
  assert.equal(login.status, 200, await login.text())
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.match(cookie, /^ctrl_session=/u)
  const created = await send("POST", "/api/v1/roles", {
    name: "stopped-contract-role",
    description: "stopped contract role",
    systemPrompt: "stopped contract prompt",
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

test("panel and detail separate stopped focuses from real human waits", async () => {
  const panel = await send("GET", "/api/v1/focus?view=panel")
  assert.equal(panel.status, 200, panel.text)
  const byId: Record<string, any> = Object.fromEntries((panel.json.items as any[]).map((item) => [item.id, item]))

  for (const id of [STOPPED_ID, HISTORY_ID]) {
    const item = byId[id]
    assert.ok(item !== undefined, `panel is missing ${id}`)
    assert.equal(item.state, "stopped", `${id} state`)
    assert.equal(item.actorState, "stopped", `${id} actorState`)
    assert.equal(item.asking, false, `${id} is not asking`)
    assert.notEqual(item.state, "blocked", `${id} must not masquerade as blocked`)
    assert.deepEqual(item.blockedBy, [], `${id} blockedBy`)
    assert.equal(item.questions, undefined, `${id} has no open question payload`)
    assert.equal(item.reason, STOP_REASON, `${id} keeps its reason`)
  }

  const waiting = byId[WAITING_ID]
  assert.ok(waiting !== undefined, "panel is missing the real waiting focus")
  assert.equal(waiting.state, "blocked")
  assert.equal(waiting.actorState, "waiting_human")
  assert.equal(waiting.asking, true)
  assert.equal(waiting.blockedBy.length, 1)
  assert.equal(waiting.blockedBy[0].kind, "user")
  assert.equal(waiting.blockedBy[0].id, waitingQuestionId)
  assert.equal(waiting.blockedBy[0].met, false)
  assert.equal(waiting.blockedBy[0].question.status, "open")
  assert.equal(waiting.questions.length, 1)
  assert.equal(waiting.questions[0].id, waitingQuestionId)
  assert.equal(waiting.questions[0].status, "open")

  for (const id of [STOPPED_ID, HISTORY_ID]) {
    const detail = await send("GET", `/api/v1/focus/${id}`)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(detail.json.item.state, "stopped", `${id} detail state`)
    assert.equal(detail.json.item.actorState, "stopped", `${id} detail actorState`)
    assert.equal(detail.json.item.asking, false, `${id} detail asking`)
    assert.deepEqual(detail.json.item.blockedBy, [], `${id} detail blockedBy`)
    assert.equal(detail.json.item.questions, undefined, `${id} detail questions`)
    assert.equal(detail.json.item.reason, STOP_REASON, `${id} detail reason`)
  }

  const waitingDetail = await send("GET", `/api/v1/focus/${WAITING_ID}`)
  assert.equal(waitingDetail.status, 200, waitingDetail.text)
  assert.equal(waitingDetail.json.item.state, "blocked")
  assert.equal(waitingDetail.json.item.actorState, "waiting_human")
  assert.equal(waitingDetail.json.item.asking, true)
  assert.equal(waitingDetail.json.item.blockedBy[0].met, false)
  assert.equal(waitingDetail.json.item.questions[0].status, "open")
})

test("role focuses derive stopped for historical waits and preserve real human waits", async () => {
  const reply = await send("GET", `/api/v1/roles/${role.id}/focuses`)
  assert.equal(reply.status, 200, reply.text)
  const byId: Record<string, any> = Object.fromEntries((reply.json.items as any[]).map((item: any) => [item.id, item]))
  for (const id of [STOPPED_ID, HISTORY_ID]) {
    assert.equal(byId[id]?.state, "stopped", `${id} role focus state`)
    assert.equal(byId[id]?.actorState, "stopped", `${id} role focus actorState`)
    assert.equal(byId[id]?.roleId, role.id)
    assert.equal(byId[id]?.roleName, role.name)
  }
  assert.equal(byId[WAITING_ID]?.state, "blocked")
  assert.equal(byId[WAITING_ID]?.actorState, "waiting_human")
})

test("migration 68 normalizes historical waiting rows and observe buckets stopped as dropped", async () => {
  assert.equal(SCHEMA_VERSION, 68)
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const before = db.prepare("SELECT actor_state, state, blocked_by FROM focus WHERE id = ?").get(HISTORY_ID) as
    | Record<string, unknown>
    | undefined
  assert.equal(before?.actor_state, "waiting_human")
  assert.equal(before?.state, "blocked")
  assert.equal(before?.blocked_by ?? null, null)

  const migration = MEMORY_MIGRATIONS.find((entry) => entry.version === 68)
  assert.ok(migration !== undefined, "migration 68 is registered")
  assert.equal(migration.name, "focus-stopped-state")
  migration.up(db)

  const afterRows = db
    .prepare("SELECT id, actor_state, state, blocked_by, reason FROM focus WHERE id IN (?, ?, ?)")
    .all(STOPPED_ID, WAITING_ID, HISTORY_ID) as Array<Record<string, unknown>>
  const raw: Record<string, Record<string, unknown>> = Object.fromEntries(afterRows.map((row) => [String(row.id), row]))
  assert.equal(raw[HISTORY_ID]?.actor_state, "stopped")
  assert.equal(raw[HISTORY_ID]?.state, "blocked")
  assert.equal(raw[HISTORY_ID]?.blocked_by ?? null, null)
  assert.equal(raw[HISTORY_ID]?.reason, STOP_REASON)
  assert.equal(raw[STOPPED_ID]?.actor_state, "stopped")
  assert.equal(raw[WAITING_ID]?.actor_state, "waiting_human")
  assert.equal(raw[WAITING_ID]?.state, "blocked")

  const observe = await send("GET", "/api/v1/observe?sections=focusRuntime&fresh=1")
  assert.equal(observe.status, 200, observe.text)
  const runtime = observe.json.focusRuntime
  assert.ok(runtime !== undefined)
  for (const key of ["active", "waitingHuman", "done", "dropped"]) {
    assert.equal(Object.hasOwn(runtime, key), true, `focusRuntime.${key} exists`)
    assert.equal(typeof runtime[key], "number", `focusRuntime.${key} is a number`)
  }
  assert.equal(runtime.active, 0)
  assert.equal(runtime.waitingHuman, 1)
  assert.equal(runtime.done, 0)
  assert.equal(runtime.dropped, 2)
  assert.equal(typeof runtime.daemon, "object")

  const historyDetail = await send("GET", `/api/v1/focus/${HISTORY_ID}`)
  assert.equal(historyDetail.status, 200, historyDetail.text)
  assert.equal(historyDetail.json.item.state, "stopped")
  assert.equal(historyDetail.json.item.actorState, "stopped")
  assert.equal(historyDetail.json.item.asking, false)
  assert.deepEqual(historyDetail.json.item.blockedBy, [])
})
