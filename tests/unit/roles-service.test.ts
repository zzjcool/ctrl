import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  ROLE_DESCRIPTION_MAX,
  ROLE_DESCRIPTION_MAX_HARD,
  ROLE_LIST_MAX,
  ROLE_LIST_MAX_HARD,
  ROLE_NAME_MAX,
  ROLE_NAME_MAX_HARD,
  ROLE_SYSTEM_PROMPT_MAX,
  ROLE_SYSTEM_PROMPT_MAX_HARD,
  RoleError,
  createRoleService,
  resolveRoleRef,
} from "../../src/focus/roles.ts"
import type { RoleService } from "../../src/focus/roles.ts"
import { createActorFocus, getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { DatabaseSync } from "node:sqlite"
import { SCHEMA_VERSION, migrateRoleWorkdir, openMemoryDb } from "../../src/memory/db.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiConfig } from "../../src/runtime/pi-config.ts"
import { discoverRoleRegistry, roleLoaderOptions, roleOptionsFromRegistry } from "../../src/shared/role-resources.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Fixture {
  home: string
  config: FocusPiConfig
  db: MemoryDb
  service: RoleService
  alphaPath: string
  betaPath: string
  extPath: string
  setNow(value: Date): void
  close(): void
}

function fixture(): Fixture {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-roles-service-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  const alphaDir = path.join(config.agentDir, "skills", "alpha")
  const betaDir = path.join(config.agentDir, "skills", "beta")
  mkdirSync(alphaDir, { recursive: true })
  mkdirSync(betaDir, { recursive: true })
  const alphaPath = path.join(alphaDir, "SKILL.md")
  const betaPath = path.join(betaDir, "SKILL.md")
  writeFileSync(alphaPath, ["---", "name: alpha", "description: Alpha skill", "---", "Alpha body"].join("\n"))
  writeFileSync(betaPath, ["---", "name: beta", "description: Beta skill", "---", "Beta body"].join("\n"))
  const extPath = path.join(config.ctrlRoot, "ext-one.mjs")
  writeFileSync(extPath, "export default function () {}\n")
  mkdirSync(config.ctrlRoot, { recursive: true })
  writeFileSync(
    path.join(config.ctrlRoot, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          "trusted-server": {
            description: "Trusted server",
            command: "node",
            args: ["server.js"],
            env: { API_TOKEN: "secret-value" },
          },
          "url-server": { url: "https://example.com/mcp" },
          "disabled-server": { enabled: false, command: "node" },
          "broken-server": { description: "no transport" },
        },
      },
      null,
      2,
    ),
  )
  writeFileSync(
    path.join(config.ctrlRoot, "extensions.json"),
    JSON.stringify(
      {
        extensions: [
          { name: "ext-one", description: "Extension one", path: "ext-one.mjs" },
          { name: "missing-ext", path: "missing.mjs" },
          { name: "", path: "ext-one.mjs" },
        ],
      },
      null,
      2,
    ),
  )
  const db = openMemoryDb(":memory:")
  let current = new Date("2026-01-01T00:00:00.000Z")
  const service = createRoleService({ db, config, now: () => current })
  return {
    home,
    config,
    db,
    service,
    alphaPath,
    betaPath,
    extPath,
    setNow(value: Date) {
      current = value
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

async function rejectsStatus(promise: Promise<unknown> | (() => unknown), status: number): Promise<void> {
  const run = typeof promise === "function" ? Promise.resolve().then(promise) : promise
  await assert.rejects(run, (error: unknown) => error instanceof RoleError && error.status === status)
}

test("migration 49 creates the roles table with the expected columns", () => {
  const h = fixture()
  try {
    assert.ok(SCHEMA_VERSION >= 55)
    const table = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'roles'").get() as
      | { name?: unknown }
      | undefined
    assert.equal(String(table?.name), "roles")
    const columns = new Set(
      (h.db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) =>
        String(row.name),
      ),
    )
    for (const name of [
      "id",
      "name",
      "description",
      "system_prompt",
      "workdir",
      "skills_json",
      "mcp_servers_json",
      "extensions_json",
      "created_at",
      "updated_at",
    ]) {
      assert.ok(columns.has(name), `missing column ${name}`)
    }
  } finally {
    h.close()
  }
})

test("migration 55 adds workdir to an existing roles table without losing rows", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(
      "CREATE TABLE roles (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', system_prompt TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', mcp_servers_json TEXT NOT NULL DEFAULT '[]', extensions_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    )
    db.prepare(
      "INSERT INTO roles (id, name, description, system_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("role-old", "old-role", "desc", "prompt", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
    const before = (db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name),
    )
    assert.equal(before.includes("workdir"), false)
    migrateRoleWorkdir(db)
    migrateRoleWorkdir(db)
    const after = (db.prepare("PRAGMA table_info(roles)").all() as Array<Record<string, unknown>>).map((row) =>
      String(row.name),
    )
    assert.ok(after.includes("workdir"))
    const row = db.prepare("SELECT name, workdir FROM roles WHERE id = ?").get("role-old") as Record<string, unknown>
    assert.equal(row.name, "old-role")
    assert.equal(row.workdir, "")
  } finally {
    db.close()
  }
})

test("createRole trims, deduplicates and persists exact role fields", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({
      name: "  reviewer  ",
      description: "  focused review  ",
      systemPrompt: "  check evidence first  ",
      workdir: `  ${h.home}/  `,
      skills: [" alpha ", "alpha", "beta"],
      mcpServers: ["trusted-server", "trusted-server"],
      extensions: ["ext-one"],
    })
    assert.match(role.id, /^role-/u)
    assert.equal(role.name, "reviewer")
    assert.equal(role.description, "focused review")
    assert.equal(role.systemPrompt, "check evidence first")
    assert.equal(role.workdir, path.resolve(h.home))
    assert.deepEqual(role.skills, ["alpha", "beta"])
    assert.deepEqual(role.mcpServers, ["trusted-server"])
    assert.deepEqual(role.extensions, ["ext-one"])
    assert.equal(role.createdAt, "2026-01-01T00:00:00.000Z")
    assert.equal(role.updatedAt, "2026-01-01T00:00:00.000Z")
    assert.deepEqual(h.service.getRole(role.id), role)
    assert.deepEqual(h.service.resolveRole("reviewer"), role)
    assert.deepEqual(h.service.roleSnapshot(`  ${role.id}  `), role)
    const snapshot = h.service.roleSnapshot(role.id)
    assert.ok(snapshot !== undefined)
    snapshot.skills.push("mutated")
    assert.deepEqual(h.service.getRole(role.id)?.skills, ["alpha", "beta"])
    const row = h.db
      .prepare("SELECT name, description, system_prompt, workdir, skills_json, mcp_servers_json, extensions_json FROM roles WHERE id = ?")
      .get(role.id) as Record<string, unknown>
    assert.equal(row.name, "reviewer")
    assert.equal(row.description, "focused review")
    assert.equal(row.system_prompt, "check evidence first")
    assert.equal(row.workdir, path.resolve(h.home))
    assert.deepEqual(JSON.parse(String(row.skills_json)), ["alpha", "beta"])
    assert.deepEqual(JSON.parse(String(row.mcp_servers_json)), ["trusted-server"])
    assert.deepEqual(JSON.parse(String(row.extensions_json)), ["ext-one"])
  } finally {
    h.close()
  }
})

test("listRoles sorts by name and resolveRoleRef matches id then trimmed name", async () => {
  const h = fixture()
  try {
    const zeta = await h.service.createRole({ name: "zeta" })
    const alpha = await h.service.createRole({ name: "alpha" })
    const beta = await h.service.createRole({ name: "beta" })
    assert.deepEqual(
      h.service.listRoles().map((role) => role.name),
      ["alpha", "beta", "zeta"],
    )
    assert.equal(resolveRoleRef(h.db, alpha.id)?.id, alpha.id)
    assert.equal(resolveRoleRef(h.db, "  beta  ")?.id, beta.id)
    assert.equal(resolveRoleRef(h.db, "missing"), undefined)
    assert.equal(resolveRoleRef(undefined, alpha.id), undefined)
    assert.equal(h.service.resolveRole("  zeta ")?.id, zeta.id)
    assert.equal(h.service.getRole("role-missing"), undefined)
    assert.equal(h.service.roleSnapshot("missing"), undefined)
    assert.deepEqual(h.service.listRoles().map((role) => role.id), [alpha.id, beta.id, zeta.id])
  } finally {
    h.close()
  }
})

test("createRole validates fields, resources, lengths and duplicate names", async () => {
  const h = fixture()
  try {
    await rejectsStatus(h.service.createRole(null), 400)
    await rejectsStatus(h.service.createRole([]), 400)
    await rejectsStatus(h.service.createRole({}), 400)
    await rejectsStatus(h.service.createRole({ name: 3 }), 400)
    await rejectsStatus(h.service.createRole({ name: "   " }), 400)
    await rejectsStatus(h.service.createRole({ name: "a".repeat(ROLE_NAME_MAX_HARD + 1) }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", description: "d".repeat(ROLE_DESCRIPTION_MAX_HARD + 1) }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", systemPrompt: "p".repeat(ROLE_SYSTEM_PROMPT_MAX_HARD + 1) }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", workdir: 3 }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", workdir: "relative/dir" }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", workdir: path.join(h.home, "missing") }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", workdir: h.alphaPath }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", nope: true }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", skills: "alpha" }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", skills: [1] }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", skills: ["  "] }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", skills: ["ghost-skill"] }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", mcpServers: ["ghost-mcp"] }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", mcpServers: ["disabled-server"] }), 400)
    await rejectsStatus(h.service.createRole({ name: "ok", extensions: ["ghost-ext"] }), 400)
    await rejectsStatus(
      h.service.createRole({ name: "ok", skills: Array.from({ length: ROLE_LIST_MAX_HARD + 1 }, () => "alpha") }),
      400,
    )
    const created = await h.service.createRole({ name: "  unique  " })
    assert.equal(created.name, "unique")
    assert.equal(created.description, "")
    assert.equal(created.systemPrompt, "")
    assert.equal(created.workdir, "")
    assert.deepEqual(created.skills, [])
    assert.deepEqual(created.mcpServers, [])
    assert.deepEqual(created.extensions, [])
    await rejectsStatus(h.service.createRole({ name: "unique" }), 409)
    await rejectsStatus(h.service.createRole({ name: "  unique  " }), 409)
  } finally {
    h.close()
  }
})

test("updateRole patches partially, validates and deleteRole removes only the role", async () => {
  const h = fixture()
  try {
    const created = await h.service.createRole({
      name: "reviewer",
      description: "old",
      systemPrompt: "prompt",
      workdir: h.home,
      skills: ["alpha"],
      mcpServers: ["trusted-server"],
      extensions: ["ext-one"],
    })
    h.setNow(new Date("2026-01-02T00:00:00.000Z"))
    const updated = await h.service.updateRole(created.id, { description: "  new description  " })
    assert.equal(updated.name, "reviewer")
    assert.equal(updated.description, "new description")
    assert.equal(updated.systemPrompt, "prompt")
    assert.equal(updated.workdir, path.resolve(h.home))
    assert.deepEqual(updated.skills, ["alpha"])
    assert.deepEqual(updated.mcpServers, ["trusted-server"])
    assert.deepEqual(updated.extensions, ["ext-one"])
    assert.equal(updated.createdAt, created.createdAt)
    assert.equal(updated.updatedAt, "2026-01-02T00:00:00.000Z")
    h.setNow(new Date("2026-01-03T00:00:00.000Z"))
    const replaced = await h.service.updateRole(created.id, {
      name: "reviewer-two",
      workdir: h.config.ctrlRoot,
      skills: ["beta"],
      mcpServers: [],
      extensions: [],
    })
    assert.equal(replaced.name, "reviewer-two")
    assert.equal(replaced.workdir, path.resolve(h.config.ctrlRoot))
    assert.deepEqual(replaced.skills, ["beta"])
    assert.deepEqual(replaced.mcpServers, [])
    assert.deepEqual(replaced.extensions, [])
    assert.equal(replaced.updatedAt, "2026-01-03T00:00:00.000Z")
    const sameName = await h.service.updateRole(created.id, { name: "reviewer-two" })
    assert.equal(sameName.name, "reviewer-two")
    assert.equal(sameName.workdir, path.resolve(h.config.ctrlRoot))
    const cleared = await h.service.updateRole(created.id, { workdir: "  " })
    assert.equal(cleared.workdir, "")
    const emptyPatch = await h.service.updateRole(created.id, {})
    assert.equal(emptyPatch.name, "reviewer-two")
    assert.deepEqual(emptyPatch.skills, ["beta"])
    await rejectsStatus(h.service.updateRole(created.id, { nope: 1 }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { name: " " }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { skills: ["ghost"] }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { description: "x".repeat(ROLE_DESCRIPTION_MAX_HARD + 1) }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { workdir: "/definitely/missing/ctrl-dir" }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { workdir: h.alphaPath }), 400)
    await rejectsStatus(h.service.updateRole(created.id, { workdir: "relative" }), 400)
    await rejectsStatus(h.service.updateRole("role-missing", { description: "x" }), 404)
    const other = await h.service.createRole({ name: "other" })
    await rejectsStatus(h.service.updateRole(other.id, { name: "reviewer-two" }), 409)
    const selfNamed = await h.service.updateRole(other.id, { name: other.name })
    assert.equal(selfNamed.name, other.name)
    await rejectsStatus(h.service.deleteRole("role-missing"), 404)
    await h.service.deleteRole(other.id)
    assert.equal(h.service.getRole(other.id), undefined)
    assert.equal(h.service.resolveRole("other"), undefined)
    await rejectsStatus(h.service.deleteRole(other.id), 404)
  } finally {
    h.close()
  }
})

test("role limits accept hard boundaries for every field", async () => {
  const h = fixture()
  try {
    const hardName = "n".repeat(ROLE_NAME_MAX_HARD)
    const hardDescription = "d".repeat(ROLE_DESCRIPTION_MAX_HARD)
    const hardPrompt = "p".repeat(ROLE_SYSTEM_PROMPT_MAX_HARD)
    const hardSkills = Array.from({ length: ROLE_LIST_MAX_HARD }, () => "alpha")
    const created = await h.service.createRole({
      name: hardName,
      description: hardDescription,
      systemPrompt: hardPrompt,
      skills: hardSkills,
    })
    assert.equal(created.name.length, ROLE_NAME_MAX_HARD)
    assert.equal(created.description.length, ROLE_DESCRIPTION_MAX_HARD)
    assert.equal(created.systemPrompt.length, ROLE_SYSTEM_PROMPT_MAX_HARD)
    assert.deepEqual(created.skills, ["alpha"], "the hard-level name list is accepted and deduplicated")
  } finally {
    h.close()
  }
})

test("role limits report hint, hard, current and fix for name and description errors", async () => {
  const h = fixture()
  try {
    const nameError = await h.service
      .createRole({ name: "a".repeat(ROLE_NAME_MAX_HARD + 1) })
      .then(() => undefined, (error: unknown) => error)
    assert.ok(nameError instanceof RoleError)
    assert.equal(nameError.status, 400)
    assert.ok(
      nameError.message.includes(
        `role name 当前 ${ROLE_NAME_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_NAME_MAX} 字，实际可接受至 ${ROLE_NAME_MAX_HARD} 字；超出 1 字）`,
      ),
      nameError.message,
    )
    assert.ok(
      nameError.message.includes(
        `has ${ROLE_NAME_MAX_HARD + 1} characters, hint max ${ROLE_NAME_MAX}, hard max ${ROLE_NAME_MAX_HARD}`,
      ),
      nameError.message,
    )
    assert.ok(nameError.message.includes(`请缩短到 ≤${ROLE_NAME_MAX} 字（示例 api-role）`), nameError.message)

    const descriptionError = await h.service
      .createRole({ name: "role-desc-error", description: "d".repeat(ROLE_DESCRIPTION_MAX_HARD + 1) })
      .then(() => undefined, (error: unknown) => error)
    assert.ok(descriptionError instanceof RoleError)
    assert.equal(descriptionError.status, 400)
    assert.ok(
      descriptionError.message.includes(
        `role description 当前 ${ROLE_DESCRIPTION_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_DESCRIPTION_MAX} 字，实际可接受至 ${ROLE_DESCRIPTION_MAX_HARD} 字；超出 1 字）`,
      ),
      descriptionError.message,
    )
    assert.ok(
      descriptionError.message.includes(
        `has ${ROLE_DESCRIPTION_MAX_HARD + 1} characters, hint max ${ROLE_DESCRIPTION_MAX}, hard max ${ROLE_DESCRIPTION_MAX_HARD}`,
      ),
      descriptionError.message,
    )
    assert.ok(
      descriptionError.message.includes(`请缩短到 ≤${ROLE_DESCRIPTION_MAX} 字（示例 只做代码审查，先给证据）`),
      descriptionError.message,
    )
  } finally {
    h.close()
  }
})

test("role limits report hint, hard, current and fix for prompt and list errors", async () => {
  const h = fixture()
  try {
    const promptError = await h.service
      .createRole({ name: "role-prompt-error", systemPrompt: "p".repeat(ROLE_SYSTEM_PROMPT_MAX_HARD + 1) })
      .then(() => undefined, (error: unknown) => error)
    assert.ok(promptError instanceof RoleError)
    assert.equal(promptError.status, 400)
    assert.ok(
      promptError.message.includes(
        `role systemPrompt 当前 ${ROLE_SYSTEM_PROMPT_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_SYSTEM_PROMPT_MAX} 字，实际可接受至 ${ROLE_SYSTEM_PROMPT_MAX_HARD} 字；超出 1 字）`,
      ),
      promptError.message,
    )
    assert.ok(
      promptError.message.includes(
        `has ${ROLE_SYSTEM_PROMPT_MAX_HARD + 1} characters, hint max ${ROLE_SYSTEM_PROMPT_MAX}, hard max ${ROLE_SYSTEM_PROMPT_MAX_HARD}`,
      ),
      promptError.message,
    )
    assert.ok(
      promptError.message.includes(`请缩短到 ≤${ROLE_SYSTEM_PROMPT_MAX} 字（示例 分段列出关键指令）`),
      promptError.message,
    )

    const listError = await h.service
      .createRole({
        name: "role-list-error",
        skills: Array.from({ length: ROLE_LIST_MAX_HARD + 1 }, () => "alpha"),
      })
      .then(() => undefined, (error: unknown) => error)
    assert.ok(listError instanceof RoleError)
    assert.equal(listError.status, 400)
    assert.ok(
      listError.message.includes(
        `skills 当前 ${ROLE_LIST_MAX_HARD + 1} 项，超过上限（提示上限 ${ROLE_LIST_MAX} 项，实际可接受至 ${ROLE_LIST_MAX_HARD} 项；超出 1 项）`,
      ),
      listError.message,
    )
    assert.ok(
      listError.message.includes(
        `has ${ROLE_LIST_MAX_HARD + 1} entries, hint max ${ROLE_LIST_MAX}, hard max ${ROLE_LIST_MAX_HARD}`,
      ),
      listError.message,
    )
    assert.ok(
      listError.message.includes(`请只保留最关键的前 ${ROLE_LIST_MAX} 个名称（示例 ["my-skill"]）`),
      listError.message,
    )
  } finally {
    h.close()
  }
})

test("deleteRole leaves an existing focus role snapshot intact", async () => {
  const h = fixture()
  try {
    const role = await h.service.createRole({
      name: "reviewer",
      description: "reviews",
      systemPrompt: "keep evidence",
      skills: ["alpha"],
    })
    createActorFocus(h.db, {
      id: "focus-with-role",
      title: "snapshot isolation",
      goal: "keep the role copy",
      cwd: h.home,
      sessionDir: path.join(h.home, "sessions"),
      stages: ["调研", "实现"],
      roleId: role.id,
      roleName: role.name,
      roleSnapshot: role,
    })
    await h.service.deleteRole(role.id)
    assert.equal(h.service.resolveRole(role.id), undefined)
    const stored = getActorFocus(h.db, "focus-with-role")
    assert.ok(stored !== undefined)
    assert.equal(stored.roleId, role.id)
    assert.equal(stored.roleName, "reviewer")
    assert.deepEqual(stored.roleSnapshot, role)
    assert.equal(stored.roleSnapshot?.systemPrompt, "keep evidence")
  } finally {
    h.close()
  }
})

test("a missing database makes role operations fail with 503", async () => {
  const h = fixture()
  const service = createRoleService({ db: undefined, config: h.config })
  try {
    assert.throws(
      () => service.listRoles(),
      (error: unknown) => error instanceof RoleError && error.status === 503,
    )
    assert.throws(
      () => service.getRole("role-x"),
      (error: unknown) => error instanceof RoleError && error.status === 503,
    )
    await rejectsStatus(service.createRole({ name: "new-role" }), 503)
    await rejectsStatus(service.updateRole("role-x", { name: "new-name" }), 503)
    await rejectsStatus(service.deleteRole("role-x"), 503)
    assert.equal(service.resolveRole("role-x"), undefined)
    assert.equal(service.roleSnapshot("role-x"), undefined)
  } finally {
    h.close()
  }
})

test("role options expose registered resources without leaking mcp config", async () => {
  const h = fixture()
  try {
    const registry = await discoverRoleRegistry(h.config)
    assert.deepEqual(
      registry.skills.map((skill) => skill.name),
      ["alpha", "beta"],
    )
    assert.equal(registry.skills[0]?.description, "Alpha skill")
    assert.equal(registry.skills[0]?.filePath, h.alphaPath)
    assert.deepEqual(
      registry.mcpServers.map((server) => server.name),
      ["trusted-server", "url-server"],
    )
    assert.deepEqual(registry.mcpServers[0]?.config.env, { API_TOKEN: "secret-value" })
    assert.equal(registry.mcpServers[0]?.source, path.join(h.config.ctrlRoot, "mcp.json"))
    assert.deepEqual(
      registry.extensions.map((extension) => extension.name),
      ["ext-one"],
    )
    assert.equal(registry.extensions[0]?.path, h.extPath)
    assert.ok(registry.errors.some((message) => message.includes("broken-server")))
    assert.ok(registry.errors.some((message) => message.includes("missing-ext")))
    assert.ok(registry.errors.some((message) => message.includes("name must be a non-empty string")))
    const options = await h.service.listRoleOptions()
    const brief = (option: { name: string; description?: string; kind?: string }) => ({
      name: option.name,
      ...(option.description === undefined ? {} : { description: option.description }),
      kind: option.kind,
    })
    const legacyOptions = roleOptionsFromRegistry(registry)
    assert.deepEqual(options.skills.map(brief), legacyOptions.skills)
    assert.deepEqual(options.mcpServers.map(brief), legacyOptions.mcpServers)
    assert.deepEqual(options.extensions.map(brief), legacyOptions.extensions)
    assert.deepEqual(options.errors, registry.errors)
    assert.ok(options.skills.every((option) => /^cap-/.test(option.id ?? "") && option.enabled === true && option.status === "unchecked" && option.source === "legacy-file"))
    assert.ok(options.mcpServers.every((option) => /^cap-/.test(option.id ?? "") && option.enabled === true && option.status === "unchecked" && option.source === "mcp-json"))
    assert.ok(options.extensions.every((option) => /^cap-/.test(option.id ?? "") && option.enabled === true && option.status === "unchecked" && option.source === "legacy-file"))
    const serialized = JSON.stringify(options)
    assert.equal(serialized.includes("secret-value"), false)
    assert.equal(serialized.includes("server.js"), false)
    assert.equal(serialized.includes("https://example.com"), false)
    assert.equal(serialized.includes("ext-one.mjs"), false)
  } finally {
    h.close()
  }
})

test("malformed registry files produce errors and empty lists instead of throwing", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-roles-registry-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  try {
    mkdirSync(config.ctrlRoot, { recursive: true })
    const missing = await discoverRoleRegistry(config)
    assert.deepEqual(missing, { skills: [], mcpServers: [], extensions: [], errors: [] })
    writeFileSync(path.join(config.ctrlRoot, "mcp.json"), "{ not json")
    writeFileSync(path.join(config.ctrlRoot, "extensions.json"), JSON.stringify({ extensions: "nope" }))
    const broken = await discoverRoleRegistry(config)
    assert.deepEqual(broken.mcpServers, [])
    assert.deepEqual(broken.extensions, [])
    assert.ok(broken.errors.some((message) => message.includes("mcp.json")))
    assert.ok(broken.errors.some((message) => message.includes("extensions.json")))
  } finally {
    rmTreeSync(home)
  }
})

test("roleLoaderOptions selects only role resources and filters skills", async () => {
  const h = fixture()
  try {
    const registry = await discoverRoleRegistry(h.config)
    const pi = await import("@earendil-works/pi-coding-agent")
    const role = await h.service.createRole({
      name: "selected",
      skills: ["alpha", "beta"],
      mcpServers: ["trusted-server"],
      extensions: ["ext-one"],
    })
    const extra = roleLoaderOptions(pi, h.config, role, registry)
    assert.equal(extra.noExtensions, true)
    assert.equal(extra.noSkills, true)
    assert.equal(extra.noPromptTemplates, true)
    assert.equal(extra.noThemes, true)
    assert.deepEqual(extra.additionalSkillPaths, [h.alphaPath, h.betaPath])
    assert.deepEqual(extra.additionalExtensionPaths, [h.extPath, "builtin:mcp"])
    assert.equal(extra.extensionFactories?.length, 1)
    const mcpFactory = extra.extensionFactories?.[0] as Record<string, unknown>
    assert.equal(mcpFactory.name, "mcp")
    assert.equal(mcpFactory.builtin, true)
    assert.equal(mcpFactory.replaceable, true)
    assert.equal(typeof mcpFactory.factory, "function")
    assert.ok(extra.skillsOverride !== undefined)
    const userAgentsSkill = path.join(homedir(), ".agents", "skills", "alpha", "SKILL.md")
    const filtered = extra.skillsOverride!({
      skills: [
        { name: "alpha", filePath: h.alphaPath },
        { name: "beta", filePath: h.betaPath },
        { name: "alpha", filePath: userAgentsSkill },
      ] as never,
      diagnostics: [],
    })
    assert.deepEqual(
      filtered.skills.map((skill) => skill.filePath),
      [h.alphaPath, h.betaPath],
    )
    const narrowRole = { ...role, skills: ["alpha"] }
    const narrow = roleLoaderOptions(pi, h.config, narrowRole, registry)
    const narrowFiltered = narrow.skillsOverride!({
      skills: [
        { name: "alpha", filePath: h.alphaPath },
        { name: "beta", filePath: h.betaPath },
      ] as never,
      diagnostics: [],
    })
    assert.deepEqual(
      narrowFiltered.skills.map((skill) => skill.name),
      ["alpha"],
    )
    const empty = roleLoaderOptions(pi, h.config, undefined, registry)
    assert.deepEqual(empty.extensionFactories, [])
    assert.deepEqual(empty.additionalExtensionPaths, [])
    assert.deepEqual(empty.additionalSkillPaths, [])
    const emptyFiltered = empty.skillsOverride!({
      skills: [{ name: "alpha", filePath: h.alphaPath }] as never,
      diagnostics: [],
    })
    assert.deepEqual(emptyFiltered.skills, [])
  } finally {
    h.close()
  }
})

test("roleLoaderOptions loads selected skills and extensions through DefaultResourceLoader", async () => {
  const h = fixture()
  try {
    const registry = await discoverRoleRegistry(h.config)
    const pi = await import("@earendil-works/pi-coding-agent")
    const role = await h.service.createRole({
      name: "loaded",
      skills: ["alpha", "beta"],
      mcpServers: ["trusted-server"],
      extensions: ["ext-one"],
    })
    const extra = roleLoaderOptions(pi, h.config, role, registry)
    const work = path.join(h.home, "work")
    mkdirSync(work, { recursive: true })
    const settingsManager = pi.SettingsManager.create(h.config.ctrlRoot, h.config.agentDir, {
      projectTrusted: false,
    })
    const loader = new pi.DefaultResourceLoader({
      cwd: work,
      agentDir: h.config.agentDir,
      settingsManager,
      ...extra,
    })
    await loader.reload()
    assert.deepEqual(
      loader.getSkills().skills.map((skill) => skill.name),
      ["alpha", "beta"],
    )
    const extensionPaths = loader.getExtensions().extensions.map((extension) => extension.path)
    assert.ok(extensionPaths.includes(h.extPath), JSON.stringify(extensionPaths))
    assert.ok(extensionPaths.includes("builtin:mcp"), JSON.stringify(extensionPaths))
  } finally {
    h.close()
  }
})
