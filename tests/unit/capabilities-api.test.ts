import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "caps-api-test-token"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  mcpScript: string
  extensionFile: string
}

let fixture: Fixture

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

const MCP_PROBE_SERVER = [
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
  "    if (message.id === 2) write({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: {} } }, { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] } })",
  "  }",
  "})",
].join("\n")

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-caps-api-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-caps-api-work-"))
  const mcpScript = path.join(root, "mcp-probe.mjs")
  await writeFile(mcpScript, MCP_PROBE_SERVER)
  const extensionFile = path.join(root, "probe-ext.mjs")
  await writeFile(extensionFile, "export default function probe() {}\n")
  const running = await startServer({
    root,
    agent: "caps-api",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
  })
  fixture = { running, root, workspace, mcpScript, extensionFile }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(method: string, requestPath: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function skillContent(name: string, description: string): string {
  return ["---", `name: ${name}`, `description: ${description}`, "---", `${name} body`].join("\n")
}

async function createSkill(name: string, description: string = `${name} description`): Promise<any> {
  const reply = await send("POST", "/api/v1/capabilities", {
    kind: "skill",
    content: skillContent(name, description),
  })
  assert.equal(reply.status, 201, reply.text)
  return reply.json
}

test("capabilities API requires authentication and supports versioned parity", async () => {
  const anonymous = await send("GET", "/api/v1/capabilities", undefined, { authorization: "" })
  assert.equal(anonymous.status, 401, anonymous.text)
  assert.equal(JSON.stringify(anonymous.json).includes("scripts"), false)
  const anonymousPost = await send("POST", "/api/capabilities", { kind: "skill", content: skillContent("nope", "no") }, {
    authorization: "",
  })
  assert.equal(anonymousPost.status, 401, anonymousPost.text)
  const list = await send("GET", "/api/v1/capabilities")
  assert.equal(list.status, 200, list.text)
  assert.deepEqual(list.json, { capabilities: [], errors: [] })
  const legacy = await send("GET", "/api/capabilities")
  assert.equal(legacy.status, 200, legacy.text)
  assert.deepEqual(legacy.json, list.json)
  const filtered = await send("GET", "/api/v1/capabilities?kind=skill")
  assert.equal(filtered.status, 200, filtered.text)
  assert.deepEqual(filtered.json.capabilities, [])
})

test("skill capabilities API creates, lists, filters, gets, validates and rejects duplicates", async () => {
  const created = await createSkill("api-skill", "API skill description")
  assert.match(created.id, /^cap-/u)
  assert.equal(created.kind, "skill")
  assert.equal(created.name, "api-skill")
  assert.equal(created.description, "API skill description")
  assert.equal(created.enabled, true)
  assert.equal(created.validation, null)
  assert.equal(created.refs, 0)
  assert.match(String(created.config.path), /\/capabilities\/skills\/.+SKILL\.md$/u)
  const detail = await send("GET", `/api/v1/capabilities/${encodeURIComponent(created.id)}`)
  assert.equal(detail.status, 200, detail.text)
  assert.deepEqual(detail.json, created)
  const list = await send("GET", "/api/capabilities")
  assert.equal(list.status, 200, list.text)
  assert.deepEqual(list.json.capabilities, [created])
  const skills = await send("GET", "/api/v1/capabilities?kind=skill")
  assert.deepEqual(skills.json.capabilities, [created])
  const mcpOnly = await send("GET", "/api/v1/capabilities?kind=mcp")
  assert.deepEqual(mcpOnly.json.capabilities, [])
  const badKind = await send("GET", "/api/v1/capabilities?kind=theme")
  assert.equal(badKind.status, 400, badKind.text)
  const duplicate = await send("POST", "/api/v1/capabilities", {
    kind: "skill",
    content: skillContent("api-skill", "duplicate"),
  })
  assert.equal(duplicate.status, 409, duplicate.text)
  assert.equal(duplicate.json.field, "name")
  const missing = await send("GET", "/api/v1/capabilities/cap-missing")
  assert.equal(missing.status, 404, missing.text)
  const patched = await send("PATCH", `/api/v1/capabilities/${created.id}`, { description: "Updated API skill" })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.json.description, "Updated API skill")
  const validated = await send("POST", `/api/v1/capabilities/${created.id}/validate`)
  assert.equal(validated.status, 200, validated.text)
  assert.equal(validated.json.ok, true)
  assert.equal(typeof validated.json.at, "string")
  const reread = await send("GET", `/api/v1/capabilities/${created.id}`)
  assert.equal(reread.json.validation.ok, true)
  const removed = await send("DELETE", `/api/v1/capabilities/${created.id}`)
  assert.equal(removed.status, 204, removed.text)
  assert.equal(removed.text, "")
  const gone = await send("GET", `/api/v1/capabilities/${created.id}`)
  assert.equal(gone.status, 404, gone.text)
})

test("MCP capabilities validate drafts, store masked secrets and deep probe tools", async () => {
  const draft = await send("POST", "/api/v1/capabilities/validate", {
    kind: "mcp",
    name: "api-draft",
    config: { command: "node", env: { KEY: "${CAPS_API_MISSING_ENV}" } },
  })
  assert.equal(draft.status, 200, draft.text)
  assert.equal(draft.json.ok, true)
  assert.ok(draft.json.warnings.some((entry: string) => entry.includes("CAPS_API_MISSING_ENV")))
  const invalidDraft = await send("POST", "/api/v1/capabilities/validate", {
    kind: "mcp",
    name: "bad-draft",
    config: { url: "https://example.com/mcp", type: "sse" },
  })
  assert.equal(invalidDraft.status, 200, invalidDraft.text)
  assert.equal(invalidDraft.json.ok, false)
  assert.equal(invalidDraft.json.field, "config.type")
  const invalidCreate = await send("POST", "/api/v1/capabilities", {
    kind: "mcp",
    name: "bad-create",
    config: { command: "node", url: "https://example.com/mcp" },
  })
  assert.equal(invalidCreate.status, 400, invalidCreate.text)
  const literal = "cap-literal-bqkgi-8721"
  const created = await send("POST", "/api/v1/capabilities", {
    kind: "mcp",
    name: "api-mcp",
    description: "API MCP",
    config: { command: process.execPath, args: [fixture.mcpScript], env: { TOKEN: literal } },
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.text.includes(literal), false)
  assert.equal(created.json.config.env.TOKEN.$secret, true)
  assert.equal(created.json.config.env.TOKEN.hasValue, true)
  assert.match(created.json.config.env.TOKEN.hint, /^••••/u)
  const secretRef = created.json.config.env.TOKEN.ref
  assert.match(secretRef, /^secret:\/\//u)
  const shallow = await send("POST", `/api/v1/capabilities/${created.json.id}/validate`)
  assert.equal(shallow.status, 200, shallow.text)
  assert.equal(shallow.json.ok, true)
  assert.equal(shallow.json.details.tools, undefined)
  const deep = await send("POST", `/api/v1/capabilities/${created.json.id}/validate?deep=1`)
  assert.equal(deep.status, 200, deep.text)
  assert.equal(deep.json.ok, true)
  assert.deepEqual(deep.json.details.tools, ["echo", "ping"])
  assert.equal(deep.json.details.toolCount, 2)
  const patched = await send("PATCH", `/api/v1/capabilities/${created.json.id}`, {
    description: "Patched MCP",
    config: { command: process.execPath, args: [fixture.mcpScript], env: { TOKEN: { $secret: true, ref: secretRef } } },
  })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.json.description, "Patched MCP")
  assert.equal(patched.json.validation, null)
  assert.equal(patched.json.config.env.TOKEN.ref, secretRef)
  const broken = await send("POST", "/api/v1/capabilities", {
    kind: "mcp",
    name: "broken-api-mcp",
    config: { command: process.execPath, args: ["-e", "process.exit(3)"] },
  })
  assert.equal(broken.status, 201, broken.text)
  const brokenDeep = await send("POST", `/api/v1/capabilities/${broken.json.id}/validate?deep=1`)
  assert.equal(brokenDeep.status, 200, brokenDeep.text)
  assert.equal(brokenDeep.json.ok, false)
  assert.match(String(brokenDeep.json.error), /exited/u)
  const brokenDetail = await send("GET", `/api/v1/capabilities/${broken.json.id}`)
  assert.equal(brokenDetail.json.validation.ok, false)
})

test("extension capabilities copy files, warn on permissions and expose the Phase 2 note", async () => {
  const draft = await send("POST", "/api/v1/capabilities/validate", {
    kind: "extension",
    name: "ext-draft",
    path: fixture.extensionFile,
  })
  assert.equal(draft.status, 200, draft.text)
  assert.equal(draft.json.ok, true)
  assert.ok(draft.json.warnings.some((entry: string) => entry.includes("无沙箱")))
  const invalid = await send("POST", "/api/v1/capabilities/validate", {
    kind: "extension",
    name: "ext-bad",
    path: path.join(fixture.root, "missing.mjs"),
  })
  assert.equal(invalid.json.ok, false)
  assert.equal(invalid.json.field, "path")
  const created = await send("POST", "/api/v1/capabilities", {
    kind: "extension",
    name: "api-ext",
    description: "API extension",
    path: fixture.extensionFile,
  })
  assert.equal(created.status, 201, created.text)
  assert.match(String(created.json.config.path), /\/capabilities\/extensions\/.+\/probe-ext\.mjs$/u)
  assert.equal(created.json.source.path, fixture.extensionFile)
  const deep = await send("POST", `/api/v1/capabilities/${created.json.id}/validate?deep=1`)
  assert.equal(deep.status, 200, deep.text)
  assert.equal(deep.json.ok, true)
  assert.match(String(deep.json.details.note), /Phase 2/u)
})

test("deleting referenced capabilities returns role references and force unbinds roles", async () => {
  const skill = await createSkill("delete-skill")
  const mcp = await send("POST", "/api/v1/capabilities", {
    kind: "mcp",
    name: "delete-mcp",
    config: { command: process.execPath, args: [fixture.mcpScript], env: { TOKEN: "cap-delete-qwv-4412" } },
  })
  assert.equal(mcp.status, 201, mcp.text)
  const ext = await send("POST", "/api/v1/capabilities", {
    kind: "extension",
    name: "delete-ext",
    path: fixture.extensionFile,
  })
  assert.equal(ext.status, 201, ext.text)
  const roleReply = await send("POST", "/api/v1/roles", {
    name: "caps-role",
    skills: ["delete-skill"],
    mcpServers: ["delete-mcp"],
    extensions: ["delete-ext"],
  })
  assert.equal(roleReply.status, 201, roleReply.text)
  const options = await send("GET", "/api/v1/roles/options")
  assert.equal(options.status, 200, options.text)
  const skillOption = options.json.skills.find((entry: any) => entry.name === "delete-skill")
  assert.equal(skillOption.kind, "skill")
  assert.equal(skillOption.enabled, true)
  assert.equal(skillOption.status, "unchecked")
  assert.equal(skillOption.source, "upload")
  const mcpOption = options.json.mcpServers.find((entry: any) => entry.name === "delete-mcp")
  assert.equal(mcpOption.source, "mcp-form")
  const extensionOption = options.json.extensions.find((entry: any) => entry.name === "delete-ext")
  assert.equal(extensionOption.source, "local-path")
  const blocked = await send("DELETE", `/api/v1/capabilities/${skill.id}`)
  assert.equal(blocked.status, 409, blocked.text)
  assert.deepEqual(blocked.json.roles, [{ id: roleReply.json.id, name: "caps-role" }])
  const listed = await send("GET", "/api/v1/capabilities")
  const listedSkill = listed.json.capabilities.find((entry: any) => entry.id === skill.id)
  assert.equal(listedSkill.refs, 1)
  const forcedSkill = await send("DELETE", `/api/v1/capabilities/${skill.id}?force=1`)
  assert.equal(forcedSkill.status, 204, forcedSkill.text)
  const forcedMcp = await send("DELETE", `/api/v1/capabilities/${mcp.json.id}?force=1`)
  assert.equal(forcedMcp.status, 204, forcedMcp.text)
  const forcedExt = await send("DELETE", `/api/v1/capabilities/${ext.json.id}?force=1`)
  assert.equal(forcedExt.status, 204, forcedExt.text)
  const role = await send("GET", `/api/v1/roles/${roleReply.json.id}`)
  assert.equal(role.status, 200, role.text)
  assert.deepEqual(role.json.skills, [])
  assert.deepEqual(role.json.mcpServers, [])
  assert.deepEqual(role.json.extensions, [])
  const missingDelete = await send("DELETE", `/api/v1/capabilities/${skill.id}`)
  assert.equal(missingDelete.status, 404, missingDelete.text)
})

test("capabilities API maps malformed bodies, unknown fields and disallowed methods", async () => {
  const badJson = await send("POST", "/api/v1/capabilities", [])
  assert.equal(badJson.status, 400, badJson.text)
  const unknownField = await send("POST", "/api/v1/capabilities", {
    kind: "skill",
    content: skillContent("unknown-field", "desc"),
    nope: true,
  })
  assert.equal(unknownField.status, 400, unknownField.text)
  assert.equal(unknownField.json.field, "nope")
  const collectionPut = await send("PUT", "/api/v1/capabilities", {})
  assert.equal(collectionPut.status, 405, collectionPut.text)
  const collectionDelete = await send("DELETE", "/api/v1/capabilities")
  assert.equal(collectionDelete.status, 405, collectionDelete.text)
  const validateGet = await send("GET", "/api/v1/capabilities/validate")
  assert.equal(validateGet.status, 405, validateGet.text)
  const validatePost = await send("POST", "/api/v1/capabilities/validate", { kind: "skill" })
  assert.equal(validatePost.status, 200, validatePost.text)
  assert.equal(validatePost.json.ok, false)
  const created = await createSkill("method-skill")
  const idPost = await send("POST", `/api/v1/capabilities/${created.id}`, {})
  assert.equal(idPost.status, 405, idPost.text)
  const deepPath = await send("GET", `/api/v1/capabilities/${created.id}/extra`)
  assert.equal(deepPath.status, 404, deepPath.text)
  const versionedDeep = await send("GET", "/api/v1/capabilities/a/b")
  assert.equal(versionedDeep.status, 404, versionedDeep.text)
  const badEncoding = await send("GET", "/api/v1/capabilities/bad%zz")
  assert.equal(badEncoding.status, 400, badEncoding.text)
  const missingPatch = await send("PATCH", "/api/v1/capabilities/cap-missing", { enabled: false })
  assert.equal(missingPatch.status, 404, missingPatch.text)
  const missingValidate = await send("POST", "/api/v1/capabilities/cap-missing/validate")
  assert.equal(missingValidate.status, 404, missingValidate.text)
  const cleared = await send("DELETE", `/api/v1/capabilities/${created.id}`)
  assert.equal(cleared.status, 204, cleared.text)
})
