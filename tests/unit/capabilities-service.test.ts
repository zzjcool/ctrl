import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { resolveConfigSecrets } from "../../src/capabilities/secrets.ts"
import { CapabilityError, createCapabilityService } from "../../src/capabilities/service.ts"
import type { CapabilityService } from "../../src/capabilities/service.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import type { RoleService } from "../../src/focus/roles.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Fixture {
  home: string
  config: FocusPiConfig
  db: MemoryDb
  capabilities: CapabilityService
  roles: RoleService
  setNow(value: Date): void
  close(): void
}

function fixture(prefix: string, setup?: (config: FocusPiConfig) => void): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), prefix))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  mkdirSync(config.ctrlRoot, { recursive: true })
  setup?.(config)
  const db = openMemoryDb(":memory:")
  let current = new Date("2026-01-01T00:00:00.000Z")
  const now = () => current
  return {
    home,
    config,
    db,
    capabilities: createCapabilityService({ db, config, now }),
    roles: createRoleService({ db, config, now }),
    setNow(value: Date) {
      current = value
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

async function expectCapabilityError(run: () => Promise<unknown>, status: number): Promise<CapabilityError> {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof CapabilityError, `expected CapabilityError, got ${String(error)}`)
    assert.equal(error.status, status)
    return error
  }
  assert.fail(`expected CapabilityError ${status}`)
}

function skillContent(name: string, description: string, body: string = "Do the thing"): string {
  return ["---", `name: ${name}`, `description: ${description}`, "---", body].join("\n")
}

test("skill capabilities upload content into the managed directory", async () => {
  const h = fixture("ctrl-cap-skill-")
  try {
    const created = await h.capabilities.createCapability({
      kind: "skill",
      content: skillContent("alpha-skill", "Alpha skill description"),
    })
    assert.match(created.id, /^cap-/u)
    assert.equal(created.kind, "skill")
    assert.equal(created.name, "alpha-skill")
    assert.equal(created.description, "Alpha skill description")
    assert.equal(created.enabled, true)
    assert.equal(created.validation, null)
    assert.equal(created.refs, 0)
    assert.deepEqual(created.source, {
      type: "upload",
      path: path.join(h.config.ctrlRoot, "capabilities", "skills", created.id, "SKILL.md"),
    })
    const managed = String(created.config.path)
    assert.equal(managed, path.join(h.config.ctrlRoot, "capabilities", "skills", created.id, "SKILL.md"))
    assert.equal(existsSync(managed), true)
    assert.match(readFileSync(managed, "utf8"), /Alpha skill description/u)

    const fetched = await h.capabilities.getCapability(created.id)
    assert.deepEqual(fetched, created)
    const listed = await h.capabilities.listCapabilities()
    assert.deepEqual(listed.capabilities, [created])
    const filtered = await h.capabilities.listCapabilities("mcp")
    assert.deepEqual(filtered.capabilities, [])
  } finally {
    h.close()
  }
})

test("skill capabilities copy a local directory and inject missing frontmatter", async () => {
  const h = fixture("ctrl-cap-skill-path-")
  try {
    const sourceDir = path.join(h.home, "source-skill")
    mkdirSync(path.join(sourceDir, "scripts"), { recursive: true })
    writeFileSync(path.join(sourceDir, "SKILL.md"), ["---", "name: local-skill", "---", "Use scripts/run.sh"].join("\n"))
    writeFileSync(path.join(sourceDir, "scripts", "run.sh"), "echo hi\n")
    const created = await h.capabilities.createCapability({
      kind: "skill",
      name: "local-skill",
      description: "Local skill description",
      path: sourceDir,
    })
    assert.equal(created.name, "local-skill")
    assert.equal(created.description, "Local skill description")
    assert.equal(created.source.type, "local-path")
    assert.equal(created.source.path, sourceDir)
    const managed = path.dirname(String(created.config.path))
    assert.equal(existsSync(path.join(managed, "scripts", "run.sh")), true)
    assert.match(readFileSync(String(created.config.path), "utf8"), /description: Local skill description/u)
  } finally {
    h.close()
  }
})

test("skill creation rejects invalid drafts and duplicate names", async () => {
  const h = fixture("ctrl-cap-skill-errors-")
  try {
    const missing = await expectCapabilityError(() => h.capabilities.createCapability({ kind: "skill" }), 400)
    assert.equal(missing.body?.field, "content")
    const badName = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "skill", content: skillContent("Bad Name", "desc") }),
      400,
    )
    assert.equal(badName.body?.field, "name")
    const noFrontmatter = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "skill", content: "plain markdown" }),
      400,
    )
    assert.equal(noFrontmatter.body?.field, "content")
    const noDescription = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "skill", content: ["---", "name: no-desc", "---", "body"].join("\n") }),
      400,
    )
    assert.equal(noDescription.body?.field, "description")
    const unknown = await expectCapabilityError(
      () =>
        h.capabilities.createCapability({
          kind: "skill",
          content: skillContent("ok-skill", "fine"),
          nope: true,
        }),
      400,
    )
    assert.equal(unknown.body?.field, "nope")
    await h.capabilities.createCapability({ kind: "skill", content: skillContent("taken-skill", "first") })
    const duplicate = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "skill", content: skillContent("taken-skill", "second") }),
      409,
    )
    assert.equal(duplicate.body?.field, "name")
    const mismatch = await expectCapabilityError(
      () =>
        h.capabilities.createCapability({
          kind: "skill",
          name: "other-name",
          content: skillContent("front-name", "desc"),
        }),
      400,
    )
    assert.equal(mismatch.body?.field, "name")
    const missingPath = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "skill", path: path.join(h.home, "nope") }),
      400,
    )
    assert.equal(missingPath.body?.field, "path")
  } finally {
    h.close()
  }
})

test("skill updates edit content, description, enabled and keep validation unless content changes", async () => {
  const h = fixture("ctrl-cap-skill-update-")
  try {
    const created = await h.capabilities.createCapability({
      kind: "skill",
      content: skillContent("edit-skill", "Before description", "before body"),
    })
    const validated = await h.capabilities.validateCapability(created.id, false)
    assert.equal(validated.ok, true)
    assert.equal(validated.error, undefined)
    h.setNow(new Date("2026-01-02T00:00:00.000Z"))
    const described = await h.capabilities.updateCapability(created.id, { description: "After description" })
    assert.equal(described.description, "After description")
    assert.equal(described.validation?.ok, true)
    assert.equal(described.updatedAt, "2026-01-02T00:00:00.000Z")
    assert.match(readFileSync(String(described.config.path), "utf8"), /description: After description/u)
    assert.match(readFileSync(String(described.config.path), "utf8"), /before body/u)
    const toggled = await h.capabilities.updateCapability(created.id, { enabled: false })
    assert.equal(toggled.enabled, false)
    assert.equal(toggled.validation?.ok, true)
    assert.equal((await h.capabilities.listCapabilities()).capabilities[0]?.enabled, false)
    const edited = await h.capabilities.updateCapability(created.id, {
      content: skillContent("edit-skill", "After description", "after body"),
    })
    assert.equal(edited.validation, null)
    assert.match(readFileSync(String(edited.config.path), "utf8"), /after body/u)
    const renamed = await expectCapabilityError(
      () => h.capabilities.updateCapability(created.id, { name: "other" }),
      400,
    )
    assert.equal(renamed.body?.field, "name")
    const kindChanged = await expectCapabilityError(
      () => h.capabilities.updateCapability(created.id, { kind: "mcp" }),
      400,
    )
    assert.equal(kindChanged.body?.field, "kind")
    await expectCapabilityError(() => h.capabilities.updateCapability("cap-missing", { enabled: true }), 404)
    await expectCapabilityError(() => h.capabilities.updateCapability(created.id, { nope: 1 }), 400)
  } finally {
    h.close()
  }
})

test("remote URL MCP capabilities store Authorization as a masked header secret", async () => {
  const h = fixture("ctrl-cap-mcp-remote-")
  try {
    const rawToken = "Bearer remote-secret-token-9876"
    const created = await h.capabilities.createCapability({
      kind: "mcp",
      name: "remote-mcp",
      description: "Remote MCP",
      config: {
        url: "https://mcp.example.com/stream",
        headers: { Authorization: rawToken },
        exposure: "codemode",
      },
    })
    assert.equal(created.kind, "mcp")
    assert.equal(created.name, "remote-mcp")
    assert.equal(created.source.type, "mcp-form")
    assert.equal(created.config.url, "https://mcp.example.com/stream")
    assert.equal(created.config.exposure, "codemode")
    const auth = created.config.headers as Record<string, any>
    assert.equal(auth.Authorization.$secret, true)
    assert.equal(auth.Authorization.hasValue, true)
    assert.equal(auth.Authorization.hint, "••••9876")
    assert.equal(auth.Authorization.ref, `secret://${encodeURIComponent(created.id)}/headers/Authorization`)
    assert.equal(JSON.stringify(created).includes(rawToken), false)
    const row = h.db.prepare("SELECT config_json FROM capabilities WHERE id = ?").get(created.id) as { config_json: string }
    assert.equal(row.config_json.includes(rawToken), false)
    assert.equal(row.config_json.includes("remote-secret-token-9876"), false)
    const resolved = resolveConfigSecrets(JSON.parse(row.config_json) as Record<string, unknown>, h.config.ctrlRoot)
    assert.equal((resolved.headers as Record<string, string>).Authorization, rawToken)
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    assert.match(readFileSync(secretsFile, "utf8"), /remote-secret-token-9876/u)
  } finally {
    h.close()
  }
})

test("MCP capabilities store literal secrets in a 0600 file and mask them in responses", async () => {
  const h = fixture("ctrl-cap-mcp-")
  try {
    const created = await h.capabilities.createCapability({
      kind: "mcp",
      name: "probe-mcp",
      description: "Probe server",
      config: {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        env: { API_TOKEN: "old-token-1234", PLAIN: "${HOME}" },
        headers: { Authorization: "Bearer abc12345" },
        exposure: "codemode",
        timeout: 5000,
      },
    })
    assert.equal(created.name, "probe-mcp")
    assert.equal(created.kind, "mcp")
    assert.equal(created.source.type, "mcp-form")
    const env = created.config.env as Record<string, unknown>
    const token = env.API_TOKEN as { $secret: boolean; ref: string; hasValue: boolean; hint: string }
    assert.equal(token.$secret, true)
    assert.equal(token.ref, `secret://${encodeURIComponent(created.id)}/env/API_TOKEN`)
    assert.equal(token.hasValue, true)
    assert.equal(token.hint, "••••1234")
    assert.equal(env.PLAIN, "${HOME}")
    const headers = created.config.headers as Record<string, unknown>
    assert.equal((headers.Authorization as { $secret?: boolean }).$secret, true)
    assert.equal((headers.Authorization as { hint?: string }).hint, "••••2345")
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    assert.equal(existsSync(secretsFile), true)
    assert.equal(statSync(secretsFile).mode & 0o777, 0o600)
    const secretsText = readFileSync(secretsFile, "utf8")
    assert.match(secretsText, /old-token-1234/u)
    assert.match(secretsText, /Bearer abc12345/u)
    const row = h.db.prepare("SELECT config_json FROM capabilities WHERE id = ?").get(created.id) as { config_json: string }
    assert.equal(row.config_json.includes("old-token-1234"), false)
    assert.equal(row.config_json.includes("Bearer abc12345"), false)
    assert.equal(JSON.stringify(created).includes("old-token-1234"), false)

    const validated = await h.capabilities.validateCapability(created.id, false)
    assert.equal(validated.ok, true)
    assert.equal((validated.details as { transport?: string }).transport, "stdio")
    h.setNow(new Date("2026-01-03T00:00:00.000Z"))
    const patched = await h.capabilities.updateCapability(created.id, {
      description: "Updated probe",
      config: {
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        env: { API_TOKEN: { $secret: true, ref: token.ref }, NEW_TOKEN: "new-token-5678" },
      },
    })
    assert.equal(patched.description, "Updated probe")
    assert.equal(patched.validation, null)
    const nextEnv = patched.config.env as Record<string, unknown>
    assert.equal((nextEnv.API_TOKEN as { ref?: string }).ref, token.ref)
    assert.equal((nextEnv.NEW_TOKEN as { $secret?: boolean; hint?: string }).$secret, true)
    assert.equal((nextEnv.NEW_TOKEN as { $secret?: boolean; hint?: string }).hint, "••••5678")
    const secretsAfter = readFileSync(secretsFile, "utf8")
    assert.match(secretsAfter, /old-token-1234/u)
    assert.match(secretsAfter, /new-token-5678/u)
    const stale = await h.capabilities.updateCapability(created.id, {
      config: { command: process.execPath, env: { NEW_TOKEN: { $secret: true } } },
    })
    assert.equal(((stale.config.env as Record<string, unknown>).NEW_TOKEN as { ref?: string }).ref?.includes("NEW_TOKEN"), true)
    assert.equal(readFileSync(secretsFile, "utf8").includes("old-token-1234"), true)
    assert.equal(readFileSync(secretsFile, "utf8").includes("new-token-5678"), true)
  } finally {
    h.close()
  }
})

test("MCP draft validation enforces transport, urls, types and warnings", async () => {
  const h = fixture("ctrl-cap-mcp-validate-")
  try {
    const missing = await h.capabilities.validateDraft({ kind: "mcp", name: "bad name", config: {} })
    assert.equal(missing.ok, false)
    assert.equal(missing.field, "name")
    const noTransport = await h.capabilities.validateDraft({ kind: "mcp", name: "no-transport", config: {} })
    assert.equal(noTransport.ok, false)
    assert.equal(noTransport.field, "config")
    const both = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "both",
      config: { command: "node", url: "https://example.com/mcp" },
    })
    assert.equal(both.ok, false)
    const sse = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "sse",
      config: { url: "https://example.com/mcp", type: "sse" },
    })
    assert.equal(sse.ok, false)
    assert.equal(sse.field, "config.type")
    const insecureAuth = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "auth",
      config: { url: "http://example.com/mcp", auth: { token: "x" } },
    })
    assert.equal(insecureAuth.ok, false)
    assert.equal(insecureAuth.field, "config.url")
    const loopback = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "local-auth",
      config: { url: "http://127.0.0.1:9999/mcp", auth: { token: "x" } },
    })
    assert.equal(loopback.ok, true)
    const badEnv = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "bad-env",
      config: { command: "node", env: { N: 42 } },
    })
    assert.equal(badEnv.ok, false)
    assert.equal(badEnv.field, "config.env")
    const badExposure = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "bad-exposure",
      config: { command: "node", exposure: "always" },
    })
    assert.equal(badExposure.ok, false)
    const badTimeout = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "bad-timeout",
      config: { command: "node", timeout: -1 },
    })
    assert.equal(badTimeout.ok, false)
    const warned = await h.capabilities.validateDraft({
      kind: "mcp",
      name: "warned",
      config: { command: "node", env: { MISSING: "${CTRL_CAP_TEST_MISSING_VAR}", CMD: "!echo hi" } },
    })
    assert.equal(warned.ok, true)
    assert.ok(warned.warnings.some((entry) => entry.includes("CTRL_CAP_TEST_MISSING_VAR")))
    assert.ok(warned.warnings.some((entry) => entry.includes("will execute a command")))
    await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "mcp", name: "bad", config: { url: "ftp://example.com" } }),
      400,
    )
  } finally {
    h.close()
  }
})

test("extension capabilities validate static exports and store a reference path", async () => {
  const h = fixture("ctrl-cap-ext-")
  try {
    const file = path.join(h.home, "probe.mjs")
    writeFileSync(file, "export default function probe() {}\n")
    const draft = await h.capabilities.validateDraft({ kind: "extension", name: "probe-ext", path: file })
    assert.equal(draft.ok, true)
    assert.ok(draft.warnings.some((entry) => entry.includes("无沙箱")))
    const created = await h.capabilities.createCapability({
      kind: "extension",
      name: "probe-ext",
      description: "Probe extension",
      path: file,
    })
    assert.equal(created.kind, "extension")
    const managed = path.join(h.config.ctrlRoot, "capabilities", "extensions", created.id, "probe.mjs")
    assert.deepEqual(created.config, { path: managed })
    assert.deepEqual(created.source, { type: "local-path", path: file })
    assert.match(readFileSync(managed, "utf8"), /export default function probe/u)
    const badFile = path.join(h.home, "plain.mjs")
    writeFileSync(badFile, "export const nothing = 1\n")
    const invalid = await h.capabilities.validateDraft({ kind: "extension", name: "bad-ext", path: badFile })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.field, "path")
    const missing = await expectCapabilityError(
      () => h.capabilities.createCapability({ kind: "extension", name: "missing", path: path.join(h.home, "nope.mjs") }),
      400,
    )
    assert.equal(missing.body?.field, "path")
    const dir = path.join(h.home, "dir-ext")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "index.ts"), "module.exports = () => {}\n")
    const dirDraft = await h.capabilities.validateDraft({ kind: "extension", name: "dir-ext", path: dir })
    assert.equal(dirDraft.ok, true)
    const validated = await h.capabilities.validateCapability(created.id, true)
    assert.equal(validated.ok, true)
    assert.match(String((validated.details as { note?: string }).note), /Phase 2/u)
    const updatedFile = path.join(h.home, "probe2.mjs")
    writeFileSync(updatedFile, "export default function probe2() {}\n")
    const updated = await h.capabilities.updateCapability(created.id, { path: updatedFile })
    const managedUpdated = path.join(h.config.ctrlRoot, "capabilities", "extensions", created.id, "probe2.mjs")
    assert.deepEqual(updated.config, { path: managedUpdated })
    assert.equal(existsSync(managed), false)
    assert.match(readFileSync(managedUpdated, "utf8"), /probe2/u)
    assert.equal(updated.validation, null)
  } finally {
    h.close()
  }
})

test("capability deletion refuses referenced roles unless forced and cleans files and secrets", async () => {
  const h = fixture("ctrl-cap-delete-")
  try {
    const skill = await h.capabilities.createCapability({
      kind: "skill",
      content: skillContent("shared-skill", "Shared skill"),
    })
    const mcp = await h.capabilities.createCapability({
      kind: "mcp",
      name: "shared-mcp",
      config: { command: process.execPath, env: { TOKEN: "to-be-removed" } },
    })
    const extFile = path.join(h.home, "shared.mjs")
    writeFileSync(extFile, "export default function shared() {}\n")
    const extension = await h.capabilities.createCapability({
      kind: "extension",
      name: "shared-ext",
      path: extFile,
    })
    const role = await h.roles.createRole({
      name: "bound-role",
      skills: ["shared-skill"],
      mcpServers: ["shared-mcp"],
      extensions: ["shared-ext"],
    })
    const listed = await h.capabilities.listCapabilities()
    assert.equal(listed.capabilities.every((entry) => entry.refs === 1), true)
    const blocked = await expectCapabilityError(() => h.capabilities.deleteCapability(skill.id, false), 409)
    assert.deepEqual(blocked.body?.roles, [{ id: role.id, name: "bound-role" }])
    const skillDir = path.dirname(String(skill.config.path))
    await h.capabilities.deleteCapability(skill.id, true)
    assert.equal(existsSync(skillDir), false)
    const afterSkill = await h.roles.getRole(role.id)
    assert.deepEqual(afterSkill?.skills, [])
    assert.deepEqual(afterSkill?.mcpServers, ["shared-mcp"])
    await h.capabilities.deleteCapability(mcp.id, true)
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    assert.equal(readFileSync(secretsFile, "utf8").includes("to-be-removed"), false)
    await h.capabilities.deleteCapability(extension.id, true)
    assert.equal(existsSync(path.join(h.config.ctrlRoot, "capabilities", "extensions", extension.id)), false)
    assert.equal(existsSync(extFile), true)
    const afterAll = await h.roles.getRole(role.id)
    assert.deepEqual(afterAll?.skills, [])
    assert.deepEqual(afterAll?.mcpServers, [])
    assert.deepEqual(afterAll?.extensions, [])
    assert.equal(existsSync(extFile), true)
    assert.deepEqual((await h.capabilities.listCapabilities()).capabilities, [])
    await expectCapabilityError(() => h.capabilities.deleteCapability("cap-missing", false), 404)
  } finally {
    h.close()
  }
})

test("role options carry capability metadata and default roles stay empty", async () => {
  const h = fixture("ctrl-cap-options-")
  try {
    const skill = await h.capabilities.createCapability({
      kind: "skill",
      content: skillContent("option-skill", "Option skill"),
    })
    const mcp = await h.capabilities.createCapability({
      kind: "mcp",
      name: "option-mcp",
      config: { command: process.execPath, env: { TOKEN: "option-secret" } },
    })
    await h.capabilities.validateCapability(skill.id, false)
    const plain = await h.roles.createRole({ name: "plain-role" })
    assert.deepEqual(plain.skills, [])
    assert.deepEqual(plain.mcpServers, [])
    assert.deepEqual(plain.extensions, [])
    const bound = await h.roles.createRole({ name: "option-role", skills: ["option-skill"], mcpServers: ["option-mcp"] })
    assert.deepEqual(bound.skills, ["option-skill"])
    assert.deepEqual(bound.mcpServers, ["option-mcp"])
    const snapshot = h.roles.roleSnapshot(bound.id)
    assert.deepEqual(snapshot?.skills, ["option-skill"])
    const options = await h.roles.listRoleOptions()
    assert.deepEqual(options.skills[0], {
      name: "option-skill",
      description: "Option skill",
      id: skill.id,
      kind: "skill",
      enabled: true,
      status: "ok",
      source: "upload",
    })
    assert.equal(options.mcpServers[0]?.name, "option-mcp")
    assert.equal(options.mcpServers[0]?.status, "unchecked")
    assert.equal(options.mcpServers[0]?.source, "mcp-form")
    assert.equal(JSON.stringify(options).includes("option-secret"), false)
    assert.deepEqual(options.errors, [])
    await h.capabilities.updateCapability(skill.id, { enabled: false })
    const disabled = await h.roles.listRoleOptions()
    assert.equal(disabled.skills[0]?.enabled, false)
    assert.equal(disabled.skills[0]?.status, "disabled")
    const kept = await h.roles.updateRole(bound.id, { skills: ["option-skill"], description: "kept" })
    assert.deepEqual(kept.skills, ["option-skill"])
    await assert.rejects(() => h.roles.updateRole(bound.id, { skills: ["ghost-skill"] }), /skills/u)
    assert.deepEqual((await h.roles.getRole(bound.id))?.skills, ["option-skill"])
  } finally {
    h.close()
  }
})

test("legacy registry files import once with secrets stored outside the database", async () => {
  const h = fixture("ctrl-cap-import-", (config) => {
    const alphaDir = path.join(config.agentDir, "skills", "legacy-alpha")
    mkdirSync(alphaDir, { recursive: true })
    writeFileSync(
      path.join(alphaDir, "SKILL.md"),
      skillContent("legacy-alpha", "Legacy alpha skill"),
    )
    writeFileSync(
      path.join(config.ctrlRoot, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "legacy-server": {
            description: "Legacy server",
            command: "node",
            args: ["server.js"],
            env: { SECRET: "legacy-secret" },
          },
          "broken-server": { description: "no transport" },
        },
      }),
    )
    const extFile = path.join(config.ctrlRoot, "legacy-ext.mjs")
    writeFileSync(extFile, "export default function legacy() {}\n")
    writeFileSync(
      path.join(config.ctrlRoot, "extensions.json"),
      JSON.stringify({
        extensions: [
          { name: "legacy-ext", description: "Legacy extension", path: "legacy-ext.mjs" },
          { name: "missing-ext", path: "missing.mjs" },
        ],
      }),
    )
  })
  try {
    const listed = await h.capabilities.listCapabilities()
    assert.deepEqual(
      listed.capabilities.map((entry) => `${entry.kind}:${entry.name}`).sort(),
      ["extension:legacy-ext", "mcp:legacy-server", "skill:legacy-alpha"],
    )
    assert.equal(listed.errors.length, 2)
    assert.ok(listed.errors.some((entry) => entry.message.includes("broken-server")))
    assert.ok(listed.errors.some((entry) => entry.message.includes("missing-ext")))
    const server = listed.capabilities.find((entry) => entry.name === "legacy-server")
    assert.equal(server?.source.type, "mcp-json")
    assert.equal((server?.config.env as Record<string, unknown>)?.SECRET !== undefined, true)
    assert.equal(JSON.stringify(listed).includes("legacy-secret"), false)
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    assert.equal(readFileSync(secretsFile, "utf8").includes("legacy-secret"), true)
    const skill = listed.capabilities.find((entry) => entry.name === "legacy-alpha")
    assert.equal(skill?.source.type, "legacy-file")
    assert.equal(skill?.refs, 0)
    const options = await h.roles.listRoleOptions()
    assert.equal(options.skills[0]?.name, "legacy-alpha")
    assert.equal(options.errors.length, 2)
    await h.capabilities.deleteCapability(skill!.id, false)
    const again = await h.capabilities.listCapabilities()
    assert.equal(again.capabilities.some((entry) => entry.name === "legacy-alpha"), false)
    assert.equal(again.capabilities.length, 2)
    assert.equal(JSON.stringify(again.capabilities).includes("legacy-secret"), false)
    const stats = statSync(path.join(h.config.agentDir, "skills", "legacy-alpha", "SKILL.md"))
    assert.equal(stats.isFile(), true)
    assert.equal(existsSync(path.join(h.config.ctrlRoot, "capabilities", "skills", skill!.id, "SKILL.md")), false)
  } finally {
    h.close()
  }
})
