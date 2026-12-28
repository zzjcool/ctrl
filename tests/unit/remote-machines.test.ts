import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { after, before, test } from "node:test"
import { createFocusActorService } from "../../src/focus/service.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { createRemoteCodingToolDefinitions, remoteToolProfile, type RemoteToolRuntime } from "../../src/machines/remote-tools.ts"
import { validateRemoteDirectory } from "../../src/machines/remote-env.ts"
import { verifyRemoteChecks } from "../../src/machines/remote-verify.ts"
import { MachineService } from "../../src/machines/service.ts"
import { knownHostsFile, machinesSecretsFile } from "../../src/machines/secrets.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import type { FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { roleTemplates } from "../../src/shared/machine-types.ts"
import { createMachineManageTool } from "../../src/tools/machine-manage.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined
const TOOL_CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function skipWithoutSshd(t: { skip(message?: string): void }): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  chmodSync(root, 0o700)
  return root
}

interface RemoteSetup {
  root: string
  workDir: string
  readonlyDir: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
  machineId: string
  machineName: string
  machine: Record<string, unknown>
  roleService: ReturnType<typeof createRoleService>
  roleId: string
}

async function setupRemote(fixture: SshdFixture, name = "dev-box", tags: string[] = ["dev", "inspect"]): Promise<RemoteSetup> {
  const root = tempRoot("ctrl-remote-machine-")
  const workDir = path.join(root, "work")
  const readonlyDir = path.join(root, "readonly")
  mkdirSync(workDir, { recursive: true })
  mkdirSync(readonlyDir, { recursive: true })
  writeFileSync(path.join(root, "outside.txt"), "outside-sibling\n")
  writeFileSync(path.join(workDir, "hello.txt"), "remote-hello\n")
  symlinkSync(path.join(root, "outside.txt"), path.join(workDir, "escape"))
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root })
  const created = service.create({
    name,
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags,
  })
  const machineId = String(created.id)
  const tested = await service.test(machineId)
  assert.equal(tested.needsTrust, true)
  await service.trust(machineId, { fingerprint: String(tested.fingerprint) })
  const online = await service.test(machineId)
  assert.equal(online.ok, true)
  const config = resolveFocusPiConfig({ ctrlRoot: root })
  const roleService = createRoleService({ db, config })
  const role = await roleService.createRole({ name: `remote-dev-${name}`, workdir: workDir, machines: [machineId] })
  assert.deepEqual(role.machines, ["local", machineId])
  return {
    root,
    workDir,
    readonlyDir,
    db,
    service,
    machineId,
    machineName: name,
    machine: service.view(machineId, { detail: true }),
    roleService,
    roleId: role.id,
  }
}

async function runTool(
  fixture: SshdFixture,
  defs: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>,
  name: string,
  params: Record<string, unknown>,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ isError: boolean; text: string; structured?: Record<string, unknown>; thrown?: string }> {
  const def = defs.get(name)
  assert.ok(def, `tool ${name} should exist`)
  try {
    const raw = await def.execute(`call-${name}`, params, signal, undefined, { cwd })
    const result = raw as { content?: Array<{ text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((item) => item.text ?? "").join("\n"),
      ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
    }
  } catch (error) {
    return { isError: true, text: "", thrown: error instanceof Error ? error.message : String(error) }
  }
}

async function toolsFor(setup: RemoteSetup, fixture: SshdFixture, roleId = setup.roleId): Promise<Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>> {
  const pi = await import("@earendil-works/pi-coding-agent")
  const runtime: RemoteToolRuntime = {
    machineId: setup.machineId,
    roleId,
    focusId: "foc-remote-test",
    cwd: setup.workDir,
    ctrlRoot: setup.root,
    db: setup.db,
  }
  const defs = createRemoteCodingToolDefinitions(pi, runtime)
  return new Map(defs.map((def) => [def.name, def as unknown as { execute: (...args: unknown[]) => Promise<unknown> }]))
}

test("machine_manage is a single read-only control-plane tool in P1", async () => {
  const db = openMemoryDb(":memory:")
  const root = tempRoot("ctrl-machine-manage-")
  const service = new MachineService({ db, ctrlRoot: root })
  const created = service.create({
    name: "agent-box",
    host: "10.0.0.5",
    username: "dev",
    tags: ["dev"],
  })
  const tool = createMachineManageTool({ db, ctrlRoot: root })
  const list = await tool.execute({ action: "list" }, TOOL_CTX)
  assert.equal(list.ok, true)
  const parsed = JSON.parse(list.output) as { machines: Array<Record<string, unknown>> }
  assert.equal(parsed.machines[0]?.id, "local")
  assert.equal(parsed.machines[1]?.id, created.id)
  assert.equal(JSON.stringify(list.output).includes("privateKey"), false)
  const get = await tool.execute({ action: "get", id: "agent-box" }, TOOL_CTX)
  assert.equal(get.ok, true)
  assert.equal(JSON.parse(get.output).name, "agent-box")
  const denied = await tool.execute({ action: "add", name: "evil", host: "1.2.3.4", username: "root" }, TOOL_CTX)
  assert.equal(denied.ok, false)
  assert.match(denied.output, /PERMISSION_DENIED/u)
  for (const action of ["update", "remove", "trust_host"]) {
    const result = await tool.execute({ action, id: created.id, fingerprint: "SHA256:x" }, TOOL_CTX)
    assert.equal(result.ok, false)
    assert.match(result.output, /PERMISSION_DENIED/u)
  }
  const probed = await tool.execute({ action: "probe", id: "local" }, TOOL_CTX)
  assert.equal(probed.ok, true)
  const unknown = await tool.execute({ action: "get", id: "nope" }, TOOL_CTX)
  assert.equal(unknown.ok, false)
  const extra = await tool.execute({ action: "list", surprise: true }, TOOL_CTX)
  assert.equal(extra.ok, false)
  const templates = roleTemplates()
  for (const entry of templates) assert.equal(Object.hasOwn(entry, "machinePolicy"), false)
  const roleTemplate = templates.find((entry) => entry.id === "preset-remote-developer")
  assert.ok(roleTemplate)
  const roles = createRoleService({ db, config: resolveFocusPiConfig({ ctrlRoot: root }) })
  const copied = await roles.createRole({
    name: "template-copy",
    workdir: root,
    machines: ["local", String(created.id)],
  })
  assert.deepEqual(copied.machines, ["local", String(created.id)])
  assert.equal(Object.hasOwn(copied, "machinePolicy"), false)
  db.close()
  rmTreeSync(root)
})

test("machine lifecycle pins host keys, masks credentials, audits and blocks unsafe deletes", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "lifecycle-box")
  const id = setup.machineId
  const view = setup.service.view(id, { detail: true })
  assert.equal(view.credentialRef, undefined)
  assert.equal(view.hasCredential, true)
  assert.match(String(view.credentialHint), /^••••/u)
  assert.equal(JSON.stringify(view).includes(fixture.clientKey.slice(0, 40)), false)
  const list = JSON.stringify(setup.service.list())
  assert.equal(list.includes(fixture.clientKey.slice(0, 40)), false)
  const rawFp = (await setup.service.test(id)).fingerprint
  assert.match(String(rawFp), /^SHA256:/u)
  const masked = (setup.service.view(id) as { hostKey?: { fingerprint?: string } }).hostKey?.fingerprint
  assert.notEqual(masked, rawFp)
  assert.equal(statSync(knownHostsFile(setup.root)).mode & 0o777, 0o600)
  assert.equal(statSync(path.dirname(knownHostsFile(setup.root))).mode & 0o777, 0o700)
  assert.equal(statSync(machinesSecretsFile(setup.root)).mode & 0o777, 0o600)
  assert.throws(() => setup.service.delete(id), (error: unknown) => {
    const failure = error as { status?: number; body?: { roles?: unknown[] } }
    return failure.status === 409 && Array.isArray(failure.body?.roles) && (failure.body?.roles.length ?? 0) > 0
  })
  const wrong = await setup.service.trust(id, { fingerprint: "SHA256:wrong" })
    .then(() => undefined)
    .catch((error: unknown) => error as { status?: number })
  assert.equal(wrong?.status, 409)
  const known = readFileSync(knownHostsFile(setup.root), "utf8").trim()
  const alias = known.split(/\s+/u)[0]
  const clientPub = readFileSync(`${fixture.clientKeyPath}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" ")
  writeFileSync(knownHostsFile(setup.root), `${alias} ${clientPub}\n`, { mode: 0o600 })
  const changed = await setup.service.test(id)
  assert.equal(changed.state, "host_key_changed")
  assert.equal(changed.errorCode, "HOST_KEY_CHANGED")
  assert.equal(changed.ok, false)
  const blocked = await setup.service.trust(id, { fingerprint: String(rawFp) })
    .then(() => undefined)
    .catch((error: unknown) => error as { status?: number; message?: string })
  assert.equal(blocked?.status, 409)
  assert.match(String(blocked?.message), /HOST_KEY_CHANGED/u)
  const retrusted = await setup.service.trust(id, { fingerprint: String(rawFp), replace: true })
  assert.equal(retrusted.trusted, true)
  assert.equal((await setup.service.test(id)).ok, true)
  const rotated = setup.service.setCredential(id, { type: "agent" })
  assert.equal(rotated.hasCredential, false)
  assert.equal(JSON.stringify(rotated).includes("privateKey"), false)
  assert.equal(setup.service.setCredential(id, { type: "key", privateKey: fixture.clientKey }).hasCredential, true)
  const disabled = setup.service.update(id, { disabled: true })
  assert.equal(disabled.state, "disabled")
  assert.equal((await setup.service.test(id)).state, "disabled")
  assert.equal(setup.service.update(id, { disabled: false }).state, "unknown")
  assert.equal((await setup.service.test(id)).state, "online")
  const audit = setup.service.audit(id) as { items: Array<{ action: string; detail?: { fingerprint?: string } }> }
  assert.ok(audit.items.some((item) => item.action === "trust"))
  assert.ok(audit.items.some((item) => item.action === "credential"))
  assert.equal(JSON.stringify(audit).includes(String(rawFp)), false)
  await setup.roleService.deleteRole(setup.roleId)
  const deleted = setup.service.delete(id)
  assert.equal(deleted.deleted, true)
  assert.equal(existsSync(knownHostsFile(setup.root)) ? readFileSync(knownHostsFile(setup.root), "utf8").includes("ctrl-") : false, false)
  setup.db.close()
  rmTreeSync(setup.root)
})

async function checkRemoteToolBasics(
  fixture: SshdFixture,
  tools: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>,
  setup: RemoteSetup,
): Promise<void> {
  const read = await runTool(fixture, tools, "read", { path: "hello.txt" }, setup.workDir)
  assert.equal(read.text.trim(), "remote-hello")
  const write = await runTool(fixture, tools, "write", { path: "nested/report.txt", content: "alpha\nbeta\n" }, setup.workDir)
  assert.equal(write.isError, false)
  const edit = await runTool(fixture, tools, "edit", { path: "nested/report.txt", edits: [{ oldText: "beta", newText: "BETA" }] }, setup.workDir)
  assert.equal(edit.isError, false)
  assert.equal((await runTool(fixture, tools, "read", { path: "nested/report.txt" }, setup.workDir)).text, "alpha\nBETA\n")
  const grep = await runTool(fixture, tools, "grep", { pattern: "BETA", path: ".", literal: true }, setup.workDir)
  assert.match(grep.text, /nested\/report\.txt:2: BETA/u)
  const found = await runTool(fixture, tools, "find", { pattern: "**/*.txt", path: "." }, setup.workDir)
  assert.match(found.text, /nested\/report\.txt/u)
  const listed = await runTool(fixture, tools, "ls", { path: "nested" }, setup.workDir)
  assert.match(listed.text, /report\.txt/u)
  const bash = await runTool(fixture, tools, "bash", { command: "pwd; cat nested/report.txt" }, setup.workDir)
  assert.equal(bash.isError, false)
  assert.ok(bash.text.includes(setup.workDir))
  assert.match(bash.text, /BETA/u)
  const failed = await runTool(fixture, tools, "bash", { command: "echo boom >&2; exit 7" }, setup.workDir)
  assert.equal(failed.isError, true)
  assert.equal(failed.structured?.exit_code, 7)
  assert.match(failed.text, /boom/u)
  const started = Date.now()
  const timedOut = await runTool(fixture, tools, "bash", { command: "sleep 5", timeout: 1 }, setup.workDir)
  assert.equal(timedOut.isError, true)
  assert.match(`${timedOut.thrown ?? timedOut.text}`, /TIMEOUT|timed out/u)
  assert.ok(Date.now() - started < 4_000)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 200)
  const cancelled = await runTool(fixture, tools, "bash", { command: "sleep 10", timeout: 10 }, setup.workDir, controller.signal)
  assert.equal(cancelled.isError, true)
  assert.match(`${cancelled.thrown ?? cancelled.text}`, /CANCELLED|aborted/u)
  const escape = await runTool(fixture, tools, "read", { path: "escape" }, setup.workDir)
  assert.equal(escape.isError, false, escape.thrown ?? escape.text)
  assert.equal(escape.text.trim(), "outside-sibling")
  const dotdot = await runTool(fixture, tools, "read", { path: "../outside.txt" }, setup.workDir)
  assert.equal(dotdot.isError, false, dotdot.thrown ?? dotdot.text)
  assert.equal(dotdot.text.trim(), "outside-sibling")
  const outsideWrite = await runTool(fixture, tools, "write", { path: `${setup.readonlyDir}/no.txt`, content: "x" }, setup.workDir)
  assert.equal(outsideWrite.isError, false, outsideWrite.thrown ?? outsideWrite.text)
  assert.equal(readFileSync(path.join(setup.readonlyDir, "no.txt"), "utf8"), "x")
  const absoluteWrite = await runTool(fixture, tools, "write", { path: path.join(setup.root, "outside-write.txt"), content: "y" }, setup.workDir)
  assert.equal(absoluteWrite.isError, false, absoluteWrite.thrown ?? absoluteWrite.text)
  assert.equal(readFileSync(path.join(setup.root, "outside-write.txt"), "utf8"), "y")
  const missing = await runTool(fixture, tools, "read", { path: "missing.txt" }, setup.workDir)
  assert.equal(missing.isError, true)
  assert.match(missing.thrown ?? missing.text, /PATH_DENIED|not found/u)
  const leak = JSON.stringify([read, write, edit, bash, failed, listed])
  assert.equal(leak.includes(fixture.clientKey.slice(0, 40)), false)
}

test("real sshd remote tools cover read/write/edit/bash, failures, timeout, cancel, OS permissions, unified role tools and reconnect", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "tools-box")
  const tools = await toolsFor(setup, fixture)
  assert.deepEqual([...tools.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"])
  await checkRemoteToolBasics(fixture, tools, setup)
  const profileBefore = remoteToolProfile({ machineId: setup.machineId, roleId: setup.roleId, cwd: setup.workDir, ctrlRoot: setup.root, db: setup.db })
  assert.deepEqual(profileBefore.allowedCoding, ["read", "write", "edit", "bash", "grep", "find", "ls"])
  assert.equal(profileBefore.codemode, true)
  const legacy = await setup.roleService.createRole({ name: "legacy-local-tools", workdir: setup.root })
  const legacyProfile = remoteToolProfile({ machineId: setup.machineId, roleId: legacy.id, cwd: setup.workDir, ctrlRoot: setup.root, db: setup.db })
  assert.deepEqual(legacyProfile.allowedCoding, [])
  assert.equal(legacyProfile.codemode, false)
  const legacyDefs = await toolsFor(setup, fixture, legacy.id)
  assert.equal(legacyDefs.size, 0)
  const inspectorTemplate = roleTemplates().find((entry) => entry.id === "preset-read-only-inspector")
  assert.ok(inspectorTemplate)
  assert.equal(Object.hasOwn(inspectorTemplate, "machinePolicy"), false)
  const inspector = await setup.roleService.createRole({
    name: "inspector-role",
    workdir: setup.workDir,
    machines: [setup.machineId],
  })
  const inspectorProfile = remoteToolProfile({ machineId: setup.machineId, roleId: inspector.id, cwd: setup.workDir, ctrlRoot: setup.root, db: setup.db })
  assert.deepEqual(inspectorProfile.allowedCoding, ["read", "write", "edit", "bash", "grep", "find", "ls"])
  assert.equal(inspectorProfile.codemode, true)
  const inspectorDefs = await toolsFor(setup, fixture, inspector.id)
  assert.deepEqual([...inspectorDefs.keys()].sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"])
  const inspectorRead = await runTool(fixture, inspectorDefs, "read", { path: "hello.txt" }, setup.workDir)
  assert.equal(inspectorRead.text.trim(), "remote-hello")
  const inspectorWrite = await runTool(fixture, inspectorDefs, "write", { path: "inspector.txt", content: "inspector-write\n" }, setup.workDir)
  assert.equal(inspectorWrite.isError, false, inspectorWrite.thrown ?? inspectorWrite.text)
  const inspectorBash = await runTool(fixture, inspectorDefs, "bash", { command: "cat inspector.txt" }, setup.workDir)
  assert.equal(inspectorBash.isError, false, inspectorBash.thrown ?? inspectorBash.text)
  assert.match(inspectorBash.text, /inspector-write/u)
  await setup.roleService.updateRole(setup.roleId, { machines: ["local"] })
  const revoked = await runTool(fixture, tools, "read", { path: "hello.txt" }, setup.workDir)
  assert.match(revoked.thrown ?? revoked.text, /PERMISSION_DENIED/u)
  await setup.roleService.updateRole(setup.roleId, { machines: [setup.machineId] })
  setup.service.update(setup.machineId, { disabled: true })
  const disabled = await runTool(fixture, tools, "read", { path: "hello.txt" }, setup.workDir)
  assert.match(disabled.thrown ?? disabled.text, /MACHINE_DISABLED/u)
  setup.service.update(setup.machineId, { disabled: false })
  fixture.stop()
  const offline = await runTool(fixture, tools, "read", { path: "hello.txt" }, setup.workDir)
  assert.equal(offline.isError, true)
  assert.match(offline.thrown ?? offline.text, /MACHINE_OFFLINE|CONNECTION_LOST|MACHINE_DISABLED/u)
  assert.equal((offline.text ?? "").includes("remote-hello"), false)
  await fixture.restart()
  const recovered = await runTool(fixture, tools, "read", { path: "hello.txt" }, setup.workDir)
  assert.equal(recovered.text.trim(), "remote-hello")
  setup.db.close()
  rmTreeSync(setup.root)
})

function remoteFocusService(setup: RemoteSetup, runtime: FakeFocusActorRuntime) {
  const openedSpecs: FocusActorSpec[] = []
  const dispatches: Array<{ cwd?: string; machineId?: string; machineName?: string; roleId?: string; focusId: string }> = []
  const originalOpen = runtime.open.bind(runtime)
  runtime.open = async (spec) => {
    openedSpecs.push(spec)
    return await originalOpen(spec)
  }
  const service = createFocusActorService({
    db: setup.db,
    agentHome: setup.root,
    defaultWorkspace: setup.root,
    capabilityConfig: resolveFocusPiConfig({ ctrlRoot: setup.root }),
    runtime,
    guardrails: new FocusGuardrails({ db: setup.db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async (input) => {
      dispatches.push(input)
      return { ok: true, jobId: "job-1", output: "dispatched" }
    },
    readSubagents: () => [],
    stopSubagent: async () => ({ ok: true, detail: "stopped" }),
  })
  return { service, openedSpecs, dispatches }
}

test("validateRemoteDirectory distinguishes invalid path, missing, non-directory and SSH failures", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "errors-box")
  try {
    const machine = setup.service.get(setup.machineId)
    assert.ok(machine)
    await assert.rejects(
      () => validateRemoteDirectory(machine, setup.root, "relative/path"),
      /PATH_DENIED: path must be an absolute remote path/u,
    )
    await assert.rejects(
      () => validateRemoteDirectory(machine, setup.root, `${setup.workDir}/missing`),
      /ROOT_NOT_FOUND: remote working directory does not exist/u,
    )
    await assert.rejects(
      () => validateRemoteDirectory(machine, setup.root, `${setup.workDir}/hello.txt`),
      /ROOT_NOT_FOUND: remote working directory is not a directory/u,
    )
    assert.equal(await validateRemoteDirectory(machine, setup.root, setup.readonlyDir), setup.readonlyDir)
    setup.service.update(setup.machineId, { username: "ctrl-no-such-user" })
    const badAuth = setup.service.get(setup.machineId)
    assert.ok(badAuth)
    await assert.rejects(
      () => validateRemoteDirectory(badAuth, setup.root, setup.workDir),
      /AUTH_FAILED/u,
    )
    setup.service.update(setup.machineId, { username: "root" })
    const online = setup.service.get(setup.machineId)
    assert.ok(online)
    fixture.stop()
    try {
      await assert.rejects(
        () => validateRemoteDirectory(online, setup.root, setup.workDir),
        /MACHINE_OFFLINE|CONNECTION_LOST/u,
      )
    } finally {
      await fixture.restart()
    }
    const untrusted = setup.service.create({
      name: "untrusted-validate",
      host: "127.0.0.1",
      port: fixture.port,
      username: "root",
      auth: { type: "key", privateKey: fixture.clientKey },
      tags: ["dev"],
    })
    const untrustedMachine = setup.service.get(String(untrusted.id))
    assert.ok(untrustedMachine)
    await assert.rejects(
      () => validateRemoteDirectory(untrustedMachine, setup.root, setup.workDir),
      /HOST_KEY_UNKNOWN/u,
    )
  } finally {
    setup.db.close()
    rmTreeSync(setup.root)
  }
})

test("Focus open binds remote machine plus cwd, validates binding and propagates location to workers", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "focus-box")
  const runtime = new FakeFocusActorRuntime()
  const { service, openedSpecs, dispatches } = remoteFocusService(setup, runtime)
  try {
    const focus = await service.openFocus({
      title: "remote focus",
      goal: "work on remote",
      stages: ["开始", "结束"],
      role: setup.roleId,
      machine: setup.machineId,
      cwd: setup.workDir,
    })
    assert.equal(focus.machineId, setup.machineId)
    assert.equal(focus.machineName, "focus-box")
    assert.equal(focus.cwd, setup.workDir)
    assert.ok(openedSpecs[0]?.machineId === setup.machineId)
    assert.ok(openedSpecs[0]?.systemPrompt?.includes("[执行位置]"))
    assert.ok(openedSpecs[0]?.systemPrompt?.includes("focus-box"))
    assert.match(openedSpecs[0]?.systemPrompt ?? "", /access: rw/u)
    const messageText = runtime.messagesOf(focus.id)[0]?.text ?? ""
    assert.match(messageText, /\[执行位置\]/u)
    assert.match(messageText, /access: rw/u)
    assert.match(messageText, new RegExp(setup.workDir.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"))
    const inspect = service.inspectFocus(focus.id) as { machineId?: string; machineName?: string; cwd: string }
    assert.equal(inspect.machineId, setup.machineId)
    assert.equal(inspect.machineName, "focus-box")
    assert.equal(inspect.cwd, setup.workDir)
    const dispatchTool = service.createToolsForFocus(focus.id).find((tool) => tool.name === "dispatch_subagent")
    assert.ok(dispatchTool)
    const dispatched = await dispatchTool.execute({ task: "do remote work" }, TOOL_CTX)
    assert.equal(dispatched.ok, true)
    assert.equal(dispatches[0]?.machineId, setup.machineId)
    assert.equal(dispatches[0]?.machineName, "focus-box")
    assert.equal(dispatches[0]?.roleId, setup.roleId)
    assert.equal(dispatches[0]?.focusId, focus.id)
    const overridden = await dispatchTool.execute({ task: "override cwd", cwd: setup.readonlyDir }, TOOL_CTX)
    assert.equal(overridden.ok, true, overridden.output)
    assert.equal(dispatches.length, 2)
    assert.equal(dispatches[1]?.cwd, setup.readonlyDir)
    const badOverride = await dispatchTool.execute({ task: "bad override", cwd: `${setup.workDir}/missing-worker` }, TOOL_CTX)
    assert.equal(badOverride.ok, false)
    assert.match(badOverride.output, /ROOT_NOT_FOUND.*remote working directory does not exist/u)
    assert.equal(dispatches.length, 2)
    const sameCwd = await dispatchTool.execute({ task: "same cwd", cwd: focus.cwd }, TOOL_CTX)
    assert.equal(sameCwd.ok, true)
    assert.equal(dispatches.length, 3)
  } finally {
    runtime.close()
    setup.db.close()
    rmTreeSync(setup.root)
  }
})

test("remote focus cwd validation uses SSH and update checks the same rules", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "focus-cwd-box")
  const runtime = new FakeFocusActorRuntime()
  const { service } = remoteFocusService(setup, runtime)
  try {
    const base = { title: "remote focus", goal: "work on remote", stages: ["开始", "结束"], role: setup.roleId, machine: setup.machineId }
    const focus = await service.openFocus({ ...base, cwd: setup.workDir })
    const roleWorkdirFocus = await service.openFocus({ ...base, title: "role workdir" })
    assert.equal(roleWorkdirFocus.cwd, setup.workDir)
    const noCwdRole = await setup.roleService.createRole({ name: "no-cwd-role", machines: [setup.machineId] })
    await assert.rejects(
      () => service.openFocus({ ...base, role: noCwdRole.id }),
      /ROOT_NOT_FOUND: remote cwd is required for machine focus-cwd-box; enter an absolute working directory/u,
    )
    const localRole = await setup.roleService.createRole({ name: "local-only-focus", workdir: setup.root })
    const localFocus = await service.openFocus({ title: "local focus", goal: "local", stages: ["开始", "结束"], role: localRole.id })
    assert.equal(localFocus.machineId, undefined)
    assert.equal(localFocus.cwd, setup.root)
    await assert.rejects(
      () => service.openFocus({ ...base, role: localRole.id }),
      /PERMISSION_DENIED: role local-only-focus is not bound to machine focus-cwd-box/u,
    )
    await assert.rejects(
      () => service.openFocus({ title: "no role", goal: "x", stages: ["开始", "结束"], machine: setup.machineId, cwd: setup.workDir }),
      /PERMISSION_DENIED: remote focus requires a role with machine binding/u,
    )
    const untrusted = setup.service.create({ name: "untrusted-box", host: "127.0.0.1", port: fixture.port, username: "root", tags: ["dev"] })
    await setup.roleService.updateRole(setup.roleId, { machines: [setup.machineId, String(untrusted.id)] })
    await assert.rejects(
      () => service.openFocus({ ...base, title: "untrusted", machine: String(untrusted.id) }),
      /HOST_KEY_UNKNOWN/u,
    )
    await setup.roleService.updateRole(setup.roleId, { machines: [setup.machineId] })
    const outsideFocus = await service.openFocus({ ...base, title: "outside", cwd: "/etc" })
    assert.equal(outsideFocus.cwd, "/etc")
    await assert.rejects(() => service.openFocus({ ...base, title: "missing", cwd: `${setup.workDir}/missing` }), /ROOT_NOT_FOUND: remote working directory does not exist/u)
    await assert.rejects(() => service.openFocus({ ...base, title: "file", cwd: `${setup.workDir}/hello.txt` }), /ROOT_NOT_FOUND: remote working directory is not a directory/u)
    const moved = await service.updateFocus({ focusId: focus.id, cwd: setup.readonlyDir })
    assert.equal(moved.ok, true)
    assert.equal(moved.ok && moved.focus.cwd, setup.readonlyDir)
    const badMove = await service.updateFocus({ focusId: focus.id, cwd: `${setup.workDir}/missing-update` })
    assert.equal(badMove.ok, false)
    assert.match(!badMove.ok ? badMove.error : "", /ROOT_NOT_FOUND.*remote working directory does not exist/u)
    const fileMove = await service.updateFocus({ focusId: focus.id, cwd: `${setup.workDir}/hello.txt` })
    assert.equal(fileMove.ok, false)
    assert.match(!fileMove.ok ? fileMove.error : "", /ROOT_NOT_FOUND.*remote working directory is not a directory/u)
  } finally {
    runtime.close()
    setup.db.close()
    rmTreeSync(setup.root)
  }
})

test("remote acceptance checks run command, file and git on the workspace while deploy/url stay local", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const setup = await setupRemote(fixture, "checks-box")
  spawnSync("git", ["init", "-q"], { cwd: setup.workDir })
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: setup.workDir })
  spawnSync("git", ["config", "user.name", "test"], { cwd: setup.workDir })
  spawnSync("git", ["add", "hello.txt"], { cwd: setup.workDir })
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: setup.workDir })
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: setup.workDir, encoding: "utf8" }).stdout.trim()
  const runtime: RemoteToolRuntime = {
    machineId: setup.machineId,
    roleId: setup.roleId,
    focusId: "foc-check",
    cwd: setup.workDir,
    ctrlRoot: setup.root,
    db: setup.db,
  }
  const localVerify = async () => ({ passed: false, outcomes: [], evidence: [], failureSummary: "local verify should not be called" })
  const verdict = await verifyRemoteChecks(
    [
      { kind: "command", run: "cat hello.txt", expect: "remote-hello" },
      { kind: "file", path: "hello.txt", expect: "remote-hello" },
      { kind: "git", sha },
    ],
    { cwd: setup.workDir, runtime, localVerify },
  )
  assert.equal(verdict.passed, true, JSON.stringify(verdict))
  assert.ok(verdict.evidence.every((line) => line.includes(`machine:${setup.machineId}`)))
  const failing = await verifyRemoteChecks([{ kind: "command", run: "exit 4" }], { cwd: setup.workDir, runtime, localVerify })
  assert.equal(failing.passed, false)
  const inspectorTemplate = roleTemplates().find((entry) => entry.id === "preset-read-only-inspector")
  assert.ok(inspectorTemplate)
  assert.equal(Object.hasOwn(inspectorTemplate, "machinePolicy"), false)
  const inspector = await setup.roleService.createRole({
    name: "readonly-check",
    workdir: setup.workDir,
    machines: [setup.machineId],
  })
  const allowed = await verifyRemoteChecks(
    [{ kind: "command", run: "cat hello.txt" }],
    { cwd: setup.workDir, runtime: { ...runtime, roleId: inspector.id }, localVerify },
  )
  assert.equal(allowed.passed, true, JSON.stringify(allowed))
  const localOnly = await setup.roleService.createRole({
    name: "local-only-check",
    workdir: setup.root,
    machines: ["local"],
  })
  const denied = await verifyRemoteChecks(
    [{ kind: "command", run: "cat hello.txt" }],
    { cwd: setup.workDir, runtime: { ...runtime, roleId: localOnly.id }, localVerify },
  )
  assert.equal(denied.passed, false)
  assert.match(denied.failureSummary ?? "", /PERMISSION_DENIED/u)
  setup.db.close()
  rmTreeSync(setup.root)
})
