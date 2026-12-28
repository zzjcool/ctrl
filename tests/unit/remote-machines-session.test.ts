import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { createRoleService } from "../../src/focus/roles.ts"
import { MachineService } from "../../src/machines/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { PiFocusSessionBackend, createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { roleTemplates } from "../../src/shared/machine-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function echoTool(name = "echo_focus"): ToolDefinition {
  return {
    name,
    label: "Echo",
    description: "Echo a text value back.",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    execute: async (_toolCallId: string, params: unknown) => ({
      content: [{ type: "text", text: `echo:${String((params as { value?: string }).value ?? "")}` }],
    }),
  } as unknown as ToolDefinition
}

interface ProbeState {
  messages: unknown[]
  tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>
}

async function runCodemode(session: AgentSession, code: string): Promise<string> {
  const state = (session.agent as unknown as { state: ProbeState }).state
  state.messages.push({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "codemode", arguments: { code } }],
    timestamp: Date.now(),
  })
  const tool = state.tools.find((entry) => entry.name === "codemode")
  assert.ok(tool, "codemode is available")
  const result = (await tool.execute("call-1", { code }, undefined, undefined, undefined)) as {
    content: Array<{ type: string; text?: string }>
  }
  return result.content.map((block) => block.text ?? "").join("\n")
}

async function remoteFixture(fixture: SshdFixture) {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-remote-session-"))
  mkdirSync(path.join(root, "pi-agent"), { recursive: true })
  writeFileSync(path.join(root, "pi-agent", "settings.json"), JSON.stringify({ defaultModel: "probe/none" }))
  const workDir = path.join(root, "remote-work")
  mkdirSync(workDir, { recursive: true })
  writeFileSync(path.join(workDir, "hello.txt"), "session-remote-hello\n")
  const dbPath = path.join(root, "memory.sqlite")
  const db = openMemoryDb(dbPath)
  const machineService = new MachineService({ db, ctrlRoot: root })
  const created = machineService.create({
    name: "session-box",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags: ["dev", "inspect"],
  })
  const machineId = String(created.id)
  const tested = await machineService.test(machineId)
  await machineService.trust(machineId, { fingerprint: String(tested.fingerprint) })
  const config = { ...resolveFocusPiConfig({ ctrlRoot: root }), memoryDbPath: dbPath }
  const roleService = createRoleService({ db, config })
  const templates = roleTemplates()
  const remoteTemplate = templates.find((entry) => entry.id === "preset-remote-developer")
  const inspectorTemplate = templates.find((entry) => entry.id === "preset-read-only-inspector")
  assert.ok(remoteTemplate)
  assert.ok(inspectorTemplate)
  for (const entry of templates) assert.equal(Object.hasOwn(entry, "machinePolicy"), false)
  const remoteRole = await roleService.createRole({
    name: "session-remote",
    description: remoteTemplate.description,
    systemPrompt: remoteTemplate.systemPrompt,
    workdir: workDir,
    machines: [machineId],
  })
  assert.deepEqual(remoteRole.machines, ["local", machineId])
  assert.equal(Object.hasOwn(remoteRole, "machinePolicy"), false)
  const inspectorRole = await roleService.createRole({
    name: "session-inspector",
    description: inspectorTemplate.description,
    systemPrompt: inspectorTemplate.systemPrompt,
    workdir: workDir,
    machines: [machineId],
  })
  assert.deepEqual(inspectorRole.machines, ["local", machineId])
  assert.equal(Object.hasOwn(inspectorRole, "machinePolicy"), false)
  return { root, workDir, dbPath, config, machineId, remoteRole, inspectorRole, roleService, db }
}

function assertUnifiedRemoteTools(session: AgentSession, label: string): void {
  const active = session.getActiveToolNames()
  for (const name of ["read", "write", "edit", "bash", "grep", "find", "ls", "codemode", "echo_focus"]) {
    assert.ok(active.includes(name), `${label}: ${name} missing from ${active.join(",")}`)
  }
  const all = session.getAllTools().map((tool) => tool.name)
  for (const name of ["read", "write", "edit", "bash", "grep", "find", "ls"]) {
    assert.ok(all.includes(name), `${label}: ${name} must register for bound role`)
  }
}

test("a real focus session uses unified remote tools for developer and inspector snapshots", async (t) => {
  if (sshd === undefined) return t.skip("sshd fixture is unavailable")
  const setup = await remoteFixture(sshd)
  const resources = createFocusPiResources(setup.config)
  try {
    const remoteSnapshot = setup.roleService.roleSnapshot(setup.remoteRole.id)
    assert.ok(remoteSnapshot)
    assert.deepEqual(remoteSnapshot.machines, ["local", setup.machineId])
    await setup.roleService.updateRole(setup.remoteRole.id, { machines: ["local"] })
    const backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-remote-session",
        title: "remote session",
        goal: "prove remote tools",
        cwd: setup.workDir,
        sessionDir: path.join(setup.root, "focus-remote-session"),
        machineId: setup.machineId,
        machineName: "session-box",
        role: remoteSnapshot,
      },
      config: setup.config,
      resources,
      restored: false,
      customTools: [echoTool()],
    })
    try {
      const session = (backend as unknown as { session: AgentSession }).session
      assertUnifiedRemoteTools(session, "developer")
      const output = await runCodemode(session, 'const r = await tools.read({ path: "hello.txt" }); text(r); return "read-ok"')
      assert.match(output, /session-remote-hello/u)
      assert.match(output, /read-ok/u)
      const write = await runCodemode(session, 'const r = await tools.write({ path: "from-codemode.txt", content: "codemode-write\\n" }); text(r); return "write-ok"')
      assert.match(write, /write-ok/u)
      const bash = await runCodemode(session, 'const r = await tools.bash({ command: "cat from-codemode.txt" }); text(r); return "bash-ok"')
      assert.match(bash, /codemode-write/u)
    } finally {
      await backend.dispose()
    }
    const inspectorSnapshot = setup.roleService.roleSnapshot(setup.inspectorRole.id)
    assert.ok(inspectorSnapshot)
    assert.deepEqual(inspectorSnapshot.machines, ["local", setup.machineId])
    const inspector = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-inspector-session",
        title: "inspector session",
        goal: "read only",
        cwd: setup.workDir,
        sessionDir: path.join(setup.root, "focus-inspector-session"),
        machineId: setup.machineId,
        machineName: "session-box",
        role: inspectorSnapshot,
      },
      config: setup.config,
      resources,
      restored: false,
      customTools: [echoTool()],
    })
    try {
      const session = (inspector as unknown as { session: AgentSession }).session
      assertUnifiedRemoteTools(session, "inspector")
      const write = await runCodemode(session, 'const r = await tools.write({ path: "inspector-codemode.txt", content: "inspector-write\\n" }); text(r); return "write-ok"')
      assert.match(write, /write-ok/u)
      const edit = await runCodemode(session, 'const r = await tools.edit({ path: "inspector-codemode.txt", edits: [{ oldText: "inspector-write", newText: "inspector-edited" }] }); text(r); return "edit-ok"')
      assert.match(edit, /edit-ok/u)
      const bash = await runCodemode(session, 'const r = await tools.bash({ command: "cat inspector-codemode.txt" }); text(r); return "bash-ok"')
      assert.match(bash, /inspector-edited/u)
      assert.match(bash, /bash-ok/u)
      const read = await runCodemode(session, 'const r = await tools.read({ path: "hello.txt" }); return r')
      assert.match(read, /session-remote-hello/u)
    } finally {
      await inspector.dispose()
    }
  } finally {
    await resources.dispose()
    setup.db.close()
    rmTreeSync(setup.root)
  }
})

test("tool location events carry machine and cwd for card rendering", async () => {
  let listener: ((event: unknown) => void) | undefined
  const session = {
    subscribe: (fn: (event: unknown) => void) => {
      listener = fn
      return () => {}
    },
    dispose: () => {},
    extensionRunner: { emit: async () => undefined },
  }
  const backend = new PiFocusSessionBackend(session as unknown as AgentSession, {
    machineId: "mach-test",
    machineName: "dev-box",
    cwd: "/srv/app",
  })
  const seen: Array<{ kind: string; data: Record<string, unknown> }> = []
  backend.subscribe((event) => seen.push(event))
  listener?.({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "pwd" } })
  listener?.({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [] }, isError: false })
  const start = seen.find((event) => event.kind === "tool_call")
  const end = seen.find((event) => event.kind === "tool_result")
  assert.equal(start?.data.machineId, "mach-test")
  assert.equal(start?.data.machineName, "dev-box")
  assert.equal(start?.data.cwd, "/srv/app")
  assert.equal(end?.data.machineId, "mach-test")
  assert.equal(end?.data.cwd, "/srv/app")
  await backend.dispose()
})
