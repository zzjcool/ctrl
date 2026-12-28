import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { RoleError, createRoleService } from "../../src/focus/roles.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import { MachineService } from "../../src/machines/service.ts"
import { createRemoteCodingToolDefinitions, remoteToolProfile } from "../../src/machines/remote-tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { defaultRoleMachinePolicy, roleTemplates } from "../../src/shared/machine-types.ts"
import { normalizeTriggerTemplate } from "../../src/triggers/model.ts"
import { createTriggerService } from "../../src/triggers/service.ts"
import type { TriggerServiceDeps } from "../../src/triggers/service-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

interface Harness {
  root: string
  localDir: string
  db: ReturnType<typeof openMemoryDb>
  machineService: MachineService
  roles: ReturnType<typeof createRoleService>
  capabilities: ReturnType<typeof createCapabilityService>
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  config: ReturnType<typeof resolveFocusPiConfig>
  close(): void
}

function harness(): Harness {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-role-machines-"))
  const localDir = path.join(root, "local")
  mkdirSync(localDir, { recursive: true })
  const config = resolveFocusPiConfig({ ctrlRoot: root, env: {} })
  ensureCtrlPiAgentDir(config)
  const db = openMemoryDb(":memory:")
  const machineService = new MachineService({ db, ctrlRoot: root })
  const roles = createRoleService({ db, config })
  const capabilities = createCapabilityService({ db, config })
  const runtime = new FakeFocusActorRuntime()
  const service = createFocusActorService({
    db,
    agentHome: root,
    defaultWorkspace: localDir,
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  return {
    root,
    localDir,
    db,
    machineService,
    roles,
    capabilities,
    service,
    runtime,
    config,
    close() {
      db.close()
      rmTreeSync(root)
    },
  }
}

async function addMachine(h: Harness, fixture: SshdFixture, name: string, root: string): Promise<string> {
  const workDir = path.join(h.root, `${name}-work`)
  const secondDir = path.join(h.root, `${name}-second`)
  mkdirSync(workDir, { recursive: true })
  mkdirSync(secondDir, { recursive: true })
  writeFileSync(path.join(workDir, "hello.txt"), `${name}-hello\n`)
  const machine = h.machineService.create({
    name,
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags: ["dev"],
    roots: [{ path: workDir, access: "rw" }, { path: secondDir, access: "rw" }],
    defaultRoot: workDir,
  })
  const id = String(machine.id)
  const tested = await h.machineService.test(id)
  await h.machineService.trust(id, { fingerprint: String(tested.fingerprint) })
  return id
}

function fullPolicy(remoteIds: string[]) {
  const base = defaultRoleMachinePolicy()
  return {
    ...base,
    machines: { mode: "selected" as const, ids: remoteIds, tags: [], default: "local" },
    tools: { ...base.tools, write: true, edit: true, bash: true },
    approval: { remoteBash: "allow" as const, remoteWrite: "allow" as const, machineManage: "deny" as const },
    limits: { bashTimeoutSec: 15, maxConcurrent: 2 },
  }
}

async function createBoundRole(h: Harness, name: string, machines: string[]) {
  return await h.roles.createRole({ name, workdir: "/srv/remote-only", machines })
}

async function runTool(
  defs: Array<{ name: string; execute: (...args: any[]) => Promise<unknown> }>,
  name: string,
  params: Record<string, unknown>,
  cwd: string,
): Promise<{ isError: boolean; text: string }> {
  const def = defs.find((entry) => entry.name === name)
  assert.ok(def)
  const raw = await def.execute(`call-${name}`, params, undefined, undefined, { cwd })
  const result = raw as { content?: Array<{ text?: string }>; isError?: boolean }
  return { isError: result.isError === true, text: (result.content ?? []).map((item) => item.text ?? "").join("\n") }
}

test("role machines multi-select validates, syncs legacy policy and keeps legacy roles", async () => {
  const h = harness()
  try {
    assert.ok(sshd)
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const plain = await h.roles.createRole({ name: "plain" })
    assert.equal(plain.machines, undefined)
    assert.equal(plain.machinePolicy, undefined)
    const legacyTemplate = roleTemplates().find((entry) => entry.id === "preset-remote-developer")
    assert.ok(legacyTemplate)
    const legacy = await h.roles.createRole({
      name: "legacy-tagged",
      machinePolicy: { ...legacyTemplate.machinePolicy, machines: { mode: "tagged", ids: [], tags: ["dev"], default: "local" } },
    })
    assert.equal(legacy.machines, undefined)
    assert.equal(legacy.machinePolicy?.machines.mode, "tagged")
    const bound = await h.roles.createRole({ name: "bound", workdir: "/srv/remote-only", machines: [m2, "local", m1, m2] })
    assert.deepEqual(bound.machines, ["local", m2, m1])
    assert.equal(bound.workdir, "/srv/remote-only")
    assert.equal(bound.machinePolicy?.machines.mode, "selected")
    assert.deepEqual(bound.machinePolicy?.machines.ids, [m2, m1])
    assert.equal(bound.machinePolicy?.machines.default, "local")
    const cleared = await h.roles.createRole({ name: "local-only-explicit", machines: [] })
    assert.deepEqual(cleared.machines, ["local"])
    assert.equal(cleared.machinePolicy, undefined)
    await assert.rejects(
      () => h.roles.createRole({ name: "bad-machine", machines: ["missing-machine"] }),
      (error: unknown) => error instanceof RoleError && error.status === 400 && /unknown machine/u.test(error.message),
    )
    await assert.rejects(
      () => h.roles.createRole({ name: "bad-list", machines: "local" }),
      (error: unknown) => error instanceof RoleError && error.status === 400 && /array/u.test(error.message),
    )
    const updated = await h.roles.updateRole(bound.id, { machines: ["local"] })
    assert.deepEqual(updated.machines, ["local"])
    assert.equal(updated.machinePolicy?.machines.mode, "local-only")
    assert.deepEqual(updated.machinePolicy?.machines.ids, [])
    const rebound = await h.roles.updateRole(bound.id, { machines: [m2] })
    assert.deepEqual(rebound.machines, ["local", m2])
    assert.deepEqual(rebound.machinePolicy?.machines.ids, [m2])
    const legacyPatched = await h.roles.updateRole(legacy.id, {
      machinePolicy: { ...legacy.machinePolicy, machines: { mode: "selected", ids: [m1], tags: [], default: "local" } },
    })
    assert.equal(legacyPatched.machines, undefined)
    assert.equal(legacyPatched.machinePolicy?.machines.mode, "selected")
    await assert.rejects(
      () => h.roles.updateRole(bound.id, { machines: ["ghost"] }),
      (error: unknown) => error instanceof RoleError && error.status === 400 && /unknown machine/u.test(error.message),
    )
  } finally {
    h.close()
  }
})

async function seedBindingScenario(h: Harness): Promise<{
  m1: string
  m2: string
  work1: string
  second1: string
  work2: string
  role: Awaited<ReturnType<typeof createBoundRole>>
}> {
  assert.ok(sshd)
  const m1 = await addMachine(h, sshd, "bind-a", h.root)
  const m2 = await addMachine(h, sshd, "bind-b", h.root)
  const work1 = path.join(h.root, "bind-a-work")
  const second1 = path.join(h.root, "bind-a-second")
  const work2 = path.join(h.root, "bind-b-work")
  const skill = await h.capabilities.createCapability({
    kind: "skill",
    content: ["---", "name: bind-skill", "description: Bound skill", "---", "Follow the bound skill"].join("\n"),
  })
  const mcp = await h.capabilities.createCapability({ kind: "mcp", name: "bind-mcp", config: { command: process.execPath } })
  const extFile = path.join(h.root, "bind-ext.mjs")
  writeFileSync(extFile, "export default function bindExt() {}\n")
  const extension = await h.capabilities.createCapability({ kind: "extension", name: "bind-ext", path: extFile })
  assert.equal(skill.kind, "skill")
  assert.equal(mcp.kind, "mcp")
  assert.equal(extension.kind, "extension")
  const role = await h.roles.createRole({
    name: "bind-role",
    systemPrompt: "绑定角色提示",
    workdir: "/srv/remote-only",
    machines: [m1, m2],
    machinePolicy: fullPolicy([m1, m2]),
    skills: ["bind-skill"],
    mcpServers: ["bind-mcp"],
    extensions: ["bind-ext"],
  })
  assert.deepEqual(role.machines, ["local", m1, m2])
  return { m1, m2, work1, second1, work2, role }
}

test("focus defaults explicit machine roles to local and snapshots capabilities", async () => {
  const h = harness()
  try {
    const seed = await seedBindingScenario(h)
    const localFocus = await h.service.openFocus({
      title: "default local",
      goal: "run locally by default",
      stages: ["执行", "验收"],
      role: seed.role.id,
    })
    assert.equal(localFocus.machineId, undefined)
    assert.equal(localFocus.cwd, h.localDir)
    assert.deepEqual(localFocus.roleSnapshot?.machines, ["local", seed.m1, seed.m2])
    assert.deepEqual((localFocus.roleSnapshot?.capabilities ?? []).map((entry) => entry.name).sort(), ["bind-ext", "bind-mcp", "bind-skill"])
    assert.match(buildFocusSystemPrompt(localFocus), /绑定角色提示/u)
    const remoteFocus = await h.service.openFocus({
      title: "remote one",
      goal: "run remotely on the bound machine",
      stages: ["执行", "验收"],
      role: seed.role.id,
      machine: seed.m1,
      cwd: seed.work1,
    })
    assert.equal(remoteFocus.machineId, seed.m1)
    assert.equal(remoteFocus.machineName, "bind-a")
    assert.equal(remoteFocus.cwd, seed.work1)
    assert.equal(remoteFocus.roleSnapshot?.machines?.includes(seed.m1), true)
    const fallbackCwd = await h.service.openFocus({
      title: "default remote cwd",
      goal: "use machine root",
      stages: ["执行", "验收"],
      role: seed.role.id,
      machine: seed.m1,
    })
    assert.equal(fallbackCwd.cwd, seed.work1)
    await assert.rejects(
      () => h.service.openFocus({ title: "outside cwd", goal: "bad cwd", stages: ["执行", "验收"], role: seed.role.id, machine: seed.m1, cwd: h.root }),
      /roots|root|PATH/u,
    )
    const onlyOne = await h.roles.createRole({ name: "only-m1", machines: [seed.m1], machinePolicy: fullPolicy([seed.m1]) })
    await assert.rejects(
      () => h.service.openFocus({ title: "unbound", goal: "unbound machine", stages: ["执行", "验收"], role: onlyOne.id, machine: seed.m2, cwd: seed.work2 }),
      /PERMISSION_DENIED|not bound|not allowed/u,
    )
    const legacyLocal = await h.roles.createRole({ name: "legacy-local", workdir: h.localDir })
    await assert.rejects(
      () => h.service.openFocus({ title: "legacy remote", goal: "legacy rejects remote", stages: ["执行", "验收"], role: legacyLocal.id, machine: seed.m1, cwd: seed.work1 }),
      /PERMISSION_DENIED|not allowed/u,
    )
  } finally {
    h.close()
  }
})

async function assertSnapshottedRemoteExecution(
  h: Harness,
  seed: { m1: string; m2: string; work1: string; work2: string; role: { id: string } },
  focusId: string,
): Promise<void> {
  assert.equal(remoteToolProfile({
    machineId: seed.m1,
    roleId: seed.role.id,
    focusId,
    cwd: seed.work1,
    ctrlRoot: h.root,
    db: h.db,
  }).allowedCoding.includes("bash"), true)
  assert.equal(remoteToolProfile({
    machineId: seed.m2,
    roleId: seed.role.id,
    focusId,
    cwd: seed.work2,
    ctrlRoot: h.root,
    db: h.db,
  }).machineAllowed, false)
  const pi = await import("@earendil-works/pi-coding-agent")
  const defs = createRemoteCodingToolDefinitions(pi, {
    machineId: seed.m1,
    roleId: seed.role.id,
    focusId,
    cwd: seed.work1,
    ctrlRoot: h.root,
    db: h.db,
  })
  const bash = await runTool(defs, "bash", { command: "printf done > snapshot.txt" }, seed.work1)
  assert.equal(bash.isError, false, bash.text)
  assert.equal(readFileSync(path.join(seed.work1, "snapshot.txt"), "utf8"), "done")
  assert.equal(existsSync(path.join(seed.work2, "snapshot.txt")), false)
}

test("existing focus keeps snapshotted machine and cwd roots after role edits", async () => {
  const h = harness()
  try {
    const seed = await seedBindingScenario(h)
    const remoteFocus = await h.service.openFocus({
      title: "remote one",
      goal: "run remotely on the bound machine",
      stages: ["执行", "验收"],
      role: seed.role.id,
      machine: seed.m1,
      cwd: seed.work1,
    })
    const updatedRole = await h.roles.updateRole(seed.role.id, {
      name: "renamed-role",
      workdir: seed.work2,
      machines: [seed.m2],
      machinePolicy: {
        ...fullPolicy([seed.m2]),
        tools: { ...fullPolicy([seed.m2]).tools, write: false, edit: false, bash: false },
        approval: { remoteBash: "deny", remoteWrite: "deny", machineManage: "deny" },
      },
    })
    assert.deepEqual(updatedRole.machines, ["local", seed.m2])
    const unchanged = getActorFocus(h.db, remoteFocus.id)
    assert.ok(unchanged)
    assert.equal(unchanged.roleName, "bind-role")
    assert.equal(unchanged.roleSnapshot?.name, "bind-role")
    assert.equal(unchanged.roleSnapshot?.workdir, "/srv/remote-only")
    assert.equal(unchanged.roleSnapshot?.machines?.includes(seed.m1), true)
    assert.equal(unchanged.machineId, seed.m1)
    assert.equal(unchanged.cwd, seed.work1)
    await assertSnapshottedRemoteExecution(h, seed, remoteFocus.id)
    await assert.rejects(
      () => h.service.openFocus({ title: "old machine", goal: "denied after edit", stages: ["执行", "验收"], role: seed.role.id, machine: seed.m1, cwd: seed.work1 }),
      /PERMISSION_DENIED|not bound|not allowed/u,
    )
    const newRemote = await h.service.openFocus({
      title: "new machine",
      goal: "allowed after edit",
      stages: ["执行", "验收"],
      role: seed.role.id,
      machine: seed.m2,
      cwd: seed.work2,
    })
    assert.equal(newRemote.machineId, seed.m2)
    assert.deepEqual(newRemote.roleSnapshot?.machines, ["local", seed.m2])
    assert.equal(newRemote.roleSnapshot?.machinePolicy?.tools.bash, false)
    const moved = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: seed.second1 })
    assert.equal(moved.ok, true)
    assert.equal(moved.ok && moved.focus.cwd, seed.second1)
    const refused = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: seed.work2 })
    assert.equal(refused.ok, false)
    assert.match(!refused.ok ? refused.error : "", /roots|within/u)
    assert.equal(getActorFocus(h.db, remoteFocus.id)?.cwd, seed.second1)
  } finally {
    h.close()
  }
})

test("trigger templates validate and pass machine binding into focus creation", async () => {
  assert.ok(sshd)
  const h = harness()
  const opened: Array<Record<string, unknown>> = []
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const role = await h.roles.createRole({ name: "trigger-role", machines: [m1], machinePolicy: fullPolicy([m1]) })
    const base = { title: "定时焦点", goal: "巡检", stages: ["执行", "验收"], checks: [], deployRequired: false }
    const normalized = normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m1 })
    assert.equal(normalized.machine, m1)
    assert.equal(normalizeTriggerTemplate(h.db, base).machine, undefined)
    assert.throws(
      () => normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m2 }),
      /not allowed|not bound/u,
    )
    assert.throws(() => normalizeTriggerTemplate(h.db, { ...base, machine: m1 }), /requires template.role/u)
    let nowMs = Date.parse("2026-03-02T09:00:00.000Z")
    const deps: TriggerServiceDeps = {
      db: h.db,
      openFocus: async (input) => {
        opened.push(input as unknown as Record<string, unknown>)
        return createActorFocus(h.db, {
          id: `foc-trigger-${opened.length}`,
          title: input.title,
          goal: input.goal,
          stages: input.stages,
          checks: input.checks,
          deployRequired: input.deployRequired,
          cwd: input.cwd ?? h.localDir,
          sessionDir: path.join(h.root, `trigger-${opened.length}`),
          ...(input.machine === undefined ? {} : { machineId: input.machine }),
          now: new Date(nowMs).toISOString(),
        })
      },
      notify: () => {},
      getGlobalTimeZone: () => "UTC",
      isPaused: () => false,
      onChange: () => {},
      now: () => new Date(nowMs),
      log: () => {},
    }
    const service = createTriggerService(deps)
    const created = await service.createTrigger({
      name: "machine-trigger",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: { ...base, role: role.id, machine: m1 },
    }, "human")
    const run = await service.runNow(created.id)
    assert.equal(run.outcome, "created")
    assert.equal(opened.length, 1)
    assert.equal(opened[0].role, role.id)
    assert.equal(opened[0].machine, m1)
    await assert.rejects(
      () => service.createTrigger({
        name: "bad-trigger",
        kind: "every",
        expr: "every 1h",
        timezone: "UTC",
        template: { ...base, role: role.id, machine: m2 },
      }, "human"),
      /not allowed|not bound/u,
    )
    await assert.rejects(
      () => service.createTrigger({
        name: "bad-cwd-trigger",
        kind: "every",
        expr: "every 1h",
        timezone: "UTC",
        template: { ...base, role: role.id, machine: m1, cwd: h.root },
      }, "human"),
      /roots|allowed|not bound/u,
    )
  } finally {
    h.close()
  }
})
