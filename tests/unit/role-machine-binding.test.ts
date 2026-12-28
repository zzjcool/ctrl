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
import { createRemoteCodingToolDefinitions, remoteToolProfile, REMOTE_CODING_TOOLS } from "../../src/machines/remote-tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { roleTemplates } from "../../src/shared/machine-types.ts"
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
  })
  const id = String(machine.id)
  const tested = await h.machineService.test(id)
  await h.machineService.trust(id, { fingerprint: String(tested.fingerprint) })
  return id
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

test("role machines binding validates, normalizes and rejects legacy machine policies", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const plain = await h.roles.createRole({ name: "plain" })
    assert.equal(plain.machines, undefined)
    assert.equal("machinePolicy" in plain, false)
    await assert.rejects(
      () => h.roles.createRole({
        name: "retired-policy",
        machinePolicy: { version: 1, machines: { mode: "tagged", ids: [], tags: ["dev"], default: "local" } },
      }),
      (error: unknown) =>
        error instanceof RoleError &&
        error.status === 400 &&
        error.message === "machinePolicy is retired; bind machines with machines; Focus Agent tools are unified",
    )
    const bound = await h.roles.createRole({ name: "bound", workdir: "/srv/remote-only", machines: [m2, "local", m1, m2] })
    assert.deepEqual(bound.machines, ["local", m2, m1])
    assert.equal(bound.workdir, "/srv/remote-only")
    assert.equal("machinePolicy" in bound, false)
    const cleared = await h.roles.createRole({ name: "local-only-explicit", machines: [] })
    assert.deepEqual(cleared.machines, ["local"])
    assert.equal("machinePolicy" in cleared, false)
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
    assert.equal("machinePolicy" in updated, false)
    const rebound = await h.roles.updateRole(bound.id, { machines: [m2] })
    assert.deepEqual(rebound.machines, ["local", m2])
    assert.equal("machinePolicy" in rebound, false)
    await assert.rejects(
      () => h.roles.updateRole(bound.id, {
        machinePolicy: { version: 1, machines: { mode: "selected", ids: [m1], tags: [], default: "local" } },
      }),
      (error: unknown) =>
        error instanceof RoleError &&
        error.status === 400 &&
        error.message === "machinePolicy is retired; bind machines with machines; Focus Agent tools are unified",
    )
    await assert.rejects(
      () => h.roles.updateRole(bound.id, { machines: ["ghost"] }),
      (error: unknown) => error instanceof RoleError && error.status === 400 && /unknown machine/u.test(error.message),
    )
  } finally {
    h.close()
  }
})

test("bound roles get all remote tools regardless prompt while unbound, disabled and restricted machines are rejected", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const work1 = path.join(h.root, "bind-a-work")
    const inspectorTemplate = roleTemplates().find((entry) => entry.id === "preset-read-only-inspector")
    assert.ok(inspectorTemplate)
    assert.equal("machinePolicy" in inspectorTemplate, false)
    const inspector = await h.roles.createRole({
      name: "inspector-bound",
      systemPrompt: inspectorTemplate.systemPrompt,
      workdir: work1,
      machines: [m1],
    })
    assert.deepEqual(inspector.machines, ["local", m1])
    const plain = await h.roles.createRole({ name: "plain-bound", workdir: work1, machines: [m1] })
    const pi = await import("@earendil-works/pi-coding-agent")
    for (const roleId of [inspector.id, plain.id]) {
      const profile = remoteToolProfile({ machineId: m1, roleId, cwd: work1, ctrlRoot: h.root, db: h.db })
      assert.equal(profile.machineAllowed, true)
      assert.equal(profile.codemode, true)
      assert.deepEqual(profile.allowedCoding, [...REMOTE_CODING_TOOLS])
      const defs = createRemoteCodingToolDefinitions(pi, { machineId: m1, roleId, cwd: work1, ctrlRoot: h.root, db: h.db })
      assert.deepEqual(defs.map((def) => def.name).sort(), [...REMOTE_CODING_TOOLS].sort())
    }
    const localOnly = await h.roles.createRole({ name: "local-only-role", workdir: h.localDir })
    const localProfile = remoteToolProfile({ machineId: m1, roleId: localOnly.id, cwd: work1, ctrlRoot: h.root, db: h.db })
    assert.equal(localProfile.machineAllowed, false)
    assert.equal(localProfile.codemode, false)
    assert.deepEqual(localProfile.allowedCoding, [])
    const localDefs = createRemoteCodingToolDefinitions(pi, { machineId: m1, roleId: localOnly.id, cwd: work1, ctrlRoot: h.root, db: h.db })
    assert.equal(localDefs.length, 0)
    await assert.rejects(
      () => h.service.openFocus({ title: "local role remote", goal: "local role cannot open remote", stages: ["执行", "验收"], role: localOnly.id, machine: m1, cwd: work1 }),
      /PERMISSION_DENIED|not bound|not allowed/u,
    )
    h.machineService.update(m1, { disabled: true })
    const disabledProfile = remoteToolProfile({ machineId: m1, roleId: inspector.id, cwd: work1, ctrlRoot: h.root, db: h.db })
    assert.equal(disabledProfile.machineAllowed, false)
    assert.deepEqual(disabledProfile.allowedCoding, [])
    await assert.rejects(
      () => h.service.openFocus({ title: "disabled machine", goal: "disabled machine rejects focus", stages: ["执行", "验收"], role: inspector.id, machine: m1, cwd: work1 }),
      /MACHINE_DISABLED/u,
    )
    h.machineService.update(m1, { disabled: false })
    const other = await h.roles.createRole({ name: "other-role", workdir: work1, machines: [m2] })
    h.machineService.update(m1, { allowedRoleIds: [other.id] })
    const restrictedProfile = remoteToolProfile({ machineId: m1, roleId: inspector.id, cwd: work1, ctrlRoot: h.root, db: h.db })
    assert.equal(restrictedProfile.machineAllowed, false)
    await assert.rejects(
      () => h.service.openFocus({ title: "restricted machine", goal: "allowedRoleIds rejects focus", stages: ["执行", "验收"], role: inspector.id, machine: m1, cwd: work1 }),
      /PERMISSION_DENIED.*allowedRoleIds/u,
    )
    h.machineService.update(m1, { allowedRoleIds: [inspector.id] })
    const allowed = await h.service.openFocus({ title: "allowed machine", goal: "allowedRoleIds permits focus", stages: ["执行", "验收"], role: inspector.id, machine: m1, cwd: work1 })
    assert.equal(allowed.machineId, m1)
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
    skills: ["bind-skill"],
    mcpServers: ["bind-mcp"],
    extensions: ["bind-ext"],
  })
  assert.deepEqual(role.machines, ["local", m1, m2])
  return { m1, m2, work1, second1, work2, role }
}

test("focus defaults explicit machine roles to local and snapshots capabilities", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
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
    await assert.rejects(
      () => h.service.openFocus({
        title: "missing role workdir cwd",
        goal: "role workdir must exist on the remote host",
        stages: ["执行", "验收"],
        role: seed.role.id,
        machine: seed.m1,
      }),
      /ROOT_NOT_FOUND.*remote working directory does not exist/u,
    )
    const noWorkdirRole = await h.roles.createRole({ name: "no-workdir", machines: [seed.m1] })
    const repoFallback = await h.service.openFocus({
      title: "repo fallback cwd",
      goal: "fall back to repo",
      stages: ["执行", "验收"],
      role: noWorkdirRole.id,
      machine: seed.m1,
      repo: seed.work1,
    })
    assert.equal(repoFallback.cwd, seed.work1)
    await assert.rejects(
      () => h.service.openFocus({ title: "missing cwd", goal: "no candidate", stages: ["执行", "验收"], role: noWorkdirRole.id, machine: seed.m1 }),
      /ROOT_NOT_FOUND: remote cwd is required for machine bind-a; enter an absolute working directory/u,
    )
    const outsideCwd = await h.service.openFocus({
      title: "outside cwd",
      goal: "arbitrary absolute dir is allowed over SSH",
      stages: ["执行", "验收"],
      role: seed.role.id,
      machine: seed.m1,
      cwd: h.root,
    })
    assert.equal(outsideCwd.cwd, h.root)
    await assert.rejects(
      () => h.service.openFocus({ title: "missing cwd path", goal: "bad cwd", stages: ["执行", "验收"], role: seed.role.id, machine: seed.m1, cwd: path.join(h.root, "missing") }),
      /ROOT_NOT_FOUND.*remote working directory does not exist/u,
    )
    await assert.rejects(
      () => h.service.openFocus({ title: "file cwd", goal: "bad cwd", stages: ["执行", "验收"], role: seed.role.id, machine: seed.m1, cwd: path.join(seed.work1, "hello.txt") }),
      /ROOT_NOT_FOUND.*remote working directory is not a directory/u,
    )
  } finally {
    h.close()
  }
})

test("explicit machine roles reject unbound machines and legacy local roles reject remote", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  try {
    const seed = await seedBindingScenario(h)
    const onlyOne = await h.roles.createRole({ name: "only-m1", machines: [seed.m1] })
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

test("existing focus keeps snapshotted machine and cwd after role edits", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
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
    })
    assert.deepEqual(updatedRole.machines, ["local", seed.m2])
    assert.equal("machinePolicy" in updatedRole, false)
    const unchanged = getActorFocus(h.db, remoteFocus.id)
    assert.ok(unchanged)
    assert.equal(unchanged.roleName, "bind-role")
    assert.equal(unchanged.roleSnapshot?.name, "bind-role")
    assert.equal(unchanged.roleSnapshot?.workdir, "/srv/remote-only")
    assert.deepEqual(unchanged.roleSnapshot?.machines, ["local", seed.m1, seed.m2])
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
    assert.equal("machinePolicy" in (newRemote.roleSnapshot ?? {}), false)
    const moved = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: seed.second1 })
    assert.equal(moved.ok, true)
    assert.equal(moved.ok && moved.focus.cwd, seed.second1)
    const movedElsewhere = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: seed.work2 })
    assert.equal(movedElsewhere.ok, true)
    assert.equal(movedElsewhere.ok && movedElsewhere.focus.cwd, seed.work2)
    const refused = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: path.join(h.root, "missing-cwd") })
    assert.equal(refused.ok, false)
    assert.match(!refused.ok ? refused.error : "", /ROOT_NOT_FOUND.*remote working directory does not exist/u)
    const notDir = await h.service.updateFocus({ focusId: remoteFocus.id, cwd: path.join(seed.work1, "hello.txt") })
    assert.equal(notDir.ok, false)
    assert.match(!notDir.ok ? notDir.error : "", /ROOT_NOT_FOUND.*remote working directory is not a directory/u)
    assert.equal(getActorFocus(h.db, remoteFocus.id)?.cwd, seed.work2)
  } finally {
    h.close()
  }
})

function triggerServiceFor(h: Harness, opened: Array<Record<string, unknown>>): ReturnType<typeof createTriggerService> {
  const nowMs = Date.parse("2026-03-02T09:00:00.000Z")
  const deps: TriggerServiceDeps = {
    db: h.db,
    ctrlRoot: h.root,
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
  return createTriggerService(deps)
}

test("trigger template normalization validates machine binding and cwd format", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const role = await h.roles.createRole({ name: "trigger-role", machines: [m1] })
    const base = { title: "定时焦点", goal: "巡检", stages: ["执行", "验收"], checks: [], deployRequired: false }
    const normalized = normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m1 })
    assert.equal(normalized.machine, m1)
    assert.equal(normalizeTriggerTemplate(h.db, base).machine, undefined)
    assert.throws(() => normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m2 }), /not allowed|not bound/u)
    assert.throws(() => normalizeTriggerTemplate(h.db, { ...base, machine: m1 }), /requires template.role/u)
    assert.throws(
      () => normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m1, cwd: "relative/path" }),
      /template.cwd invalid.*absolute remote path/u,
    )
    assert.equal(normalizeTriggerTemplate(h.db, { ...base, role: role.id, machine: m1, cwd: h.root }).cwd, h.root)
  } finally {
    h.close()
  }
})

test("trigger creation validates remote cwd over SSH and keeps machine explicit", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  const opened: Array<Record<string, unknown>> = []
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const work1 = path.join(h.root, "bind-a-work")
    const role = await h.roles.createRole({ name: "trigger-role", machines: [m1] })
    const roleWithWorkdir = await h.roles.createRole({ name: "trigger-workdir-role", workdir: work1, machines: [m1] })
    const defaultRemoteRole = await h.roles.createRole({
      name: "trigger-default-remote",
      workdir: work1,
      machines: [m1],
    })
    const base = { title: "定时焦点", goal: "巡检", stages: ["执行", "验收"], checks: [], deployRequired: false }
    const service = triggerServiceFor(h, opened)
    const created = await service.createTrigger({
      name: "machine-trigger",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: { ...base, role: role.id, machine: m1, cwd: work1 },
    }, "human")
    assert.equal(created.template.cwd, work1)
    const fallback = await service.createTrigger({
      name: "workdir-trigger",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: { ...base, role: roleWithWorkdir.id, machine: m1 },
    }, "human")
    assert.equal(fallback.template.cwd, undefined)
    const defaultMachine = await service.createTrigger({
      name: "default-machine-trigger",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: { ...base, role: defaultRemoteRole.id },
    }, "human")
    assert.equal(defaultMachine.template.machine, undefined)
    assert.equal(defaultMachine.template.cwd, undefined)
    await assert.rejects(
      () => service.createTrigger({
        name: "no-candidate-trigger",
        kind: "every",
        expr: "every 1h",
        timezone: "UTC",
        template: { ...base, role: role.id, machine: m1 },
      }, "human"),
      /ROOT_NOT_FOUND: remote cwd is required for machine bind-a; enter an absolute working directory/u,
    )
  } finally {
    h.close()
  }
})

test("trigger creation rejects missing, file and disallowed cwd over SSH", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  const opened: Array<Record<string, unknown>> = []
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const m2 = await addMachine(h, sshd, "bind-b", h.root)
    const work1 = path.join(h.root, "bind-a-work")
    const work2 = path.join(h.root, "bind-b-work")
    const role = await h.roles.createRole({ name: "trigger-role", machines: [m1] })
    const missingWorkdirRole = await h.roles.createRole({ name: "trigger-missing-workdir", workdir: "/srv/remote-only", machines: [m1] })
    const base = { title: "定时焦点", goal: "巡检", stages: ["执行", "验收"], checks: [], deployRequired: false }
    const service = triggerServiceFor(h, opened)
    const create = (name: string, template: Record<string, unknown>) =>
      service.createTrigger({ name, kind: "every", expr: "every 1h", timezone: "UTC", template: { ...base, ...template } }, "human")
    await assert.rejects(() => create("missing-workdir-trigger", { role: missingWorkdirRole.id, machine: m1 }), /ROOT_NOT_FOUND: remote working directory does not exist: \/srv\/remote-only/u)
    await assert.rejects(() => create("bad-trigger", { role: role.id, machine: m2, cwd: work2 }), /not allowed|not bound/u)
    await assert.rejects(() => create("missing-cwd-trigger", { role: role.id, machine: m1, cwd: path.join(h.root, "missing-trigger-cwd") }), /remote working directory does not exist/u)
    await assert.rejects(() => create("file-cwd-trigger", { role: role.id, machine: m1, cwd: path.join(work1, "hello.txt") }), /remote working directory is not a directory/u)
  } finally {
    h.close()
  }
})

test("trigger update validates cwd and run opens focus with cwd", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const h = harness()
  const opened: Array<Record<string, unknown>> = []
  try {
    const m1 = await addMachine(h, sshd, "bind-a", h.root)
    const work1 = path.join(h.root, "bind-a-work")
    const second1 = path.join(h.root, "bind-a-second")
    const role = await h.roles.createRole({ name: "trigger-role", machines: [m1] })
    const base = { title: "定时焦点", goal: "巡检", stages: ["执行", "验收"], checks: [], deployRequired: false }
    const service = triggerServiceFor(h, opened)
    const created = await service.createTrigger({
      name: "machine-trigger",
      kind: "every",
      expr: "every 1h",
      timezone: "UTC",
      template: { ...base, role: role.id, machine: m1, cwd: work1 },
    }, "human")
    const run = await service.runNow(created.id)
    assert.equal(run.outcome, "created")
    assert.equal(opened.length, 1)
    assert.equal(opened[0].role, role.id)
    assert.equal(opened[0].machine, m1)
    assert.equal(opened[0].cwd, work1)
    const updated = await service.updateTrigger(created.id, { template: { cwd: second1 } })
    assert.equal(updated.template.cwd, second1)
    await assert.rejects(
      () => service.updateTrigger(created.id, { template: { cwd: path.join(h.root, "missing-update-cwd") } }),
      /remote working directory does not exist/u,
    )
    await assert.rejects(
      () => service.updateTrigger(created.id, { template: { cwd: path.join(work1, "hello.txt") } }),
      /remote working directory is not a directory/u,
    )
    await assert.rejects(() => service.updateTrigger(created.id, { template: { cwd: "relative/path" } }), /template.cwd invalid/u)
    assert.equal(service.getTrigger(created.id).item.template.cwd, second1)
  } finally {
    h.close()
  }
})
