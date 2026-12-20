import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSession } from "@earendil-works/pi-coding-agent"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import { resolveConfigSecrets } from "../../src/capabilities/secrets.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import type { FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import type { FocusSessionBackend } from "../../src/runtime/focus-session.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { parseRoleSnapshot } from "../../src/shared/role-types.ts"
import type { RoleSnapshot } from "../../src/shared/role-types.ts"
import { rmTreeSync } from "../support/scratch.ts"

const MCP_SERVER_SOURCE = [
  'let buffer = ""',
  'const write = (message) => process.stdout.write(`${JSON.stringify(message)}\\n`)',
  'process.stdin.on("data", (chunk) => {',
  "  buffer += chunk.toString('utf8')",
  "  let index",
  "  while ((index = buffer.indexOf('\\n')) >= 0) {",
  "    const line = buffer.slice(0, index)",
  "    buffer = buffer.slice(index + 1)",
  "    if (!line.trim()) continue",
  "    const message = JSON.parse(line)",
  "    if (message.id === 1) write({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } } })",
  "    if (message.id === 2) write({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } })",
  "    if (message.id === 3) write({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: `echo:${message.params.arguments.text}:${process.env.PROBE_TOKEN ?? ''}` }] } })",
  "  }",
  "})",
].join("\n")

const PROBE_EXTENSION_SOURCE = [
  "export default function capabilityProbe(pi: { registerTool(tool: unknown): void }) {",
  '  pi.registerTool({ name: "capability_probe_tool", label: "Capability probe", description: "Capability probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "capability-probe" }], details: {} }) })',
  "}",
].join("\n")

const OTHER_EXTENSION_SOURCE = [
  "export default function unrelated(pi: { registerTool(tool: unknown): void }) {",
  '  pi.registerTool({ name: "unrelated_tool", label: "Unrelated", description: "Unrelated", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) })',
  "}",
].join("\n")

interface Fixture {
  root: string
  config: FocusPiConfig
  cwd: string
  db: ReturnType<typeof openMemoryDb>
  capabilities: ReturnType<typeof createCapabilityService>
  roles: ReturnType<typeof createRoleService>
  service: ReturnType<typeof createFocusActorService>
  specs: FocusActorSpec[]
  close(): void
}

function makeFixture(prefix: string): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  const config = resolveFocusPiConfig({ homeDir: root, env: {} })
  ensureCtrlPiAgentDir(config)
  const cwd = path.join(root, "work")
  mkdirSync(cwd, { recursive: true })
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const specs: FocusActorSpec[] = []
  const originalOpen = runtime.open.bind(runtime)
  runtime.open = async (spec: FocusActorSpec) => {
    specs.push(spec)
    return await originalOpen(spec)
  }
  const capabilities = createCapabilityService({ db, config })
  const roles = createRoleService({ db, config })
  const notices: FocusNotice[] = []
  const service = createFocusActorService({
    db,
    agentHome: root,
    defaultWorkspace: cwd,
    runtime,
    guardrails: new FocusGuardrails({ db }),
    capabilityConfig: config,
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  return {
    root,
    config,
    cwd,
    db,
    capabilities,
    roles,
    service,
    specs,
    close() {
      db.close()
      rmTreeSync(root)
    },
  }
}

function sessionOf(backend: FocusSessionBackend): AgentSession {
  return (backend as unknown as { session: AgentSession }).session
}

function extensionTools(loader: { getExtensions: () => { extensions: Array<{ tools: Map<string, any> }> } }): Map<string, any> {
  const found = new Map<string, any>()
  for (const extension of loader.getExtensions().extensions) {
    for (const [name, tool] of extension.tools) found.set(name, tool)
  }
  return found
}

async function waitForTool(loader: { getExtensions: () => { extensions: Array<{ tools: Map<string, any> }> } }, name: string): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (extensionTools(loader).has(name)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

function writeMcpProbe(fixture: Fixture): string {
  const script = path.join(fixture.root, "mcp-probe.mjs")
  writeFileSync(script, MCP_SERVER_SOURCE)
  return script
}

function writeExtensionSource(fixture: Fixture, name: string, source: string): string {
  const file = path.join(fixture.root, name)
  writeFileSync(file, source)
  return file
}

async function seedRole(fixture: Fixture) {
  const mcpScript = writeMcpProbe(fixture)
  const extensionFile = writeExtensionSource(fixture, "cap-probe.ts", PROBE_EXTENSION_SOURCE)
  const skill = await fixture.capabilities.createCapability({
    kind: "skill",
    content: ["---", "name: runtime-skill", "description: Runtime skill description", "---", "RUNTIME_SKILL_BODY"].join("\n"),
  })
  const mcp = await fixture.capabilities.createCapability({
    kind: "mcp",
    name: "probe-mcp",
    description: "Probe MCP server",
    config: {
      command: process.execPath,
      args: [mcpScript],
      env: { PROBE_TOKEN: "runtime-token-9988" },
      exposure: "codemode",
    },
  })
  const extension = await fixture.capabilities.createCapability({
    kind: "extension",
    name: "probe-ext",
    description: "Probe extension",
    path: extensionFile,
  })
  const role = await fixture.roles.createRole({
    name: "cap-role",
    description: "role with capabilities",
    skills: ["runtime-skill"],
    mcpServers: ["probe-mcp"],
    extensions: ["probe-ext"],
  })
  return { skill, mcp, extension, role }
}

function assertFrozenSnapshot(
  fixture: Fixture,
  snapshot: RoleSnapshot,
  ids: { skill: string; mcp: string; extension: string },
  paths: { skill: string; extension: string; updatedAt: string },
): void {
  assert.equal(snapshot.capabilities?.length, 3)
  const snapSkill = snapshot.capabilities?.find((entry) => entry.kind === "skill")
  const snapMcp = snapshot.capabilities?.find((entry) => entry.kind === "mcp")
  const snapExtension = snapshot.capabilities?.find((entry) => entry.kind === "extension")
  assert.equal(snapSkill?.id, ids.skill)
  assert.equal(snapSkill?.path, paths.skill)
  assert.equal(snapSkill?.updatedAt, paths.updatedAt)
  assert.equal(snapSkill?.enabled, true)
  assert.match(String(snapSkill?.configHash), /^sha256:[0-9a-f]{64}$/u)
  assert.equal(snapMcp?.id, ids.mcp)
  assert.match(String(snapMcp?.configHash), /^sha256:[0-9a-f]{64}$/u)
  assert.equal(JSON.stringify(snapshot).includes("runtime-token-9988"), false)
  assert.equal(
    (snapMcp?.config?.env as Record<string, unknown>).PROBE_TOKEN,
    `secret://${encodeURIComponent(ids.mcp)}/env/PROBE_TOKEN`,
  )
  assert.equal(
    (resolveConfigSecrets(snapMcp?.config ?? {}, fixture.config.ctrlRoot).env as Record<string, unknown>).PROBE_TOKEN,
    "runtime-token-9988",
  )
  assert.equal(snapExtension?.id, ids.extension)
  assert.equal(snapExtension?.path, paths.extension)
  assert.equal(fixture.specs[0]?.role?.capabilities?.length, 3)
}

async function sessionFromSnapshot(
  fixture: Fixture,
  resources: ReturnType<typeof createFocusPiResources>,
  snapshot: RoleSnapshot,
  focusId: string,
): Promise<FocusSessionBackend> {
  return await createPiFocusSessionFactory().create({
    spec: {
      focusId,
      title: "capability runtime",
      goal: "load capabilities from snapshot",
      cwd: fixture.cwd,
      sessionDir: path.join(fixture.root, "sessions", focusId),
      role: snapshot,
    },
    config: fixture.config,
    resources,
    restored: false,
  })
}

test("focus snapshots freeze resolved capabilities and runtime loads them without the registry", async () => {
  const fixture = makeFixture("ctrl-cap-runtime-")
  const resources = createFocusPiResources(fixture.config)
  let backend: FocusSessionBackend | undefined
  try {
    const { skill, mcp, extension, role } = await seedRole(fixture)
    const focus = await fixture.service.openFocus({
      title: "capability runtime",
      goal: "load capabilities from snapshot",
      stages: ["调研", "实现"],
      role: role.id,
    })
    const snapshot = focus.roleSnapshot
    assert.ok(snapshot !== undefined)
    assertFrozenSnapshot(
      fixture,
      snapshot,
      { skill: skill.id, mcp: mcp.id, extension: extension.id },
      { skill: String(skill.config.path), extension: String(extension.config.path), updatedAt: skill.updatedAt },
    )
    await fixture.capabilities.updateCapability(mcp.id, {
      description: "Changed after focus",
      config: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
    })
    await fixture.roles.updateRole(role.id, { description: "changed role" })
    const stored = getActorFocus(fixture.db, focus.id)
    assert.equal(stored?.roleSnapshot?.capabilities?.length, 3)
    assert.deepEqual(stored?.roleSnapshot, snapshot)

    const loader = await resources.resourceLoader(fixture.cwd, snapshot)
    assert.deepEqual(
      loader.getSkills().skills.map((entry) => entry.name),
      ["runtime-skill"],
    )
    assert.equal(loader.getExtensions().errors.length, 0)
    assert.equal(await waitForTool(loader, "capability_probe_tool"), true)
    backend = await sessionFromSnapshot(fixture, resources, snapshot, focus.id)
    const session = sessionOf(backend)
    assert.deepEqual(
      session.resourceLoader.getSkills().skills.map((entry) => entry.name),
      ["runtime-skill"],
    )
    assert.ok(session.getActiveToolNames().includes("capability_probe_tool"))
    assert.equal(await waitForTool(session.resourceLoader, "mcp__probe_mcp__echo"), true)
    const echo = extensionTools(session.resourceLoader).get("mcp__probe_mcp__echo")
    assert.ok(echo !== undefined)
    const result = (await echo.definition.execute("call-1", { text: "hello" }, undefined, undefined, {})) as {
      content: Array<{ text?: string }>
    }
    assert.match(JSON.stringify(result), /echo:hello:runtime-token-9988/u)

    await fixture.capabilities.updateCapability(extension.id, { enabled: false })
    const second = await fixture.service.openFocus({
      title: "disabled capability",
      goal: "skip disabled entries",
      stages: ["调研", "实现"],
      role: role.id,
    })
    const disabledSnapshot = second.roleSnapshot
    assert.ok(disabledSnapshot !== undefined)
    assert.equal(disabledSnapshot.capabilities?.find((entry) => entry.kind === "extension")?.enabled, false)
    const secondLoader = await resources.resourceLoader(fixture.cwd, disabledSnapshot)
    assert.deepEqual(
      secondLoader.getSkills().skills.map((entry) => entry.name),
      ["runtime-skill"],
    )
    assert.equal(extensionTools(secondLoader).has("capability_probe_tool"), false)
  } finally {
    if (backend !== undefined) await backend.dispose()
    await resources.dispose()
    fixture.close()
  }
})

test("deep MCP validation probes tools/list and reports failures", async () => {
  const fixture = makeFixture("ctrl-cap-probe-")
  try {
    const script = writeMcpProbe(fixture)
    const mcp = await fixture.capabilities.createCapability({
      kind: "mcp",
      name: "probe-mcp",
      config: { command: process.execPath, args: [script], env: { PROBE_TOKEN: "probe-token" } },
    })
    const shallow = await fixture.capabilities.validateCapability(mcp.id, false)
    assert.equal(shallow.ok, true)
    assert.equal(shallow.details?.tools, undefined)
    const deep = await fixture.capabilities.validateCapability(mcp.id, true)
    assert.equal(deep.ok, true)
    assert.deepEqual(deep.details?.tools, ["echo"])
    assert.equal(deep.details?.toolCount, 1)
    assert.equal(typeof deep.details?.durationMs, "number")
    assert.ok(typeof deep.at === "string")
    const stored = await fixture.capabilities.getCapability(mcp.id)
    assert.equal(stored?.validation?.ok, true)
    assert.deepEqual(stored?.validation?.details?.tools, ["echo"])
    const broken = await fixture.capabilities.createCapability({
      kind: "mcp",
      name: "broken-mcp",
      config: { command: process.execPath, args: ["-e", "process.exit(2)"] },
    })
    const failed = await fixture.capabilities.validateCapability(broken.id, true)
    assert.equal(failed.ok, false)
    assert.match(String(failed.error), /MCP server exited|failed/u)
    const storedBroken = await fixture.capabilities.getCapability(broken.id)
    assert.equal(storedBroken?.validation?.ok, false)
  } finally {
    fixture.close()
  }
})

test("snapshot parsing keeps old snapshots without capabilities working and rejects malformed entries", () => {
  const base = {
    id: "role-old",
    name: "old",
    description: "",
    systemPrompt: "",
    skills: ["alpha"],
    mcpServers: [],
    extensions: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
  const old = parseRoleSnapshot(base)
  assert.ok(old !== undefined)
  assert.equal(old.capabilities, undefined)
  assert.equal(old.workdir, "")
  assert.deepEqual(old.skills, ["alpha"])
  const entry = {
    id: "cap-1",
    kind: "skill" as const,
    name: "alpha",
    updatedAt: "2026-01-01T00:00:00.000Z",
    enabled: true,
    configHash: "sha256:abc",
    path: "/tmp/alpha/SKILL.md",
  }
  const withCaps = parseRoleSnapshot({ ...base, capabilities: [entry] })
  assert.deepEqual(withCaps?.capabilities, [entry])
  assert.equal(parseRoleSnapshot({ ...base, capabilities: "nope" }), undefined)
  assert.equal(parseRoleSnapshot({ ...base, capabilities: [{ ...entry, enabled: "yes" }] }), undefined)
  assert.equal(parseRoleSnapshot({ ...base, capabilities: [{ ...entry, kind: "theme" }] }), undefined)
  const snapshot: RoleSnapshot = { ...base, workdir: "/workspace/mqtt", capabilities: [entry] }
  assert.ok(snapshot.capabilities !== undefined)
  assert.equal(parseRoleSnapshot(snapshot)?.workdir, "/workspace/mqtt")
})

test("snapshot capabilities can point at a second unrelated extension without loading it", async () => {
  const fixture = makeFixture("ctrl-cap-unrelated-")
  const resources = createFocusPiResources(fixture.config)
  try {
    const { role } = await seedRole(fixture)
    const other = writeExtensionSource(fixture, "unrelated.ts", OTHER_EXTENSION_SOURCE)
    await fixture.capabilities.createCapability({ kind: "extension", name: "unrelated-ext", path: other })
    const focus = await fixture.service.openFocus({
      title: "selective capabilities",
      goal: "only bound extensions load",
      stages: ["调研", "实现"],
      role: role.id,
    })
    assert.ok(focus.roleSnapshot !== undefined)
    const loader = await resources.resourceLoader(fixture.cwd, focus.roleSnapshot)
    assert.equal(extensionTools(loader).has("capability_probe_tool"), true)
    assert.equal(extensionTools(loader).has("unrelated_tool"), false)
    assert.equal(loader.getExtensions().errors.length, 0)
  } finally {
    await resources.dispose()
    fixture.close()
  }
})
