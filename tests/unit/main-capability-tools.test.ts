import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  createMainRoleCapabilityTools,
  ROLE_CAPABILITY_TOOL_NAMES,
} from "../../src/focus/main-role-capability-tools.ts"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_DESCRIPTION_MAX_HARD,
  SKILL_NAME_MAX,
  SKILL_NAME_MAX_HARD,
} from "../../src/capabilities/validate.ts"
import {
  ROLE_DESCRIPTION_MAX,
  ROLE_DESCRIPTION_MAX_HARD,
  ROLE_LIST_MAX,
  ROLE_LIST_MAX_HARD,
  ROLE_NAME_MAX,
  ROLE_NAME_MAX_HARD,
  ROLE_SYSTEM_PROMPT_MAX,
  ROLE_SYSTEM_PROMPT_MAX_HARD,
  createRoleService,
} from "../../src/focus/roles.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { createTools } from "../../src/tools/index.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

const MCP_SCRIPT = [
  "let b = ''",
  "process.stdin.on('data', (c) => {",
  "  b += c.toString()",
  "  let i = b.indexOf('\\n')",
  "  while (i >= 0) {",
  "    const line = b.slice(0, i); b = b.slice(i + 1); i = b.indexOf('\\n')",
  "    if (!line.trim()) continue",
  "    const m = JSON.parse(line)",
  "    if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }) + '\\n')",
  "    if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'search' }, { name: 'fetch' }] } }) + '\\n')",
  "  }",
  "})",
  "process.stdin.resume()",
].join("\n")

function skillContent(name: string, description: string, body: string = "Do the thing"): string {
  return ["---", `name: ${name}`, `description: ${description}`, "---", body].join("\n")
}

function parse(result: { ok: boolean; output: string }): Record<string, any> {
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output) as Record<string, any>
}

interface Harness {
  home: string
  config: ReturnType<typeof resolveFocusPiConfig>
  db: ReturnType<typeof openMemoryDb>
  tools: ToolSpec[]
  tool(): ToolSpec
  capability(action: string, rest?: Record<string, unknown>): Promise<{ ok: boolean; output: string }>
  role(action: string, rest?: Record<string, unknown>): Promise<{ ok: boolean; output: string }>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-main-cap-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  mkdirSync(config.ctrlRoot, { recursive: true })
  const db = openMemoryDb(":memory:")
  const capabilities = createCapabilityService({ db, config })
  const roles = createRoleService({ db, config })
  const tools = createMainRoleCapabilityTools(capabilities, roles)
  const tool = (): ToolSpec => {
    const found = tools.find((entry) => entry.name === "role_capability")
    assert.ok(found !== undefined, "role_capability must be assembled")
    return found
  }
  return {
    home,
    config,
    db,
    tools,
    tool,
    capability: (action, rest = {}) => tool().execute({ resource: "capability", action, ...rest }, CTX),
    role: (action, rest = {}) => tool().execute({ resource: "role", action, ...rest }, CTX),
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("role_capability is the only registered tool and advertises a compact schema", () => {
  const h = harness()
  try {
    assert.deepEqual([...ROLE_CAPABILITY_TOOL_NAMES], ["role_capability"])
    assert.deepEqual(h.tools.map((entry) => entry.name), ["role_capability"])
    const tool = h.tool()
    assert.notEqual(tool.parallel, true, "a tool that can write stays sequential")
    assert.equal(tool.parameters.additionalProperties, false)
    assert.deepEqual(tool.parameters.required, ["resource", "action"])
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.deepEqual(props.resource?.enum, ["capability", "role"])
    assert.deepEqual(props.action?.enum, ["list", "get", "create", "update", "delete", "probe"])
    assert.deepEqual(props.kind?.enum, ["skill", "mcp", "extension"])
    assert.equal(props.workdir?.type, "string")
    assert.match(String(props.workdir?.description), /workdir|working directory/u)
    assert.equal(props.config?.type, "object")
    assert.ok(tool.description.length < 700, `description stays short: ${tool.description.length}`)
    assert.ok(tool.description.length * 5 < 3507, "description is far smaller than the old eleven descriptions")
  } finally {
    h.close()
  }
})

test("capability actions create, list, get, probe and update a skill", async () => {
  const h = harness()
  try {
    const created = parse(
      await h.capability("create", { kind: "skill", content: skillContent("alpha-skill", "Alpha description") }),
    )
    assert.match(created.id, /^cap-/u)
    assert.equal(created.kind, "skill")
    assert.equal(created.name, "alpha-skill")
    assert.equal(created.enabled, true)
    assert.equal(created.status, "unchecked")
    assert.deepEqual(created.boundRoles, [])
    assert.equal(created.source.type, "upload")
    assert.equal(created.source.path, path.join(h.config.ctrlRoot, "capabilities", "skills", created.id, "SKILL.md"))
    assert.equal(existsSync(created.config.path), true)

    const listed = parse(await h.capability("list"))
    assert.equal(listed.capabilities.length, 1)
    assert.equal(listed.capabilities[0].id, created.id)
    assert.equal(listed.capabilities[0].status, "unchecked")
    assert.deepEqual(listed.errors, [])
    assert.equal(parse(await h.capability("get", { id: created.id })).name, "alpha-skill")
    assert.equal(parse(await h.capability("get", { id: "alpha-skill" })).id, created.id)

    const probed = parse(await h.capability("probe", { id: "alpha-skill" }))
    assert.equal(probed.ok, true)
    assert.equal(probed.error, undefined)
    const afterProbe = parse(await h.capability("get", { id: created.id }))
    assert.equal(afterProbe.status, "ok")
    assert.equal(afterProbe.validation.ok, true)

    const disabled = parse(
      await h.capability("update", { id: "alpha-skill", description: "Updated description", enabled: false }),
    )
    assert.equal(disabled.description, "Updated description")
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.status, "disabled")
    assert.match(readFileSync(String(disabled.config.path), "utf8"), /Updated description/u)
    const edited = parse(
      await h.capability("update", {
        id: created.id,
        enabled: true,
        content: skillContent("alpha-skill", "Alpha description", "new body"),
      }),
    )
    assert.equal(edited.status, "unchecked")
    assert.match(readFileSync(String(edited.config.path), "utf8"), /new body/u)

    const deleted = parse(await h.capability("delete", { id: created.id }))
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.id, created.id)
    assert.equal(deleted.forced, false)
    assert.equal((await h.capability("get", { id: created.id })).ok, false)
  } finally {
    h.close()
  }
})

test("capability actions handle extensions and reject invalid input and missing ids", async () => {
  const h = harness()
  try {
    const extFile = path.join(h.home, "probe-ext.mjs")
    writeFileSync(extFile, "export default function probe() {}\n")
    const created = parse(
      await h.capability("create", {
        kind: "extension",
        name: "probe-ext",
        description: "Ext desc",
        path: extFile,
      }),
    )
    assert.equal(created.kind, "extension")
    assert.equal(created.source.type, "local-path")
    assert.equal(created.source.path, extFile)
    assert.equal(existsSync(created.config.path), true)
    assert.match(String(created.config.path), new RegExp(created.id, "u"))
    const listed = parse(await h.capability("list", { kind: "extension" }))
    assert.deepEqual(listed.capabilities.map((entry: any) => entry.name), ["probe-ext"])
    assert.equal(parse(await h.capability("probe", { id: "probe-ext" })).ok, true)

    const skill = parse(
      await h.capability("create", { kind: "skill", content: skillContent("beta-skill", "Beta") }),
    )
    const duplicate = await h.capability("create", {
      kind: "skill",
      content: skillContent("beta-skill", "dup"),
    })
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.output, /already exists|409/u)
    const invalidKind = await h.capability("create", { kind: "bogus", name: "x" })
    assert.equal(invalidKind.ok, false)
    assert.match(invalidKind.output, /kind/u)
    const missingContent = await h.capability("create", { kind: "skill" })
    assert.equal(missingContent.ok, false)
    assert.match(missingContent.output, /content/u)
    const extraKey = await h.capability("create", {
      kind: "skill",
      content: skillContent("x-skill", "x"),
      nope: true,
    })
    assert.equal(extraKey.ok, false)
    assert.match(extraKey.output, /unexpected parameter/u)
    const badListKind = await h.capability("list", { kind: "nope" })
    assert.equal(badListKind.ok, false)
    assert.match(badListKind.output, /kind must be/u)
    const noPatch = await h.capability("update", { id: skill.id })
    assert.equal(noPatch.ok, false)
    assert.match(noPatch.output, /at least one field/u)
    const immutableName = await h.capability("update", { id: skill.id, name: "other" })
    assert.equal(immutableName.ok, false)
    assert.match(immutableName.output, /unexpected parameter/u)
    assert.match(immutableName.output, /accepts:/u)
    for (const action of ["get", "probe", "delete"]) {
      const missing = await h.capability(action, { id: "ghost-cap" })
      assert.equal(missing.ok, false)
      assert.match(missing.output, /capability not found/u)
    }
    const missingUpdate = await h.capability("update", { id: "ghost-cap", description: "x" })
    assert.equal(missingUpdate.ok, false)
    assert.match(missingUpdate.output, /capability not found/u)
    const badForce = await h.capability("delete", { id: skill.id, force: "yes" })
    assert.equal(badForce.ok, false)
    assert.match(badForce.output, /force must be a boolean/u)
  } finally {
    h.close()
  }
})

test("role_capability rejects illegal resource/action combinations with actionable errors", async () => {
  const h = harness()
  try {
    const tool = h.tool()
    const missingResource = await tool.execute({ action: "list" }, CTX)
    assert.equal(missingResource.ok, false)
    assert.match(missingResource.output, /resource is required/u)
    const missingAction = await tool.execute({ resource: "role" }, CTX)
    assert.equal(missingAction.ok, false)
    assert.match(missingAction.output, /action is required/u)
    const badResource = await tool.execute({ resource: "tool", action: "list" }, CTX)
    assert.equal(badResource.ok, false)
    assert.match(badResource.output, /resource must be capability or role/u)
    const badAction = await tool.execute({ resource: "capability", action: "probe_all" }, CTX)
    assert.equal(badAction.ok, false)
    assert.match(badAction.output, /action must be list, get, create, update, delete or probe/u)
    const probeRole = await tool.execute({ resource: "role", action: "probe", id: "x" }, CTX)
    assert.equal(probeRole.ok, false)
    assert.match(probeRole.output, /probe is only valid for resource=capability/u)
    assert.match(probeRole.output, /role supports list, get, create, update, delete/u)
    const roleMissingName = await h.role("create")
    assert.equal(roleMissingName.ok, false)
    assert.match(roleMissingName.output, /name is required/u)
    const roleMissingId = await h.role("get")
    assert.equal(roleMissingId.ok, false)
    assert.match(roleMissingId.output, /id is required/u)
    const roleBadField = await h.role("update", { id: "x", kind: "skill" })
    assert.equal(roleBadField.ok, false)
    assert.match(roleBadField.output, /unexpected parameter/u)
    assert.match(roleBadField.output, /resource=role action=update accepts:/u)
    const capListWithId = await h.capability("list", { id: "x" })
    assert.equal(capListWithId.ok, false)
    assert.match(capListWithId.output, /unexpected parameter/u)
    assert.match(capListWithId.output, /resource=capability action=list accepts:/u)
    const roleListWithForce = await h.role("list", { force: true })
    assert.equal(roleListWithForce.ok, false)
    assert.match(roleListWithForce.output, /unexpected parameter/u)
  } finally {
    h.close()
  }
})

test("capability actions mask MCP secrets and probe lists MCP tools", async () => {
  const h = harness()
  try {
    const token = "mpwze-hmdsfz-wxmzj-9876"
    const header = "Bearer ultra-secret-header-5555"
    const createdResult = await h.capability("create", {
      kind: "mcp",
      name: "probe-mcp",
      description: "Probe server",
      config: {
        command: process.execPath,
        args: ["-e", MCP_SCRIPT],
        env: { API_TOKEN: token, PLAIN: "${HOME}" },
        headers: { Authorization: header },
        exposure: "codemode",
        timeout: 5000,
      },
    })
    assert.equal(createdResult.output.includes(token), false)
    assert.equal(createdResult.output.includes(header), false)
    const created = parse(createdResult)
    assert.equal(created.kind, "mcp")
    assert.equal(created.status, "unchecked")
    assert.equal(created.source.type, "mcp-form")
    assert.equal(created.config.env.PLAIN, "${HOME}")
    assert.equal(created.config.env.API_TOKEN.$secret, true)
    assert.equal(created.config.env.API_TOKEN.hasValue, true)
    assert.equal(created.config.env.API_TOKEN.hint, `••••${token.slice(-4)}`)
    assert.equal(
      created.config.env.API_TOKEN.ref,
      `secret://${encodeURIComponent(created.id)}/env/API_TOKEN`,
    )
    assert.equal(created.config.headers.Authorization.$secret, true)
    assert.equal(created.config.headers.Authorization.hint, `••••${header.slice(-4)}`)

    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    assert.equal(existsSync(secretsFile), true)
    const stored = readFileSync(secretsFile, "utf8")
    assert.ok(stored.includes(token))
    assert.ok(stored.includes(header))

    const listed = await h.capability("list")
    const got = await h.capability("get", { id: "probe-mcp" })
    const probed = await h.capability("probe", { id: created.id })
    for (const result of [listed, got, probed]) {
      assert.equal(result.ok, true, result.output)
      assert.equal(result.output.includes(token), false)
      assert.equal(result.output.includes(header), false)
    }
    const probeJson = parse(probed)
    assert.equal(probeJson.ok, true)
    assert.equal(probeJson.details.toolCount, 2)
    assert.deepEqual(probeJson.details.tools, ["search", "fetch"])
    const afterProbe = parse(await h.capability("get", { id: created.id }))
    assert.equal(afterProbe.status, "ok")
  } finally {
    h.close()
  }
})

test("capability update preserves, replaces and removes MCP secrets and probe reports errors", async () => {
  const h = harness()
  try {
    const token = "mpwze-hmdsfz-wxmzj-9876"
    const header = "Bearer ultra-secret-header-5555"
    const created = parse(
      await h.capability("create", {
        kind: "mcp",
        name: "probe-mcp",
        config: {
          command: process.execPath,
          args: ["-e", MCP_SCRIPT],
          env: { API_TOKEN: token, PLAIN: "${HOME}" },
          headers: { Authorization: header },
          timeout: 5000,
        },
      }),
    )
    const before = parse(await h.capability("get", { id: created.id }))
    const maskedToken = before.config.env.API_TOKEN
    const maskedHeader = before.config.headers.Authorization
    const kept = parse(await h.capability("update", { id: created.id, description: "kept" }))
    assert.equal(kept.description, "kept")
    assert.equal(kept.config.env.API_TOKEN.ref, maskedToken.ref)

    const newToken = "ivzdkjjw-aaemoa-2222"
    const replacedResult = await h.capability("update", {
      id: created.id,
      config: {
        command: process.execPath,
        args: ["-e", MCP_SCRIPT],
        env: { API_TOKEN: maskedToken, NEW_TOKEN: newToken, PLAIN: "${HOME}" },
        headers: { Authorization: maskedHeader },
        timeout: 5000,
      },
    })
    assert.equal(replacedResult.ok, true, replacedResult.output)
    for (const raw of [token, header, newToken]) assert.equal(replacedResult.output.includes(raw), false)
    const replaced = parse(replacedResult)
    assert.equal(replaced.config.env.API_TOKEN.ref, maskedToken.ref)
    assert.equal(replaced.config.env.API_TOKEN.hint, `••••${token.slice(-4)}`)
    assert.equal(replaced.config.env.NEW_TOKEN.$secret, true)
    assert.equal(replaced.config.env.NEW_TOKEN.hint, `••••${newToken.slice(-4)}`)
    assert.equal(replaced.config.headers.Authorization.ref, maskedHeader.ref)

    const swappedResult = await h.capability("update", {
      id: created.id,
      config: {
        command: process.execPath,
        args: ["-e", MCP_SCRIPT],
        env: { API_TOKEN: newToken },
        headers: {},
      },
    })
    assert.equal(swappedResult.ok, true, swappedResult.output)
    assert.equal(swappedResult.output.includes(newToken), false)
    const swapped = parse(swappedResult)
    assert.equal(swapped.config.env.API_TOKEN.hint, `••••${newToken.slice(-4)}`)
    assert.equal(swapped.config.env.NEW_TOKEN, undefined)
    assert.equal(swapped.config.env.PLAIN, undefined)
    assert.equal(swapped.config.headers, undefined)

    const broken = parse(
      await h.capability("create", {
        kind: "mcp",
        name: "broken-mcp",
        config: { command: process.execPath, args: ["-e", "process.exit(3)"] },
      }),
    )
    const failedProbe = await h.capability("probe", { id: broken.id })
    assert.equal(failedProbe.ok, true, failedProbe.output)
    const failedJson = parse(failedProbe)
    assert.equal(failedJson.ok, false)
    assert.match(String(failedJson.error), /exited/u)
    assert.equal(parse(await h.capability("get", { id: broken.id })).status, "error")
  } finally {
    h.close()
  }
})

test("role actions create, list, get and bind capabilities", async () => {
  const h = harness()
  try {
    const skill = parse(
      await h.capability("create", { kind: "skill", content: skillContent("bound-skill", "Bound") }),
    )
    const mcpSecret = "vowptkdn-wpglta-8261"
    const mcp = parse(
      await h.capability("create", {
        kind: "mcp",
        name: "bound-mcp",
        config: { command: process.execPath, args: ["-e", MCP_SCRIPT], env: { TOKEN: mcpSecret } },
      }),
    )
    const role = parse(
      await h.role("create", {
        name: "bound-role",
        description: "role with bindings",
        systemPrompt: "be careful",
        workdir: h.home,
        skills: ["bound-skill"],
        mcpServers: ["bound-mcp"],
      }),
    )
    const listed = parse(await h.capability("list"))
    const skillEntry = listed.capabilities.find((entry: any) => entry.id === skill.id)
    const mcpEntry = listed.capabilities.find((entry: any) => entry.id === mcp.id)
    assert.deepEqual(skillEntry.boundRoles, [{ id: role.id, name: "bound-role" }])
    assert.deepEqual(mcpEntry.boundRoles, [{ id: role.id, name: "bound-role" }])
    const gotSkill = parse(await h.capability("get", { id: skill.id }))
    assert.deepEqual(gotSkill.boundRoles, [{ id: role.id, name: "bound-role" }])
    const gotMcp = parse(await h.capability("get", { id: "bound-mcp" }))
    assert.deepEqual(gotMcp.boundRoles, [{ id: role.id, name: "bound-role" }])
    assert.equal(gotMcp.config.env.TOKEN.hint, `••••${mcpSecret.slice(-4)}`)
    assert.equal(gotMcp.config.env.TOKEN.$secret, true)

    assert.equal(role.workdir, h.home)
    const byId = parse(await h.role("get", { id: role.id }))
    assert.equal(byId.role.name, "bound-role")
    assert.equal(byId.role.workdir, h.home)
    assert.equal(byId.bindings.skills[0].id, skill.id)
    assert.equal(byId.bindings.skills[0].status, "unchecked")
    assert.equal(byId.bindings.skills[0].registered, true)
    assert.equal(byId.bindings.mcpServers[0].id, mcp.id)
    assert.equal(byId.bindings.extensions.length, 0)
    assert.equal(parse(await h.role("get", { id: "bound-role" })).role.id, role.id)
    const rolesList = parse(await h.role("list"))
    assert.ok(rolesList.roles.some((entry: any) => entry.id === role.id && entry.name === "bound-role"))
  } finally {
    h.close()
  }
})

test("role update validates fields and role delete removes roles", async () => {
  const h = harness()
  try {
    parse(await h.capability("create", { kind: "skill", content: skillContent("bound-skill", "Bound") }))
    const role = parse(await h.role("create", { name: "bound-role", skills: ["bound-skill"] }))
    const badRef = await h.role("update", { id: role.id, skills: ["ghost-skill"] })
    assert.equal(badRef.ok, false)
    assert.match(badRef.output, /skills/u)
    const noFields = await h.role("update", { id: role.id })
    assert.equal(noFields.ok, false)
    assert.match(noFields.output, /at least one field/u)
    const missing = await h.role("update", { id: "ghost-role", description: "x" })
    assert.equal(missing.ok, false)
    assert.match(missing.output, /role not found/u)
    const extra = await h.role("update", { id: role.id, nope: 1 })
    assert.equal(extra.ok, false)
    assert.match(extra.output, /unexpected parameter/u)
    const updated = parse(
      await h.role("update", {
        id: "bound-role",
        description: "updated role",
        systemPrompt: "new prompt",
        workdir: h.config.ctrlRoot,
        skills: ["bound-skill"],
      }),
    )
    assert.equal(updated.id, role.id)
    assert.equal(updated.description, "updated role")
    assert.equal(updated.systemPrompt, "new prompt")
    assert.equal(updated.workdir, h.config.ctrlRoot)
    const badWorkdir = await h.role("update", { id: role.id, workdir: path.join(h.home, "missing-workdir") })
    assert.equal(badWorkdir.ok, false)
    assert.match(badWorkdir.output, /workdir/u)
    const relativeWorkdir = await h.role("create", { name: "bad-workdir-role", workdir: "relative/path" })
    assert.equal(relativeWorkdir.ok, false)
    assert.match(relativeWorkdir.output, /workdir/u)
    const renamed = parse(await h.role("update", { id: role.id, name: "renamed-role" }))
    assert.equal(renamed.name, "renamed-role")
    const missingGet = await h.role("get", { id: "ghost-role" })
    assert.equal(missingGet.ok, false)
    assert.match(missingGet.output, /role not found/u)
    const deleted = parse(await h.role("delete", { id: "renamed-role" }))
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.id, role.id)
    assert.equal(deleted.name, "renamed-role")
    const afterDelete = parse(await h.role("list"))
    assert.equal(afterDelete.roles.some((entry: any) => entry.id === role.id), false)
    const missingDelete = await h.role("delete", { id: "ghost-role" })
    assert.equal(missingDelete.ok, false)
    assert.match(missingDelete.output, /role not found/u)
  } finally {
    h.close()
  }
})

test("capability delete reports role conflicts and force unlinks; role_delete removes roles", async () => {
  const h = harness()
  try {
    const skill = parse(
      await h.capability("create", { kind: "skill", content: skillContent("bound-skill", "Bound") }),
    )
    const secret = "vowptkdn-wpglta-8261"
    const mcp = parse(
      await h.capability("create", {
        kind: "mcp",
        name: "bound-mcp",
        config: { command: process.execPath, args: ["-e", MCP_SCRIPT], env: { TOKEN: secret } },
      }),
    )
    const role = parse(
      await h.role("create", { name: "bound-role", skills: ["bound-skill"], mcpServers: ["bound-mcp"] }),
    )
    const blockedSkill = await h.capability("delete", { id: skill.id })
    assert.equal(blockedSkill.ok, false)
    assert.match(blockedSkill.output, /referenced by/u)
    assert.match(blockedSkill.output, new RegExp(role.id, "u"))
    assert.match(blockedSkill.output, /bound-role/u)
    assert.match(blockedSkill.output, /force=true/u)
    assert.equal((await h.capability("get", { id: skill.id })).ok, true)

    const forcedSkill = parse(await h.capability("delete", { id: "bound-skill", force: true }))
    assert.equal(forcedSkill.deleted, true)
    assert.equal(forcedSkill.id, skill.id)
    assert.equal(forcedSkill.kind, "skill")
    assert.equal(forcedSkill.name, "bound-skill")
    assert.equal(forcedSkill.forced, true)
    assert.deepEqual(forcedSkill.unboundRoles, [{ id: role.id, name: "bound-role" }])
    const afterSkill = parse(await h.role("get", { id: role.id }))
    assert.deepEqual(afterSkill.role.skills, [])
    assert.deepEqual(afterSkill.role.mcpServers, ["bound-mcp"])
    assert.equal((await h.capability("get", { id: skill.id })).ok, false)

    const blockedMcp = await h.capability("delete", { id: mcp.id, force: false })
    assert.equal(blockedMcp.ok, false)
    assert.match(blockedMcp.output, /force=true/u)
    assert.equal(blockedMcp.output.includes(secret), false)
    const forcedMcpResult = await h.capability("delete", { id: mcp.id, force: true })
    assert.equal(forcedMcpResult.output.includes(secret), false)
    const forcedMcp = parse(forcedMcpResult)
    assert.deepEqual(forcedMcp.unboundRoles, [{ id: role.id, name: "bound-role" }])
    const afterMcp = parse(await h.role("get", { id: role.id }))
    assert.deepEqual(afterMcp.role.mcpServers, [])
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    if (existsSync(secretsFile)) assert.equal(readFileSync(secretsFile, "utf8").includes(secret), false)

    const deletedRole = parse(await h.role("delete", { id: "bound-role" }))
    assert.equal(deletedRole.deleted, true)
    assert.equal(deletedRole.id, role.id)
    assert.equal(deletedRole.name, "bound-role")
    const missingGet = await h.role("get", { id: role.id })
    assert.equal(missingGet.ok, false)
    assert.match(missingGet.output, /role not found/u)
    const missingDelete = await h.role("delete", { id: "ghost-role" })
    assert.equal(missingDelete.ok, false)
    assert.match(missingDelete.output, /role not found/u)
    const rolesAfter = parse(await h.role("list"))
    assert.equal(rolesAfter.roles.some((entry: any) => entry.id === role.id), false)
  } finally {
    h.close()
  }
})

test("createTools wires role_capability and drops the old eleven tools", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-main-cap-wired-"))
  const config = resolveFocusPiConfig({ ctrlRoot: home, env: {} })
  ensureCtrlPiAgentDir(config)
  const index = createMemoryIndex({ agentHome: home, eventsFile: path.join(home, "events.jsonl") })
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
    const names = tools.map((tool) => tool.name)
    assert.ok(names.includes("role_capability"), "role_capability must be advertised")
    for (const old of [
      "capability_list",
      "capability_get",
      "capability_create",
      "capability_update",
      "capability_delete",
      "capability_probe",
      "role_list",
      "role_get",
      "role_create",
      "role_update",
      "role_delete",
    ]) {
      assert.equal(names.includes(old), false, `${old} must be removed`)
      assert.equal(Object.keys(Object.fromEntries(tools.map((tool) => [tool.name, tool]))).includes(old), false)
    }
    const tool = tools.find((entry) => entry.name === "role_capability")
    assert.ok(tool !== undefined)
    const created = parse(
      await tool.execute(
        { resource: "capability", action: "create", kind: "skill", content: skillContent("wired-skill", "Wired skill") },
        CTX,
      ),
    )
    assert.equal(created.name, "wired-skill")
    const listed = parse(await tool.execute({ resource: "capability", action: "list" }, CTX))
    assert.ok(listed.capabilities.some((entry: any) => entry.id === created.id && entry.name === "wired-skill"))
    const got = parse(await tool.execute({ resource: "capability", action: "get", id: "wired-skill" }, CTX))
    assert.equal(got.id, created.id)
    const role = parse(await tool.execute({ resource: "role", action: "create", name: "wired-role" }, CTX))
    assert.equal(role.name, "wired-role")
    const roles = parse(await tool.execute({ resource: "role", action: "list" }, CTX))
    assert.ok(roles.roles.some((entry: any) => entry.id === role.id))
  } finally {
    index.close()
    rmTreeSync(home)
  }
})

test("role_capability advertises role limits and rejects role fields past hard limits", async () => {
  const h = harness()
  try {
    const tool = h.tool()
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(tool.description, new RegExp(`role name ≤${ROLE_NAME_MAX}`))
    assert.match(tool.description, new RegExp(`description ≤${ROLE_DESCRIPTION_MAX}`))
    assert.match(tool.description, new RegExp(`systemPrompt ≤${ROLE_SYSTEM_PROMPT_MAX}`))
    assert.match(tool.description, new RegExp(`≤${ROLE_LIST_MAX} registered names`))
    assert.match(tool.description, new RegExp(`skill name ≤${SKILL_NAME_MAX}`))
    assert.match(String(props.name?.description), new RegExp(`role ≤${ROLE_NAME_MAX}`))
    assert.match(String(props.description?.description), new RegExp(`≤${ROLE_DESCRIPTION_MAX}`))
    assert.match(String(props.systemPrompt?.description), new RegExp(`${ROLE_SYSTEM_PROMPT_MAX}`))
    assert.match(String(props.skills?.description), new RegExp(`${ROLE_LIST_MAX}`))

    const longName = await h.role("create", { name: "a".repeat(ROLE_NAME_MAX_HARD + 1) })
    assert.equal(longName.ok, false, longName.output)
    assert.match(
      longName.output,
      new RegExp(
        `role name 当前 ${ROLE_NAME_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_NAME_MAX} 字，实际可接受至 ${ROLE_NAME_MAX_HARD} 字；超出 1 字）`,
      ),
    )
    assert.match(
      longName.output,
      new RegExp(
        `has ${ROLE_NAME_MAX_HARD + 1} characters, hint max ${ROLE_NAME_MAX}, hard max ${ROLE_NAME_MAX_HARD}`,
      ),
    )
    assert.match(longName.output, new RegExp(`请缩短到 ≤${ROLE_NAME_MAX} 字（示例 api-role）`))

    const longDescription = await h.role("create", {
      name: "role-desc",
      description: "描".repeat(ROLE_DESCRIPTION_MAX_HARD + 1),
    })
    assert.equal(longDescription.ok, false, longDescription.output)
    assert.match(
      longDescription.output,
      new RegExp(
        `role description 当前 ${ROLE_DESCRIPTION_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_DESCRIPTION_MAX} 字，实际可接受至 ${ROLE_DESCRIPTION_MAX_HARD} 字；超出 1 字）`,
      ),
    )
    assert.match(
      longDescription.output,
      new RegExp(
        `has ${ROLE_DESCRIPTION_MAX_HARD + 1} characters, hint max ${ROLE_DESCRIPTION_MAX}, hard max ${ROLE_DESCRIPTION_MAX_HARD}`,
      ),
    )
    assert.match(
      longDescription.output,
      new RegExp(`请缩短到 ≤${ROLE_DESCRIPTION_MAX} 字（示例 只做代码审查，先给证据）`),
    )

    const longPrompt = await h.role("create", {
      name: "role-prompt",
      systemPrompt: "p".repeat(ROLE_SYSTEM_PROMPT_MAX_HARD + 1),
    })
    assert.equal(longPrompt.ok, false, longPrompt.output)
    assert.match(
      longPrompt.output,
      new RegExp(
        `role systemPrompt 当前 ${ROLE_SYSTEM_PROMPT_MAX_HARD + 1} 字，超过上限（提示上限 ${ROLE_SYSTEM_PROMPT_MAX} 字，实际可接受至 ${ROLE_SYSTEM_PROMPT_MAX_HARD} 字；超出 1 字）`,
      ),
    )
    assert.match(
      longPrompt.output,
      new RegExp(
        `has ${ROLE_SYSTEM_PROMPT_MAX_HARD + 1} characters, hint max ${ROLE_SYSTEM_PROMPT_MAX}, hard max ${ROLE_SYSTEM_PROMPT_MAX_HARD}`,
      ),
    )
    assert.match(
      longPrompt.output,
      new RegExp(`请缩短到 ≤${ROLE_SYSTEM_PROMPT_MAX} 字（示例 分段列出关键指令）`),
    )
  } finally {
    h.close()
  }
})

test("role_capability rejects over-limit role lists and invalid skills or workdirs", async () => {
  const h = harness()
  try {
    const tooManySkills = await h.role("create", {
      name: "role-skills",
      skills: Array.from({ length: ROLE_LIST_MAX_HARD + 1 }, (_, index) => `skill-${index}`),
    })
    assert.equal(tooManySkills.ok, false, tooManySkills.output)
    assert.match(
      tooManySkills.output,
      new RegExp(
        `skills 当前 ${ROLE_LIST_MAX_HARD + 1} 项，超过上限（提示上限 ${ROLE_LIST_MAX} 项，实际可接受至 ${ROLE_LIST_MAX_HARD} 项；超出 1 项）`,
      ),
    )
    assert.match(
      tooManySkills.output,
      new RegExp(
        `has ${ROLE_LIST_MAX_HARD + 1} entries, hint max ${ROLE_LIST_MAX}, hard max ${ROLE_LIST_MAX_HARD}`,
      ),
    )
    assert.ok(
      tooManySkills.output.includes(`请只保留最关键的前 ${ROLE_LIST_MAX} 个名称（示例 ["my-skill"]）`),
      tooManySkills.output,
    )

    const unknownSkill = await h.role("create", { name: "role-unknown", skills: ["ghost-skill"] })
    assert.equal(unknownSkill.ok, false, unknownSkill.output)
    assert.match(unknownSkill.output, /skills\[0\] references unknown resource: ghost-skill/u)
    assert.match(unknownSkill.output, /未注册的能力名/u)

    const relativeWorkdir = await h.role("create", { name: "role-workdir", workdir: "relative/path" })
    assert.equal(relativeWorkdir.ok, false, relativeWorkdir.output)
    assert.match(relativeWorkdir.output, /workdir must be an absolute path/u)

    const missingWorkdir = await h.role("create", {
      name: "role-missing-workdir",
      workdir: path.join(h.home, "does-not-exist"),
    })
    assert.equal(missingWorkdir.ok, false, missingWorkdir.output)
    assert.match(missingWorkdir.output, /workdir directory does not exist/u)
  } finally {
    h.close()
  }
})

test("role_capability validates capability skill limits and accepts hard boundaries", async () => {
  const h = harness()
  try {
    const longSkillName = await h.capability("create", {
      kind: "skill",
      content: skillContent("a".repeat(SKILL_NAME_MAX_HARD + 1), "desc"),
    })
    assert.equal(longSkillName.ok, false, longSkillName.output)
    assert.ok(longSkillName.output.includes("skill name"), longSkillName.output)
    assert.ok(
      longSkillName.output.includes(
        `当前 ${SKILL_NAME_MAX_HARD + 1} 字，超过上限（提示上限 ${SKILL_NAME_MAX} 字，实际可接受至 ${SKILL_NAME_MAX_HARD} 字；超出 1 字）`,
      ),
      longSkillName.output,
    )
    assert.ok(
      longSkillName.output.includes(
        `has ${SKILL_NAME_MAX_HARD + 1} characters, hint max ${SKILL_NAME_MAX}, hard max ${SKILL_NAME_MAX_HARD}`,
      ),
      longSkillName.output,
    )
    assert.ok(
      longSkillName.output.includes(`请改成 ≤${SKILL_NAME_MAX} 字的小写字母/数字/连字符（示例 alpha-skill）`),
      longSkillName.output,
    )

    const longSkillDescription = await h.capability("create", {
      kind: "skill",
      content: skillContent("desc-skill", "d".repeat(SKILL_DESCRIPTION_MAX_HARD + 1)),
    })
    assert.equal(longSkillDescription.ok, false, longSkillDescription.output)
    assert.match(
      longSkillDescription.output,
      new RegExp(
        `skill description 当前 ${SKILL_DESCRIPTION_MAX_HARD + 1} 字，超过上限（提示上限 ${SKILL_DESCRIPTION_MAX} 字，实际可接受至 ${SKILL_DESCRIPTION_MAX_HARD} 字；超出 1 字）`,
      ),
    )
    assert.match(
      longSkillDescription.output,
      new RegExp(
        `has ${SKILL_DESCRIPTION_MAX_HARD + 1} characters, hint max ${SKILL_DESCRIPTION_MAX}, hard max ${SKILL_DESCRIPTION_MAX_HARD}`,
      ),
    )
    assert.match(
      longSkillDescription.output,
      new RegExp(`请缩短到 ≤${SKILL_DESCRIPTION_MAX} 字（示例：一句话说明能力用途）`),
    )

    const hardSkill = parse(
      await h.capability("create", {
        kind: "skill",
        content: skillContent("a".repeat(SKILL_NAME_MAX_HARD), "d".repeat(SKILL_DESCRIPTION_MAX_HARD)),
      }),
    )
    assert.equal(hardSkill.name.length, SKILL_NAME_MAX_HARD)
    assert.equal(hardSkill.description.length, SKILL_DESCRIPTION_MAX_HARD)

    const created = parse(
      await h.role("create", {
        name: "r".repeat(ROLE_NAME_MAX_HARD),
        description: "d".repeat(ROLE_DESCRIPTION_MAX_HARD),
        systemPrompt: "p".repeat(ROLE_SYSTEM_PROMPT_MAX_HARD),
        skills: Array.from({ length: ROLE_LIST_MAX_HARD }, () => hardSkill.name),
      }),
    )
    assert.equal(created.name.length, ROLE_NAME_MAX_HARD)
    assert.equal(created.description.length, ROLE_DESCRIPTION_MAX_HARD)
    assert.equal(created.systemPrompt.length, ROLE_SYSTEM_PROMPT_MAX_HARD)
    assert.deepEqual(created.skills, [hardSkill.name])
  } finally {
    h.close()
  }
})
