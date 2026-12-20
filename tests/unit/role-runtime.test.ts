import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSession } from "@earendil-works/pi-coding-agent"
import type { Role } from "../../src/shared/role-types.ts"
import { isFocusDaemonRequest, parseFocusFrame } from "../../src/runtime/focus-protocol.ts"
import type { FocusSessionBackend } from "../../src/runtime/focus-session.ts"
import { createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Fixture {
  root: string
  config: FocusPiConfig
  cwd: string
  agentDir: string
  ctrlRoot: string
  extensionsDir: string
}

function makeFixture(prefix: string): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  const config = resolveFocusPiConfig({ homeDir: root, env: {} })
  const cwd = path.join(root, "work")
  const extensionsDir = path.join(config.ctrlRoot, "extensions")
  mkdirSync(cwd, { recursive: true })
  mkdirSync(extensionsDir, { recursive: true })
  return {
    root,
    config,
    cwd,
    agentDir: config.agentDir,
    ctrlRoot: config.ctrlRoot,
    extensionsDir,
  }
}

function makeRole(id: string, overrides: Partial<Role> = {}): Role {
  return {
    id,
    name: id,
    description: "",
    systemPrompt: "",
    workdir: "",
    skills: [],
    mcpServers: [],
    extensions: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

function writeSkill(skillFile: string, name: string): void {
  mkdirSync(path.dirname(skillFile), { recursive: true })
  writeFileSync(
    skillFile,
    ["---", `name: ${name}`, `description: ${name} description`, "---", `${name} instructions`].join("\n"),
  )
}

function probeExtensionSource(): string {
  return [
    "export default function roleProbe(pi: { registerTool(tool: unknown): void }) {",
    '  pi.registerTool({ name: "role_probe_tool", label: "Role probe", description: "Role probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "probe" }], details: {} }) })',
    "}",
  ].join("\n")
}

function leakExtensionSource(): string {
  return [
    "export default function projectLeak(pi: { registerTool(tool: unknown): void }) {",
    '  pi.registerTool({ name: "leak_project_tool", label: "leak", description: "leak", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) })',
    "}",
  ].join("\n")
}

function markerExtensionSource(markerFile: string): string {
  return [
    'import { writeFileSync } from "node:fs"',
    "export default function roleMarker(pi: { on(event: string, handler: (event: { type: string; reason?: string }) => void): void }) {",
    '  pi.on("session_shutdown", (event) => {',
    `    writeFileSync(${JSON.stringify(markerFile)}, String(event.reason ?? ""))`,
    "  })",
    "}",
  ].join("\n")
}

function writeExtensionsRegistry(ctrlRoot: string, entries: Array<Record<string, unknown>>): void {
  writeFileSync(path.join(ctrlRoot, "extensions.json"), JSON.stringify({ extensions: entries }, null, 2))
}

function seedProjectLeaks(cwd: string): void {
  const piDir = path.join(cwd, ".pi")
  mkdirSync(path.join(piDir, "extensions"), { recursive: true })
  writeFileSync(path.join(piDir, "extensions", "leak.ts"), leakExtensionSource())
  writeSkill(path.join(piDir, "skills", "leak-skill", "SKILL.md"), "leak-skill")
  writeFileSync(
    path.join(piDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        project_leak_mcp: { command: "node", args: ["-e", "setInterval(() => {}, 1000)"] },
      },
    }),
  )
  writeFileSync(path.join(cwd, "AGENTS.md"), "ROLE_PROJECT_AGENTS_MARKER")
}

function extensionToolNames(resourceLoader: {
  getExtensions: () => { extensions: Array<{ tools: Map<string, unknown> }> }
}): string[] {
  return resourceLoader
    .getExtensions()
    .extensions.flatMap((extension) => [...extension.tools.keys()])
}

function sessionOf(backend: FocusSessionBackend): AgentSession {
  return (backend as unknown as { session: AgentSession }).session
}

test("role resources load only selected skills and extensions and isolate project resources", async () => {
  const fixture = makeFixture("ctrl-role-runtime-resources-")
  const resources = createFocusPiResources(fixture.config)
  try {
    writeSkill(path.join(fixture.agentDir, "skills", "alpha-skill", "SKILL.md"), "alpha-skill")
    writeSkill(path.join(fixture.agentDir, "skills", "beta-skill", "SKILL.md"), "beta-skill")
    const probePath = path.join(fixture.extensionsDir, "role-probe.ts")
    writeFileSync(probePath, probeExtensionSource())
    writeExtensionsRegistry(fixture.ctrlRoot, [
      { name: "role-probe", description: "probe", path: probePath },
    ])
    seedProjectLeaks(fixture.cwd)
    const roleA = makeRole("role-a", { skills: ["alpha-skill"], extensions: ["role-probe"] })
    const roleB = makeRole("role-b")

    const servicesA = await resources.services(fixture.cwd, roleA)
    assert.deepEqual(
      servicesA.resourceLoader.getSkills().skills.map((skill) => skill.name),
      ["alpha-skill"],
    )
    assert.deepEqual(
      servicesA.resourceLoader.getExtensions().errors,
      [],
    )
    const extensionsA = servicesA.resourceLoader.getExtensions()
    const pathsA = extensionsA.extensions.map((extension) => extension.path)
    assert.ok(pathsA.includes("<inline:ctrl-provider>"))
    assert.ok(pathsA.includes("<inline:codemode>"))
    assert.ok(pathsA.includes(path.resolve(probePath)))
    assert.equal(pathsA.some((entry) => entry.includes(`${path.sep}.pi${path.sep}`)), false)
    const toolsA = extensionToolNames(servicesA.resourceLoader)
    assert.ok(toolsA.includes("role_probe_tool"))
    assert.equal(toolsA.includes("leak_project_tool"), false)
    assert.equal(servicesA.settingsManager.isProjectTrusted(), false)
    const agentsFilesA = servicesA.resourceLoader.getAgentsFiles().agentsFiles
    assert.ok(
      agentsFilesA.some(
        (file) =>
          file.path === path.join(fixture.cwd, "AGENTS.md") &&
          file.content.includes("ROLE_PROJECT_AGENTS_MARKER"),
      ),
    )

    const servicesB = await resources.services(fixture.cwd, roleB)
    assert.deepEqual(servicesB.resourceLoader.getSkills().skills, [])
    const extensionsB = servicesB.resourceLoader.getExtensions()
    assert.deepEqual(extensionsB.errors, [])
    assert.deepEqual(
      extensionsB.extensions.map((extension) => extension.path).sort(),
      ["<inline:codemode>", "<inline:ctrl-provider>"].sort(),
    )
    const toolsB = extensionToolNames(servicesB.resourceLoader)
    assert.equal(toolsB.includes("role_probe_tool"), false)
    assert.equal(toolsB.includes("leak_project_tool"), false)
    assert.equal(servicesB.settingsManager.isProjectTrusted(), false)

    const servicesNone = await resources.services(fixture.cwd)
    const pathsNone = servicesNone.resourceLoader.getExtensions().extensions.map((extension) => extension.path)
    assert.ok(pathsNone.includes("<inline:ctrl-provider>"))
    assert.ok(pathsNone.includes("<inline:codemode>"))
    assert.equal(servicesNone.settingsManager.isProjectTrusted(), false)
  } finally {
    await resources.dispose()
    rmTreeSync(fixture.root)
  }
})

test("resource and settings caches isolate role snapshots per cwd", async () => {
  const fixture = makeFixture("ctrl-role-runtime-cache-")
  const resources = createFocusPiResources(fixture.config)
  try {
    const roleA = makeRole("role-cache-a", { skills: ["alpha-skill"], systemPrompt: "A" })
    const roleB = makeRole("role-cache-b", { skills: ["beta-skill"], systemPrompt: "B" })

    const loaderA1 = await resources.resourceLoader(fixture.cwd, roleA)
    const loaderA2 = await resources.resourceLoader(fixture.cwd, roleA)
    const loaderB = await resources.resourceLoader(fixture.cwd, roleB)
    const loaderNone = await resources.resourceLoader(fixture.cwd)
    assert.equal(loaderA1, loaderA2)
    assert.notEqual(loaderA1, loaderB)
    assert.notEqual(loaderA1, loaderNone)

    const settingsA1 = await resources.settingsManager(fixture.cwd, roleA)
    const settingsA2 = await resources.settingsManager(fixture.cwd, roleA)
    const settingsB = await resources.settingsManager(fixture.cwd, roleB)
    const settingsNone = await resources.settingsManager(fixture.cwd)
    assert.equal(settingsA1, settingsA2)
    assert.notEqual(settingsA1, settingsB)
    assert.notEqual(settingsA1, settingsNone)
    assert.equal(settingsA1.isProjectTrusted(), false)
    assert.equal(settingsB.isProjectTrusted(), false)
    assert.equal(settingsNone.isProjectTrusted(), false)

    await resources.dispose()
    const loaderAfterDispose = await resources.resourceLoader(fixture.cwd, roleA)
    assert.notEqual(loaderAfterDispose, loaderA1)
  } finally {
    await resources.dispose()
    rmTreeSync(fixture.root)
  }
})

test("focus session with a role loads selected resources and emits session_shutdown on dispose", async () => {
  const fixture = makeFixture("ctrl-role-runtime-session-")
  const resources = createFocusPiResources(fixture.config)
  let backend: FocusSessionBackend | undefined
  try {
    writeSkill(path.join(fixture.agentDir, "skills", "alpha-skill", "SKILL.md"), "alpha-skill")
    const probePath = path.join(fixture.extensionsDir, "role-probe.ts")
    const markerPath = path.join(fixture.extensionsDir, "role-marker.ts")
    const markerFile = path.join(fixture.root, "shutdown-marker.txt")
    writeFileSync(probePath, probeExtensionSource())
    writeFileSync(markerPath, markerExtensionSource(markerFile))
    writeExtensionsRegistry(fixture.ctrlRoot, [
      { name: "role-marker", path: markerPath },
      { name: "role-probe", path: probePath },
    ])
    const role = makeRole("role-session", {
      skills: ["alpha-skill"],
      extensions: ["role-probe", "role-marker"],
      systemPrompt: "ROLE_SYSTEM_PROMPT_MARKER",
    })
    backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-role-session",
        title: "role session",
        goal: "load role resources",
        cwd: fixture.cwd,
        sessionDir: path.join(fixture.root, "focus-sessions"),
        systemPrompt: "SPEC_APPEND_MARKER",
        role,
      },
      config: fixture.config,
      resources,
      restored: false,
    })
    const session = sessionOf(backend)
    assert.deepEqual(
      session.resourceLoader.getSkills().skills.map((skill) => skill.name),
      ["alpha-skill"],
    )
    const active = session.getActiveToolNames()
    assert.ok(active.includes("role_probe_tool"), active.join(","))
    const prompt = session.systemPrompt ?? ""
    assert.equal(prompt.split("SPEC_APPEND_MARKER").length - 1, 1)
    assert.equal(prompt.includes("ROLE_SYSTEM_PROMPT_MARKER"), false)
    assert.equal(existsSync(markerFile), false)
    await backend.dispose()
    assert.equal(existsSync(markerFile), true)
    assert.equal(readFileSync(markerFile, "utf8"), "quit")
    backend = undefined
  } finally {
    if (backend !== undefined) await backend.dispose()
    await resources.dispose()
    rmTreeSync(fixture.root)
  }
})

test("focus protocol parses valid role snapshots and rejects invalid ones", () => {
  const role = makeRole("role-wire", {
    name: "Wire Role",
    systemPrompt: "wire prompt",
    skills: ["alpha-skill"],
    mcpServers: ["wire-mcp"],
    extensions: ["wire-ext"],
  })
  const baseSpec = {
    focusId: "foc-wire",
    title: "wire",
    goal: "wire role",
    cwd: "/tmp/work",
    sessionDir: "/tmp/sessions/foc-wire",
  }
  const validFrame = parseFocusFrame(
    JSON.stringify({ id: "open-1", op: "open", spec: { ...baseSpec, role } }),
  )
  assert.ok(validFrame !== undefined)
  assert.ok(isFocusDaemonRequest(validFrame))
  assert.equal(validFrame.op, "open")
  if (validFrame.op === "open") assert.deepEqual(validFrame.spec.role, role)

  const noRoleFrame = parseFocusFrame(
    JSON.stringify({ id: "open-2", op: "open", spec: baseSpec }),
  )
  assert.ok(noRoleFrame !== undefined)
  assert.ok(isFocusDaemonRequest(noRoleFrame))
  assert.equal(noRoleFrame.op, "open")
  if (noRoleFrame.op === "open") assert.equal(noRoleFrame.spec.role, undefined)

  for (const invalidRole of [
    { ...role, skills: "not-an-array" },
    { ...role, name: 42 },
    null,
    "role",
  ]) {
    const frame = parseFocusFrame(
      JSON.stringify({ id: "open-bad", op: "open", spec: { ...baseSpec, role: invalidRole } }),
    )
    assert.equal(frame, undefined)
  }
})
