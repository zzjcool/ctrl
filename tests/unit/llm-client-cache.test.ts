import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { LlmClient } from "../../src/engine/types.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { MAX_CACHED_CLIENTS, createSettingLlmFactory } from "../../src/server/llm-factory.ts"
import type { SettingLlmFactory } from "../../src/server/llm-factory.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"

const BASE_MODEL = "base/model"

interface Harness {
  db: DatabaseSync
  cache: Map<string, LlmClient>
  factory: SettingLlmFactory
  keyOf: (model: string, kind?: string) => string
}

const open: Harness[] = []

after(() => {
  for (const entry of open) entry.db.close()
  open.length = 0
  clearSettingsCache()
})

function harness(): Harness {
  clearSettingsCache()
  const db = openMemoryDb(":memory:")
  setSettings(db, { turnModel: "inherit", dreamModel: "inherit", schedulerModel: "inherit" })
  const cache = new Map<string, LlmClient>()
  const factory = createSettingLlmFactory({
    baseModel: BASE_MODEL,
    env: {},
    maxTokens: 16,
    cache,
    clientOptions: { baseUrl: "http://fake.local/v1", apiKey: "unit-test-key" },
  })
  const entry: Harness = {
    db,
    cache,
    factory,
    keyOf: (model: string, kind = "turn") => `${kind}\u0000${model}`,
  }
  open.push(entry)
  return entry
}

function models(count: number): string[] {
  return Array.from({ length: count }, (_unused, index) => `cache-model-${index}`)
}

function keys(cache: Map<string, LlmClient>): string[] {
  return [...cache.keys()]
}

test("a bounded constant names the cache limit and is exported", () => {
  assert.equal(typeof MAX_CACHED_CLIENTS, "number")
  assert.ok(MAX_CACHED_CLIENTS >= 3, "the limit must cover turn, dream and scheduler")
  assert.ok(Number.isInteger(MAX_CACHED_CLIENTS))
})

test("the cache never holds more than MAX_CACHED_CLIENTS clients", () => {
  const { factory, cache } = harness()
  for (const model of models(MAX_CACHED_CLIENTS + 1)) factory(model)
  assert.equal(cache.size, MAX_CACHED_CLIENTS, "one client over the limit must evict one entry")
})

test("the least recently used client is the one evicted", () => {
  const { factory, cache, keyOf } = harness()
  const list = models(MAX_CACHED_CLIENTS + 1)
  for (const model of list) factory(model)
  assert.equal(cache.has(keyOf(list[0])), false, "the first client to arrive is the oldest and must go")
  assert.equal(cache.has(keyOf(list[1])), true, "everything newer than the oldest stays")
  assert.equal(cache.size, MAX_CACHED_CLIENTS)
})

test("a cache hit moves the client to the most recent position", () => {
  const { factory, cache, keyOf } = harness()
  const holder = factory("cache-model-a")
  factory("cache-model-b")
  assert.equal(factory("cache-model-a"), holder, "a repeated model reuses its client")
  for (let index = 0; index < MAX_CACHED_CLIENTS - 2; index++) factory(`filler-model-${index}`)
  assert.equal(cache.size, MAX_CACHED_CLIENTS)
  assert.deepEqual(keys(cache).slice(0, 2), [keyOf("cache-model-b"), keyOf("cache-model-a")])
  factory("cache-model-c")
  assert.equal(cache.has(keyOf("cache-model-b")), false, "fifo would drop cache-model-a, lru drops cache-model-b")
  assert.equal(cache.has(keyOf("cache-model-a")), true, "the recently used client survives")
  assert.equal(factory("cache-model-a"), holder)
})

test("the same model and kind reuse a single client instance", () => {
  const { factory, cache } = harness()
  const first = factory("cache-model-a")
  assert.equal(factory("cache-model-a"), first)
  assert.equal(factory("cache-model-a", "turn"), first)
  assert.equal(cache.size, 1, "repeated requests must not add entries")
})

test("a different kind or model gets its own client", () => {
  const { factory, cache } = harness()
  const turn = factory("cache-model-a", "turn")
  const dream = factory("cache-model-a", "dream")
  const other = factory("cache-model-b", "turn")
  assert.notEqual(dream, turn)
  assert.notEqual(other, turn)
  assert.equal(cache.size, 3)
})

test("an evicted model is rebuilt on its next request", () => {
  const { factory, cache, keyOf } = harness()
  const list = models(MAX_CACHED_CLIENTS + 1)
  const first = factory(list[0])
  for (const model of list.slice(1)) factory(model)
  assert.equal(cache.has(keyOf(list[0])), false)
  const rebuilt = factory(list[0])
  assert.notEqual(rebuilt, first, "an evicted client is gone, not remembered")
  assert.equal(rebuilt.model, list[0])
  assert.equal(cache.has(keyOf(list[0])), true)
  assert.equal(cache.size, MAX_CACHED_CLIENTS)
})

test("switching models a hundred times leaves the cache at the limit", () => {
  const { factory, cache } = harness()
  for (let index = 0; index < 100; index++) factory(`rotating-model-${index % 5}`)
  assert.equal(cache.size, 5)
  for (let index = 0; index < 100; index++) factory(`spinning-model-${index}`)
  assert.equal(cache.size, MAX_CACHED_CLIENTS)
})
