import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createSettingLlmFactory, providerClientResolver } from "../../src/server/llm-factory.ts"
import { clearSettingsCache, loadSettings } from "../../src/settings/settings.ts"
import { createProvider, updateProvider } from "../../src/settings/provider-admin.ts"
import { rmTree } from "../support/scratch.ts"

interface Recorded {
  url: string
  authorization: string | undefined
  body: Record<string, unknown>
}

function recorder(): { calls: Recorded[]; fetch: typeof fetch } {
  const calls: Recorded[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      authorization: headers.get("authorization") ?? undefined,
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
    })
    const payload = {
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, fetch: fetchImpl }
}

test("saving a provider makes the next turn use its base URL, key and default model without restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-provider-hot-"))
  const recorded = recorder()
  const env: NodeJS.ProcessEnv = {}
  clearSettingsCache()
  loadSettings(undefined)
  try {
    const factory = createSettingLlmFactory({
      baseModel: "base-model",
      env,
      maxTokens: 32,
      agent: "main",
      clientOptions: { baseUrl: "http://boot.local/v1", apiKey: "boot-key", fetch: recorded.fetch },
      resolveClient: providerClientResolver({ root, env }),
    })
    const initial = factory("base-model", "turn")
    assert.equal(initial.model, "base-model")
    await initial.complete({ messages: [{ role: "user", content: "one" }] })
    assert.equal(recorded.calls[0]?.url, "http://boot.local/v1/chat/completions")
    assert.equal(recorded.calls[0]?.authorization, "Bearer boot-key")
    createProvider(
      {
        name: "Onboarded",
        protocol: "openai-completions",
        baseUrl: "http://first.local/v1",
        apiKey: "first-key",
        models: ["first-model"],
        defaultModel: "first-model",
        enabled: true,
        default: true,
      },
      { root, env },
    )
    const first = factory("base-model", "turn")
    assert.notEqual(first, initial, "a provider change replaces the cached client")
    assert.equal(first.model, "first-model")
    await first.complete({ messages: [{ role: "user", content: "two" }] })
    assert.equal(recorded.calls[1]?.url, "http://first.local/v1/chat/completions")
    assert.equal(recorded.calls[1]?.authorization, "Bearer first-key")
    assert.equal(recorded.calls[1]?.body.model, "first-model")
    updateProvider(
      "provider-1",
      { baseUrl: "http://second.local/v1", apiKey: "second-key", defaultModel: "second-model", models: ["second-model"] },
      { root, env },
    )
    const second = factory("base-model", "turn")
    assert.notEqual(second, first, "editing the provider replaces the cached client")
    assert.equal(second.model, "second-model")
    assert.equal(factory("base-model", "turn"), second, "the same provider reuses the rebuilt client")
    await second.complete({ messages: [{ role: "user", content: "three" }] })
    assert.equal(recorded.calls[2]?.url, "http://second.local/v1/chat/completions")
    assert.equal(recorded.calls[2]?.authorization, "Bearer second-key")
    assert.equal(recorded.calls[2]?.body.model, "second-model")
    const pinned = createSettingLlmFactory({
      baseModel: "pinned-model",
      env,
      maxTokens: 32,
      agent: "main",
      clientOptions: { baseUrl: "http://boot.local/v1", apiKey: "boot-key", fetch: recorded.fetch },
      resolveClient: providerClientResolver({ root, env, explicitModel: "pinned-model" }),
    })
    const fixed = pinned("pinned-model", "turn")
    assert.equal(fixed.model, "pinned-model", "an explicit model keeps precedence over the provider default")
    await fixed.complete({ messages: [{ role: "user", content: "four" }] })
    assert.equal(recorded.calls[3]?.url, "http://second.local/v1/chat/completions")
    assert.equal(recorded.calls[3]?.body.model, "pinned-model")
  } finally {
    clearSettingsCache()
    await rmTree(root)
  }
})
