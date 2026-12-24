import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { CTRL_PI_MODEL, CTRL_PI_PROVIDER_ID } from "../../src/shared/ctrl-pi.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "providers-contract"
const TOKEN = "contract-token-0003"
const MIGRATED_KEY = "migrated-contract-key-0001"
const CREATED_KEY = "created-contract-key-0002"
const DISCOVER_KEY = "ddscvrn-hqxkbt-ywpu-8826"

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  modelBaseUrl: string
  modelServer: ReturnType<typeof createServer>
  modelRequests: Array<{ url: string; authorization: string | undefined }>
  cookie: string
}

let fixture: Fixture

function seedPi(root: string, baseUrl: string): void {
  const agentDir = path.join(root, "pi-agent")
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        type: "oauth",
        access: MIGRATED_KEY,
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-responses",
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      [CTRL_PI_PROVIDER_ID]: {
        checkedAt: 1,
        models: [
          {
            id: CTRL_PI_MODEL,
            name: "Migrated Model",
            api: "openai-responses",
            baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: CTRL_PI_PROVIDER_ID, defaultModel: CTRL_PI_MODEL }),
  )
}

function replyOf(response: Response, text: string): { status: number; text: string; json: any } {
  let json: unknown = undefined
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, text, json }
}

async function api(method: string, pathname: string, body?: unknown, auth = true): Promise<ReturnType<typeof replyOf>> {
  const headers: Record<string, string> = { accept: "application/json" }
  if (auth) headers.cookie = fixture.cookie
  if (body !== undefined) headers["content-type"] = "application/json"
  const response = await fetch(`http://127.0.0.1:${fixture.running.port}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return replyOf(response, text)
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-contract-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-providers-contract-work-"))
  const modelRequests: Array<{ url: string; authorization: string | undefined }> = []
  const modelServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    modelRequests.push({ url: request.url ?? "", authorization: request.headers.authorization })
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "fetched/one" }, { id: "fetched/two" }] }))
      return
    }
    response.writeHead(404, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: "not found" }))
  })
  await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve))
  const port = (modelServer.address() as AddressInfo).port
  const modelBaseUrl = `http://127.0.0.1:${port}/v1`
  seedPi(root, modelBaseUrl)
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    authToken: TOKEN,
    env: { ...process.env, PI_DURABLE_BASE_URL: modelBaseUrl },
  })
  const login = await fetch(`http://127.0.0.1:${running.port}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: TOKEN }),
  })
  assert.equal(login.status, 200)
  const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
  assert.notEqual(cookie, "")
  fixture = { running, root, workspace, modelBaseUrl, modelServer, modelRequests, cookie }
})

after(async () => {
  await fixture.running.close()
  await new Promise<void>((resolve) => fixture.modelServer.close(() => resolve()))
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

test("provider API requires auth and returns masked migrated configuration", async () => {
  const unauthorized = await api("GET", "/api/v1/providers", undefined, false)
  assert.equal(unauthorized.status, 401)
  const reply = await api("GET", "/api/v1/providers")
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.defaultProvider, CTRL_PI_PROVIDER_ID)
  assert.equal(reply.text.includes(MIGRATED_KEY), false)
  const provider = reply.json.providers[0]
  assert.equal(provider.id, CTRL_PI_PROVIDER_ID)
  assert.equal(provider.baseUrl, fixture.modelBaseUrl)
  assert.equal(provider.protocol, "openai-responses")
  assert.equal(provider.apiKey.configured, true)
  assert.equal(provider.apiKey.source, "config")
  assert.equal(provider.apiKey.envOverride, false)
  assert.deepEqual(provider.models.map((model: Record<string, unknown>) => model.id), [CTRL_PI_MODEL])
})

test("provider API creates, edits, refreshes, switches and deletes while never returning raw keys", async () => {
  const created = await api("POST", "/api/v1/providers", {
    name: "Contract Added",
    id: "contract-added",
    protocol: "openai-completions",
    baseUrl: fixture.modelBaseUrl,
    apiKey: CREATED_KEY,
    headers: { "X-Contract": "yes" },
    timeoutMs: 9000,
    models: ["added/one"],
    defaultModel: "added/one",
    enabled: true,
    default: false,
  })
  assert.equal(created.status, 200, created.text)
  assert.equal(created.text.includes(CREATED_KEY), false)
  const createdView = created.json.provider
  assert.equal(createdView.id, "contract-added")
  assert.equal(createdView.apiKey.configured, true)
  assert.equal(createdView.apiKey.masked.endsWith(CREATED_KEY.slice(-4)), true)
  assert.equal(createdView.apiKey.masked.includes(CREATED_KEY), false)
  const updated = await api("PUT", "/api/v1/providers/contract-added", {
    name: "Contract Renamed",
    baseUrl: fixture.modelBaseUrl,
    apiKey: "",
    timeoutMs: 9000,
  })
  assert.equal(updated.status, 200, updated.text)
  assert.equal(updated.text.includes(CREATED_KEY), false)
  assert.equal(updated.json.provider.name, "Contract Renamed")
  assert.equal(updated.json.provider.apiKey.configured, true)
  const chosen = await api("POST", "/api/v1/providers/contract-added/default")
  assert.equal(chosen.status, 200, chosen.text)
  assert.equal(chosen.json.defaultProvider, "contract-added")
  assert.equal(chosen.json.provider.isDefault, true)
  const refreshed = await api("POST", "/api/v1/providers/contract-added/refresh-models")
  assert.equal(refreshed.status, 200, refreshed.text)
  assert.equal(refreshed.json.fetched, 2)
  assert.equal(refreshed.text.includes(CREATED_KEY), false)
  assert.deepEqual(
    refreshed.json.provider.models.map((model: Record<string, unknown>) => model.id),
    ["fetched/one", "fetched/two"],
  )
  const createdRequests = fixture.modelRequests.filter((entry) => entry.url === "/v1/models" && entry.authorization === `Bearer ${CREATED_KEY}`)
  assert.ok(createdRequests.length > 0)
  assert.equal(createdRequests.length > 0, true)
  const listed = await api("GET", "/api/v1/providers")
  assert.equal(listed.status, 200)
  assert.equal(listed.text.includes(CREATED_KEY), false)
  const fetched = listed.json.providers.find((entry: Record<string, unknown>) => entry.id === "contract-added")
  assert.equal(fetched.apiKey.configured, true)
  assert.deepEqual(fetched.models.map((model: Record<string, unknown>) => model.id), ["fetched/one", "fetched/two"])
  const removed = await api("DELETE", "/api/v1/providers/contract-added")
  assert.equal(removed.status, 200, removed.text)
  assert.equal(removed.json.defaultProvider, CTRL_PI_PROVIDER_ID)
  assert.deepEqual(removed.json.providers.map((entry: Record<string, unknown>) => entry.id), [CTRL_PI_PROVIDER_ID])
})

test("provider discover-models reads upstream without writing and keeps migration defaults", async () => {
  const unauthorized = await api("POST", "/api/v1/providers/discover-models", { id: "discover-readonly" }, false)
  assert.equal(unauthorized.status, 401)
  const created = await api("POST", "/api/v1/providers", {
    name: "Discover Readonly",
    id: "discover-readonly",
    protocol: "openai-completions",
    baseUrl: fixture.modelBaseUrl,
    apiKey: DISCOVER_KEY,
    models: ["keep/one"],
    defaultModel: "keep/one",
    enabled: true,
    default: false,
  })
  assert.equal(created.status, 200, created.text)
  assert.equal(created.text.includes(DISCOVER_KEY), false)
  const discovered = await api("POST", "/api/v1/providers/discover-models", { id: "discover-readonly" })
  assert.equal(discovered.status, 200, discovered.text)
  assert.equal(discovered.json.modelCount, 2)
  assert.deepEqual(
    discovered.json.models.map((model: Record<string, unknown>) => model.id),
    ["fetched/one", "fetched/two"],
  )
  assert.equal(discovered.text.includes(DISCOVER_KEY), false)
  const fetchedRequests = fixture.modelRequests.filter(
    (entry) => entry.url === "/v1/models" && entry.authorization === `Bearer ${DISCOVER_KEY}`,
  )
  assert.equal(fetchedRequests.length > 0, true)
  const before = await api("GET", "/api/v1/providers")
  assert.equal(before.status, 200)
  const kept = before.json.providers.find((entry: Record<string, unknown>) => entry.id === "discover-readonly")
  assert.deepEqual(kept.models.map((model: Record<string, unknown>) => model.id), ["keep/one"])
  assert.equal(kept.defaultModel, "keep/one")
  const updated = await api("PUT", "/api/v1/providers/discover-readonly", {
    models: ["fetched/one", "fetched/two"],
    defaultModel: "fetched/two",
  })
  assert.equal(updated.status, 200, updated.text)
  assert.equal(updated.text.includes(DISCOVER_KEY), false)
  assert.deepEqual(
    updated.json.provider.models.map((model: Record<string, unknown>) => model.id),
    ["fetched/one", "fetched/two"],
  )
  assert.equal(updated.json.provider.defaultModel, "fetched/two")
  const after = await api("GET", "/api/v1/providers")
  assert.equal(after.status, 200)
  const persisted = after.json.providers.find((entry: Record<string, unknown>) => entry.id === "discover-readonly")
  assert.deepEqual(
    persisted.models.map((model: Record<string, unknown>) => model.id),
    ["fetched/one", "fetched/two"],
  )
  assert.equal(persisted.defaultModel, "fetched/two")
  assert.equal(["fetched/one", "fetched/two"].includes(persisted.defaultModel), true)
  const removed = await api("DELETE", "/api/v1/providers/discover-readonly")
  assert.equal(removed.status, 200, removed.text)
  assert.equal(removed.json.defaultProvider, CTRL_PI_PROVIDER_ID)
  assert.deepEqual(removed.json.providers.map((entry: Record<string, unknown>) => entry.id), [CTRL_PI_PROVIDER_ID])
})

test("provider API rejects invalid input and preserves the last provider", async () => {
  const invalid = await api("POST", "/api/v1/providers", {
    name: "Bad",
    protocol: "openai-completions",
    baseUrl: "not-a-url",
  })
  assert.equal(invalid.status, 400)
  assert.equal(typeof invalid.json.error, "string")
  const missing = await api("PUT", "/api/v1/providers/nope", { name: "Nope" })
  assert.equal(missing.status, 404)
  const badHeader = await api("POST", "/api/v1/providers", {
    name: "Header",
    protocol: "openai-completions",
    baseUrl: fixture.modelBaseUrl,
    headers: { "bad header": "x" },
  })
  assert.equal(badHeader.status, 400)
  const last = await api("DELETE", `/api/v1/providers/${CTRL_PI_PROVIDER_ID}`)
  assert.equal(last.status, 400)
  assert.equal(typeof last.json.error, "string")
})
