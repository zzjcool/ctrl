import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { buildTools } from "../../src/engine/tools.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { createMainTriggerTool, TRIGGER_MANAGE_TOOL_NAME } from "../../src/tools/trigger-manage.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../../src/memory/focus-actor-ledger.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { createTools, CONTROL_PLANE_TOOL_NAMES } from "../../src/tools/index.ts"
import { TOOL_SUMMARY, TOOL_SUMMARY_MAX_CHARS } from "../../src/tools/summary.ts"
import type { FocusOpenInput } from "../../src/focus/service-helpers.ts"
import { createTriggerService } from "../../src/triggers/service.ts"
import type { TriggerService } from "../../src/triggers/service-types.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }
const BASE = Date.parse("2026-03-02T00:30:00.000Z")

function template(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "每日日程提醒",
    goal: "读取今日日程并提醒",
    stages: ["查日程", "发提醒"],
    ...overrides,
  }
}

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  service: TriggerService
  tool: ToolSpec
  opened: FocusOpenInput[]
  notifications: () => number
  setNow(ms: number): void
  setPaused(value: boolean): void
  roles: ReturnType<typeof createRoleService>
  home: string
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-main-trigger-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  mkdirSync(config.ctrlRoot, { recursive: true })
  const db = openMemoryDb(":memory:")
  let nowMs = BASE
  let paused = false
  let focusCount = 0
  let notifications = 0
  const opened: FocusOpenInput[] = []
  const openFocus = async (input: FocusOpenInput): Promise<ActorFocusRecord> => {
    opened.push(input)
    focusCount += 1
    return createActorFocus(db, {
      id: `foc-${focusCount}`,
      title: input.title,
      goal: input.goal,
      stages: input.stages,
      checks: input.checks,
      deployRequired: input.deployRequired,
      cwd: input.cwd ?? "/workspace",
      sessionDir: `/tmp/focus/${focusCount}`,
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
      ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      ...(input.triggerName === undefined ? {} : { triggerName: input.triggerName }),
      ...(input.key === undefined ? {} : { key: input.key }),
      now: new Date(nowMs).toISOString(),
    })
  }
  const service = createTriggerService({
    db,
    ctrlRoot: config.ctrlRoot,
    openFocus,
    notify: () => {},
    getGlobalTimeZone: () => "Asia/Shanghai",
    isPaused: () => paused,
    onChange: () => {},
    now: () => new Date(nowMs),
    log: () => {},
  })
  const roles = createRoleService({ db, config })
  const tool = createMainTriggerTool(service, {
    onTriggerChange: () => {
      notifications += 1
    },
  })
  return {
    db,
    service,
    tool,
    opened,
    notifications: () => notifications,
    setNow(ms: number): void {
      nowMs = ms
    },
    setPaused(value: boolean): void {
      paused = value
    },
    roles,
    home,
    close(): void {
      db.close()
      rmTreeSync(home)
    },
  }
}

function parse(result: ToolResult): Record<string, any> {
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output) as Record<string, any>
}

async function createToolTrigger(h: Harness, overrides: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return parse(
    await h.tool.execute(
      {
        action: "create",
        name: "每日日程",
        schedule: { kind: "cron", expr: "0 9 * * *" },
        template: template(),
        ...overrides,
      },
      CTX,
    ),
  )
}

test("trigger_manage is one schema-strict control-plane tool that advertises every action", () => {
  const tool = createMainTriggerTool(undefined)
  assert.equal(tool.name, TRIGGER_MANAGE_TOOL_NAME)
  assert.deepEqual(tool.parameters.required, ["action"])
  assert.equal(tool.parameters.additionalProperties, false)
  const props = tool.parameters.properties as Record<string, Record<string, unknown>>
  assert.deepEqual(props.action?.enum, ["list", "get", "preview", "create", "update", "pause", "resume", "run", "runs", "delete"])
  for (const key of ["id", "name", "query", "enabled", "schedule", "timezone", "template", "overlap", "catchUp", "graceMs", "maxRunsPerDay", "notifyFailures", "limit", "cursor", "status", "count"]) {
    assert.ok(props[key] !== undefined, `schema exposes ${key}`)
  }
  assert.equal(tool.parameters.properties && (props.schedule as any).additionalProperties, false)
  assert.equal((props.template as any).additionalProperties, false)
  for (const action of ["list", "get", "preview", "create", "update", "pause", "resume", "run", "runs", "delete"]) {
    assert.ok(tool.description.includes(action), `description names action ${action}`)
  }
  assert.match(tool.description, /action/u)
  assert.match(tool.description, /spends tokens|spend tokens|costs tokens/u)
  assert.match(tool.description, /irreversible/u)
  assert.equal(CONTROL_PLANE_TOOL_NAMES.filter((name) => name.startsWith("trigger")).join(","), "trigger_manage")
  assert.ok(CONTROL_PLANE_TOOL_NAMES.includes("trigger_manage"))
  assert.equal(buildTools({ allowBash: true }).some((entry) => entry.name === "trigger_manage"), false)
  assert.ok(TOOL_SUMMARY.trigger_manage.length <= TOOL_SUMMARY_MAX_CHARS)
})

test("trigger_manage is wired into createTools and list returns compact trigger summaries with filters", async () => {
  const h = harness()
  try {
    const first = await createToolTrigger(h)
    const second = await createToolTrigger(h, {
      name: "disabled one",
      schedule: { kind: "every", expr: "every 1h" },
      enabled: false,
    })
    const home = mkdtempSync(path.join(tmpdir(), "ctrl-main-trigger-tools-"))
    const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      triggers: h.service,
    })
    try {
      const advertised = tools.find((entry) => entry.name === "trigger_manage")
      assert.ok(advertised !== undefined)
      const listed = parse(await advertised.execute({ action: "list" }, CTX))
      assert.equal(listed.total, 2)
      assert.equal(listed.matched, 2)
      assert.equal(listed.items.length, 2)
      assert.equal(listed.items[0].id, first.trigger.id)
      assert.equal(listed.items[0].schedule, "cron 0 9 * * *")
      assert.equal(listed.items[0].stageCount, 2)
      assert.equal(listed.items[0].lastStatus, null)
      assert.equal(listed.items[0].role, null)
      const enabledOnly = parse(await advertised.execute({ action: "list", enabled: true }, CTX))
      assert.deepEqual(enabledOnly.items.map((item: any) => item.id), [first.trigger.id])
      const filtered = parse(await advertised.execute({ action: "list", query: "DISABLED" }, CTX))
      assert.deepEqual(filtered.items.map((item: any) => item.id), [second.trigger.id])
      const limited = parse(await advertised.execute({ action: "list", limit: 1 }, CTX))
      assert.equal(limited.returned, 1)
      assert.equal(limited.matched, 2)
    } finally {
      index.close()
      rmTreeSync(home)
    }
  } finally {
    h.close()
  }
})

test("trigger_manage preview and get resolve id/name/prefix and surface full detail without mutation", async () => {
  const h = harness()
  try {
    const created = await createToolTrigger(h)
    const id = created.trigger.id as string
    assert.equal(created.trigger.timezone, "Asia/Shanghai")
    assert.equal(created.trigger.timezoneInherited, true)
    assert.equal(created.trigger.nextRunAt, "2026-03-02T01:00:00.000Z")
    assert.equal(created.preview.nextRuns.length, 3)
    assert.equal(created.preview.nextRuns[0], "2026-03-02T01:00:00.000Z")
    assert.equal(h.notifications(), 1)

    const preview = parse(await h.tool.execute({ action: "preview", schedule: { kind: "every", expr: "every 30m" }, timezone: "UTC", count: 2 }, CTX))
    assert.equal(preview.timezone, "UTC")
    assert.equal(preview.expr, "every 30m")
    assert.equal(preview.nextRuns.length, 2)
    assert.equal(preview.nextRuns[0], "2026-03-02T01:00:00.000Z")

    for (const ref of [id, "每日日程", id.slice(0, 12)]) {
      const detail = parse(await h.tool.execute({ action: "get", id: ref }, CTX))
      assert.equal(detail.trigger.id, id)
      assert.equal(detail.trigger.template.goal, "读取今日日程并提醒")
      assert.equal(detail.trigger.template.stages.join(","), "查日程,发提醒")
      assert.equal(detail.trigger.overlap, "skip")
      assert.equal(detail.trigger.notifyFailures, true)
      assert.equal(detail.runs.length, 0)
      assert.equal(detail.preview.nextRuns.length, 3)
    }

    const missing = await h.tool.execute({ action: "get", id: "trg-missing" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /trigger not found/u)
    assert.match(missing.output, /fix:/u)
    assert.match(missing.output, /action[=:]{1}"?list"?|action:"list"|action="list"/u)

    const ambiguous = await h.tool.execute({ action: "get", id: "trg-" }, CTX)
    assert.equal(ambiguous.ok, true)
    assert.equal(parse(await h.tool.execute({ action: "list" }, CTX)).total, 1)
    assert.equal(h.notifications(), 1)
  } finally {
    h.close()
  }
})

test("trigger_manage create validates fields, resolves role names and ids, and returns next runs", async () => {
  const h = harness()
  try {
    const role = await h.roles.createRole({ name: "trigger-role", description: "role for trigger" })
    const byName = await createToolTrigger(h, {
      name: "by name",
      template: template({ role: role.name, repo: "/root/code/ctrl" }),
      overlap: "allow",
      catchUp: "once_within",
      graceMs: 600000,
      maxRunsPerDay: 5,
      notifyFailures: false,
      enabled: true,
    })
    assert.equal(byName.trigger.template.role, role.name)
    assert.equal(byName.trigger.overlap, "allow")
    assert.equal(byName.trigger.catchUp, "once_within")
    assert.equal(byName.trigger.graceMs, 600000)
    assert.equal(byName.trigger.maxRunsPerDay, 5)
    assert.equal(byName.trigger.notifyFailures, false)
    assert.equal(byName.trigger.template.repo, "/root/code/ctrl")
    assert.equal(byName.trigger.createdBy, "main")
    const byId = await createToolTrigger(h, { name: "by id", template: template({ role: role.id }) })
    assert.equal(byId.trigger.template.role, role.id)

    const missingTemplate = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" } }, CTX)
    assert.equal(missingTemplate.ok, false)
    assert.match(missingTemplate.output, /template is required/u)
    assert.match(missingTemplate.output, /fix:/u)

    const badSchedule = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "cron", expr: "bad" }, template: template() }, CTX)
    assert.equal(badSchedule.ok, false)
    assert.match(badSchedule.output, /invalid cron expression/u)
    assert.match(badSchedule.output, /action="preview"/u)

    const badTimezone = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, timezone: "Mars/Olympus", template: template() }, CTX)
    assert.equal(badTimezone.ok, false)
    assert.match(badTimezone.output, /invalid timezone/u)
    assert.match(badTimezone.output, /fix:/u)

    const badStages = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, template: template({ stages: ["only"] }) }, CTX)
    assert.equal(badStages.ok, false)
    assert.match(badStages.output, /stages|stage/u)

    const badRole = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, template: template({ role: "missing-role" }) }, CTX)
    assert.equal(badRole.ok, false)
    assert.match(badRole.output, /role not found/u)
    assert.match(badRole.output, /role_capability/u)

    const unknownTemplateField = await h.tool.execute(
      { action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, template: template({ extra: true }) },
      CTX,
    )
    assert.equal(unknownTemplateField.ok, false)
    assert.match(unknownTemplateField.output, /template has unexpected field/u)

    const unknownTopLevel = await h.tool.execute({ action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, template: template(), bogus: 1 }, CTX)
    assert.equal(unknownTopLevel.ok, false)
    assert.match(unknownTopLevel.output, /unexpected parameter/u)

    const mixedAction = await h.tool.execute({ action: "pause", id: byName.trigger.id, name: "nope" }, CTX)
    assert.equal(mixedAction.ok, false)
    assert.match(mixedAction.output, /does not accept parameter/u)
    assert.match(mixedAction.output, /fix:/u)

    const unknownAction = await h.tool.execute({ action: "explode" }, CTX)
    assert.equal(unknownAction.ok, false)
    assert.match(unknownAction.output, /action must be one of/u)

    const noAction = await h.tool.execute({}, CTX)
    assert.equal(noAction.ok, false)
    assert.match(noAction.output, /action is required/u)
    assert.match(noAction.output, /fix:/u)
  } finally {
    h.close()
  }
})

test("trigger_manage update patches only provided fields and never touches other triggers", async () => {
  const h = harness()
  try {
    const first = await createToolTrigger(h, { name: "first" })
    const second = await createToolTrigger(h, { name: "second", schedule: { kind: "every", expr: "every 1h" } })
    const secondBefore = parse(await h.tool.execute({ action: "get", id: second.trigger.id }, CTX)).trigger
    const updated = parse(
      await h.tool.execute(
        {
          action: "update",
          id: first.trigger.id,
          name: "renamed",
          schedule: { expr: "0 10 * * *" },
          template: { stages: ["新阶段", "收尾阶段"] },
          maxRunsPerDay: 4,
        },
        CTX,
      ),
    )
    assert.equal(updated.updated, true)
    assert.equal(updated.trigger.id, first.trigger.id)
    assert.equal(updated.trigger.name, "renamed")
    assert.equal(updated.trigger.kind, "cron")
    assert.equal(updated.trigger.expr, "0 10 * * *")
    assert.equal(updated.trigger.nextRunAt, "2026-03-02T02:00:00.000Z")
    assert.equal(updated.trigger.template.title, "每日日程提醒")
    assert.equal(updated.trigger.template.goal, "读取今日日程并提醒")
    assert.deepEqual(updated.trigger.template.stages, ["新阶段", "收尾阶段"])
    assert.equal(updated.trigger.maxRunsPerDay, 4)
    assert.equal(updated.trigger.overlap, "skip")
    assert.equal(updated.preview.nextRuns.length, 3)
    const secondAfter = parse(await h.tool.execute({ action: "get", id: second.trigger.id }, CTX)).trigger
    assert.deepEqual(secondAfter, secondBefore)

    const noFields = await h.tool.execute({ action: "update", id: first.trigger.id }, CTX)
    assert.equal(noFields.ok, false)
    assert.match(noFields.output, /at least one field/u)
    assert.match(noFields.output, /fix:/u)

    const badField = await h.tool.execute({ action: "update", id: first.trigger.id, query: "nope" }, CTX)
    assert.equal(badField.ok, false)
    assert.match(badField.output, /does not accept parameter/u)

    const missing = await h.tool.execute({ action: "update", id: "trg-missing", name: "x" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /trigger not found/u)
    assert.match(missing.output, /fix:/u)

    const clearedTimezone = parse(await h.tool.execute({ action: "update", id: first.trigger.id, timezone: "" }, CTX))
    assert.equal(clearedTimezone.trigger.timezoneInherited, true)
    assert.equal(clearedTimezone.trigger.timezone, "Asia/Shanghai")
  } finally {
    h.close()
  }
})

test("trigger_manage pause, resume, run, runs and delete follow the service rules", async () => {
  const h = harness()
  try {
    const created = await createToolTrigger(h, { name: "ops" })
    const id = created.trigger.id as string
    const paused = parse(await h.tool.execute({ action: "pause", id }, CTX))
    assert.equal(paused.paused, true)
    assert.equal(paused.enabled, false)
    const resumed = parse(await h.tool.execute({ action: "resume", id }, CTX))
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.enabled, true)
    assert.equal(resumed.nextRunAt, "2026-03-02T01:00:00.000Z")

    h.setPaused(true)
    const blocked = await h.tool.execute({ action: "run", id }, CTX)
    assert.equal(blocked.ok, false)
    assert.match(blocked.output, /triggers are paused/u)
    assert.match(blocked.output, /fix:/u)
    h.setPaused(false)

    const ran = parse(await h.tool.execute({ action: "run", id }, CTX))
    assert.equal(ran.ran, true)
    assert.equal(ran.outcome, "created")
    assert.equal(ran.run.manual, true)
    assert.equal(ran.run.status, "created")
    assert.equal(ran.run.focusId, "foc-1")
    assert.equal(h.opened.length, 1)
    assert.equal(h.opened[0]?.triggerId, id)

    const ranAgain = parse(await h.tool.execute({ action: "run", id }, CTX))
    assert.equal(ranAgain.outcome, "skipped")
    assert.equal(ranAgain.run.status, "skipped")
    assert.equal(ranAgain.run.focusId, null)
    assert.equal(h.opened.length, 1)

    const runs = parse(await h.tool.execute({ action: "runs", id, limit: 1 }, CTX))
    assert.equal(runs.runs.length, 1)
    assert.equal(runs.hasMore, true)
    assert.equal(runs.total, 2)
    assert.equal(runs.nextCursor, runs.runs[0].id)
    const next = parse(await h.tool.execute({ action: "runs", id, limit: 1, cursor: runs.nextCursor }, CTX))
    assert.equal(next.runs.length, 1)
    assert.notEqual(next.runs[0].id, runs.runs[0].id)
    assert.equal(next.hasMore, false)
    const failed = parse(await h.tool.execute({ action: "runs", id, status: "failed" }, CTX))
    assert.equal(failed.runs.length, 0)
    const badCursor = await h.tool.execute({ action: "runs", id, cursor: "run-missing" }, CTX)
    assert.equal(badCursor.ok, false)
    assert.match(badCursor.output, /cursor not found/u)
    assert.match(badCursor.output, /fix:/u)

    const deleteByName = await h.tool.execute({ action: "delete", id: "ops" }, CTX)
    assert.equal(deleteByName.ok, false)
    assert.match(deleteByName.output, /trigger not found by exact id/u)
    assert.match(deleteByName.output, /exact full trigger id/u)
    const deleteByPrefix = await h.tool.execute({ action: "delete", id: id.slice(0, 12) }, CTX)
    assert.equal(deleteByPrefix.ok, false)
    assert.match(deleteByPrefix.output, /exact full trigger id/u)

    const deleted = parse(await h.tool.execute({ action: "delete", id }, CTX))
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.id, id)
    assert.equal(deleted.name, "ops")
    const gone = await h.tool.execute({ action: "get", id }, CTX)
    assert.equal(gone.ok, false)
    assert.equal(parse(await h.tool.execute({ action: "list" }, CTX)).total, 0)
  } finally {
    h.close()
  }
})

test("trigger_manage degrades cleanly when the trigger runtime is not wired", async () => {
  const tool = createMainTriggerTool(undefined)
  for (const args of [{ action: "list" }, { action: "get", id: "trg-1" }, { action: "create", name: "x", schedule: { kind: "every", expr: "every 1h" }, template: template() }]) {
    const result = await tool.execute(args, CTX)
    assert.equal(result.ok, false)
    assert.match(result.output, /trigger runtime is unavailable/u)
    assert.match(result.output, /fix:/u)
  }
  const bad = await tool.execute({ action: "nope" }, CTX)
  assert.equal(bad.ok, false)
  assert.match(bad.output, /action must be one of/u)
})

test("trigger_manage exposes precheck schema and validates create/update/run behavior", async () => {
  const tool = createMainTriggerTool(undefined)
  const props = tool.parameters.properties as Record<string, Record<string, any>>
  const templateProps = props.template?.properties as Record<string, any>
  assert.ok(templateProps?.precheck !== undefined, "template schema exposes precheck")
  assert.deepEqual(templateProps.precheck.properties.onError.enum, ["run", "fail"])
  assert.match(tool.description, /precheck/u)
  const h = harness()
  try {
    const created = await createToolTrigger(h, {
      name: "precheck tool",
      template: template({ precheck: { command: "exit 10", timeoutMs: 800, onError: "run" } }),
    })
    assert.deepEqual(created.trigger.template.precheck, { command: "exit 10", timeoutMs: 800, onError: "run" })
    const ran = parse(await h.tool.execute({ action: "run", id: created.trigger.id }, CTX))
    assert.equal(ran.outcome, "skipped")
    assert.equal(ran.run.status, "skipped")
    assert.equal(ran.run.skipReason, "precheck: precheck_skip")
    assert.equal(h.opened.length, 0)
    const runs = parse(await h.tool.execute({ action: "runs", id: created.trigger.id, status: "skipped" }, CTX))
    assert.equal(runs.runs.length, 1)
    const patched = parse(await h.tool.execute({ action: "update", id: created.trigger.id, template: { precheck: null } }, CTX))
    assert.equal(patched.trigger.template.precheck, undefined)
    const invalid = await h.tool.execute(
      { action: "create", name: "bad precheck", schedule: { kind: "every", expr: "every 1h" }, template: template({ precheck: { command: "true", timeoutMs: 10 } }) },
      CTX,
    )
    assert.equal(invalid.ok, false)
    assert.match(invalid.output, /precheck/u)
    assert.match(invalid.output, /fix:/u)
  } finally {
    h.close()
  }
})
