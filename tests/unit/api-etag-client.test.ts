import assert from "node:assert/strict"
import { test } from "node:test"

const scope = globalThis as unknown as Record<string, unknown>

scope.document = {
  getElementById: () => null,
  querySelectorAll: () => [],
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  body: { setAttribute: () => undefined, dataset: {}, classList: { toggle: () => undefined } },
  activeElement: null,
}

type HeaderMap = Record<string, string>

interface FetchCall {
  url: string
  init: {
    method?: string
    headers?: HeaderMap
    body?: string
    signal?: unknown
  }
}

interface MockResponse {
  ok: boolean
  status: number
  headers: { get: (name: string) => string | null }
  text: () => Promise<string>
}

const calls: FetchCall[] = []

let handler: (call: FetchCall) => MockResponse | Promise<MockResponse> = () =>
  Promise.reject(new Error("no fetch handler installed"))

scope.fetch = async (url: string, init: FetchCall["init"]) => {
  const call: FetchCall = { url: String(url), init: init ?? {} }
  calls.push(call)
  return handler(call)
}

function response(status: number, body: unknown, etag?: string, options: { onText?: () => void } = {}): MockResponse {
  const headers = etag === undefined ? {} : { etag }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => {
        const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase())
        return found === undefined ? null : (headers[found as keyof typeof headers] ?? null)
      },
    },
    text: async () => {
      options.onText?.()
      if (body === undefined) return ""
      return typeof body === "string" ? body : JSON.stringify(body)
    },
  }
}

function headerOf(call: FetchCall, name: string): string | undefined {
  const headers = call.init.headers ?? {}
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase())
  return found === undefined ? undefined : headers[found]
}

await import(new URL("../../src/web/public/api.js", import.meta.url).href)
const apiModule = await import(new URL("../../src/web/public/api.js", import.meta.url).href)
const api = apiModule as unknown as {
  request: (path: string, options?: Record<string, unknown>) => Promise<any>
  clearRequestCache: () => void
  GET_CACHE_LIMIT: number
}

function reset(): void {
  api.clearRequestCache()
  calls.length = 0
}

test("GET caches ETag data and a 304 returns the cached object without reading the body", async () => {
  reset()
  let reads = 0
  let second = 0
  handler = (call) => {
    if (call.url === "/etag/basic" && headerOf(call, "if-none-match") === undefined) {
      return response(200, { items: [{ id: "a" }], nested: { value: 1 } }, '"v1"', { onText: () => (reads += 1) })
    }
    if (call.url === "/etag/basic" && headerOf(call, "if-none-match") === '"v1"') {
      return response(304, undefined, '"v1"', { onText: () => (second += 1) })
    }
    return response(500, { error: "unexpected" })
  }
  const first = await api.request("/etag/basic")
  assert.deepEqual(first, { items: [{ id: "a" }], nested: { value: 1 } })
  assert.equal(reads, 1)
  assert.equal(Object.isFrozen(first), true)
  assert.equal(Object.isFrozen(first.items), true)
  const hit = await api.request("/etag/basic")
  assert.equal(hit, first)
  assert.equal(second, 0)
  assert.equal(calls.length, 2)
  assert.equal(headerOf(calls[1] as FetchCall, "accept"), "application/json")
  assert.equal(headerOf(calls[1] as FetchCall, "if-none-match"), '"v1"')
})

test("a changed ETag replaces the cached body and the next conditional request uses the new tag", async () => {
  reset()
  handler = (call) => {
    const tag = headerOf(call, "if-none-match")
    if (call.url !== "/etag/change") return response(500, { error: "unexpected" })
    if (tag === undefined) return response(200, { version: 1 }, '"v1"')
    if (tag === '"v1"') return response(200, { version: 2 }, '"v2"')
    if (tag === '"v2"') return response(304, undefined, '"v2"')
    return response(500, { error: "unexpected tag" })
  }
  assert.deepEqual(await api.request("/etag/change"), { version: 1 })
  assert.deepEqual(await api.request("/etag/change"), { version: 2 })
  assert.equal(headerOf(calls[1] as FetchCall, "if-none-match"), '"v1"')
  const third = await api.request("/etag/change")
  assert.deepEqual(third, { version: 2 })
  assert.equal(headerOf(calls[2] as FetchCall, "if-none-match"), '"v2"')
})

test("a 304 without a cached entry retries once without conditional headers", async () => {
  reset()
  handler = (call) => {
    if (call.url !== "/etag/nocache") return response(500, { error: "unexpected" })
    if (calls.length === 1) return response(304, undefined)
    assert.equal(headerOf(call, "if-none-match"), undefined)
    return response(200, { recovered: true })
  }
  const data = await api.request("/etag/nocache")
  assert.deepEqual(data, { recovered: true })
  assert.equal(calls.length, 2)
  assert.equal(headerOf(calls[0] as FetchCall, "if-none-match"), undefined)
  assert.equal(headerOf(calls[1] as FetchCall, "if-none-match"), undefined)
})

test("two 304 replies without a cached entry do not loop forever", async () => {
  reset()
  handler = (call) => {
    if (call.url === "/etag/always304") return response(304, undefined)
    return response(500, { error: "unexpected" })
  }
  await assert.rejects(
    () => api.request("/etag/always304"),
    (error: { status?: number }) => error.status === 304,
  )
  assert.equal(calls.length, 2)
})

test("non-GET requests neither read nor write the cache and never clear it", async () => {
  reset()
  handler = (call) => {
    if (call.url === "/etag/resource") {
      const tag = headerOf(call, "if-none-match")
      if (call.init.method === "POST") return response(200, { saved: true }, '"post-tag"')
      if (tag === '"v1"') return response(304, undefined, '"v1"')
      return response(200, { version: 1 }, '"v1"')
    }
    if (call.url === "/etag/only-post") {
      if (call.init.method === "POST") return response(200, { ok: true }, '"p1"')
      return response(200, { version: 1 })
    }
    return response(500, { error: "unexpected" })
  }
  assert.deepEqual(await api.request("/etag/resource"), { version: 1 })
  const posted = await api.request("/etag/resource", { method: "POST", body: { name: "x" } })
  assert.deepEqual(posted, { saved: true })
  const postCall = calls[1] as FetchCall
  assert.equal(headerOf(postCall, "if-none-match"), undefined)
  assert.equal(headerOf(postCall, "content-type"), "application/json")
  assert.equal(postCall.init.body, JSON.stringify({ name: "x" }))
  assert.deepEqual(await api.request("/etag/resource"), { version: 1 })
  assert.equal(headerOf(calls[2] as FetchCall, "if-none-match"), '"v1"')
  assert.deepEqual(await api.request("/etag/only-post", { method: "POST", body: {} }), { ok: true })
  assert.deepEqual(await api.request("/etag/only-post"), { version: 1 })
  assert.equal(headerOf(calls[4] as FetchCall, "if-none-match"), undefined)
})

test("the GET cache is an LRU capped at the configured limit", async () => {
  reset()
  assert.equal(api.GET_CACHE_LIMIT, 80)
  handler = (call) => {
    const match = /^\/etag\/lru\/(\d+)$/.exec(call.url)
    if (match === null) return response(500, { error: "unexpected" })
    const id = Number(match[1])
    const tag = `"e${id}"`
    if (headerOf(call, "if-none-match") === tag) return response(304, undefined, tag)
    return response(200, { id }, tag)
  }
  for (let index = 0; index < api.GET_CACHE_LIMIT; index += 1) {
    assert.deepEqual(await api.request(`/etag/lru/${index}`), { id: index })
  }
  assert.deepEqual(await api.request("/etag/lru/0"), { id: 0 })
  assert.equal(headerOf(calls.at(-1) as FetchCall, "if-none-match"), '"e0"')
  assert.deepEqual(await api.request(`/etag/lru/${api.GET_CACHE_LIMIT}`), { id: api.GET_CACHE_LIMIT })
  assert.equal(calls.at(-1)?.url, "/etag/lru/80")
  calls.length = 0
  assert.deepEqual(await api.request("/etag/lru/1"), { id: 1 })
  assert.equal(headerOf(calls[0] as FetchCall, "if-none-match"), undefined)
  calls.length = 0
  assert.deepEqual(await api.request("/etag/lru/0"), { id: 0 })
  assert.equal(headerOf(calls[0] as FetchCall, "if-none-match"), '"e0"')
})

test("a 401 clears every cached GET so another user cannot receive stale data", async () => {
  reset()
  handler = (call) => {
    if (call.url !== "/etag/secure") return response(500, { error: "unexpected" })
    const tag = headerOf(call, "if-none-match")
    if (calls.length === 1) return response(200, { secret: "user-1" }, '"u1"')
    if (tag === '"u1"') return response(401, { error: "请先解锁" })
    if (tag === undefined && calls.length === 3) return response(200, { secret: "user-2" }, '"u2"')
    return response(500, { error: "unexpected flow" })
  }
  assert.deepEqual(await api.request("/etag/secure"), { secret: "user-1" })
  await assert.rejects(
    () => api.request("/etag/secure"),
    (error: { status?: number }) => error.status === 401,
  )
  assert.equal(headerOf(calls[1] as FetchCall, "if-none-match"), '"u1"')
  assert.deepEqual(await api.request("/etag/secure"), { secret: "user-2" })
  assert.equal(headerOf(calls[2] as FetchCall, "if-none-match"), undefined)
})
