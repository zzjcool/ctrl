import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { handleProvidersRoute } from "../../src/server/providers-routes.ts"
import { HttpError } from "../../src/server/http.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTree } from "../support/scratch.ts"

function fakeRequest(method: string, body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    method,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, any>
  text: string
}

async function callRoute(root: string, method: string, pathname: string, body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = { root, env: {} } as unknown as AppContext
  try {
    await handleProvidersRoute(
      fakeRequest(method, body),
      raw as unknown as ServerResponse,
      ctx,
      new URL(pathname, "http://127.0.0.1"),
      method,
    )
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    status = error.status
    payload = JSON.stringify({ error: error.message })
  }
  return { status, json: payload === "" ? {} : JSON.parse(payload), text: payload }
}

interface ModelServer {
  server: ReturnType<typeof createServer>
  baseUrl: string
  requests: Array<{ url: string; authorization: string | undefined }>
}

async function startModelServer(): Promise<ModelServer> {
  const requests: Array<{ url: string; authorization: string | undefined }> = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", authorization: request.headers.authorization })
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: [{ id: "route/one" }, { id: "route/two" }] }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests }
}

async function stopModelServer(model: ModelServer): Promise<void> {
  await new Promise<void>((resolve) => model.server.close(() => resolve()))
}

const ROUTE_KEY = "fake-route-key-0001"

test("provider routes create, update, default, refresh and mask every key", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-api-"))
  const model = await startModelServer()
  try {
    const empty = await callRoute(root, "GET", "/api/providers")
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.json.providers, [])
    assert.deepEqual(empty.json.envOverrides, { baseUrl: false, apiKey: false })
    const created = await callRoute(root, "POST", "/api/providers", {
      name: "Route Gateway",
      id: "route",
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: ROUTE_KEY,
      headers: { "X-Test": "yes" },
      timeoutMs: 8000,
      models: ["route/zero"],
      defaultModel: "route/zero",
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    assert.equal(created.text.includes(ROUTE_KEY), false)
    const view = created.json.provider
    assert.equal(view.id, "route")
    assert.equal(view.apiKey.configured, true)
    assert.equal(view.apiKey.masked.endsWith(ROUTE_KEY.slice(-4)), true)
    assert.equal(view.apiKey.masked.includes(ROUTE_KEY), false)
    assert.equal(view.isDefault, true)
    const listed = await callRoute(root, "GET", "/api/providers")
    assert.equal(listed.status, 200)
    assert.equal(listed.text.includes(ROUTE_KEY), false)
    const updated = await callRoute(root, "PUT", "/api/providers/route", {
      name: "Route Renamed",
      baseUrl: model.baseUrl,
      apiKey: "",
      models: ["route/zero", "route/one"],
      defaultModel: "route/one",
    })
    assert.equal(updated.status, 200, updated.text)
    assert.equal(updated.text.includes(ROUTE_KEY), false)
    assert.equal(updated.json.provider.name, "Route Renamed")
    assert.equal(updated.json.provider.apiKey.configured, true)
    const auth = JSON.parse(readFileSync(path.join(root, "pi-agent", "auth.json"), "utf8")) as Record<string, Record<string, unknown>>
    assert.equal(auth.route?.access, ROUTE_KEY)
    const refreshed = await callRoute(root, "POST", "/api/providers/route/refresh-models")
    assert.equal(refreshed.status, 200, refreshed.text)
    assert.equal(refreshed.json.fetched, 2)
    assert.equal(refreshed.text.includes(ROUTE_KEY), false)
    const models = (refreshed.json.provider.models as Array<Record<string, unknown>>).map((entry) => entry.id)
    assert.deepEqual(models, ["route/one", "route/two"])
    assert.equal(model.requests[0]?.url, "/v1/models")
    assert.equal(model.requests[0]?.authorization, `Bearer ${ROUTE_KEY}`)
    const cleared = await callRoute(root, "PUT", "/api/providers/route", { clearApiKey: true })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.provider.apiKey.configured, false)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("provider routes validate input, keep the last provider and answer status codes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-api-"))
  try {
    const invalid = await callRoute(root, "POST", "/api/providers", {
      name: "Bad",
      protocol: "openai-completions",
      baseUrl: "ftp://bad.example",
    })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.text.includes("http"), true)
    const kept = await callRoute(root, "POST", "/api/providers", {
      name: "Kept",
      protocol: "openai-completions",
      baseUrl: "https://kept.example/v1",
      models: ["kept/one"],
      default: true,
    })
    assert.equal(kept.status, 200, kept.text)
    const extra = await callRoute(root, "POST", "/api/providers", {
      name: "Extra",
      protocol: "openai-completions",
      baseUrl: "https://extra.example/v1",
      models: ["extra/one"],
    })
    assert.equal(extra.status, 200, extra.text)
    const missing = await callRoute(root, "PUT", "/api/providers/missing", { name: "Nope" })
    assert.equal(missing.status, 404)
    const wrong = await callRoute(root, "PUT", "/api/providers/provider-2/default")
    assert.equal(wrong.status, 405)
    const unknown = await callRoute(root, "GET", "/api/providers/kept/unknown")
    assert.equal(unknown.status, 404)
    const chosen = await callRoute(root, "POST", "/api/providers/provider-2/default")
    assert.equal(chosen.status, 200)
    assert.equal(chosen.json.defaultProvider, "provider-2")
    const removed = await callRoute(root, "DELETE", "/api/providers/provider-2")
    assert.equal(removed.status, 200)
    assert.deepEqual((removed.json.providers as Array<Record<string, unknown>>).map((entry) => entry.id), ["provider-1"])
    assert.equal(removed.json.defaultProvider, "provider-1")
    const refused = await callRoute(root, "DELETE", "/api/providers/provider-1")
    assert.equal(refused.status, 400)
    assert.equal(refused.text.includes("至少保留一个接入点"), true)
    const missingDefault = await callRoute(root, "POST", "/api/providers/missing/default")
    assert.equal(missingDefault.status, 404)
  } finally {
    await rmTree(root)
  }
})
