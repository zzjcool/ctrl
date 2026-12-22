import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createCapabilityService } from "../../src/capabilities/service.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import {
  createMainInstallCapabilityTools,
  INSTALL_CAPABILITY_TOOL_NAMES,
} from "../../src/focus/main-install-capability-tools.ts"
import { createRoleService } from "../../src/focus/roles.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { ensureCtrlPiAgentDir } from "../../src/shared/ctrl-pi.ts"
import { createTools } from "../../src/tools/index.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

const MCP_STDIO_SCRIPT = [
  "let b = ''",
  "process.stdin.on('data', (c) => {",
  "  b += c.toString()",
  "  let i = b.indexOf('\\n')",
  "  while (i >= 0) {",
  "    const line = b.slice(0, i); b = b.slice(i + 1); i = b.indexOf('\\n')",
  "    if (!line.trim()) continue",
  "    const m = JSON.parse(line)",
  "    if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }) + '\\n')",
  "    if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'echo' }, { name: 'ping' }] } }) + '\\n')",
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
  capabilities: ReturnType<typeof createCapabilityService>
  roles: ReturnType<typeof createRoleService>
  tools: ToolSpec[]
  tool(): ToolSpec
  install(args: Record<string, unknown>): Promise<{ ok: boolean; output: string }>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-install-cap-"))
  const config = resolveFocusPiConfig({ homeDir: home, env: {} })
  mkdirSync(config.ctrlRoot, { recursive: true })
  const db = openMemoryDb(":memory:")
  const capabilities = createCapabilityService({ db, config })
  const roles = createRoleService({ db, config })
  const tools = createMainInstallCapabilityTools(capabilities, roles, config)
  const tool = (): ToolSpec => {
    const found = tools.find((entry) => entry.name === "install_capability")
    assert.ok(found !== undefined, "install_capability must be assembled")
    return found
  }
  return {
    home,
    config,
    db,
    capabilities,
    roles,
    tools,
    tool,
    install: (args) => tool().execute(args, CTX),
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

async function startHttpMcp(needsAuth: boolean): Promise<{ url: string; base: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8")
    })
    req.on("end", () => {
      const address = server.address() as AddressInfo
      const base = `http://127.0.0.1:${address.port}`
      if (req.url === "/oauth-meta") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            issuer: base,
            authorization_endpoint: "https://accounts.example.test/auth",
            token_endpoint: "https://accounts.example.test/token",
            response_types_supported: ["code"],
          }),
        )
        return
      }
      if (needsAuth) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": 'Bearer scope="calendar.read"',
        })
        res.end(JSON.stringify({ error: "unauthorized" }))
        return
      }
      if (req.method !== "POST" || body.trim() === "") {
        res.writeHead(405)
        res.end()
        return
      }
      const message = JSON.parse(body) as { id?: number; method?: string }
      if (message.method === "notifications/initialized") {
        res.writeHead(202)
        res.end()
        return
      }
      if (message.id === 1) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "http-fake", version: "1" } },
          }),
        )
        return
      }
      if (message.id === 2) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "remote_echo" }] } }))
        return
      }
      res.writeHead(202)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test("install_capability advertises a strict schema and stays sequential", () => {
  const h = harness()
  try {
    assert.deepEqual([...INSTALL_CAPABILITY_TOOL_NAMES], ["install_capability"])
    assert.deepEqual(h.tools.map((entry) => entry.name), ["install_capability"])
    const tool = h.tool()
    assert.notEqual(tool.parallel, true, "a tool that writes state stays sequential")
    assert.equal(tool.parameters.additionalProperties, false)
    assert.deepEqual(tool.parameters.required, ["kind"])
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.deepEqual(props.kind?.enum, ["skill", "mcp", "extension"])
    assert.equal(props.config?.type, "object")
    assert.deepEqual(props.exposure?.enum, ["codemode", "deferred", "direct", "hidden"])
    assert.match(tool.description, /mcp name ≤80/u)
    assert.match(tool.description, /skill name ≤64/u)
    assert.match(tool.description, /description ≤2000/u)
    assert.match(tool.description, /role bindings ≤64/u)
    assert.match(tool.description, /https except localhost/u)
    assert.match(String(props.url?.description), /https except localhost/u)
    assert.match(String(props.role?.description), /≤64/u)
    assert.match(String(props.path?.description), /Symlinks and sensitive dirs/u)
  } finally {
    h.close()
  }
})

test("install_capability installs a stdio MCP, masks secrets, probes and updates idempotently", async () => {
  const h = harness()
  try {
    const script = path.join(h.home, "mcp-stdio.mjs")
    writeFileSync(script, MCP_STDIO_SCRIPT)
    const first = parse(
      await h.install({
        kind: "mcp",
        name: "stdio-echo",
        description: "Stdio echo",
        command: process.execPath,
        args: [script],
        env: { TOKEN: "tok-secret-123456", PLAIN: "${HOME}" },
        exposure: "codemode",
        timeout: 30,
      }),
    )
    assert.equal(first.installed, true)
    assert.equal(first.action, "created")
    assert.equal(first.capability.kind, "mcp")
    assert.equal(first.capability.name, "stdio-echo")
    assert.equal(first.capability.status, "ok")
    assert.equal(first.capability.config.type, "stdio")
    assert.equal(first.capability.config.env.TOKEN.$secret, true)
    assert.equal(JSON.stringify(first).includes("tok-secret-123456"), false)
    assert.equal(first.probe.ok, true)
    assert.equal(first.probe.details.toolCount, 2)
    assert.deepEqual(first.probe.details.tools, ["echo", "ping"])
    assert.ok(first.nextSteps.some((step: string) => step.includes("No ctrl restart needed")))
    const id = first.capability.id

    const second = parse(
      await h.install({
        kind: "mcp",
        name: "stdio-echo",
        description: "Stdio echo",
        command: process.execPath,
        args: [script],
        env: { TOKEN: "tok-secret-123456", PLAIN: "${HOME}" },
        exposure: "codemode",
        timeout: 30,
      }),
    )
    assert.equal(second.capability.id, id, "same kind+name keeps the same capability id")
    assert.equal(second.action, "updated")
    assert.equal(second.probe.ok, true)

    const plainScript = path.join(h.home, "mcp-plain.mjs")
    writeFileSync(plainScript, MCP_STDIO_SCRIPT)
    const plainFirst = parse(await h.install({ kind: "mcp", name: "plain-echo", command: process.execPath, args: [plainScript] }))
    const plainSecond = parse(await h.install({ kind: "mcp", name: "plain-echo", command: process.execPath, args: [plainScript] }))
    assert.equal(plainFirst.action, "created")
    assert.equal(plainSecond.action, "unchanged")
    assert.equal(plainSecond.capability.id, plainFirst.capability.id)
    const listed = await h.capabilities.listCapabilities("mcp")
    assert.equal(listed.capabilities.filter((entry) => entry.name === "stdio-echo").length, 1)
    assert.equal(listed.capabilities.filter((entry) => entry.name === "plain-echo").length, 1)

    const updated = parse(
      await h.install({
        kind: "mcp",
        name: "plain-echo",
        description: "Updated description",
        command: process.execPath,
        args: [plainScript],
      }),
    )
    assert.equal(updated.action, "updated")
    assert.equal(updated.capability.description, "Updated description")
    assert.equal(updated.capability.id, plainFirst.capability.id)
  } finally {
    h.close()
  }
})

test("install_capability supports remote HTTP MCP success and reports OAuth authorization instead of faking ok", async () => {
  const h = harness()
  const okServer = await startHttpMcp(false)
  const authServer = await startHttpMcp(true)
  try {
    const remote = parse(
      await h.install({
        kind: "mcp",
        name: "remote-ok",
        url: okServer.url,
        headers: { Authorization: "Bearer header-secret-9876" },
        exposure: "codemode",
      }),
    )
    assert.equal(remote.action, "created")
    assert.equal(remote.probe.ok, true)
    assert.equal(remote.probe.details.toolCount, 1)
    assert.equal(remote.capability.status, "ok")
    assert.equal(remote.capability.config.type, "streamable-http")
    assert.equal(remote.capability.config.headers.Authorization.$secret, true)
    assert.equal(JSON.stringify(remote).includes("header-secret-9876"), false)

    const oauthSecret = "oauth-client-secret-5544"
    const needsAuth = parse(
      await h.install({
        kind: "mcp",
        name: "remote-oauth",
        url: authServer.url,
        oauth: {
          clientId: "calendar-client-id",
          clientSecret: oauthSecret,
          authServerMetadataUrl: `${authServer.base}/oauth-meta`,
          scope: "https://www.googleapis.com/auth/calendar",
        },
      }),
    )
    assert.equal(needsAuth.installed, true)
    assert.equal(needsAuth.needsAuth, true)
    assert.equal(needsAuth.probe.ok, false)
    assert.equal(needsAuth.probe.details.needsAuth, true)
    assert.match(needsAuth.probe.error, /OAuth|authorization/u)
    assert.equal(needsAuth.capability.status, "error")
    assert.equal(needsAuth.probe.details.auth.authorizationEndpoint, "https://accounts.example.test/auth")
    assert.match(JSON.stringify(needsAuth), /accounts\.example\.test\/auth/u)
    assert.match(JSON.stringify(needsAuth), /OAuth/u)
    assert.equal(needsAuth.capability.config.oauth.clientSecret.$secret, true)
    assert.equal(JSON.stringify(needsAuth).includes(oauthSecret), false)
    assert.ok(needsAuth.nextSteps.some((step: string) => step.includes("NOT connected")))
    const listed = await h.capabilities.listCapabilities("mcp")
    const saved = listed.capabilities.find((entry) => entry.name === "remote-oauth")
    assert.ok(saved !== undefined)
    assert.equal(saved.validation?.ok, false)
    assert.equal((saved.validation?.details as Record<string, unknown>).needsAuth, true)
  } finally {
    await okServer.close()
    await authServer.close()
    h.close()
  }
})

test("install_capability installs and updates skills from content with idempotent role binding", async () => {
  const h = harness()
  try {
    const role = await h.roles.createRole({ name: "install-role" })
    const contentFirst = parse(
      await h.install({
        kind: "skill",
        name: "alpha-skill",
        description: "Alpha skill",
        content: skillContent("alpha-skill", "Alpha skill", "first body"),
        role: "install-role",
      }),
    )
    assert.equal(contentFirst.action, "created")
    assert.equal(contentFirst.capability.kind, "skill")
    assert.equal(contentFirst.capability.name, "alpha-skill")
    assert.equal(contentFirst.capability.status, "ok")
    assert.equal(contentFirst.probe.ok, true)
    assert.equal(contentFirst.roleBinding.roleId, role.id)
    assert.equal(contentFirst.roleBinding.field, "skills")
    assert.equal(contentFirst.roleBinding.added, true)
    assert.equal(existsSync(String(contentFirst.capability.config.path)), true)
    assert.match(readFileSync(String(contentFirst.capability.config.path), "utf8"), /first body/u)
    assert.deepEqual(h.roles.resolveRole(role.id)?.skills, ["alpha-skill"])

    const contentAgain = parse(
      await h.install({
        kind: "skill",
        name: "alpha-skill",
        content: skillContent("alpha-skill", "Alpha skill", "first body"),
        role: "install-role",
      }),
    )
    assert.equal(contentAgain.action, "unchanged")
    assert.equal(contentAgain.capability.id, contentFirst.capability.id)
    assert.equal(contentAgain.roleBinding.added, false)

    const contentUpdated = parse(
      await h.install({
        kind: "skill",
        name: "alpha-skill",
        description: "Alpha skill v2",
        content: skillContent("alpha-skill", "Alpha skill v2", "second body"),
      }),
    )
    assert.equal(contentUpdated.action, "updated")
    assert.equal(contentUpdated.capability.id, contentFirst.capability.id)
    assert.equal(contentUpdated.capability.description, "Alpha skill v2")
    assert.match(readFileSync(String(contentUpdated.capability.config.path), "utf8"), /second body/u)
  } finally {
    h.close()
  }
})

test("install_capability installs skills from a directory, copies assets and validates limits", async () => {
  const h = harness()
  try {
    const role = await h.roles.createRole({ name: "dir-role" })
    const sourceDir = path.join(h.home, "skill-source")
    mkdirSync(path.join(sourceDir, "scripts"), { recursive: true })
    writeFileSync(path.join(sourceDir, "SKILL.md"), skillContent("dir-skill", "Dir skill", "use scripts/run.sh"))
    writeFileSync(path.join(sourceDir, "scripts", "run.sh"), "echo hi\n")
    const fromPath = parse(await h.install({ kind: "skill", path: sourceDir, role: role.id }))
    assert.equal(fromPath.action, "created")
    assert.equal(fromPath.capability.name, "dir-skill")
    assert.equal(fromPath.capability.source.type, "local-path")
    const managedDir = path.dirname(String(fromPath.capability.config.path))
    assert.equal(existsSync(path.join(managedDir, "scripts", "run.sh")), true)
    assert.equal(h.roles.resolveRole(role.id)?.skills.includes("dir-skill"), true)

    const badName = await h.install({ kind: "skill", content: skillContent("Bad Name", "desc") })
    assert.equal(badName.ok, false)
    assert.match(badName.output, /skill name 当前/u)
    assert.match(badName.output, /64/u)

    const longDesc = await h.install({ kind: "skill", content: skillContent("long-desc", "d".repeat(1025)) })
    assert.equal(longDesc.ok, false)
    assert.match(longDesc.output, /skill description 当前 1025 字，超过上限 1024 字/u)
    assert.match(longDesc.output, /≤1024 字/u)

    const both = await h.install({ kind: "skill", path: sourceDir, content: skillContent("x-skill", "x") })
    assert.equal(both.ok, false)
    assert.match(both.output, /either path or content/u)

    const neither = await h.install({ kind: "skill", name: "empty-skill" })
    assert.equal(neither.ok, false)
    assert.match(neither.output, /requires path/u)
  } finally {
    h.close()
  }
})

test("install_capability installs extensions from files and directories, updates, and rejects unsafe paths", async () => {
  const h = harness()
  try {
    await h.roles.createRole({ name: "plugin-role" })
    const extFile = path.join(h.home, "plug-a.mjs")
    writeFileSync(extFile, "export default function plugA() {}\n")
    const first = parse(
      await h.install({
        kind: "extension",
        name: "plug-a",
        description: "Plugin A",
        path: extFile,
        role: "plugin-role",
      }),
    )
    assert.equal(first.action, "created")
    assert.equal(first.capability.kind, "extension")
    assert.equal(first.capability.name, "plug-a")
    assert.equal(first.capability.status, "ok")
    assert.equal(first.probe.ok, true)
    const managed = String(first.capability.config.path)
    assert.equal(existsSync(managed), true)
    assert.equal(h.roles.resolveRole("plugin-role")?.extensions.includes("plug-a"), true)

    const repeat = parse(await h.install({ kind: "extension", name: "plug-a", path: extFile }))
    assert.equal(repeat.action, "unchanged")
    assert.equal(repeat.capability.id, first.capability.id)

    writeFileSync(extFile, "export default function plugA() { return 2 }\n")
    const changed = parse(await h.install({ kind: "extension", name: "plug-a", path: extFile }))
    assert.equal(changed.action, "updated")
    assert.equal(changed.capability.id, first.capability.id)
    assert.match(readFileSync(String(changed.capability.config.path), "utf8"), /return 2/u)

    const extDir = path.join(h.home, "dir-ext")
    mkdirSync(extDir, { recursive: true })
    writeFileSync(
      path.join(extDir, "index.mjs"),
      'export default function dirExt(pi) { pi.registerTool({ name: "dir_ext", execute: async () => ({}) }) }\n',
    )
    const derived = parse(await h.install({ kind: "extension", path: extDir }))
    assert.equal(derived.capability.name, "dir-ext")

    const invalidFile = path.join(h.home, "no-export.mjs")
    writeFileSync(invalidFile, "const x = 1\n")
    const invalid = await h.install({ kind: "extension", name: "bad-ext", path: invalidFile })
    assert.equal(invalid.ok, false)
    assert.match(invalid.output, /extension entry not found/u)

    const blockedSystem = await h.install({ kind: "extension", name: "etc-ext", path: "/etc/passwd" })
    assert.equal(blockedSystem.ok, false)
    assert.match(blockedSystem.output, /path is blocked/u)
    assert.match(blockedSystem.output, /sensitive location/u)

    const secretsDir = path.join(h.config.ctrlRoot, "secrets")
    mkdirSync(secretsDir, { recursive: true })
    const secretFile = path.join(secretsDir, "capabilities.json")
    writeFileSync(secretFile, "{}\n")
    const blockedSecret = await h.install({ kind: "extension", name: "secret-ext", path: secretFile })
    assert.equal(blockedSecret.ok, false)
    assert.match(blockedSecret.output, /path is blocked/u)

    const linkDir = path.join(h.home, "link-ext")
    mkdirSync(linkDir, { recursive: true })
    writeFileSync(path.join(linkDir, "index.mjs"), "export default function x() {}\n")
    symlinkSync("/etc/passwd", path.join(linkDir, "leak.txt"))
    const blockedLink = await h.install({ kind: "extension", name: "link-ext", path: linkDir })
    assert.equal(blockedLink.ok, false)
    assert.match(blockedLink.output, /symbolic links are not allowed/u)

    const badSkillLink = path.join(h.home, "link-skill")
    mkdirSync(badSkillLink, { recursive: true })
    symlinkSync(secretFile, path.join(badSkillLink, "SKILL.md"))
    const blockedSkillLink = await h.install({ kind: "skill", path: badSkillLink })
    assert.equal(blockedSkillLink.ok, false)
    assert.match(blockedSkillLink.output, /symbolic links are not allowed/u)
  } finally {
    h.close()
  }
})

test("install_capability supports extension packages with a package.json pi.extensions manifest", async () => {
  const h = harness()
  try {
    const pkgDir = path.join(h.home, "pkg-ext")
    mkdirSync(path.join(pkgDir, "src"), { recursive: true })
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "pkg-ext", pi: { extensions: ["./src/index.ts"] } }),
    )
    writeFileSync(path.join(pkgDir, "src", "index.ts"), "export default function pkgExt() {}\n")
    const created = parse(await h.install({ kind: "extension", path: pkgDir }))
    assert.equal(created.action, "created")
    assert.equal(created.capability.name, "pkg-ext")
    assert.equal(created.capability.config.path.endsWith(path.join("src", "index.ts")), true)
    assert.equal(created.probe.ok, true)
    const repeat = parse(await h.install({ kind: "extension", path: pkgDir }))
    assert.equal(repeat.action, "unchanged")
  } finally {
    h.close()
  }
})

test("install_capability rejects invalid parameters and MCP configs with actionable errors", async () => {
  const h = harness()
  try {
    const missingKind = await h.install({ name: "x" })
    assert.equal(missingKind.ok, false)
    assert.match(missingKind.output, /kind is required/u)

    const badKind = await h.install({ kind: "plugin", name: "x" })
    assert.equal(badKind.ok, false)
    assert.match(badKind.output, /skill, mcp or extension/u)

    const unknownKey = await h.install({ kind: "skill", content: skillContent("x-skill", "x"), bogus: 1 })
    assert.equal(unknownKey.ok, false)
    assert.match(unknownKey.output, /unexpected parameter/u)

    const missingName = await h.install({ kind: "mcp", url: "https://example.com/mcp" })
    assert.equal(missingName.ok, false)
    assert.match(missingName.output, /name is required for kind=mcp/u)

    const badMcpName = await h.install({ kind: "mcp", name: "bad name", url: "https://example.com/mcp" })
    assert.equal(badMcpName.ok, false)
    assert.match(badMcpName.output, /MCP name 当前/u)
    assert.match(badMcpName.output, /80/u)

    const insecureUrl = await h.install({ kind: "mcp", name: "insecure-mcp", url: "http://example.com/mcp" })
    assert.equal(insecureUrl.ok, false)
    assert.match(insecureUrl.output, /必须使用 https/u)
    assert.match(insecureUrl.output, /localhost\/127\.0\.0\.1/u)

    const credUrl = await h.install({ kind: "mcp", name: "cred-mcp", url: "https://user:pass@example.com/mcp" })
    assert.equal(credUrl.ok, false)
    assert.match(credUrl.output, /must not embed credentials/u)

    const noTransport = await h.install({ kind: "mcp", name: "empty-mcp" })
    assert.equal(noTransport.ok, false)
    assert.match(noTransport.output, /needs url/u)

    const conflict = await h.install({
      kind: "mcp",
      name: "conflict-mcp",
      url: "https://example.com/mcp",
      config: { url: "https://example.com/mcp" },
    })
    assert.equal(conflict.ok, false)
    assert.match(conflict.output, /either config or flat MCP fields/u)

    const badOauth = await h.install({
      kind: "mcp",
      name: "oauth-mcp",
      url: "https://example.com/mcp",
      oauth: { callbackPort: 70000 },
    })
    assert.equal(badOauth.ok, false)
    assert.match(badOauth.output, /callbackPort/u)
    assert.match(badOauth.output, /1–65535/u)

    const badExposure = await h.install({
      kind: "mcp",
      name: "exposure-mcp",
      command: "node",
      exposure: "always",
    })
    assert.equal(badExposure.ok, false)
    assert.match(badExposure.output, /exposure/u)
  } finally {
    h.close()
  }
})

test("install_capability rejects unknown roles and oversized descriptions with actionable errors", async () => {
  const h = harness()
  try {
    const unknownRole = await h.install({
      kind: "skill",
      content: skillContent("role-skill", "role skill"),
      role: "ghost-role",
    })
    assert.equal(unknownRole.ok, false)
    assert.match(unknownRole.output, /role not found: ghost-role/u)
    assert.match(unknownRole.output, /no roles exist|available roles/u)

    const longDescription = await h.install({
      kind: "mcp",
      name: "desc-mcp",
      url: "https://example.com/mcp",
      description: "d".repeat(2001),
    })
    assert.equal(longDescription.ok, false)
    assert.match(longDescription.output, /当前 2001 字，超过上限 2000 字/u)
  } finally {
    h.close()
  }
})

test("createTools wires install_capability into the main control plane with roleConfig", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-install-wired-"))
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
    const tool = tools.find((entry) => entry.name === "install_capability")
    assert.ok(tool !== undefined, "install_capability must be advertised to main")
    const created = parse(
      await tool.execute(
        { kind: "skill", name: "wired-install-skill", content: skillContent("wired-install-skill", "Wired install skill") },
        CTX,
      ),
    )
    assert.equal(created.capability.name, "wired-install-skill")
  } finally {
    index.close()
    rmTreeSync(home)
  }
})
