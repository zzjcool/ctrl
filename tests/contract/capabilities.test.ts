import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { isPublicPath } from "../../src/server/auth.ts"
import { rmTree } from "../support/scratch.ts"

const SECRET_TOKEN = "caps-contract-token-value-4281"

const TOKEN = "caps-contract-token-4172"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let running: RunningServer
let root: string
let workspace: string
let cookie = ""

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

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-caps-contract-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-caps-contract-work-"))
  running = await startServer({
    root,
    agent: "caps-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {})
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  cookie = Array.isArray(header) ? String(header[0]) : String(header)
  assert.match(cookie, /^ctrl_session=/u)
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

function send(
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
  authenticated: boolean = true,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
        method,
        path: requestPath,
        headers: {
          ...(authenticated ? { cookie } : {}),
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

function skillContent(name: string): string {
  return ["---", `name: ${name}`, "description: Contract skill", "---", "contract body"].join("\n")
}

test("capabilities routes are authenticated, non-public and refuse foreign origins", async () => {
  assert.equal(isPublicPath("/api/capabilities"), false)
  assert.equal(isPublicPath("/api/v1/capabilities"), false)
  assert.equal(isPublicPath("/api/capabilities/validate"), false)
  assert.equal(isPublicPath("/api/v1/capabilities/cap-1/validate"), false)
  const anonymous = await send("GET", "/api/v1/capabilities", undefined, {}, false)
  assert.equal(anonymous.status, 401, anonymous.text)
  assert.deepEqual(anonymous.json, { error: "unauthorized" })
  const legacyAnonymous = await send("GET", "/api/capabilities", undefined, {}, false)
  assert.equal(legacyAnonymous.status, 401, legacyAnonymous.text)
  const foreign = await send("GET", "/api/v1/capabilities", undefined, { origin: "https://evil.example" })
  assert.equal(foreign.status, 403, foreign.text)
})

test("legacy and v1 capabilities endpoints answer the same status and body", async () => {
  const legacyList = await send("GET", "/api/capabilities")
  const versionedList = await send("GET", "/api/v1/capabilities")
  assert.equal(legacyList.status, 200, legacyList.text)
  assert.equal(versionedList.status, 200, versionedList.text)
  assert.deepEqual(legacyList.json, versionedList.json)
  assert.deepEqual(legacyList.json, { capabilities: [], errors: [] })
  const draft = { kind: "mcp", name: "contract-draft", config: { command: "node", env: { KEY: "${CTRL_CAPS_MISSING}" } } }
  const legacyValidate = await send("POST", "/api/capabilities/validate", draft)
  const versionedValidate = await send("POST", "/api/v1/capabilities/validate", draft)
  assert.equal(legacyValidate.status, 200, legacyValidate.text)
  assert.equal(versionedValidate.status, 200, versionedValidate.text)
  assert.deepEqual(legacyValidate.json, versionedValidate.json)
  assert.equal(versionedValidate.json.ok, true)
  const legacyPut = await send("PUT", "/api/capabilities", {})
  const versionedPut = await send("PUT", "/api/v1/capabilities", {})
  assert.equal(legacyPut.status, 405, legacyPut.text)
  assert.equal(versionedPut.status, 405, versionedPut.text)
  assert.equal(typeof legacyPut.json.error, "string")
})

test("capabilities contract keeps error shapes for 400, 405 and 409 responses", async () => {
  const invalid = await send("POST", "/api/v1/capabilities", { kind: "skill" })
  assert.equal(invalid.status, 400, invalid.text)
  assert.equal(typeof invalid.json.error, "string")
  assert.equal(invalid.json.field, "content")
  const created = await send("POST", "/api/v1/capabilities", {
    kind: "skill",
    content: skillContent("contract-skill"),
  })
  assert.equal(created.status, 201, created.text)
  assert.match(created.json.id, /^cap-/u)
  const duplicate = await send("POST", "/api/capabilities", {
    kind: "skill",
    content: skillContent("contract-skill"),
  })
  assert.equal(duplicate.status, 409, duplicate.text)
  assert.equal(duplicate.json.field, "name")
  const role = await send("POST", "/api/v1/roles", { name: "contract-role", skills: ["contract-skill"] })
  assert.equal(role.status, 201, role.text)
  const gatedDelete = await send("DELETE", `/api/v1/capabilities/${created.json.id}`)
  assert.equal(gatedDelete.status, 409, gatedDelete.text)
  assert.equal(gatedDelete.json.error.includes("contract-skill"), true)
  assert.deepEqual(gatedDelete.json.roles, [{ id: role.json.id, name: "contract-role" }])
  const forced = await send("DELETE", `/api/capabilities/${created.json.id}?force=1`)
  assert.equal(forced.status, 204, forced.text)
  const roleAfter = await send("GET", `/api/v1/roles/${role.json.id}`)
  assert.deepEqual(roleAfter.json.skills, [])
  const masked = await send("POST", "/api/v1/capabilities", {
    kind: "mcp",
    name: "contract-mcp",
    config: { command: "node", env: { TOKEN: SECRET_TOKEN } },
  })
  assert.equal(masked.status, 201, masked.text)
  assert.equal(masked.text.includes(SECRET_TOKEN), false)
  assert.equal(masked.json.config.env.TOKEN.$secret, true)
  const options = await send("GET", "/api/v1/roles/options")
  assert.equal(options.status, 200, options.text)
  const mcpOption = options.json.mcpServers.find((entry: any) => entry.name === "contract-mcp")
  assert.equal(mcpOption.enabled, true)
  assert.equal(mcpOption.kind, "mcp")
  assert.equal(mcpOption.status, "unchecked")
  assert.equal(mcpOption.source, "mcp-form")
  const cleaned = await send("DELETE", `/api/v1/capabilities/${masked.json.id}`)
  assert.equal(cleaned.status, 204, cleaned.text)
})
