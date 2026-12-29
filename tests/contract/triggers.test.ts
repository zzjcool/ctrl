import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "contract-triggers-token"

const TRIGGERS_PATH = "/api/triggers"

const ZERO_USAGE = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 }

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

interface Reply {
  status: number
  headers: Headers
  text: string
  json: any
}

let running: RunningServer
let runtime: FakeFocusActorRuntime
let root = ""
let workspace = ""
let cookie = ""

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-triggers-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-triggers-contract-work-"))
  runtime = new FakeFocusActorRuntime()
  running = await startServer({
    root,
    agent: "triggers-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    triggers: { enabled: false },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
    authToken: TOKEN,
  })
  const login = await call("POST", "/api/auth/login", { body: { token: TOKEN } })
  assert.equal(login.status, 200)
  const header = login.headers.get("set-cookie") ?? ""
  cookie = header.split(";")[0] ?? ""
  assert.match(cookie, /^ctrl_session=/u)
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, ...extra }
}

async function call(
  method: string,
  target: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) }
  let body: string | undefined
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(opts.body)
  }
  const response = await fetch(`${running.url}${target}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

function api(method: string, target: string, body?: unknown): Promise<Reply> {
  return call(method, target, {
    ...(body === undefined ? {} : { body }),
    headers: authHeaders(),
  })
}

function human(method: string, target: string, body?: unknown): Promise<Reply> {
  return call(method, target, {
    ...(body === undefined ? {} : { body }),
    headers: { cookie },
  })
}

function triggerPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "nightly",
    kind: "cron",
    expr: "0 9 * * *",
    timezone: "UTC",
    template: {
      title: "Nightly check",
      goal: "Check the open work",
      stages: ["调研", "实现"],
      checks: [],
      deployRequired: false,
    },
    overlap: "skip",
    catchUp: "skip",
    maxRunsPerDay: 5,
    notifyFailures: true,
    enabled: true,
    ...overrides,
  }
}

async function createTrigger(overrides: Record<string, unknown> = {}, withCookie = false): Promise<any> {
  const body = triggerPayload(overrides)
  const reply = withCookie ? await human("POST", TRIGGERS_PATH, body) : await api("POST", TRIGGERS_PATH, body)
  assert.equal(reply.status, 201, reply.text)
  return reply.json.item
}

function without(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...obj }
  delete copy[key]
  return copy
}

function partsInZone(iso: string, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso))
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "NaN")
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? "NaN")
  return { hour, minute }
}

test("the triggers API requires auth, starts empty, and accepts bearer and session cookies", async () => {
  const anonymousList = await call("GET", TRIGGERS_PATH)
  assert.equal(anonymousList.status, 401)
  assert.deepEqual(anonymousList.json, { error: "unauthorized" })
  const anonymousCreate = await call("POST", TRIGGERS_PATH, { body: triggerPayload() })
  assert.equal(anonymousCreate.status, 401)
  const anonymousRun = await call("POST", `${TRIGGERS_PATH}/trg-missing/run`, { body: {} })
  assert.equal(anonymousRun.status, 401)
  const wrongBearer = await call("GET", TRIGGERS_PATH, { headers: { authorization: "Bearer wrong-token" } })
  assert.equal(wrongBearer.status, 401)
  const listed = await api("GET", TRIGGERS_PATH)
  assert.equal(listed.status, 200, listed.text)
  assert.deepEqual(listed.json, { items: [] })
  const viaCookie = await human("GET", TRIGGERS_PATH)
  assert.equal(viaCookie.status, 200, viaCookie.text)
  assert.deepEqual(viaCookie.json, { items: [] })
  const anonymousStatus = await call("GET", "/api/auth/status")
  assert.equal(anonymousStatus.status, 200)
  assert.equal(anonymousStatus.json.required, true)
  assert.equal(anonymousStatus.json.authenticated, false)
  const bearerStatus = await api("GET", "/api/auth/status")
  assert.equal(bearerStatus.status, 200)
  assert.equal(bearerStatus.json.authenticated, true)
})

test("POST create rejects invalid trigger fields with 400 and leaves the list empty", async () => {
  const base = triggerPayload()
  const tpl = base.template as Record<string, unknown>
  const cases: Array<[string, Record<string, unknown>]> = [
    ["missing name", without(base, "name")],
    ["blank name", { ...base, name: "   " }],
    ["long name", { ...base, name: "n".repeat(121) }],
    ["bad kind", { ...base, kind: "daily" }],
    ["bad cron expr", { ...base, kind: "cron", expr: "not a cron" }],
    ["bad every expr", { ...base, kind: "every", expr: "every 0s" }],
    ["bad once expr", { ...base, kind: "once", expr: "soon" }],
    ["empty expr", { ...base, expr: "" }],
    ["missing expr", without(base, "expr")],
    ["bad timezone", { ...base, timezone: "Mars/Phobos" }],
    ["non-string timezone", { ...base, timezone: 42 }],
    ["missing template", without(base, "template")],
    ["null template", { ...base, template: null }],
    ["empty template", { ...base, template: {} }],
    ["bad template title", { ...base, template: { ...tpl, title: "" } }],
    ["bad template goal", { ...base, template: { ...tpl, goal: "  " } }],
    ["too few stages", { ...base, template: { ...tpl, stages: ["only"] } }],
    ["too many stages", { ...base, template: { ...tpl, stages: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] } }],
    ["duplicate stages", { ...base, template: { ...tpl, stages: ["调研", "调研"] } }],
    ["non-string stages", { ...base, template: { ...tpl, stages: [1, 2] } }],
    ["missing stages", { ...base, template: { ...tpl, stages: undefined } }],
    ["missing role", { ...base, template: { ...tpl, role: "missing-role" } }],
    ["bad catchUp", { ...base, catchUp: "sometimes" }],
    ["bad catch_up", { ...base, catch_up: "sometimes" }],
    ["grace below min", { ...base, catchUp: "once_within", graceMs: 999 }],
    ["grace above max", { ...base, catchUp: "once_within", graceMs: 7 * 86_400_000 + 1 }],
    ["grace zero snake", { ...base, catch_up: "once_within", grace_ms: 0 }],
    ["grace non-number", { ...base, catchUp: "once_within", graceMs: "soon" }],
    ["maxRunsPerDay zero", { ...base, maxRunsPerDay: 0 }],
    ["maxRunsPerDay negative", { ...base, maxRunsPerDay: -2 }],
    ["maxRunsPerDay too high", { ...base, maxRunsPerDay: 10_001 }],
    ["maxRunsPerDay fraction", { ...base, maxRunsPerDay: 1.5 }],
    ["bad overlap", { ...base, overlap: "queue" }],
    ["bad notifyFailures", { ...base, notifyFailures: "yes" }],
    ["bad body shape", [] as unknown as Record<string, unknown>],
  ]
  for (const [label, payload] of cases) {
    const reply = await api("POST", TRIGGERS_PATH, payload)
    assert.equal(reply.status, 400, `${label}: ${reply.text}`)
    assert.equal(typeof reply.json?.error, "string", label)
  }
  const listed = await api("GET", TRIGGERS_PATH)
  assert.equal(listed.status, 200, listed.text)
  assert.deepEqual(listed.json.items, [])
})

test("POST create accepts camelCase fields and returns the full view shape", async () => {
  const camel = await createTrigger({
    name: "camel-trigger",
    timezone: "Asia/Shanghai",
    template: {
      title: "Camel task",
      goal: "Camel goal",
      stages: ["调研", "实现"],
      checks: [],
      deployRequired: true,
      tokenBudget: 1200,
      maxSteps: 4,
      repo: "/tmp/camel-repo",
      cwd: "/tmp/camel-work",
    },
    overlap: "allow",
    catchUp: "once_within",
    graceMs: 60_000,
    maxRunsPerDay: 12,
    notifyFailures: false,
  })
  assert.match(camel.id, /^trg-/u)
  assert.equal(camel.name, "camel-trigger")
  assert.equal(camel.kind, "cron")
  assert.equal(camel.expr, "0 9 * * *")
  assert.equal(camel.timezone, "Asia/Shanghai")
  assert.equal(camel.effectiveTimezone, "Asia/Shanghai")
  assert.equal(camel.timezoneInherited, false)
  assert.equal(camel.enabled, true)
  assert.deepEqual(camel.template, {
    title: "Camel task",
    goal: "Camel goal",
    stages: ["调研", "实现"],
    checks: [],
    deployRequired: true,
    tokenBudget: 1200,
    maxSteps: 4,
    repo: "/tmp/camel-repo",
    cwd: "/tmp/camel-work",
  })
  assert.equal(camel.overlap, "allow")
  assert.equal(camel.catchUp, "once_within")
  assert.equal(camel.graceMs, 60_000)
  assert.equal(camel.maxRunsPerDay, 12)
  assert.equal(camel.notifyFailures, false)
  assert.equal(typeof camel.nextRunAt, "string")
  assert.deepEqual(partsInZone(camel.nextRunAt, "Asia/Shanghai"), { hour: 9, minute: 0 })
  assert.equal(camel.lastRunAt, null)
  assert.equal(camel.lastStatus, null)
  assert.equal(camel.lastError, null)
  assert.equal(camel.failureStreak, 0)
  assert.equal(camel.createdBy, "api")
  assert.equal(typeof camel.createdAt, "string")
  assert.equal(typeof camel.updatedAt, "string")
  assert.deepEqual(camel.usage, ZERO_USAGE)
})

test("POST create accepts snake_case fields and inherits an empty timezone", async () => {
  const snake = await createTrigger(
    {
      name: "snake-trigger",
      kind: "every",
      expr: "every 30m",
      timezone: "",
      template: {
        title: "Snake task",
        goal: "Snake goal",
        stages: ["查现状", "验证"],
        checks: [],
        deploy_required: true,
        token_budget: 800,
        max_steps: 2,
      },
      overlap: "skip",
      catch_up: "once_within",
      grace_ms: 30_000,
      max_runs_per_day: 4,
      notify_failures: true,
      enabled: false,
    },
    true,
  )
  assert.equal(snake.kind, "every")
  assert.equal(snake.expr, "every 30m")
  assert.equal(typeof snake.timezone, "string")
  assert.ok(snake.timezone.length > 0)
  assert.equal(snake.effectiveTimezone, snake.timezone)
  assert.equal(snake.timezoneInherited, true)
  assert.equal(snake.enabled, false)
  assert.equal(snake.template.deployRequired, true)
  assert.equal(snake.template.tokenBudget, 800)
  assert.equal(snake.template.maxSteps, 2)
  assert.equal(snake.catchUp, "once_within")
  assert.equal(snake.graceMs, 30_000)
  assert.equal(snake.maxRunsPerDay, 4)
  assert.equal(snake.notifyFailures, true)
  assert.equal(snake.createdBy, "human")
  assert.deepEqual(snake.usage, ZERO_USAGE)
  const listed = await api("GET", TRIGGERS_PATH)
  assert.equal(listed.status, 200, listed.text)
  const ids = (listed.json.items as any[]).map((item) => item.id)
  assert.ok(ids.includes(snake.id))
})

async function createPatchFixture(): Promise<any> {
  return await createTrigger({
    name: "patch-me",
    timezone: "UTC",
    template: {
      title: "Patch title",
      goal: "Patch goal",
      stages: ["调研", "实现"],
      checks: [],
      deployRequired: false,
      tokenBudget: 500,
      maxSteps: 3,
      repo: "/tmp/patch-repo",
      cwd: "/tmp/patch-cwd",
    },
    catchUp: "skip",
    maxRunsPerDay: 5,
  })
}

test("GET item and runs answer an empty run list and PATCH merges templates", async () => {
  const created = await createPatchFixture()
  assert.deepEqual(partsInZone(created.nextRunAt, "UTC"), { hour: 9, minute: 0 })
  const detail = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.item.id, created.id)
  assert.equal(detail.json.item.usage.calls, 0)
  assert.deepEqual(detail.json.runs, [])
  const runs = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
  assert.equal(runs.status, 200, runs.text)
  assert.deepEqual(runs.json.items, [])
  const patched = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, {
    name: "patched-name",
    template: { title: "New title", deploy_required: true, max_steps: 9 },
    overlap: "allow",
    catchUp: "once_within",
    graceMs: 120_000,
    maxRunsPerDay: 8,
    notifyFailures: false,
  })
  assert.equal(patched.status, 200, patched.text)
  const item = patched.json.item
  assert.equal(item.name, "patched-name")
  assert.equal(item.template.title, "New title")
  assert.equal(item.template.goal, "Patch goal")
  assert.deepEqual(item.template.stages, ["调研", "实现"])
  assert.equal(item.template.deployRequired, true)
  assert.equal(item.template.tokenBudget, 500)
  assert.equal(item.template.maxSteps, 9)
  assert.equal(item.template.repo, "/tmp/patch-repo")
  assert.equal(item.template.cwd, "/tmp/patch-cwd")
  assert.equal(item.overlap, "allow")
  assert.equal(item.catchUp, "once_within")
  assert.equal(item.graceMs, 120_000)
  assert.equal(item.maxRunsPerDay, 8)
  assert.equal(item.notifyFailures, false)
  assert.equal(item.timezone, "UTC")
  assert.equal(item.effectiveTimezone, "UTC")
  assert.equal(item.timezoneInherited, false)
})

test("PATCH recomputes schedules on timezone, expression and inheritance changes and rejects bad values", async () => {
  const created = await createPatchFixture()
  const tzChanged = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, { timezone: "Asia/Shanghai" })
  assert.equal(tzChanged.status, 200, tzChanged.text)
  assert.equal(tzChanged.json.item.timezone, "Asia/Shanghai")
  assert.equal(tzChanged.json.item.effectiveTimezone, "Asia/Shanghai")
  assert.equal(tzChanged.json.item.timezoneInherited, false)
  assert.notEqual(tzChanged.json.item.nextRunAt, created.nextRunAt)
  assert.deepEqual(partsInZone(tzChanged.json.item.nextRunAt, "Asia/Shanghai"), { hour: 9, minute: 0 })
  assert.equal(new Date(tzChanged.json.item.nextRunAt).getUTCHours(), 1)
  const exprChanged = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, { expr: "0 10 * * *" })
  assert.equal(exprChanged.status, 200, exprChanged.text)
  assert.equal(exprChanged.json.item.expr, "0 10 * * *")
  assert.deepEqual(partsInZone(exprChanged.json.item.nextRunAt, "Asia/Shanghai"), { hour: 10, minute: 0 })
  assert.equal(new Date(exprChanged.json.item.nextRunAt).getUTCHours(), 2)
  const inherited = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, { timezone: null })
  assert.equal(inherited.status, 200, inherited.text)
  assert.equal(inherited.json.item.timezoneInherited, true)
  assert.equal(inherited.json.item.timezone, inherited.json.item.effectiveTimezone)
  assert.ok(inherited.json.item.timezone.length > 0)
  const badPatches: Array<Record<string, unknown>> = [
    { timezone: "Bad/Zone" },
    { template: { stages: ["only"] } },
    { template: { role: "missing-role" } },
    { catchUp: "bogus" },
    { catchUp: "once_within", graceMs: 100 },
    { maxRunsPerDay: 0 },
    { maxRunsPerDay: 10_001 },
  ]
  for (const patch of badPatches) {
    const reply = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, patch)
    assert.equal(reply.status, 400, `${JSON.stringify(patch)}: ${reply.text}`)
  }
})

test("pause and resume toggle enabled and recompute the next run on resume", async () => {
  const created = await createTrigger({ name: "pause-me", kind: "every", expr: "every 2h" })
  assert.equal(created.enabled, true)
  const paused = await api("POST", `${TRIGGERS_PATH}/${created.id}/pause`, {})
  assert.equal(paused.status, 200, paused.text)
  assert.equal(paused.json.item.enabled, false)
  assert.equal(paused.json.item.id, created.id)
  const detail = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.item.enabled, false)
  const resumed = await api("POST", `${TRIGGERS_PATH}/${created.id}/resume`, {})
  assert.equal(resumed.status, 200, resumed.text)
  assert.equal(resumed.json.item.enabled, true)
  assert.equal(typeof resumed.json.item.nextRunAt, "string")
  assert.ok(Date.parse(resumed.json.item.nextRunAt) > Date.now())
})

test("runNow opens a real focus and exposes trigger fields in focus detail, list and events", async () => {
  const created = await createTrigger({
    name: "run-now-trigger",
    timezone: "UTC",
    template: {
      title: "Triggered focus",
      goal: "Do triggered work",
      stages: ["调研", "实施"],
      checks: [],
      deployRequired: false,
      tokenBudget: 700,
      maxSteps: 5,
    },
  })
  const beforeNext = created.nextRunAt
  const run = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(run.status, 200, run.text)
  assert.equal(run.json.outcome, "created")
  const runRecord = run.json.run
  assert.match(runRecord.id, /^trn-/u)
  assert.equal(runRecord.triggerId, created.id)
  assert.equal(runRecord.status, "created")
  assert.equal(runRecord.manual, true)
  assert.equal(runRecord.skipReason, null)
  assert.equal(runRecord.error, null)
  assert.equal(typeof runRecord.focusId, "string")
  assert.match(runRecord.focusId, /^foc-/u)
  assert.equal(typeof runRecord.finishedAt, "string")
  assert.equal(typeof runRecord.durationMs, "number")
  assert.equal(run.json.item.lastStatus, "created")
  assert.equal(run.json.item.lastError, null)
  assert.equal(run.json.item.failureStreak, 0)
  assert.equal(run.json.item.nextRunAt, beforeNext)
  assert.equal(run.json.item.lastRunAt, runRecord.finishedAt)
  const focusId = runRecord.focusId
  const focusDetail = await api("GET", `/api/focus/${focusId}`)
  assert.equal(focusDetail.status, 200, focusDetail.text)
  const focus = focusDetail.json.item
  assert.equal(focus.id, focusId)
  assert.equal(focus.title, "Triggered focus")
  assert.equal(focus.text, "Do triggered work")
  assert.equal(focus.source, "focus_actor")
  assert.equal(focus.triggerId, created.id)
  assert.equal(focus.triggerName, created.name)
  assert.equal(focus.actorState, "active")
  assert.deepEqual(focus.stages, ["调研", "实施"])
  assert.equal(focus.stageCurrent, "调研")
  assert.equal(focus.tokenBudget, 700)
  assert.equal(focus.maxSteps, 5)
  const focusEvents = await api("GET", `/api/focus/${focusId}/events`)
  assert.equal(focusEvents.status, 200, focusEvents.text)
  assert.equal(focusEvents.json.triggerId, created.id)
  assert.equal(focusEvents.json.triggerName, created.name)
  const messages = focusEvents.json.messages as any[]
  assert.ok(messages.length >= 1)
  assert.equal(messages[0].text, "Do triggered work")
  assert.equal(messages[0].meta.triggerId, created.id)
  assert.equal(messages[0].meta.triggerName, created.name)
  const focusList = await api("GET", "/api/focus?all=1&limit=all")
  assert.equal(focusList.status, 200, focusList.text)
  const listed = (focusList.json.items as any[]).find((item) => item.id === focusId)
  assert.ok(listed)
  assert.equal(listed.triggerId, created.id)
  assert.equal(listed.triggerName, created.name)
  assert.equal(listed.title, "Triggered focus")
  const triggerDetail = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(triggerDetail.status, 200, triggerDetail.text)
  assert.equal(triggerDetail.json.runs.length, 1)
  assert.equal(triggerDetail.json.runs[0].focusId, focusId)
  assert.equal(triggerDetail.json.runs[0].status, "created")
  const runs = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
  assert.equal(runs.status, 200, runs.text)
  assert.equal(runs.json.items.length, 1)
  assert.equal(runs.json.items[0].focusId, focusId)
})

test("a trigger focus done notice carries its complete finalReply card to the event log", async () => {
  const created = await createTrigger({
    name: "final-reply-trigger",
    timezone: "UTC",
    template: {
      title: "Daily card",
      goal: "Send an Intelligent UI card",
      stages: ["准备", "交付"],
      checks: [],
      deployRequired: false,
    },
  })
  const run = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(run.status, 200, run.text)
  assert.equal(run.json.outcome, "created")
  const focusId = String(run.json.run.focusId)
  const service = running.ctx.focusActors
  assert.ok(service)
  const submit = service.createToolsForFocus(focusId).find((tool) => tool.name === "focus_submit_completion")
  assert.ok(submit)
  const card = [
    "```intelligent-ui",
    "## 每日日程提醒",
    "",
    '{@body const [tab, setTab] = useState("今天")}',
    '<metric label="未来三天安排" value={1} unit="项"/>',
    '<tabs tabs={["今天", "明天"]} value={tab} onChange={setTab}/>',
    '{#if tab === "今天"}',
    '<alert tone="info" title="今天">18:30 示例航班</alert>',
    "{:else}",
    '<alert tone="info" title="明天">无安排</alert>',
    "{/if}",
    "```",
  ].join("\n")
  const submitted = await submit.execute(
    { summary: "卡片已生成", deliverable: `今日日程：\n${card}`, evidence: ["card checked"] },
    { cwd: workspace, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 },
  )
  assert.equal(submitted.ok, true, submitted.output)
  const deadline = Date.now() + 3_000
  let notice: any
  while (Date.now() < deadline) {
    const events = await api("GET", "/api/agent/events?since=0")
    assert.equal(events.status, 200, events.text)
    notice = (events.json.events as any[]).find(
      (event) => event.type === "focus_notice" && event.data?.focusId === focusId && event.data?.kind === "done",
    )
    if (notice !== undefined) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(notice, "the done focus_notice reached the main event log")
  assert.equal(notice.data.finalReply, `今日日程：\n${card}`)
  assert.match(notice.data.summary, /卡片已生成/u)
})

test("overlap skip refuses a second manual run while the first focus is live and runs honor limit", async () => {
  const created = await createTrigger({ name: "overlap-skip", overlap: "skip" })
  const first = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(first.status, 200, first.text)
  assert.equal(first.json.outcome, "created")
  const firstFocus = first.json.run.focusId
  const second = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.outcome, "skipped")
  assert.equal(second.json.run.status, "skipped")
  assert.equal(second.json.run.skipReason, "overlap")
  assert.equal(second.json.run.focusId, null)
  assert.equal(second.json.item.lastStatus, "skipped")
  assert.equal(second.json.item.lastError, "overlap")
  assert.equal(second.json.item.failureStreak, 0)
  const third = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(third.status, 200, third.text)
  assert.equal(third.json.outcome, "skipped")
  const focusList = await api("GET", "/api/focus?all=1&limit=all")
  const matching = (focusList.json.items as any[]).filter((item) => item.triggerId === created.id)
  assert.equal(matching.length, 1)
  assert.equal(matching[0].id, firstFocus)
  const limited = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs?limit=2`)
  assert.equal(limited.status, 200, limited.text)
  assert.equal(limited.json.items.length, 2)
  assert.equal(limited.json.items[0].status, "skipped")
  assert.ok(Date.parse(limited.json.items[0].scheduledFor) >= Date.parse(limited.json.items[1].scheduledFor))
  const one = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs?limit=1`)
  assert.equal(one.status, 200, one.text)
  assert.equal(one.json.items.length, 1)
  const allRuns = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
  assert.equal(allRuns.status, 200, allRuns.text)
  assert.equal(allRuns.json.items.length, 3)
  const detail = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.runs.length, 3)
  assert.equal(detail.json.item.usage.calls, 0)
})

test("overlap allow starts another focus while the first focus is still live", async () => {
  const created = await createTrigger({ name: "overlap-allow", overlap: "allow" })
  const first = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(first.status, 200, first.text)
  assert.equal(first.json.outcome, "created")
  const second = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.outcome, "created")
  assert.equal(second.json.run.status, "created")
  assert.notEqual(second.json.run.focusId, first.json.run.focusId)
  assert.match(second.json.run.focusId, /^foc-/u)
  const focusList = await api("GET", "/api/focus?all=1&limit=all")
  const matching = (focusList.json.items as any[]).filter((item) => item.triggerId === created.id)
  assert.equal(matching.length, 2)
  const ids = matching.map((item) => item.id)
  assert.ok(ids.includes(first.json.run.focusId))
  assert.ok(ids.includes(second.json.run.focusId))
  const runs = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
  assert.equal(runs.status, 200, runs.text)
  assert.equal(runs.json.items.length, 2)
  assert.deepEqual(runs.json.items.map((item: any) => item.status), ["created", "created"])
})

test("DELETE reports deleted true and id, cascades runs and makes the trigger 404", async () => {
  const created = await createTrigger({ name: "delete-me" })
  const run = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(run.status, 200, run.text)
  assert.equal(run.json.outcome, "created")
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const countRows = (id: string): number => {
    const row = db.prepare("SELECT count(*) AS n FROM trigger_runs WHERE trigger_id = ?").get(id) as { n: number | bigint }
    return Number(row.n)
  }
  assert.equal(countRows(created.id), 1)
  const deleted = await api("DELETE", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(deleted.status, 200, deleted.text)
  assert.deepEqual(deleted.json, { deleted: true, id: created.id })
  assert.equal(countRows(created.id), 0)
  const missing = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(missing.status, 404)
  const missingRuns = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
  assert.equal(missingRuns.status, 404)
  const listed = await api("GET", TRIGGERS_PATH)
  assert.equal((listed.json.items as any[]).some((item) => item.id === created.id), false)
})

test("preview computes cron, every and once next runs and rejects invalid input", async () => {
  const cron = await api("POST", `${TRIGGERS_PATH}/preview`, {
    kind: "cron",
    expr: "0 9 * * *",
    timezone: "UTC",
    count: 3,
  })
  assert.equal(cron.status, 200, cron.text)
  assert.equal(cron.json.timezone, "UTC")
  assert.equal(cron.json.expr, "0 9 * * *")
  assert.equal(cron.json.nextRuns.length, 3)
  for (const at of cron.json.nextRuns as string[]) {
    assert.equal(new Date(at).getUTCHours(), 9)
    assert.equal(new Date(at).getUTCMinutes(), 0)
    assert.ok(Date.parse(at) > Date.now())
  }
  assert.ok(Date.parse(cron.json.nextRuns[0]) < Date.parse(cron.json.nextRuns[1]))
  assert.ok(Date.parse(cron.json.nextRuns[1]) < Date.parse(cron.json.nextRuns[2]))
  const every = await api("POST", `${TRIGGERS_PATH}/preview`, {
    kind: "every",
    expr: "every 15m",
    timezone: "UTC",
    count: 2,
  })
  assert.equal(every.status, 200, every.text)
  assert.equal(every.json.expr, "every 15m")
  assert.equal(every.json.nextRuns.length, 2)
  assert.equal(Date.parse(every.json.nextRuns[1]) - Date.parse(every.json.nextRuns[0]), 15 * 60_000)
  const once = await api("POST", `${TRIGGERS_PATH}/preview`, {
    kind: "once",
    expr: "2099-01-01T00:00:00Z",
    timezone: "UTC",
    count: 3,
  })
  assert.equal(once.status, 200, once.text)
  assert.equal(once.json.expr, "2099-01-01T00:00:00.000Z")
  assert.deepEqual(once.json.nextRuns, ["2099-01-01T00:00:00.000Z"])
  const invalid: Array<Record<string, unknown>> = [
    { kind: "hourly", expr: "* * * * *" },
    { kind: "cron", expr: "not a cron" },
    { kind: "every", expr: "every 0s" },
    { kind: "once", expr: "tomorrow maybe" },
    { kind: "cron", expr: "0 9 * * *", timezone: "Bad/Zone" },
    {},
  ]
  for (const body of invalid) {
    const reply = await api("POST", `${TRIGGERS_PATH}/preview`, body)
    assert.equal(reply.status, 400, `${JSON.stringify(body)}: ${reply.text}`)
    assert.equal(typeof reply.json?.error, "string")
  }
})

test("runNow returns 409 when triggersEnabled is 0 or autonomy is paused and works after restore", async () => {
  const created = await createTrigger({ name: "paused-now" })
  try {
    const off = await api("POST", "/api/settings", { values: { triggersEnabled: 0 } })
    assert.equal(off.status, 200, off.text)
    const blocked = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
    assert.equal(blocked.status, 409, blocked.text)
    assert.match(blocked.json.error, /paused/u)
    const runs = await api("GET", `${TRIGGERS_PATH}/${created.id}/runs`)
    assert.equal(runs.status, 200, runs.text)
    assert.deepEqual(runs.json.items, [])
  } finally {
    const on = await api("POST", "/api/settings", { values: { triggersEnabled: 1 } })
    assert.equal(on.status, 200, on.text)
  }
  try {
    const paused = await api("POST", "/api/autonomy", { paused: true })
    assert.equal(paused.status, 200, paused.text)
    const blocked = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
    assert.equal(blocked.status, 409, blocked.text)
    assert.match(blocked.json.error, /paused/u)
  } finally {
    const resumed = await api("POST", "/api/autonomy", { paused: false })
    assert.equal(resumed.status, 200, resumed.text)
  }
  const ok = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.json.outcome, "created")
  assert.match(ok.json.run.focusId, /^foc-/u)
})

test("unknown trigger ids and unknown actions answer 404", async () => {
  const missingId = "trg-missing-contract"
  const cases: Array<[string, string, unknown]> = [
    ["GET", `${TRIGGERS_PATH}/${missingId}`, undefined],
    ["PATCH", `${TRIGGERS_PATH}/${missingId}`, { name: "x" }],
    ["DELETE", `${TRIGGERS_PATH}/${missingId}`, undefined],
    ["POST", `${TRIGGERS_PATH}/${missingId}/pause`, {}],
    ["POST", `${TRIGGERS_PATH}/${missingId}/resume`, {}],
    ["POST", `${TRIGGERS_PATH}/${missingId}/run`, {}],
    ["GET", `${TRIGGERS_PATH}/${missingId}/runs`, undefined],
    ["GET", `${TRIGGERS_PATH}/${missingId}/bogus`, undefined],
    ["GET", `${TRIGGERS_PATH}/${missingId}/runs/extra`, undefined],
  ]
  for (const [method, target, body] of cases) {
    const reply = body === undefined ? await api(method, target) : await api(method, target, body)
    assert.equal(reply.status, 404, `${method} ${target}: ${reply.text}`)
    assert.equal(typeof reply.json.error, "string")
  }
})

test("unsupported methods on trigger routes answer 405", async () => {
  const created = await createTrigger({ name: "methods", kind: "every", expr: "every 1h" })
  const cases: Array<[string, string, unknown]> = [
    ["PUT", TRIGGERS_PATH, undefined],
    ["PATCH", TRIGGERS_PATH, {}],
    ["DELETE", TRIGGERS_PATH, undefined],
    ["PUT", `${TRIGGERS_PATH}/${created.id}`, {}],
    ["POST", `${TRIGGERS_PATH}/${created.id}`, {}],
    ["GET", `${TRIGGERS_PATH}/${created.id}/run`, undefined],
    ["POST", `${TRIGGERS_PATH}/${created.id}/runs`, {}],
    ["GET", `${TRIGGERS_PATH}/${created.id}/pause`, undefined],
    ["GET", `${TRIGGERS_PATH}/${created.id}/resume`, undefined],
    ["GET", `${TRIGGERS_PATH}/preview`, undefined],
    ["DELETE", `${TRIGGERS_PATH}/preview`, undefined],
  ]
  for (const [method, target, body] of cases) {
    const reply = body === undefined ? await api(method, target) : await api(method, target, body)
    assert.equal(reply.status, 405, `${method} ${target}: ${reply.text}`)
    assert.match(reply.json.error, /not allowed/u)
  }
})

test("trigger precheck skips without focus, records history and can be updated or cleared", async () => {
  const command = `printf '{"run":false,"reason":"already-done"}'`
  const created = await createTrigger({
    name: "precheck-skip",
    kind: "every",
    expr: "every 1h",
    template: { title: "Precheck skip", goal: "Skip when done", stages: ["调研", "实现"], checks: [], deployRequired: false, precheck: { command, timeoutMs: 500 } },
  })
  assert.deepEqual(created.template.precheck, { command, timeoutMs: 500 })
  const skipped = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(skipped.status, 200, skipped.text)
  assert.equal(skipped.json.outcome, "skipped")
  assert.equal(skipped.json.run.status, "skipped")
  assert.equal(skipped.json.run.skipReason, "precheck: already-done")
  assert.equal(skipped.json.run.focusId, null)
  assert.equal(typeof skipped.json.run.durationMs, "number")
  const detail = await api("GET", `${TRIGGERS_PATH}/${created.id}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.item.lastStatus, "skipped")
  assert.equal(detail.json.item.usage.calls, 0)
  assert.equal(detail.json.runs[0].status, "skipped")
  const focusList = await api("GET", "/api/focus?all=1&limit=all")
  assert.equal((focusList.json.items as any[]).filter((item) => item.triggerId === created.id).length, 0)
  const patched = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, { template: { precheck: { command: "true", onError: "run" } } })
  assert.equal(patched.status, 200, patched.text)
  assert.deepEqual(patched.json.item.template.precheck, { command: "true", onError: "run" })
  const ran = await api("POST", `${TRIGGERS_PATH}/${created.id}/run`, {})
  assert.equal(ran.status, 200, ran.text)
  assert.equal(ran.json.outcome, "created")
  assert.match(ran.json.run.focusId, /^foc-/u)
  assert.equal(ran.json.run.error, null)
  const cleared = await api("PATCH", `${TRIGGERS_PATH}/${created.id}`, { template: { precheck: null } })
  assert.equal(cleared.status, 200, cleared.text)
  assert.equal(cleared.json.item.template.precheck, undefined)
  for (const precheck of [{ command: 1 }, { command: "true", timeoutMs: 50 }, { command: "true", onError: "skip" }, { command: "true", nope: 1 }]) {
    const reply = await api("POST", TRIGGERS_PATH, triggerPayload({ name: "bad-precheck", template: { title: "Bad", goal: "Bad", stages: ["调研", "实现"], checks: [], deployRequired: false, precheck } }))
    assert.equal(reply.status, 400, `${JSON.stringify(precheck)}: ${reply.text}`)
  }
})
