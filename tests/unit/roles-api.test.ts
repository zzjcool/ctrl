import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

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

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-roles-api-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-roles-api-work-"))
  const agentDir = path.join(root, "pi-agent")
  const alphaDir = path.join(agentDir, "skills", "alpha")
  const betaDir = path.join(agentDir, "skills", "beta")
  await mkdir(alphaDir, { recursive: true })
  await mkdir(betaDir, { recursive: true })
  await writeFile(
    path.join(alphaDir, "SKILL.md"),
    ["---", "name: alpha", "description: Alpha skill", "---", "Alpha body"].join("\n"),
  )
  await writeFile(
    path.join(betaDir, "SKILL.md"),
    ["---", "name: beta", "description: Beta skill", "---", "Beta body"].join("\n"),
  )
  await writeFile(
    path.join(root, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "trusted-server": {
          description: "Trusted server",
          command: "node",
          args: ["secret-server.js"],
          env: { API_TOKEN: "secret-value" },
        },
        "url-server": { url: "https://example.com/mcp" },
      },
    }),
  )
  await writeFile(path.join(root, "ext-one.mjs"), "export default function () {}\n")
  await writeFile(
    path.join(root, "extensions.json"),
    JSON.stringify({
      extensions: [{ name: "ext-one", description: "Extension one", path: "ext-one.mjs" }],
    }),
  )
  const running = await startServer({
    root,
    agent: "roles-api",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
  })
  fixture = { running, root, workspace }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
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

test("role HTTP API supports versioned and legacy CRUD with 201 and 204", async () => {
  const empty = await send("GET", "/api/v1/roles")
  assert.equal(empty.status, 200, empty.text)
  assert.deepEqual(empty.json, { roles: [] })
  const legacyList = await send("GET", "/api/roles")
  assert.equal(legacyList.status, 200, legacyList.text)
  assert.deepEqual(legacyList.json, { roles: [] })

  const createdReply = await send("POST", "/api/v1/roles", {
    name: "  reviewer  ",
    description: "  reviews changes  ",
    systemPrompt: "  check evidence  ",
    workdir: fixture.root,
    skills: ["alpha", "alpha"],
    mcpServers: ["trusted-server"],
    extensions: ["ext-one"],
  })
  assert.equal(createdReply.status, 201, createdReply.text)
  const created = createdReply.json
  assert.match(created.id, /^role-/u)
  assert.equal(created.name, "reviewer")
  assert.equal(created.description, "reviews changes")
  assert.equal(created.systemPrompt, "check evidence")
  assert.equal(created.workdir, path.resolve(fixture.root))
  assert.deepEqual(created.skills, ["alpha"])
  assert.deepEqual(created.mcpServers, ["trusted-server"])
  assert.deepEqual(created.extensions, ["ext-one"])

  const byId = await send("GET", `/api/roles/${encodeURIComponent(created.id)}`)
  assert.equal(byId.status, 200, byId.text)
  assert.deepEqual(byId.json, created)
  const byVersionedId = await send("GET", `/api/v1/roles/${encodeURIComponent(created.id)}`)
  assert.equal(byVersionedId.status, 200, byVersionedId.text)
  assert.deepEqual(byVersionedId.json, created)

  const patched = await send("PATCH", `/api/v1/roles/${encodeURIComponent(created.id)}`, {
    description: "  updated  ",
    workdir: fixture.workspace,
    skills: ["beta"],
  })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.json.name, "reviewer")
  assert.equal(patched.json.description, "updated")
  assert.equal(patched.json.systemPrompt, "check evidence")
  assert.equal(patched.json.workdir, path.resolve(fixture.workspace))
  assert.deepEqual(patched.json.skills, ["beta"])
  assert.deepEqual(patched.json.mcpServers, ["trusted-server"])
  assert.deepEqual(patched.json.extensions, ["ext-one"])

  const removed = await send("DELETE", `/api/v1/roles/${encodeURIComponent(created.id)}`)
  assert.equal(removed.status, 204, removed.text)
  assert.equal(removed.text, "")
  const missing = await send("GET", `/api/roles/${encodeURIComponent(created.id)}`)
  assert.equal(missing.status, 404, missing.text)
  const removedAgain = await send("DELETE", `/api/v1/roles/${encodeURIComponent(created.id)}`)
  assert.equal(removedAgain.status, 404, removedAgain.text)
})

test("role HTTP API maps validation, conflict and missing errors", async () => {
  const badBody = await send("POST", "/api/roles", [])
  assert.equal(badBody.status, 400, badBody.text)
  const unknownField = await send("POST", "/api/roles", { name: "bad", nope: true })
  assert.equal(unknownField.status, 400, unknownField.text)
  const unknownSkill = await send("POST", "/api/roles", { name: "bad", skills: ["ghost"] })
  assert.equal(unknownSkill.status, 400, unknownSkill.text)
  const missingWorkdir = await send("POST", "/api/roles", { name: "bad", workdir: path.join(fixture.root, "missing") })
  assert.equal(missingWorkdir.status, 400, missingWorkdir.text)
  const relativeWorkdir = await send("POST", "/api/roles", { name: "bad", workdir: "relative" })
  assert.equal(relativeWorkdir.status, 400, relativeWorkdir.text)
  const created = await send("POST", "/api/roles", { name: "dup-role", systemPrompt: "p" })
  assert.equal(created.status, 201, created.text)
  const duplicate = await send("POST", "/api/v1/roles", { name: "  dup-role  " })
  assert.equal(duplicate.status, 409, duplicate.text)
  const other = await send("POST", "/api/roles", { name: "other-role" })
  assert.equal(other.status, 201, other.text)
  const conflictPatch = await send("PATCH", `/api/roles/${other.json.id}`, { name: "dup-role" })
  assert.equal(conflictPatch.status, 409, conflictPatch.text)
  const badPatch = await send("PATCH", `/api/roles/${other.json.id}`, { nope: 1 })
  assert.equal(badPatch.status, 400, badPatch.text)
  const missingPatch = await send("PATCH", "/api/roles/role-missing", { description: "x" })
  assert.equal(missingPatch.status, 404, missingPatch.text)
  const missingGet = await send("GET", "/api/roles/role-missing")
  assert.equal(missingGet.status, 404, missingGet.text)
  const badEncoding = await send("GET", "/api/roles/bad%zz")
  assert.equal(badEncoding.status, 400, badEncoding.text)
})

test("role options route precedes the id route and other methods or subpaths are refused", async () => {
  const options = await send("GET", "/api/roles/options")
  assert.equal(options.status, 200, options.text)
  const brief = ({ id, ...rest }: any) => ({ ...rest, hasId: /^cap-/.test(String(id ?? "")) })
  assert.deepEqual(options.json.skills.map(brief), [
    { name: "alpha", description: "Alpha skill", kind: "skill", enabled: true, status: "unchecked", source: "legacy-file", hasId: true },
    { name: "beta", description: "Beta skill", kind: "skill", enabled: true, status: "unchecked", source: "legacy-file", hasId: true },
  ])
  assert.deepEqual(options.json.mcpServers.map(brief), [
    { name: "trusted-server", description: "Trusted server", kind: "mcp", enabled: true, status: "unchecked", source: "mcp-json", hasId: true },
    { name: "url-server", kind: "mcp", enabled: true, status: "unchecked", source: "mcp-json", hasId: true },
  ])
  assert.deepEqual(options.json.extensions.map(brief), [
    { name: "ext-one", description: "Extension one", kind: "extension", enabled: true, status: "unchecked", source: "legacy-file", hasId: true },
  ])
  assert.equal(options.json.errors.length, 0)
  assert.equal(JSON.stringify(options.json).includes("secret-value"), false)
  assert.equal(JSON.stringify(options.json).includes("secret-server.js"), false)
  const versioned = await send("GET", "/api/v1/roles/options")
  assert.equal(versioned.status, 200, versioned.text)
  assert.deepEqual(versioned.json, options.json)

  const created = await send("POST", "/api/v1/roles", { name: "method-role" })
  assert.equal(created.status, 201, created.text)
  const collectionPut = await send("PUT", "/api/roles", { name: "x" })
  assert.equal(collectionPut.status, 405, collectionPut.text)
  const collectionDelete = await send("DELETE", "/api/roles")
  assert.equal(collectionDelete.status, 405, collectionDelete.text)
  const optionsPost = await send("POST", "/api/roles/options", {})
  assert.equal(optionsPost.status, 405, optionsPost.text)
  const idPost = await send("POST", `/api/roles/${created.json.id}`, {})
  assert.equal(idPost.status, 405, idPost.text)
  const deepPath = await send("GET", `/api/roles/${created.json.id}/extra`)
  assert.equal(deepPath.status, 404, deepPath.text)
  const versionedDeepPath = await send("GET", "/api/v1/roles/a/b")
  assert.equal(versionedDeepPath.status, 404, versionedDeepPath.text)
})
