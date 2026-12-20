import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ToolContext } from "../../src/engine/types.ts"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createMainRoleCapabilityTools } from "../../src/focus/main-role-capability-tools.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import type { FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { createTools } from "../../src/tools/index.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  roles: ReturnType<typeof createRoleService>
  capabilities: ReturnType<typeof createCapabilityService>
  specs: FocusActorSpec[]
  notices: FocusNotice[]
  home: string
  config: ReturnType<typeof resolveFocusPiConfig>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-role-"))
  const config = resolveFocusPiConfig({ ctrlRoot: home, env: {} })
  ensureCtrlPiAgentDir(config)
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const specs: FocusActorSpec[] = []
  const originalOpen = runtime.open.bind(runtime)
  runtime.open = async (spec: FocusActorSpec) => {
    specs.push(spec)
    return await originalOpen(spec)
  }
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  const roles = createRoleService({ db, config })
  const capabilities = createCapabilityService({ db, config })
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  return {
    db,
    service,
    runtime,
    roles,
    capabilities,
    specs,
    notices,
    home,
    config,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

async function createReviewRole(h: Harness) {
  return await h.roles.createRole({
    name: "reviewer",
    description: "reviews changes",
    systemPrompt: "  只做审查，先给证据。  ",
    skills: [],
    mcpServers: [],
    extensions: [],
  })
}

test("focus_open with a role id snapshots the role and appends its prompt after the Focus protocol", async () => {
  const h = harness()
  try {
    const role = await createReviewRole(h)
    assert.equal(role.name, "reviewer")
    const focus = await h.service.openFocus({
      title: "review with role",
      goal: "review the change",
      stages: ["调研", "实现"],
      role: role.id,
    })
    assert.equal(focus.roleId, role.id)
    assert.equal(focus.roleName, role.name)
    assert.deepEqual(focus.roleSnapshot, { ...role, capabilities: [] })
    assert.equal(focus.roleSnapshot?.systemPrompt, "只做审查，先给证据。")
    const stored = getActorFocus(h.db, focus.id)
    assert.equal(stored?.roleId, role.id)
    assert.equal(stored?.roleName, role.name)
    assert.deepEqual(stored?.roleSnapshot, focus.roleSnapshot)
    const spec = h.specs.find((item) => item.focusId === focus.id)
    assert.ok(spec !== undefined)
    assert.deepEqual(spec.role, focus.roleSnapshot)
    const withoutRole = buildFocusSystemPrompt({ ...focus, roleSnapshot: undefined })
    assert.ok(spec.systemPrompt !== undefined)
    assert.ok(spec.systemPrompt.startsWith(`${withoutRole}\n\n[角色指令：reviewer]\n`))
    assert.equal(spec.systemPrompt, `${withoutRole}\n\n[角色指令：reviewer]\n只做审查，先给证据。`)
    assert.ok(spec.systemPrompt.endsWith("[角色指令：reviewer]\n只做审查，先给证据。"))
  } finally {
    h.close()
  }
})

test("focus_open resolves a role by name and rejects an unknown role without creating a focus", async () => {
  const h = harness()
  try {
    const role = await createReviewRole(h)
    const byName = await h.service.openFocus({
      title: "by role name",
      goal: "use name",
      stages: ["调研", "实现"],
      role: "reviewer",
    })
    assert.equal(byName.roleId, role.id)
    assert.equal(byName.roleName, "reviewer")
    const before = h.service.inspectFocus().length
    await assert.rejects(
      () =>
        h.service.openFocus({
          title: "missing role",
          goal: "must fail",
          stages: ["调研", "实现"],
          role: "ghost-role",
        }),
      /role not found: ghost-role/u,
    )
    assert.equal(h.service.inspectFocus().length, before)
    const rows = h.db.prepare("SELECT count(*) AS n FROM focus WHERE title = ?").get("missing role") as { n: number }
    assert.equal(Number(rows.n), 0)
    assert.equal(h.notices.some((item) => item.kind === "opened" && item.text.includes("missing role")), false)
  } finally {
    h.close()
  }
})

test("a focus keeps its role snapshot after the role is updated or deleted and on reopen", async () => {
  const h = harness()
  try {
    const role = await createReviewRole(h)
    const focus = await h.service.openFocus({
      title: "snapshot isolation",
      goal: "keep the snapshot",
      stages: ["调研", "实现"],
      role: role.id,
    })
    const updated = await h.roles.updateRole(role.id, {
      name: "renamed",
      systemPrompt: "新的角色指令",
    })
    assert.equal(updated.name, "renamed")
    const stored = getActorFocus(h.db, focus.id)
    assert.equal(stored?.roleName, "reviewer")
    assert.equal(stored?.roleSnapshot?.name, "reviewer")
    assert.equal(stored?.roleSnapshot?.systemPrompt, "只做审查，先给证据。")
    const prompt = buildFocusSystemPrompt(stored)
    assert.ok(prompt.includes("[角色指令：reviewer]\n只做审查，先给证据。"))
    assert.equal(prompt.includes("新的角色指令"), false)
    h.runtime.simulateRestart()
    const reopened = await h.service.sendMessage({
      focusId: focus.id,
      sender: "main",
      text: "continue with the same role",
      reopen: true,
    })
    assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error)
    const reopenedSpecs = h.specs.filter((item) => item.focusId === focus.id)
    const lastSpec = reopenedSpecs.at(-1)
    assert.ok(lastSpec !== undefined)
    assert.equal(lastSpec.role?.name, "reviewer")
    assert.equal(lastSpec.role?.systemPrompt, "只做审查，先给证据。")
    assert.ok(lastSpec.systemPrompt?.endsWith("[角色指令：reviewer]\n只做审查，先给证据。"))
    await h.roles.deleteRole(role.id)
    assert.equal(h.roles.getRole(role.id), undefined)
    assert.ok(h.service.inspectFocus(focus.id) !== undefined)
    h.runtime.simulateRestart()
    const reopenedAfterDelete = await h.service.sendMessage({
      focusId: focus.id,
      sender: "main",
      text: "continue after delete",
      reopen: true,
    })
    assert.equal(reopenedAfterDelete.ok, true, reopenedAfterDelete.ok ? "" : reopenedAfterDelete.error)
    const afterDeleteSpec = h.specs.filter((item) => item.focusId === focus.id).at(-1)
    assert.equal(afterDeleteSpec?.role?.name, "reviewer")
    assert.equal(afterDeleteSpec?.role?.systemPrompt, "只做审查，先给证据。")
    await assert.rejects(
      () =>
        h.service.openFocus({
          title: "old role",
          goal: "must fail",
          stages: ["调研", "实现"],
          role: role.id,
        }),
      /role not found/u,
    )
  } finally {
    h.close()
  }
})

test("focus_inspect exposes roleId and roleName but not the role snapshot prompt", async () => {
  const h = harness()
  try {
    const role = await createReviewRole(h)
    const focus = await h.service.openFocus({
      title: "inspect role",
      goal: "show role metadata",
      stages: ["调研", "实现"],
      role: role.id,
    })
    const view = h.service.inspectFocus(focus.id)
    assert.ok(view !== undefined)
    assert.equal(view.roleId, role.id)
    assert.equal(view.roleName, "reviewer")
    assert.equal("roleSnapshot" in view, false)
    const json = JSON.stringify(view)
    assert.equal(json.includes("只做审查"), false)
    const tools = createMainFocusTools(h.service)
    const inspect = tools.find((item) => item.name === "focus_inspect")
    assert.ok(inspect !== undefined)
    const result = await inspect.execute({ focus_id: focus.id }, CTX)
    assert.equal(result.ok, true)
    const parsed = JSON.parse(result.output) as Record<string, unknown>
    assert.equal(parsed.roleId, role.id)
    assert.equal(parsed.roleName, "reviewer")
    assert.equal("roleSnapshot" in parsed, false)
    assert.equal(result.output.includes("只做审查"), false)
  } finally {
    h.close()
  }
})

test("a focus opened without a role keeps the unchanged protocol prompt and no role fields", async () => {
  const h = harness()
  try {
    const focus = await h.service.openFocus({
      title: "plain focus",
      goal: "no role here",
      stages: ["调研", "实现"],
    })
    assert.equal(focus.roleId, undefined)
    assert.equal(focus.roleName, undefined)
    assert.equal(focus.roleSnapshot, undefined)
    const spec = h.specs.find((item) => item.focusId === focus.id)
    assert.ok(spec !== undefined)
    assert.equal(spec.role, undefined)
    const expected = buildFocusSystemPrompt(focus)
    assert.equal(spec.systemPrompt, expected)
    assert.equal(expected.includes("[角色指令："), false)
    assert.equal(expected, buildFocusSystemPrompt({ ...focus, roleSnapshot: undefined }))
    const base = buildFocusSystemPrompt({ ...focus, stages: undefined, stageCurrent: undefined })
    assert.ok(base.startsWith("[Focus 角色协议 v2]\n执行协议："))
    assert.equal(base.includes("[角色指令："), false)
  } finally {
    h.close()
  }
})

test("focus_open tool validates role and forwards it to the actor service", async () => {
  const h = harness()
  try {
    const role = await createReviewRole(h)
    const open = createMainFocusTools(h.service).find((item) => item.name === "focus_open")
    assert.ok(open !== undefined)
    assert.equal(open.parameters.additionalProperties, false)
    const properties = open.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(properties.role?.type, "string")
    const empty = await open.execute({ title: "t", goal: "g", stages: ["调研", "实现"], role: "   " }, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /role must be a non-empty string/u)
    const nonString = await open.execute(
      { title: "t", goal: "g", stages: ["调研", "实现"], role: 3 },
      CTX,
    )
    assert.equal(nonString.ok, false)
    assert.match(nonString.output, /role must be a string/u)
    const nullRole = await open.execute(
      { title: "t", goal: "g", stages: ["调研", "实现"], role: null },
      CTX,
    )
    assert.equal(nullRole.ok, false)
    assert.match(nullRole.output, /role must be a string/u)
    const opened = await open.execute(
      { title: "tool role", goal: "g", stages: ["调研", "实现"], role: role.id },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const focusId = opened.output.match(/opened focus (\S+):/u)?.[1] ?? ""
    const stored = getActorFocus(h.db, focusId)
    assert.equal(stored?.roleId, role.id)
    assert.equal(stored?.roleName, "reviewer")
    const allowed = await open.execute(
      { title: "bad role", goal: "g", stages: ["调研", "实现"], role: "ghost-role" },
      CTX,
    )
    assert.equal(allowed.ok, false)
    assert.match(allowed.output, /role not found: ghost-role/u)
  } finally {
    h.close()
  }
})

test("role_capability tool creates, validates and lists roles from the control plane", async () => {
  const h = harness()
  try {
    const tools = createMainRoleCapabilityTools(h.capabilities, h.roles)
    assert.deepEqual(tools.map((tool) => tool.name), ["role_capability"])
    const tool = tools.find((candidate) => candidate.name === "role_capability")
    assert.ok(tool !== undefined)
    assert.equal(tool.parameters.additionalProperties, false)
    assert.notEqual(tool.parallel, true)
    const created = await tool.execute(
      {
        resource: "role",
        action: "create",
        name: "api-role",
        description: "from tool",
        systemPrompt: "工具创建的角色",
        skills: [],
        mcpServers: [],
        extensions: [],
      },
      CTX,
    )
    assert.equal(created.ok, true, created.output)
    const role = JSON.parse(created.output) as Record<string, unknown>
    assert.equal(role.name, "api-role")
    assert.equal(role.systemPrompt, "工具创建的角色")
    assert.equal(typeof role.id, "string")
    const unknownField = await tool.execute({ resource: "role", action: "create", name: "bad-extra", nope: true }, CTX)
    assert.equal(unknownField.ok, false)
    assert.match(unknownField.output, /nope|unknown|unexpected/u)
    const badSkill = await tool.execute(
      { resource: "role", action: "create", name: "bad-skill", skills: ["ghost-skill"] },
      CTX,
    )
    assert.equal(badSkill.ok, false)
    const badMcp = await tool.execute(
      { resource: "role", action: "create", name: "bad-mcp", mcpServers: ["ghost-mcp"] },
      CTX,
    )
    assert.equal(badMcp.ok, false)
    const badExtension = await tool.execute(
      { resource: "role", action: "create", name: "bad-ext", extensions: ["ghost-ext"] },
      CTX,
    )
    assert.equal(badExtension.ok, false)
    const duplicate = await tool.execute({ resource: "role", action: "create", name: "api-role" }, CTX)
    assert.equal(duplicate.ok, false)
    const listed = await tool.execute({ resource: "role", action: "list" }, CTX)
    assert.equal(listed.ok, true, listed.output)
    const parsed = JSON.parse(listed.output) as { roles: Array<Record<string, unknown>> }
    assert.ok(Array.isArray(parsed.roles))
    assert.ok(parsed.roles.some((entry) => entry.id === role.id && entry.name === "api-role"))
    const extra = await tool.execute({ resource: "role", action: "list", nope: 1 }, CTX)
    assert.equal(extra.ok, false)
    assert.match(extra.output, /unexpected parameter/u)
  } finally {
    h.close()
  }
})

test("createTools assembles role_capability and retires the old role and capability tools", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-role-tools-"))
  const config = resolveFocusPiConfig({ ctrlRoot: home, env: {} })
  ensureCtrlPiAgentDir(config)
  const index = createMemoryIndex({ agentHome: home, eventsFile: join(home, "events.jsonl") })
  try {
    const runner = new JobRunner({ agentHome: home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
      roleConfig: config,
    })
    const tool = tools.find((candidate) => candidate.name === "role_capability")
    assert.ok(tool !== undefined, "role_capability is assembled into the control plane")
    for (const name of [
      "role_list",
      "role_get",
      "role_create",
      "role_update",
      "role_delete",
      "capability_list",
      "capability_get",
      "capability_create",
      "capability_update",
      "capability_delete",
      "capability_probe",
    ]) {
      assert.equal(tools.some((candidate) => candidate.name === name), false, `${name} is retired from the control plane`)
    }
    const created = await tool.execute(
      { resource: "role", action: "create", name: "wired-role", systemPrompt: "wired prompt" },
      CTX,
    )
    assert.equal(created.ok, true, created.output)
    const role = JSON.parse(created.output) as { id: string; name: string }
    assert.equal(role.name, "wired-role")
    const listed = await tool.execute({ resource: "role", action: "list" }, CTX)
    assert.equal(listed.ok, true, listed.output)
    const parsed = JSON.parse(listed.output) as { roles: Array<{ id: string; name: string }> }
    assert.ok(parsed.roles.some((entry) => entry.id === role.id && entry.name === "wired-role"))
    const invalid = await tool.execute(
      { resource: "role", action: "create", name: "bad", skills: ["not-registered"] },
      CTX,
    )
    assert.equal(invalid.ok, false)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})
