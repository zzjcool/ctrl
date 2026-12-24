import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, readFileSync } from "node:fs"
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

async function callRoute(
  root: string,
  method: string,
  pathname: string,
  body?: unknown,
  env: NodeJS.ProcessEnv = {},
): Promise<Reply> {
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
  const ctx = { root, env } as unknown as AppContext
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

interface RecordedRequest {
  url: string
  authorization: string | undefined
  xApiKey: string | undefined
  anthropicVersion: string | undefined
  xTrace: string | undefined
}

interface ModelServer {
  server: ReturnType<typeof createServer>
  baseUrl: string
  requests: RecordedRequest[]
  reply: { status: number; body: string }
}

async function startModelServer(
  initial: { status: number; body: string } = {
    status: 200,
    body: JSON.stringify({ data: [{ id: "draft/one" }, { id: "draft/two" }] }),
  },
): Promise<ModelServer> {
  const requests: RecordedRequest[] = []
  const reply = { ...initial }
  const server = createServer((request, response) => {
    requests.push({
      url: request.url ?? "",
      authorization: typeof request.headers.authorization === "string" ? request.headers.authorization : undefined,
      xApiKey: typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"] : undefined,
      anthropicVersion:
        typeof request.headers["anthropic-version"] === "string" ? request.headers["anthropic-version"] : undefined,
      xTrace: typeof request.headers["x-trace"] === "string" ? request.headers["x-trace"] : undefined,
    })
    response.writeHead(reply.status, { "content-type": "application/json" })
    response.end(reply.body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests, reply }
}

async function stopModelServer(model: ModelServer): Promise<void> {
  await new Promise<void>((resolve) => model.server.close(() => resolve()))
}

test("test connection uses a draft key and returns counts without leaking the key", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  const model = await startModelServer()
  const key = "sk-draft-secret-9271"
  try {
    const tested = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(tested.status, 200, tested.text)
    assert.equal(tested.json.ok, true)
    assert.equal(Number.isInteger(tested.json.latencyMs), true)
    assert.equal(tested.json.latencyMs >= 0, true)
    assert.equal(tested.json.modelCount, 2)
    assert.equal(tested.text.includes(key), false)
    assert.equal(model.requests[0]?.url, "/v1/models")
    assert.equal(model.requests[0]?.authorization, `Bearer ${key}`)
    model.reply.body = JSON.stringify({ data: [] })
    const empty = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(empty.status, 200, empty.text)
    assert.equal(empty.json.ok, true)
    assert.equal(empty.json.modelCount, 0)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("test connection reuses the stored key for an existing provider", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  const model = await startModelServer()
  const key = "sk-stored-secret-5528"
  const envKey = "sk-env-secret-3394"
  try {
    const created = await callRoute(root, "POST", "/api/providers", {
      name: "Stored Gateway",
      id: "stored",
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    const tested = await callRoute(root, "POST", "/api/providers/test", { id: "stored" })
    assert.equal(tested.status, 200, tested.text)
    assert.equal(tested.json.ok, true)
    assert.equal(tested.json.modelCount, 2)
    assert.equal(tested.text.includes(key), false)
    assert.equal(model.requests[0]?.authorization, `Bearer ${key}`)
    const overridden = await callRoute(
      root,
      "POST",
      "/api/providers/test",
      { id: "stored" },
      { PI_DURABLE_API_KEY: envKey },
    )
    assert.equal(overridden.status, 200, overridden.text)
    assert.equal(overridden.text.includes(envKey), false)
    assert.equal(model.requests[1]?.authorization, `Bearer ${envKey}`)
    const replaced = await callRoute(root, "POST", "/api/providers/test", {
      id: "stored",
      apiKey: "sk-new-body-4412",
    })
    assert.equal(replaced.status, 200, replaced.text)
    assert.equal(model.requests[2]?.authorization, "Bearer sk-new-body-4412")
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("test connection maps upstream failures to 502 without leaking the key", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  const model = await startModelServer()
  const key = "sk-upstream-secret-6643"
  try {
    model.reply.status = 500
    model.reply.body = JSON.stringify({ error: `upstream rejected ${key}` })
    const failed = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(failed.status, 502)
    assert.equal(failed.text.includes("连接测试失败"), true)
    assert.equal(failed.text.includes(key), false)
    model.reply.status = 401
    model.reply.body = JSON.stringify({ error: `unauthorized ${key}` })
    const rejected = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(rejected.status, 502)
    assert.equal(rejected.text.includes("连接测试失败"), true)
    assert.equal(rejected.text.includes(key), false)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("test connection validates input and unknown ids", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  try {
    const badUrl = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: "ftp://bad.example",
    })
    assert.equal(badUrl.status, 400)
    assert.equal(badUrl.text.includes("http"), true)
    const badProtocol = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "mystery-protocol",
      baseUrl: "https://ok.example/v1",
    })
    assert.equal(badProtocol.status, 400)
    assert.equal(badProtocol.text.includes("协议"), true)
    const badTimeout = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: "https://ok.example/v1",
      timeoutMs: 500,
    })
    assert.equal(badTimeout.status, 400)
    const badHeader = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: "https://ok.example/v1",
      headers: { "Bad Header": "yes" },
    })
    assert.equal(badHeader.status, 400)
    const missing = await callRoute(root, "POST", "/api/providers/test", { id: "missing" })
    assert.equal(missing.status, 404)
    assert.equal(missing.text.includes("没有这个接入点：missing"), true)
    const wrongMethod = await callRoute(root, "GET", "/api/providers/test")
    assert.equal(wrongMethod.status, 405)
  } finally {
    await rmTree(root)
  }
})

test("test connection never writes provider or auth files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  const model = await startModelServer()
  const key = "sk-immutable-secret-7715"
  try {
    const draft = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(draft.status, 200, draft.text)
    assert.equal(existsSync(path.join(root, "providers.json")), false)
    assert.equal(existsSync(path.join(root, "pi-agent", "auth.json")), false)
    const created = await callRoute(root, "POST", "/api/providers", {
      name: "Immutable Gateway",
      id: "immutable",
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
      models: ["immutable/one"],
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    const providersFile = path.join(root, "providers.json")
    const authFile = path.join(root, "pi-agent", "auth.json")
    const providersBefore = readFileSync(providersFile, "utf8")
    const authBefore = readFileSync(authFile, "utf8")
    const tested = await callRoute(root, "POST", "/api/providers/test", { id: "immutable" })
    assert.equal(tested.status, 200, tested.text)
    assert.equal(readFileSync(providersFile, "utf8"), providersBefore)
    assert.equal(readFileSync(authFile, "utf8"), authBefore)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("test connection builds anthropic and google authentication", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-test-"))
  const model = await startModelServer()
  const anthropicKey = "sk-ant-secret-2291"
  const googleKey = "AIza-google-secret-8842"
  try {
    const anthropic = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "anthropic-messages",
      baseUrl: model.baseUrl,
      apiKey: anthropicKey,
    })
    assert.equal(anthropic.status, 200, anthropic.text)
    assert.equal(anthropic.text.includes(anthropicKey), false)
    assert.equal(model.requests[0]?.xApiKey, anthropicKey)
    assert.equal(model.requests[0]?.anthropicVersion, "2023-06-01")
    assert.equal(model.requests[0]?.authorization, undefined)
    const google = await callRoute(root, "POST", "/api/providers/test", {
      protocol: "google-generative-ai",
      baseUrl: model.baseUrl,
      apiKey: googleKey,
    })
    assert.equal(google.status, 200, google.text)
    assert.equal(google.text.includes(googleKey), false)
    assert.equal(model.requests[1]?.url, `/v1/models?key=${encodeURIComponent(googleKey)}`)
    assert.equal(model.requests[1]?.authorization, undefined)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("discover models uses a draft key without leaking it and accepts an empty list", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-discover-"))
  const model = await startModelServer()
  const key = "sk-discover-draft-5721"
  try {
    const discovered = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
      headers: { "X-Trace": "discover" },
    })
    assert.equal(discovered.status, 200, discovered.text)
    assert.deepEqual(discovered.json, {
      models: [
        { id: "draft/one", name: "draft/one" },
        { id: "draft/two", name: "draft/two" },
      ],
      modelCount: 2,
    })
    assert.equal(discovered.text.includes(key), false)
    assert.equal(model.requests[0]?.url, "/v1/models")
    assert.equal(model.requests[0]?.authorization, `Bearer ${key}`)
    assert.equal(model.requests[0]?.xTrace, "discover")
    model.reply.body = JSON.stringify({ data: [] })
    const empty = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(empty.status, 200, empty.text)
    assert.deepEqual(empty.json, { models: [], modelCount: 0 })
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("discover models reuses stored keys, env overrides and draft key overrides", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-discover-"))
  const model = await startModelServer()
  const key = "sk-discover-stored-7734"
  const envKey = "sk-discover-env-9951"
  const draftKey = "sk-discover-draft-2286"
  try {
    const created = await callRoute(root, "POST", "/api/providers", {
      name: "Discovery Gateway",
      id: "discover",
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    const stored = await callRoute(root, "POST", "/api/providers/discover-models", { id: "discover" })
    assert.equal(stored.status, 200, stored.text)
    assert.equal(stored.json.modelCount, 2)
    assert.equal(stored.text.includes(key), false)
    assert.equal(model.requests[0]?.authorization, `Bearer ${key}`)
    const overridden = await callRoute(
      root,
      "POST",
      "/api/providers/discover-models",
      { id: "discover" },
      { PI_DURABLE_API_KEY: envKey },
    )
    assert.equal(overridden.status, 200, overridden.text)
    assert.equal(overridden.text.includes(envKey), false)
    assert.equal(model.requests[1]?.authorization, `Bearer ${envKey}`)
    const replaced = await callRoute(root, "POST", "/api/providers/discover-models", {
      id: "discover",
      apiKey: draftKey,
    })
    assert.equal(replaced.status, 200, replaced.text)
    assert.equal(replaced.text.includes(draftKey), false)
    assert.equal(model.requests[2]?.authorization, `Bearer ${draftKey}`)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("discover models maps upstream failures to 502 without leaking the key", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-discover-"))
  const model = await startModelServer()
  const key = "sk-discover-failure-4417"
  try {
    model.reply.status = 500
    model.reply.body = JSON.stringify({ error: `upstream rejected ${key}` })
    const failed = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(failed.status, 502)
    assert.equal(failed.json.error.startsWith("拉取模型失败："), true)
    assert.equal(failed.text.includes(key), false)
    model.reply.status = 200
    model.reply.body = `not-json ${key}`
    const malformed = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(malformed.status, 502)
    assert.equal(malformed.json.error.startsWith("拉取模型失败："), true)
    assert.equal(malformed.text.includes(key), false)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})

test("discover models validates input and rejects non-POST methods", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-discover-"))
  try {
    const badUrl = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: "ftp://bad.example",
    })
    assert.equal(badUrl.status, 400)
    assert.equal(badUrl.text.includes("http"), true)
    const badProtocol = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "mystery-protocol",
      baseUrl: "https://ok.example/v1",
    })
    assert.equal(badProtocol.status, 400)
    assert.equal(badProtocol.text.includes("协议"), true)
    const badTimeout = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: "https://ok.example/v1",
      timeoutMs: 500,
    })
    assert.equal(badTimeout.status, 400)
    const badHeader = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: "https://ok.example/v1",
      headers: { "Bad Header": "yes" },
    })
    assert.equal(badHeader.status, 400)
    const missing = await callRoute(root, "POST", "/api/providers/discover-models", { id: "missing" })
    assert.equal(missing.status, 404)
    assert.equal(missing.text.includes("没有这个接入点：missing"), true)
    const wrongMethod = await callRoute(root, "GET", "/api/providers/discover-models")
    assert.equal(wrongMethod.status, 405)
  } finally {
    await rmTree(root)
  }
})

test("discover models never writes provider or auth files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-providers-discover-"))
  const model = await startModelServer()
  const key = "sk-discover-readonly-8365"
  try {
    const draft = await callRoute(root, "POST", "/api/providers/discover-models", {
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
    })
    assert.equal(draft.status, 200, draft.text)
    assert.equal(existsSync(path.join(root, "providers.json")), false)
    assert.equal(existsSync(path.join(root, "pi-agent", "auth.json")), false)
    assert.equal(existsSync(path.join(root, "pi-agent", "models-store.json")), false)
    const created = await callRoute(root, "POST", "/api/providers", {
      name: "Immutable Discovery",
      id: "immutable-discover",
      protocol: "openai-completions",
      baseUrl: model.baseUrl,
      apiKey: key,
      models: ["immutable/one"],
      enabled: true,
      default: true,
    })
    assert.equal(created.status, 200, created.text)
    const providersFile = path.join(root, "providers.json")
    const authFile = path.join(root, "pi-agent", "auth.json")
    const storeFile = path.join(root, "pi-agent", "models-store.json")
    const providersBefore = readFileSync(providersFile, "utf8")
    const authBefore = readFileSync(authFile, "utf8")
    const storeBefore = readFileSync(storeFile, "utf8")
    const discovered = await callRoute(root, "POST", "/api/providers/discover-models", { id: "immutable-discover" })
    assert.equal(discovered.status, 200, discovered.text)
    assert.equal(discovered.json.modelCount, 2)
    assert.equal(readFileSync(providersFile, "utf8"), providersBefore)
    assert.equal(readFileSync(authFile, "utf8"), authBefore)
    assert.equal(readFileSync(storeFile, "utf8"), storeBefore)
  } finally {
    await stopModelServer(model)
    await rmTree(root)
  }
})
