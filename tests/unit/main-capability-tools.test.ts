import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createMainCapabilityTools, CAPABILITY_TOOL_NAMES } from "../../src/focus/main-capability-tools.ts"
import { createMainRoleTools, ROLE_TOOL_NAMES } from "../../src/focus/main-role-tools.ts"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import { createRoleService } from "../../src/focus/roles.ts"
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
  tool(name: string): ToolSpec
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-main-cap-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  mkdirSync(config.ctrlRoot, { recursive: true })
  const db = openMemoryDb(":memory:")
  const capabilities = createCapabilityService({ db, config })
  const roles = createRoleService({ db, config })
  const tools = [...createMainCapabilityTools(capabilities, roles), ...createMainRoleTools(roles)]
  const tool = (name: string): ToolSpec => {
    const found = tools.find((entry) => entry.name === name)
    assert.ok(found !== undefined, `${name} must be assembled`)
    return found
  }
  return {
    home,
    config,
    db,
    tools,
    tool,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("main capability and role tools expose the expected names, schemas and parallel flags", () => {
  const h = harness()
  try {
    const names = h.tools.map((tool) => tool.name)
    assert.deepEqual(names.slice(0, CAPABILITY_TOOL_NAMES.length), [...CAPABILITY_TOOL_NAMES])
    assert.deepEqual(names.slice(CAPABILITY_TOOL_NAMES.length), [...ROLE_TOOL_NAMES])
    assert.deepEqual([...ROLE_TOOL_NAMES], ["role_create", "role_list", "role_get", "role_update", "role_delete"])
    assert.deepEqual(
      [...CAPABILITY_TOOL_NAMES],
      ["capability_list", "capability_get", "capability_create", "capability_update", "capability_delete", "capability_probe"],
    )
    for (const name of ["capability_list", "capability_get", "role_list", "role_get"]) {
      assert.equal(h.tool(name).parallel, true, `${name} is read-only and parallel`)
    }
    for (const name of ["capability_create", "capability_update", "capability_delete", "capability_probe", "role_create", "role_update", "role_delete"]) {
      assert.notEqual(h.tool(name).parallel, true, `${name} writes state and stays sequential`)
    }
    for (const tool of h.tools) {
      assert.equal(tool.parameters.additionalProperties, false, `${tool.name} rejects extra parameters`)
    }
    const createProps = h.tool("capability_create").parameters.properties as Record<string, Record<string, unknown>>
    assert.deepEqual(h.tool("capability_create").parameters.required, ["kind"])
    assert.deepEqual(createProps.kind?.enum, ["skill", "mcp", "extension"])
    assert.equal(createProps.config?.type, "object")
    for (const name of ["capability_get", "capability_update", "capability_delete", "capability_probe", "role_get", "role_update", "role_delete"]) {
      assert.deepEqual(h.tool(name).parameters.required, ["id"], `${name} requires id`)
    }
  } finally {
    h.close()
  }
})

test("capability tools create, list, get, probe and update a skill", async () => {
  const h = harness()
  try {
    const created = parse(
      await h.tool("capability_create").execute(
        { kind: "skill", content: skillContent("alpha-skill", "Alpha description") },
        CTX,
      ),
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

    const listed = parse(await h.tool("capability_list").execute({}, CTX))
    assert.equal(listed.capabilities.length, 1)
    assert.equal(listed.capabilities[0].id, created.id)
    assert.equal(listed.capabilities[0].status, "unchecked")
    assert.deepEqual(listed.errors, [])
    assert.equal(parse(await h.tool("capability_get").execute({ id: created.id }, CTX)).name, "alpha-skill")
    assert.equal(parse(await h.tool("capability_get").execute({ id: "alpha-skill" }, CTX)).id, created.id)

    const probed = parse(await h.tool("capability_probe").execute({ id: "alpha-skill" }, CTX))
    assert.equal(probed.ok, true)
    assert.equal(probed.error, undefined)
    const afterProbe = parse(await h.tool("capability_get").execute({ id: created.id }, CTX))
    assert.equal(afterProbe.status, "ok")
    assert.equal(afterProbe.validation.ok, true)

    const disabled = parse(
      await h.tool("capability_update").execute(
        { id: "alpha-skill", description: "Updated description", enabled: false },
        CTX,
      ),
    )
    assert.equal(disabled.description, "Updated description")
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.status, "disabled")
    assert.match(readFileSync(String(disabled.config.path), "utf8"), /Updated description/u)
    const edited = parse(
      await h.tool("capability_update").execute(
        { id: created.id, enabled: true, content: skillContent("alpha-skill", "Alpha description", "new body") },
        CTX,
      ),
    )
    assert.equal(edited.status, "unchecked")
    assert.match(readFileSync(String(edited.config.path), "utf8"), /new body/u)
  } finally {
    h.close()
  }
})

test("capability tools handle extensions and reject invalid input and missing ids", async () => {
  const h = harness()
  try {
    const create = h.tool("capability_create")
    const extFile = path.join(h.home, "probe-ext.mjs")
    writeFileSync(extFile, "export default function probe() {}\n")
    const created = parse(
      await create.execute({ kind: "extension", name: "probe-ext", description: "Ext desc", path: extFile }, CTX),
    )
    assert.equal(created.kind, "extension")
    assert.equal(created.source.type, "local-path")
    assert.equal(created.source.path, extFile)
    assert.equal(existsSync(created.config.path), true)
    assert.match(String(created.config.path), new RegExp(created.id, "u"))
    const listed = parse(await h.tool("capability_list").execute({ kind: "extension" }, CTX))
    assert.deepEqual(listed.capabilities.map((entry: any) => entry.name), ["probe-ext"])
    assert.equal(parse(await h.tool("capability_probe").execute({ id: "probe-ext" }, CTX)).ok, true)

    const skill = parse(
      await create.execute({ kind: "skill", content: skillContent("beta-skill", "Beta") }, CTX),
    )
    const duplicate = await create.execute({ kind: "skill", content: skillContent("beta-skill", "dup") }, CTX)
    assert.equal(duplicate.ok, false)
    assert.match(duplicate.output, /already exists|409/u)
    const invalidKind = await create.execute({ kind: "bogus", name: "x" }, CTX)
    assert.equal(invalidKind.ok, false)
    assert.match(invalidKind.output, /kind/u)
    const missingContent = await create.execute({ kind: "skill" }, CTX)
    assert.equal(missingContent.ok, false)
    assert.match(missingContent.output, /content/u)
    const extraKey = await create.execute({ kind: "skill", content: skillContent("x-skill", "x"), nope: true }, CTX)
    assert.equal(extraKey.ok, false)
    assert.match(extraKey.output, /unexpected parameter/u)
    const badListKind = await h.tool("capability_list").execute({ kind: "nope" }, CTX)
    assert.equal(badListKind.ok, false)
    assert.match(badListKind.output, /kind must be/u)
    const noPatch = await h.tool("capability_update").execute({ id: skill.id }, CTX)
    assert.equal(noPatch.ok, false)
    assert.match(noPatch.output, /at least one field/u)
    const immutableName = await h.tool("capability_update").execute({ id: skill.id, name: "other" }, CTX)
    assert.equal(immutableName.ok, false)
    assert.match(immutableName.output, /unexpected parameter/u)
    for (const name of ["capability_get", "capability_probe"]) {
      const missing = await h.tool(name).execute({ id: "ghost-cap" }, CTX)
      assert.equal(missing.ok, false)
      assert.match(missing.output, /capability not found/u)
    }
    const missingUpdate = await h.tool("capability_update").execute({ id: "ghost-cap", description: "x" }, CTX)
    assert.equal(missingUpdate.ok, false)
    assert.match(missingUpdate.output, /capability not found/u)
    const missingDelete = await h.tool("capability_delete").execute({ id: "ghost-cap" }, CTX)
    assert.equal(missingDelete.ok, false)
    assert.match(missingDelete.output, /capability not found/u)
  } finally {
    h.close()
  }
})

test("capability_create masks MCP secrets and capability_probe lists MCP tools", async () => {
  const h = harness()
  try {
    const token = "mpwze-hmdsfz-wxmzj-9876"
    const header = "Bearer ultra-secret-header-5555"
    const createdResult = await h.tool("capability_create").execute(
      {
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
      },
      CTX,
    )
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

    const listed = await h.tool("capability_list").execute({}, CTX)
    const got = await h.tool("capability_get").execute({ id: "probe-mcp" }, CTX)
    const probed = await h.tool("capability_probe").execute({ id: created.id }, CTX)
    for (const result of [listed, got, probed]) {
      assert.equal(result.ok, true, result.output)
      assert.equal(result.output.includes(token), false)
      assert.equal(result.output.includes(header), false)
    }
    const probeJson = parse(probed)
    assert.equal(probeJson.ok, true)
    assert.equal(probeJson.details.toolCount, 2)
    assert.deepEqual(probeJson.details.tools, ["search", "fetch"])
    const afterProbe = parse(await h.tool("capability_get").execute({ id: created.id }, CTX))
    assert.equal(afterProbe.status, "ok")
  } finally {
    h.close()
  }
})

test("capability_update preserves, replaces and removes MCP secrets and probe reports errors", async () => {
  const h = harness()
  try {
    const token = "mpwze-hmdsfz-wxmzj-9876"
    const header = "Bearer ultra-secret-header-5555"
    const created = parse(
      await h.tool("capability_create").execute(
        {
          kind: "mcp",
          name: "probe-mcp",
          config: {
            command: process.execPath,
            args: ["-e", MCP_SCRIPT],
            env: { API_TOKEN: token, PLAIN: "${HOME}" },
            headers: { Authorization: header },
            timeout: 5000,
          },
        },
        CTX,
      ),
    )
    const before = parse(await h.tool("capability_get").execute({ id: created.id }, CTX))
    const maskedToken = before.config.env.API_TOKEN
    const maskedHeader = before.config.headers.Authorization
    const kept = parse(await h.tool("capability_update").execute({ id: created.id, description: "kept" }, CTX))
    assert.equal(kept.description, "kept")
    assert.equal(kept.config.env.API_TOKEN.ref, maskedToken.ref)

    const newToken = "ivzdkjjw-aaemoa-2222"
    const replacedResult = await h.tool("capability_update").execute(
      {
        id: created.id,
        config: {
          command: process.execPath,
          args: ["-e", MCP_SCRIPT],
          env: { API_TOKEN: maskedToken, NEW_TOKEN: newToken, PLAIN: "${HOME}" },
          headers: { Authorization: maskedHeader },
          timeout: 5000,
        },
      },
      CTX,
    )
    assert.equal(replacedResult.ok, true, replacedResult.output)
    for (const raw of [token, header, newToken]) assert.equal(replacedResult.output.includes(raw), false)
    const replaced = parse(replacedResult)
    assert.equal(replaced.config.env.API_TOKEN.ref, maskedToken.ref)
    assert.equal(replaced.config.env.API_TOKEN.hint, `••••${token.slice(-4)}`)
    assert.equal(replaced.config.env.NEW_TOKEN.$secret, true)
    assert.equal(replaced.config.env.NEW_TOKEN.hint, `••••${newToken.slice(-4)}`)
    assert.equal(replaced.config.headers.Authorization.ref, maskedHeader.ref)

    const swappedResult = await h.tool("capability_update").execute(
      { id: created.id, config: { command: process.execPath, args: ["-e", MCP_SCRIPT], env: { API_TOKEN: newToken }, headers: {} } },
      CTX,
    )
    assert.equal(swappedResult.ok, true, swappedResult.output)
    assert.equal(swappedResult.output.includes(newToken), false)
    const swapped = parse(swappedResult)
    assert.equal(swapped.config.env.API_TOKEN.hint, `••••${newToken.slice(-4)}`)
    assert.equal(swapped.config.env.NEW_TOKEN, undefined)
    assert.equal(swapped.config.env.PLAIN, undefined)
    assert.equal(swapped.config.headers, undefined)

    const broken = parse(
      await h.tool("capability_create").execute(
        { kind: "mcp", name: "broken-mcp", config: { command: process.execPath, args: ["-e", "process.exit(3)"] } },
        CTX,
      ),
    )
    const failedProbe = await h.tool("capability_probe").execute({ id: broken.id }, CTX)
    assert.equal(failedProbe.ok, true, failedProbe.output)
    const failedJson = parse(failedProbe)
    assert.equal(failedJson.ok, false)
    assert.match(String(failedJson.error), /exited/u)
    assert.equal(parse(await h.tool("capability_get").execute({ id: broken.id }, CTX)).status, "error")
  } finally {
    h.close()
  }
})

test("role tools inspect bindings and update roles with capability validation", async () => {
  const h = harness()
  try {
    const skill = parse(
      await h.tool("capability_create").execute({ kind: "skill", content: skillContent("bound-skill", "Bound") }, CTX),
    )
    const mcpSecret = "vowptkdn-wpglta-8261"
    const mcp = parse(
      await h.tool("capability_create").execute(
        {
          kind: "mcp",
          name: "bound-mcp",
          config: { command: process.execPath, args: ["-e", MCP_SCRIPT], env: { TOKEN: mcpSecret } },
        },
        CTX,
      ),
    )
    const role = parse(
      await h.tool("role_create").execute(
        {
          name: "bound-role",
          description: "role with bindings",
          systemPrompt: "be careful",
          skills: ["bound-skill"],
          mcpServers: ["bound-mcp"],
        },
        CTX,
      ),
    )
    const listed = parse(await h.tool("capability_list").execute({}, CTX))
    const skillEntry = listed.capabilities.find((entry: any) => entry.id === skill.id)
    const mcpEntry = listed.capabilities.find((entry: any) => entry.id === mcp.id)
    assert.deepEqual(skillEntry.boundRoles, [{ id: role.id, name: "bound-role" }])
    assert.deepEqual(mcpEntry.boundRoles, [{ id: role.id, name: "bound-role" }])
    const gotSkill = parse(await h.tool("capability_get").execute({ id: skill.id }, CTX))
    assert.deepEqual(gotSkill.boundRoles, [{ id: role.id, name: "bound-role" }])
    const gotMcp = parse(await h.tool("capability_get").execute({ id: "bound-mcp" }, CTX))
    assert.deepEqual(gotMcp.boundRoles, [{ id: role.id, name: "bound-role" }])
    assert.equal(gotMcp.config.env.TOKEN.hint, `••••${mcpSecret.slice(-4)}`)
    assert.equal(gotMcp.config.env.TOKEN.$secret, true)

    const byId = parse(await h.tool("role_get").execute({ id: role.id }, CTX))
    assert.equal(byId.role.name, "bound-role")
    assert.equal(byId.bindings.skills[0].id, skill.id)
    assert.equal(byId.bindings.skills[0].status, "unchecked")
    assert.equal(byId.bindings.skills[0].registered, true)
    assert.equal(byId.bindings.mcpServers[0].id, mcp.id)
    assert.equal(byId.bindings.extensions.length, 0)
    assert.equal(parse(await h.tool("role_get").execute({ id: "bound-role" }, CTX)).role.id, role.id)

    const badRef = await h.tool("role_update").execute({ id: role.id, skills: ["ghost-skill"] }, CTX)
    assert.equal(badRef.ok, false)
    assert.match(badRef.output, /skills/u)
    const noFields = await h.tool("role_update").execute({ id: role.id }, CTX)
    assert.equal(noFields.ok, false)
    assert.match(noFields.output, /at least one field/u)
    const missing = await h.tool("role_update").execute({ id: "ghost-role", description: "x" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /role not found/u)
    const extra = await h.tool("role_update").execute({ id: role.id, nope: 1 }, CTX)
    assert.equal(extra.ok, false)
    assert.match(extra.output, /unexpected parameter/u)
    const updated = parse(
      await h.tool("role_update").execute(
        { id: "bound-role", description: "updated role", systemPrompt: "new prompt", skills: ["bound-skill"] },
        CTX,
      ),
    )
    assert.equal(updated.id, role.id)
    assert.equal(updated.description, "updated role")
    assert.equal(updated.systemPrompt, "new prompt")
  } finally {
    h.close()
  }
})

test("capability_delete reports role conflicts and force unlinks; role_delete removes roles", async () => {
  const h = harness()
  try {
    const skill = parse(
      await h.tool("capability_create").execute({ kind: "skill", content: skillContent("bound-skill", "Bound") }, CTX),
    )
    const secret = "vowptkdn-wpglta-8261"
    const mcp = parse(
      await h.tool("capability_create").execute(
        {
          kind: "mcp",
          name: "bound-mcp",
          config: { command: process.execPath, args: ["-e", MCP_SCRIPT], env: { TOKEN: secret } },
        },
        CTX,
      ),
    )
    const role = parse(
      await h.tool("role_create").execute(
        { name: "bound-role", skills: ["bound-skill"], mcpServers: ["bound-mcp"] },
        CTX,
      ),
    )
    const blockedSkill = await h.tool("capability_delete").execute({ id: skill.id }, CTX)
    assert.equal(blockedSkill.ok, false)
    assert.match(blockedSkill.output, /referenced by/u)
    assert.match(blockedSkill.output, new RegExp(role.id, "u"))
    assert.match(blockedSkill.output, /bound-role/u)
    assert.match(blockedSkill.output, /force=true/u)
    assert.equal((await h.tool("capability_get").execute({ id: skill.id }, CTX)).ok, true)

    const forcedSkill = parse(await h.tool("capability_delete").execute({ id: "bound-skill", force: true }, CTX))
    assert.equal(forcedSkill.deleted, true)
    assert.equal(forcedSkill.id, skill.id)
    assert.equal(forcedSkill.kind, "skill")
    assert.equal(forcedSkill.name, "bound-skill")
    assert.equal(forcedSkill.forced, true)
    assert.deepEqual(forcedSkill.unboundRoles, [{ id: role.id, name: "bound-role" }])
    const afterSkill = parse(await h.tool("role_get").execute({ id: role.id }, CTX))
    assert.deepEqual(afterSkill.role.skills, [])
    assert.deepEqual(afterSkill.role.mcpServers, ["bound-mcp"])
    assert.equal((await h.tool("capability_get").execute({ id: skill.id }, CTX)).ok, false)

    const blockedMcp = await h.tool("capability_delete").execute({ id: mcp.id, force: false }, CTX)
    assert.equal(blockedMcp.ok, false)
    assert.match(blockedMcp.output, /force=true/u)
    assert.equal(blockedMcp.output.includes(secret), false)
    const forcedMcpResult = await h.tool("capability_delete").execute({ id: mcp.id, force: true }, CTX)
    assert.equal(forcedMcpResult.output.includes(secret), false)
    const forcedMcp = parse(forcedMcpResult)
    assert.deepEqual(forcedMcp.unboundRoles, [{ id: role.id, name: "bound-role" }])
    const afterMcp = parse(await h.tool("role_get").execute({ id: role.id }, CTX))
    assert.deepEqual(afterMcp.role.mcpServers, [])
    const secretsFile = path.join(h.config.ctrlRoot, "secrets", "capabilities.json")
    if (existsSync(secretsFile)) assert.equal(readFileSync(secretsFile, "utf8").includes(secret), false)

    const deletedRole = parse(await h.tool("role_delete").execute({ id: "bound-role" }, CTX))
    assert.equal(deletedRole.deleted, true)
    assert.equal(deletedRole.id, role.id)
    assert.equal(deletedRole.name, "bound-role")
    const missingGet = await h.tool("role_get").execute({ id: role.id }, CTX)
    assert.equal(missingGet.ok, false)
    assert.match(missingGet.output, /role not found/u)
    const missingDelete = await h.tool("role_delete").execute({ id: "ghost-role" }, CTX)
    assert.equal(missingDelete.ok, false)
    assert.match(missingDelete.output, /role not found/u)
    const rolesAfter = parse(await h.tool("role_list").execute({}, CTX))
    assert.equal(rolesAfter.roles.some((entry: any) => entry.id === role.id), false)
  } finally {
    h.close()
  }
})

test("createTools wires capability and role management tools against the supplied roleConfig", async () => {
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
    for (const name of [...CAPABILITY_TOOL_NAMES, ...ROLE_TOOL_NAMES]) {
      assert.ok(tools.some((tool) => tool.name === name), `${name} must be advertised`)
    }
    const create = tools.find((tool) => tool.name === "capability_create")
    const list = tools.find((tool) => tool.name === "capability_list")
    const get = tools.find((tool) => tool.name === "capability_get")
    assert.ok(create !== undefined && list !== undefined && get !== undefined)
    const created = parse(
      await create.execute({ kind: "skill", content: skillContent("wired-skill", "Wired skill") }, CTX),
    )
    assert.equal(created.name, "wired-skill")
    const listed = parse(await list.execute({}, CTX))
    assert.ok(listed.capabilities.some((entry: any) => entry.id === created.id && entry.name === "wired-skill"))
    const got = parse(await get.execute({ id: "wired-skill" }, CTX))
    assert.equal(got.id, created.id)
  } finally {
    index.close()
    rmTreeSync(home)
  }
})
