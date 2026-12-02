import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { MODEL_CHOICES, MODEL_INHERIT } from "../../src/engine/llm.ts"
import { BUILTIN_MODELS, CONFIG_FILENAME, knownModels } from "../../src/settings/models.ts"
import {
  MODEL_REFRESH_MS,
  fetchModels,
  parseRemoteModels,
  refreshModels,
  remoteModels,
  resetRemoteModels,
  startModelRefresh,
  stopModelRefresh,
} from "../../src/settings/remote-models.ts"
import type { ModelFetch, ModelFetchInit, ModelFetchResponse } from "../../src/settings/remote-models.ts"

const URI = "http://llm.test/v1/models"

function listed(payload: unknown, ok = true): ModelFetchResponse {
  return { ok, json: async () => payload }
}

function stubFetch(payload: unknown, ok = true): { fetchImpl: ModelFetch; calls: string[] } {
  const calls: string[] = []
  const fetchImpl = async (uri: string): Promise<ModelFetchResponse> => {
    calls.push(uri)
    return listed(payload, ok)
  }
  return { fetchImpl, calls }
}

async function primeWith(ids: readonly string[]): Promise<void> {
  resetRemoteModels()
  const good = stubFetch({ object: "list", data: ids.map((id) => ({ id, object: "model" })) })
  assert.deepEqual(await refreshModels(URI, { fetchImpl: good.fetchImpl }), ids)
}

async function expectFailure(fetchImpl: ModelFetch): Promise<void> {
  await primeWith(["remote-a"])
  assert.equal(await refreshModels(URI, { fetchImpl }), undefined)
  assert.deepEqual(remoteModels(), ["remote-a"], "a failed refresh must not touch the cache")
}

async function configRoot(models: readonly string[]): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-models-"))
  await writeFile(path.join(dir, CONFIG_FILENAME), JSON.stringify({ models }), "utf8")
  return dir
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    if (check()) return
    await delay(2)
  }
  assert.fail("the condition never became true")
}

test("the openai list format becomes the remote model ids", async () => {
  resetRemoteModels()
  const payload = {
    object: "list",
    data: [
      { id: "workbuddy/hy4-preview-ioa", object: "model" },
      { id: "workbuddy/deepseek-v4.1-flash", object: "model" },
    ],
  }
  assert.deepEqual(parseRemoteModels(payload), ["workbuddy/hy4-preview-ioa", "workbuddy/deepseek-v4.1-flash"])
  const stub = stubFetch(payload)
  assert.deepEqual(await fetchModels(URI, { fetchImpl: stub.fetchImpl }), [
    "workbuddy/hy4-preview-ioa",
    "workbuddy/deepseek-v4.1-flash",
  ])
  assert.deepEqual(stub.calls, [URI])
  assert.deepEqual(remoteModels(), [], "a plain fetch must not write the cache")
})

test("the request is a plain get that carries a timeout signal", async () => {
  const seen: ModelFetchInit[] = []
  const fetchImpl: ModelFetch = async (_uri, init) => {
    seen.push(init)
    return listed({ data: [{ id: "remote-a" }] })
  }
  await fetchModels(URI, { fetchImpl })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].signal instanceof AbortSignal, true)
  assert.equal(seen[0].headers.accept, "application/json")
})

test("a hung server times out and the last good list stays", async () => {
  await primeWith(["remote-a"])
  const signals: AbortSignal[] = []
  const hanging: ModelFetch = (_uri, init) =>
    new Promise<ModelFetchResponse>((_resolve, reject) => {
      signals.push(init.signal)
      const keepAlive = setTimeout(() => {
        reject(new Error("the abort signal never fired"))
      }, 2_000)
      init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive)
        reject(new Error("aborted"))
      })
    })
  const started = Date.now()
  assert.equal(await refreshModels(URI, { fetchImpl: hanging, timeoutMs: 20 }), undefined)
  assert.equal(Date.now() - started < 2_000, true)
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(remoteModels(), ["remote-a"], "a timeout must not shorten the list")
})

test("a non 2xx answer is a failure and the last good list stays", async () => {
  await expectFailure(stubFetch({ data: [{ id: "remote-b" }] }, false).fetchImpl)
})

test("a body that is not json is a failure and the last good list stays", async () => {
  await expectFailure(async () => ({
    ok: true,
    json: async () => {
      throw new SyntaxError("unexpected token")
    },
  }))
})

test("a payload whose data is not an array is a failure", async () => {
  await expectFailure(stubFetch({ data: "x" }).fetchImpl)
  await expectFailure(stubFetch({ object: "list" }).fetchImpl)
  await expectFailure(stubFetch(null).fetchImpl)
})

test("an empty data array counts as a failure instead of an empty list", async () => {
  await expectFailure(stubFetch({ object: "list", data: [] }).fetchImpl)
  assert.equal(parseRemoteModels({ data: [] }), undefined)
})

test("entries without a usable id are dropped and the rest survive", async () => {
  const payload = { data: [{ id: "keep" }, { id: "" }, { id: "   " }, { id: 5 }, { id: null }, {}, null, { id: " spaced " }] }
  assert.deepEqual(parseRemoteModels(payload), ["keep", "spaced"])
  assert.equal(parseRemoteModels({ data: [{ id: "" }, { id: 5 }] }), undefined)
})

test("a remote list joins the static sources instead of replacing them", async () => {
  const env = { CTRL_MODELS: "env-model" }
  const root = await configRoot(["local-model"])
  try {
    resetRemoteModels()
    const good = stubFetch({ data: [{ id: "remote-a" }] })
    await refreshModels(URI, { fetchImpl: good.fetchImpl })
    const known = knownModels(env, root)
    assert.equal(known[0], MODEL_INHERIT)
    for (const name of ["remote-a", "env-model", "local-model", ...BUILTIN_MODELS, ...MODEL_CHOICES]) {
      assert.equal(known.includes(name), true, `${name} must stay in the list`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
    resetRemoteModels()
  }
})

test("a failed refresh after a good one keeps the remote ids in the known list", async () => {
  const env = { CTRL_MODELS: "env-model" }
  const root = await configRoot(["local-model"])
  try {
    resetRemoteModels()
    const good = stubFetch({ data: [{ id: "remote-a" }] })
    await refreshModels(URI, { fetchImpl: good.fetchImpl })
    assert.equal(knownModels(env, root).includes("remote-a"), true)
    for (const failing of [
      stubFetch({ data: [] }).fetchImpl,
      stubFetch({ data: [{ id: "remote-b" }] }, false).fetchImpl,
      stubFetch({ data: "x" }).fetchImpl,
      async (): Promise<ModelFetchResponse> => ({
        ok: true,
        json: async () => {
          throw new SyntaxError("truncated")
        },
      }),
    ]) {
      assert.equal(await refreshModels(URI, { fetchImpl: failing }), undefined)
      const known = knownModels(env, root)
      assert.equal(known.includes("remote-a"), true, "the last good fetch must survive every later failure")
      assert.equal(known.includes("remote-b"), false, "a failed fetch must not leak a partial list")
      for (const name of ["env-model", "local-model", ...BUILTIN_MODELS]) {
        assert.equal(known.includes(name), true, `${name} must stay in the list`)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
    resetRemoteModels()
  }
})

test("without a single successful fetch the known list is the static sources alone", async () => {
  const env = { CTRL_MODELS: "env-model, other-model" }
  const root = await configRoot(["local-model"])
  try {
    resetRemoteModels()
    const expected = [MODEL_INHERIT, "env-model", "local-model", "other-model", ...BUILTIN_MODELS].sort()
    const known = knownModels(env, root)
    assert.equal(known[0], MODEL_INHERIT)
    assert.deepEqual([...known].sort(), expected)
    for (const failing of [stubFetch({ data: [] }).fetchImpl, stubFetch({ data: "x" }).fetchImpl]) {
      assert.equal(await refreshModels(URI, { fetchImpl: failing }), undefined)
      assert.deepEqual(knownModels(env, root), known, "a failing server must not empty the list")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
    resetRemoteModels()
  }
})

test("reading the known list never waits for a fetch in flight", async () => {
  resetRemoteModels()
  let release: (response: ModelFetchResponse) => void = () => undefined
  const deferred = new Promise<ModelFetchResponse>((resolve) => {
    release = resolve
  })
  const pending = refreshModels(URI, { fetchImpl: () => deferred })
  const started = Date.now()
  const known = knownModels({}, "/nonexistent-ctrl-root")
  const elapsed = Date.now() - started
  assert.equal(Array.isArray(known), true)
  assert.equal(known[0], MODEL_INHERIT)
  assert.equal(elapsed < 100, true, "the known list is a synchronous read")
  assert.equal(Array.isArray(remoteModels()), true)
  assert.equal((remoteModels() as unknown as Record<string, unknown>).then, undefined, "the cache is not a promise")
  assert.equal(known.includes("late-model"), false)
  release({ ok: true, json: async () => ({ data: [{ id: "late-model" }] }) })
  assert.deepEqual(await pending, ["late-model"])
  assert.equal(knownModels({}, "/nonexistent-ctrl-root").includes("late-model"), true)
  resetRemoteModels()
})

test("a concurrent refresh is skipped instead of queued", async () => {
  resetRemoteModels()
  const calls: string[] = []
  let release: (response: ModelFetchResponse) => void = () => undefined
  const deferred = new Promise<ModelFetchResponse>((resolve) => {
    release = resolve
  })
  const fetchImpl: ModelFetch = (uri) => {
    calls.push(uri)
    return deferred
  }
  const first = refreshModels(URI, { fetchImpl })
  assert.equal(await refreshModels(URI, { fetchImpl }), undefined)
  assert.equal(calls.length, 1, "the second call must not stack another request")
  release({ ok: true, json: async () => ({ data: [{ id: "remote-a" }] }) })
  assert.deepEqual(await first, ["remote-a"])
  resetRemoteModels()
})

test("the refresh timer polls on its interval and stops when asked", async () => {
  resetRemoteModels()
  const stub = stubFetch({ data: [{ id: "remote-a" }] })
  let uri = "http://one.test/v1/models"
  startModelRefresh(() => uri, { fetchImpl: stub.fetchImpl, intervalMs: 5 })
  try {
    await waitFor(() => stub.calls.includes("http://one.test/v1/models"))
    uri = "http://two.test/v1/models"
    await waitFor(() => stub.calls.includes("http://two.test/v1/models"))
    assert.deepEqual(remoteModels(), ["remote-a"])
  } finally {
    stopModelRefresh()
  }
  const settled = stub.calls.length
  await delay(25)
  assert.equal(stub.calls.length, settled, "stopModelRefresh must clear the interval")
  assert.equal(MODEL_REFRESH_MS, 5 * 60 * 1000)
  resetRemoteModels()
})

test("a refresh that throws inside the timer never becomes an unhandled rejection", async () => {
  resetRemoteModels()
  const seen: unknown[] = []
  const handler = (error: unknown): void => {
    seen.push(error)
  }
  process.on("unhandledRejection", handler)
  try {
    startModelRefresh(() => URI, {
      intervalMs: 5,
      fetchImpl: async () => {
        throw new Error("connection refused")
      },
    })
    await delay(30)
    assert.deepEqual(seen, [])
    assert.deepEqual(remoteModels(), [])
  } finally {
    stopModelRefresh()
    process.off("unhandledRejection", handler)
    resetRemoteModels()
  }
})

test("the list request carries the llm key only when a key resolves", async () => {
  const seen: ModelFetchInit[] = []
  const fetchImpl: ModelFetch = async (_uri, init) => {
    seen.push(init)
    return listed({ data: [{ id: "remote-a" }] })
  }
  await fetchModels(URI, { fetchImpl, apiKey: () => " k " })
  await fetchModels(URI, { fetchImpl, apiKey: () => undefined })
  await fetchModels(URI, { fetchImpl, apiKey: () => "   " })
  assert.deepEqual(seen[0].headers, { accept: "application/json", authorization: "Bearer k" })
  assert.deepEqual(seen[1].headers, { accept: "application/json" }, "no key means an anonymous request")
  assert.deepEqual(seen[2].headers, { accept: "application/json" }, "a blank key is no key")
})

test("the timer sends the llm key when the models uri sits on the llm base url", async () => {
  resetRemoteModels()
  const stub = stubFetch({ data: [{ id: "remote-a" }] })
  const seen: ModelFetchInit[] = []
  const fetchImpl: ModelFetch = async (uri, init) => {
    seen.push(init)
    return stub.fetchImpl(uri, init)
  }
  startModelRefresh(() => URI, { fetchImpl, intervalMs: 60_000, apiKey: () => "secret", baseUrl: () => "http://llm.test/v1" })
  try {
    await waitFor(() => remoteModels().length === 1)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].headers.authorization, "Bearer secret")
    assert.deepEqual(remoteModels(), ["remote-a"])
  } finally {
    stopModelRefresh()
    resetRemoteModels()
  }
})

test("a models uri on another host is asked anonymously and the key is never looked up", async () => {
  resetRemoteModels()
  const stub = stubFetch({ data: [{ id: "remote-a" }] })
  const seen: ModelFetchInit[] = []
  const fetchImpl: ModelFetch = async (uri, init) => {
    seen.push(init)
    return stub.fetchImpl(uri, init)
  }
  let lookups = 0
  startModelRefresh(() => "http://other.test/v1/models", {
    fetchImpl,
    intervalMs: 60_000,
    apiKey: () => {
      lookups += 1
      return "secret"
    },
    baseUrl: () => "http://llm.test/v1",
  })
  try {
    await waitFor(() => seen.length === 1)
    assert.deepEqual(seen[0].headers, { accept: "application/json" }, "the llm key must not travel to another host")
    assert.equal(lookups, 0)
  } finally {
    stopModelRefresh()
    resetRemoteModels()
  }
})
