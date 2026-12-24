import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import { createCtrlProviderExtension } from "../../src/runtime/pi-provider-extension.ts"
import { knownModels, BUILTIN_MODELS } from "../../src/settings/models.ts"
import {
  ProviderError,
  describeConfig,
  describeProviders,
  ensureProviders,
  loadProviders,
  materializeProviderModels,
  providerConnection,
  providerModelNames,
  providersPathForTest,
  runtimeProviders,
  saveProviders,
} from "../../src/settings/providers.ts"
import {
  createProvider,
  deleteProvider,
  refreshProviderCatalog,
  setDefaultProvider,
  updateProvider,
} from "../../src/settings/provider-admin.ts"
import { rmTree } from "../support/scratch.ts"

async function makeRoot(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "ctrl-providers-"))
}

function seedLegacy(root: string, baseUrl: string): void {
  const agentDir = path.join(root, "pi-agent")
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      "any-endpoint": {
        type: "oauth",
        access: "legacy-secret-123456",
        refresh: "none",
        expires: 1,
        baseUrl,
        api: "openai-responses",
      },
      unrelated: { type: "api_key", key: "keep-out" },
    }),
  )
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      "any-endpoint": {
        checkedAt: 1,
        models: [
          {
            id: "model/one",
            name: "Model One",
            api: "openai-responses",
            baseUrl,
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
          { id: "stale/model", baseUrl: "https://stale.example/v1" },
        ],
      },
    }),
  )
  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "any-endpoint",
      defaultModel: "model/one",
      compaction: { enabled: true },
    }),
  )
}

function expectProviderError(status: number): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ProviderError && error.status === status
}

function fetchStub(
  replies: Array<{ status?: number; body?: unknown; text?: string; error?: Error }>,
  captured: Array<{ url: string; headers: Record<string, string>; init: RequestInit | undefined }>,
): typeof fetch {
  let index = 0
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const entry = replies[Math.min(index, replies.length - 1)]
    index += 1
    captured.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      init,
    })
    if (entry?.error !== undefined) throw entry.error
    const status = entry?.status ?? 200
    const body = entry?.text ?? JSON.stringify(entry?.body ?? {})
    return new Response(body, { status, headers: { "content-type": "application/json" } })
  }) as typeof fetch
}

test("legacy auth, models-store and settings migrate into one providers file", async () => {
  const root = await makeRoot()
  try {
    const baseUrl = "https://gateway.example/v1/"
    seedLegacy(root, baseUrl)
    assert.equal(existsSync(providersPathForTest(root)), false)
    const config = loadProviders({ root, env: {} })
    assert.equal(existsSync(providersPathForTest(root)), false, "reading migrates in memory without writing")
    assert.equal(config.defaultProvider, "any-endpoint")
    const provider = config.providers.find((entry) => entry.id === "any-endpoint")
    assert.ok(provider)
    assert.equal(provider.protocol, "openai-responses")
    assert.equal(provider.baseUrl, "https://gateway.example/v1")
    assert.equal(provider.apiKey, "legacy-secret-123456")
    assert.equal(provider.defaultModel, "model/one")
    assert.deepEqual(provider.models.map((model) => model.id), ["model/one"])
    const ensured = ensureProviders({ root, env: {} })
    assert.deepEqual(ensured.providers.map((entry) => entry.id), ["any-endpoint"])
    assert.equal(existsSync(providersPathForTest(root)), true)
    assert.equal(statSync(providersPathForTest(root)).mode & 0o777, 0o600)
    const snapshot = describeProviders({ root, env: {} })
    const raw = JSON.stringify(snapshot)
    assert.equal(raw.includes("legacy-secret-123456"), false)
    assert.equal(snapshot.providers[0]?.apiKey.configured, true)
    assert.equal(snapshot.providers[0]?.apiKey.source, "config")
    assert.equal(snapshot.providers[0]?.apiKey.masked.includes("3456"), true)
    assert.equal(snapshot.providers[0]?.apiKey.masked.includes("legacy"), false)
  } finally {
    await rmTree(root)
  }
})

test("provider CRUD validates fields, keeps existing keys and mirrors pi files", async () => {
  const root = await makeRoot()
  try {
    const created = createProvider(
      {
        name: "Primary Gateway",
        id: "primary",
        protocol: "openai-completions",
        baseUrl: "https://primary.example/v1/",
        apiKey: "sk-primary-abcdef1234",
        headers: { "X-Gateway": "one" },
        timeoutMs: 12000,
        models: ["m1", "m2"],
        defaultModel: "m1",
        enabled: true,
        default: true,
      },
      { root, env: {} },
    )
    assert.equal(created.provider.id, "primary")
    assert.equal(created.config.defaultProvider, "primary")
    const agentDir = path.join(root, "pi-agent")
    const auth = JSON.parse(readFileSync(path.join(agentDir, "auth.json"), "utf8")) as Record<string, Record<string, unknown>>
    assert.equal(auth.primary?.access, "sk-primary-abcdef1234")
    assert.equal(auth.primary?.baseUrl, "https://primary.example/v1")
    const store = JSON.parse(readFileSync(path.join(agentDir, "models-store.json"), "utf8")) as Record<string, { models: Array<{ id: string; baseUrl: string }> }>
    assert.deepEqual(store.primary?.models.map((model) => model.id), ["m1", "m2"])
    assert.equal(store.primary?.models[0]?.baseUrl, "https://primary.example/v1")
    const settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
    assert.equal(settings.defaultProvider, "primary")
    assert.equal(settings.defaultModel, "m1")
    const snapshot = describeProviders({ root, env: {} })
    assert.equal(JSON.stringify(snapshot).includes("sk-primary-abcdef1234"), false)
    const updated = updateProvider(
      "primary",
      { name: "Primary Renamed", baseUrl: "https://next.example/v1", apiKey: "" },
      { root, env: {} },
    )
    assert.equal(updated.provider.name, "Primary Renamed")
    assert.equal(updated.provider.apiKey, "sk-primary-abcdef1234")
    assert.equal(updated.provider.baseUrl, "https://next.example/v1")
    const cleared = updateProvider("primary", { clearApiKey: true }, { root, env: {} })
    assert.equal(cleared.provider.apiKey, "")
    const second = createProvider(
      {
        name: "Second",
        protocol: "anthropic-messages",
        baseUrl: "https://second.example",
        apiKey: "sk-second-key-1234",
        models: ["s1"],
        enabled: true,
      },
      { root, env: {} },
    )
    assert.equal(second.provider.id, "provider-2")
    assert.equal(setDefaultProvider("provider-2", { root, env: {} }).config.defaultProvider, "provider-2")
    const disabled = updateProvider("primary", { enabled: false }, { root, env: {} })
    assert.equal(disabled.config.providers.find((entry) => entry.id === "primary")?.enabled, false)
    assert.throws(
      () => updateProvider("provider-2", { enabled: false }, { root, env: {} }),
      expectProviderError(400),
    )
    assert.throws(() => deleteProvider("provider-2", { root, env: {} }), expectProviderError(400))
    const restored = updateProvider("primary", { enabled: true }, { root, env: {} })
    assert.equal(restored.config.providers.find((entry) => entry.id === "primary")?.enabled, true)
    const deleted = deleteProvider("provider-2", { root, env: {} })
    assert.deepEqual(deleted.config.providers.map((entry) => entry.id), ["primary"])
    assert.equal(deleted.config.defaultProvider, "primary")
    assert.throws(() => deleteProvider("primary", { root, env: {} }), expectProviderError(400))
    const after = JSON.parse(readFileSync(path.join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>
    assert.equal("provider-2" in after, false)
  } finally {
    await rmTree(root)
  }
})

test("validation rejects bad names, ids, urls, protocols, headers, timeouts and duplicates", async () => {
  const root = await makeRoot()
  try {
    const base = { name: "X", protocol: "openai-completions", baseUrl: "https://x.example/v1" }
    assert.throws(() => createProvider({ ...base, name: "  " }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, id: "Bad ID" }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, protocol: "grpc" }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, baseUrl: "ftp://x.example" }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, baseUrl: "not-a-url" }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, headers: { "bad header": "x" } }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, timeoutMs: 500 }, { root, env: {} }), expectProviderError(400))
    assert.throws(() => createProvider({ ...base, timeoutMs: 1.5 }, { root, env: {} }), expectProviderError(400))
    const first = createProvider({ ...base, id: "dup", name: "One" }, { root, env: {} })
    assert.equal(first.provider.id, "dup")
    assert.throws(() => createProvider({ ...base, id: "dup", name: "Two" }, { root, env: {} }), expectProviderError(409))
    assert.throws(
      () => updateProvider("missing", { name: "Nope" }, { root, env: {} }),
      expectProviderError(404),
    )
    assert.throws(
      () => updateProvider("dup", { id: "other" }, { root, env: {} }),
      expectProviderError(400),
    )
  } finally {
    await rmTree(root)
  }
})

test("environment overrides win at resolution time without being written to providers.json", async () => {
  const root = await makeRoot()
  try {
    createProvider(
      {
        name: "Config Gateway",
        id: "gateway",
        protocol: "openai-completions",
        baseUrl: "https://config.example/v1",
        apiKey: "config-key-123456",
        models: ["m1"],
        default: true,
      },
      { root, env: {} },
    )
    createProvider(
      {
        name: "Other Gateway",
        id: "other",
        protocol: "openai-completions",
        baseUrl: "https://other.example/v1",
        apiKey: "other-key-123456",
        models: ["m2"],
      },
      { root, env: {} },
    )
    const env = {
      PI_DURABLE_BASE_URL: "https://env.example/v1/",
      PI_DURABLE_API_KEY: "env-key-abcdef",
    }
    const connection = providerConnection({ root, env })
    assert.equal(connection?.baseUrl, "https://env.example/v1")
    assert.equal(connection?.apiKey, "env-key-abcdef")
    const runtime = runtimeProviders({ root, env })
    assert.equal(runtime[0]?.baseUrl, "https://env.example/v1")
    assert.equal(runtime[0]?.apiKey, "env-key-abcdef")
    assert.equal(runtime[1]?.baseUrl, "https://other.example/v1")
    assert.equal(runtime[1]?.apiKey, "other-key-123456")
    const snapshot = describeProviders({ root, env })
    assert.deepEqual(snapshot.envOverrides, { baseUrl: true, apiKey: true })
    const view = snapshot.providers.find((entry) => entry.id === "gateway")
    assert.equal(view?.baseUrl, "https://env.example/v1")
    assert.equal(view?.baseUrlEnvOverride, true)
    assert.equal(view?.apiKey.source, "env")
    assert.equal(view?.apiKey.envOverride, true)
    assert.equal(JSON.stringify(snapshot).includes("env-key-abcdef"), false)
    const file = readFileSync(providersPathForTest(root), "utf8")
    assert.equal(file.includes("env-key-abcdef"), false)
    assert.equal(file.includes("config-key-123456"), true)
  } finally {
    await rmTree(root)
  }
})

test("model refresh calls the configured endpoint with protocol headers and persists models", async () => {
  const root = await makeRoot()
  try {
    createProvider(
      {
        name: "Anthropic Gateway",
        id: "claude",
        protocol: "anthropic-messages",
        baseUrl: "https://claude.example/v1/",
        apiKey: "sk-ant-secret-123456",
        headers: { "X-Gateway": "edge" },
        timeoutMs: 5000,
        models: ["old-model"],
        defaultModel: "old-model",
        default: true,
      },
      { root, env: {} },
    )
    const captured: Array<{ url: string; headers: Record<string, string>; init: RequestInit | undefined }> = []
    const fetchImpl = fetchStub(
      [
        {
          body: {
            data: [
              {
                id: "claude-new",
                display_name: "Claude New",
                context_window: 200000,
                max_output_tokens: 4096,
                supported_reasoning_levels: [{ effort: "high" }],
              },
              { id: "embed-ignore" },
            ],
          },
        },
      ],
      captured,
    )
    const result = await refreshProviderCatalog("claude", { root, env: {}, fetchImpl })
    assert.equal(result.fetched, 1)
    assert.equal(captured[0]?.url, "https://claude.example/v1/models")
    assert.equal(captured[0]?.headers["x-api-key"], "sk-ant-secret-123456")
    assert.equal(captured[0]?.headers["X-Gateway"], "edge")
    assert.equal(captured[0]?.headers.Authorization, undefined)
    assert.ok(captured[0]?.init?.signal instanceof AbortSignal)
    const provider = result.config.providers.find((entry) => entry.id === "claude")
    assert.equal(provider?.models[0]?.id, "claude-new")
    assert.equal(provider?.models[0]?.name, "Claude New")
    assert.equal(provider?.defaultModel, "claude-new")
    const store = JSON.parse(readFileSync(path.join(root, "pi-agent", "models-store.json"), "utf8")) as Record<string, { models: Array<{ id: string }> }>
    assert.deepEqual(store.claude?.models.map((model) => model.id), ["claude-new"])
    const failed: typeof fetch = async () => {
      throw new Error("network boom sk-ant-secret-123456")
    }
    await assert.rejects(
      () => refreshProviderCatalog("claude", { root, env: {}, fetchImpl: failed }),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError)
        assert.equal(error.status, 502)
        assert.equal(error.message.includes("sk-ant-secret-123456"), false)
        assert.equal(error.message.includes("network boom"), true)
        return true
      },
    )
  } finally {
    await rmTree(root)
  }
})

test("provider model names feed knownModels without dropping builtin or environment choices", async () => {
  const root = await makeRoot()
  try {
    createProvider(
      {
        name: "Gateway",
        id: "gw",
        protocol: "openai-completions",
        baseUrl: "https://gw.example/v1",
        models: ["provider/one", "provider/two"],
        default: true,
      },
      { root, env: {} },
    )
    createProvider(
      {
        name: "Off",
        id: "off",
        protocol: "openai-completions",
        baseUrl: "https://off.example/v1",
        models: ["provider/disabled"],
        enabled: false,
      },
      { root, env: {} },
    )
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ models: ["cfg/one"] }))
    const env = { CTRL_MODELS: "env/one" }
    const names = knownModels(env, root)
    for (const expected of ["provider/one", "provider/two", "cfg/one", "env/one", ...BUILTIN_MODELS]) {
      assert.equal(names.includes(expected), true, `${expected} must be offered`)
    }
    assert.equal(names.includes("provider/disabled"), false)
    assert.equal(names[0], "inherit")
    assert.deepEqual(providerModelNames({ root, env: {} }), ["provider/one", "provider/two"])
  } finally {
    await rmTree(root)
  }
})

test("runtime provider registration and the legacy client use the configured endpoint", async () => {
  const root = await makeRoot()
  try {
    const baseUrl = "https://configured.example/v1"
    createProvider(
      {
        name: "Runtime Gateway",
        id: "runtime",
        protocol: "openai-responses",
        baseUrl,
        apiKey: "runtime-key-123456",
        headers: { "X-Custom": "yes" },
        models: ["model/runtime"],
        defaultModel: "model/runtime",
        default: true,
      },
      { root, env: {} },
    )
    const agentDir = path.join(root, "pi-agent")
    const registered: Array<{ id: string; config: Record<string, unknown> }> = []
    const piApi = {
      on() {
        return () => undefined
      },
      registerProvider(id: string, config: Record<string, unknown>) {
        registered.push({ id, config })
      },
    }
    createCtrlProviderExtension(agentDir, undefined, { ctrlRoot: root, env: {} })(piApi as never)
    assert.equal(registered.length, 1)
    assert.equal(registered[0]?.id, "runtime")
    const config = registered[0]?.config
    assert.equal(config?.baseUrl, baseUrl)
    assert.equal(config?.api, "openai-responses")
    assert.deepEqual(config?.headers, { "X-Custom": "yes" })
    const models = config?.models as Array<{ id: string; baseUrl: string }>
    assert.equal(models[0]?.id, "model/runtime")
    assert.equal(models[0]?.baseUrl, baseUrl)
    assert.equal(typeof config?.refreshModels, "function")
    const connection = providerConnection({ root, env: {} })
    assert.ok(connection)
    const captured: Array<{ url: string; headers: Record<string, string> }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      captured.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      throw new Error("stop after capture")
    }
    const client = createChatCompletionsClient({
      model: "model/runtime",
      baseUrl: connection.baseUrl,
      apiKey: connection.apiKey,
      headers: connection.headers,
      fetch: fetchImpl,
      attempts: 1,
      sleep: async () => undefined,
    })
    await assert.rejects(() => client.complete({ messages: [{ role: "user", content: "hi" }] }))
    assert.equal(captured[0]?.url, `${baseUrl}/chat/completions`)
    assert.equal(captured[0]?.headers["X-Custom"], "yes")
    assert.equal(captured[0]?.headers.authorization, "Bearer runtime-key-123456")
  } finally {
    await rmTree(root)
  }
})

test("describeConfig masks keys and honors default flags for saved configs", async () => {
  const root = await makeRoot()
  try {
    const first = createProvider(
      {
        name: "One",
        id: "one",
        protocol: "openai-completions",
        baseUrl: "https://one.example/v1",
        apiKey: "secret-one-123456",
        models: ["one/m"],
        default: true,
      },
      { root, env: {} },
    )
    const saved = saveProviders(first.config, { root, env: {} })
    const snapshot = describeConfig(saved, {})
    assert.equal(snapshot.defaultProvider, "one")
    assert.equal(snapshot.providers[0]?.isDefault, true)
    assert.equal(snapshot.providers[0]?.apiKey.masked.includes("123456"), false)
    const materialized = materializeProviderModels(saved.providers[0]!, "https://one.example/v1")
    assert.equal(materialized[0]?.baseUrl, "https://one.example/v1")
    assert.equal(materialized[0]?.contextWindow, 128000)
  } finally {
    await rmTree(root)
  }
})

test("disabling the default provider switches to another enabled provider", async () => {
  const root = await makeRoot()
  try {
    createProvider(
      {
        name: "First",
        id: "first",
        protocol: "openai-completions",
        baseUrl: "https://first.example/v1",
        models: ["first/m"],
        default: true,
      },
      { root, env: {} },
    )
    createProvider(
      {
        name: "Second",
        id: "second",
        protocol: "openai-completions",
        baseUrl: "https://second.example/v1",
        models: ["second/m"],
      },
      { root, env: {} },
    )
    setDefaultProvider("second", { root, env: {} })
    const disabled = updateProvider("second", { enabled: false, default: true }, { root, env: {} })
    assert.equal(disabled.provider.enabled, false)
    assert.equal(disabled.config.defaultProvider, "first")
    assert.throws(
      () => updateProvider("second", { default: true }, { root, env: {} }),
      expectProviderError(400),
    )
  } finally {
    await rmTree(root)
  }
})
