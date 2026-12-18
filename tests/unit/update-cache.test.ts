import assert from "node:assert/strict"
import { mkdtemp, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { beforeEach, test } from "node:test"
import {
  __expireUpdateCacheForTests,
  __resetUpdateCacheForTests,
  applyUpdate,
  checkForUpdate,
  invalidateUpdateCache,
  UpdateError,
} from "../../src/release/update.ts"
import { rmTree } from "../support/scratch.ts"

function releaseResponse(tag: string, status = 200): Response {
  const body =
    status === 200
      ? JSON.stringify({ tag_name: tag, html_url: `https://example.test/${tag}`, body: "notes", assets: [] })
      : "upstream failure"
  return new Response(body, { status, headers: { "content-type": "application/json" } })
}

function makeFetch(run: () => Promise<Response>): typeof fetch {
  return (async () => await run()) as unknown as typeof fetch
}

function envFor(suffix: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { CTRL_HOME: path.join(tmpdir(), `ctrl-update-cache-${suffix}`), CTRL_RELEASE_REPO: "owner/repo", ...extra }
}

beforeEach(() => {
  __resetUpdateCacheForTests()
})

test("a successful update check is cached until the TTL expires", async () => {
  let calls = 0
  const fetchImpl = makeFetch(async () => {
    calls += 1
    return releaseResponse("v0.2.0")
  })
  const env = envFor("ttl")
  const first = await checkForUpdate(env, fetchImpl)
  assert.equal(first.latest, "0.2.0")
  assert.equal(first.updateAvailable, true)
  const second = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 1, "the second read answered from the cache")
  assert.deepEqual(second, first)
  __expireUpdateCacheForTests()
  const third = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 2, "an expired entry asks github again")
  assert.deepEqual(third, first)
})

test("concurrent update checks share one in-flight request", async () => {
  let calls = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const fetchImpl = makeFetch(async () => {
    calls += 1
    await gate
    return releaseResponse("v0.3.0")
  })
  const env = envFor("coalesce")
  const pending = Array.from({ length: 5 }, () => checkForUpdate(env, fetchImpl))
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 1, "five callers coalesced into one github read")
  release()
  const results = await Promise.all(pending)
  assert.equal(calls, 1)
  for (const result of results) assert.equal(result.latest, "0.3.0")
  const after = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 1, "the coalesced result is cached afterwards")
  assert.equal(after.latest, "0.3.0")
})

test("the cache key follows repo, home, installed state and github token", async () => {
  let calls = 0
  const fetchImpl = makeFetch(async () => {
    calls += 1
    return releaseResponse("v0.4.0")
  })
  const base = envFor("keys", { GITHUB_TOKEN: "token-a" })
  await checkForUpdate(base, fetchImpl)
  await checkForUpdate(base, fetchImpl)
  assert.equal(calls, 1)
  await checkForUpdate({ ...base, GITHUB_TOKEN: "token-b" }, fetchImpl)
  assert.equal(calls, 2, "a different token cannot reuse the cached answer")
  await checkForUpdate({ ...base, GH_TOKEN: "fallback", GITHUB_TOKEN: "" }, fetchImpl)
  assert.equal(calls, 3, "the effective token is part of the key")
  await checkForUpdate({ ...base, CTRL_RELEASE_REPO: "other/repo" }, fetchImpl)
  assert.equal(calls, 4, "a different repo cannot reuse the cached answer")
  await checkForUpdate({ ...base, CTRL_HOME: path.join(tmpdir(), "ctrl-update-cache-other") }, fetchImpl)
  assert.equal(calls, 5, "a different install home cannot reuse the cached answer")

  const home = await mkdtemp(path.join(tmpdir(), "ctrl-update-installed-"))
  try {
    const env = { CTRL_HOME: home, CTRL_RELEASE_REPO: "owner/repo" }
    await checkForUpdate(env, fetchImpl)
    assert.equal(calls, 6)
    await checkForUpdate(env, fetchImpl)
    assert.equal(calls, 6)
    const root = path.resolve(new URL("../..", import.meta.url).pathname)
    await symlink(root, path.join(home, "current"))
    await checkForUpdate(env, fetchImpl)
    assert.equal(calls, 7, "installed state is part of the key")
  } finally {
    await rmTree(home)
  }
})

test("different fetch implementations never share a cached answer", async () => {
  let firstCalls = 0
  let secondCalls = 0
  const firstFetch = makeFetch(async () => {
    firstCalls += 1
    return releaseResponse("v0.5.0")
  })
  const secondFetch = makeFetch(async () => {
    secondCalls += 1
    return releaseResponse("v0.6.0")
  })
  const env = envFor("impl")
  const first = await checkForUpdate(env, firstFetch)
  const second = await checkForUpdate(env, secondFetch)
  assert.equal(first.latest, "0.5.0")
  assert.equal(second.latest, "0.6.0")
  assert.equal(firstCalls, 1)
  assert.equal(secondCalls, 1)
  await checkForUpdate(env, firstFetch)
  await checkForUpdate(env, secondFetch)
  assert.equal(firstCalls, 1)
  assert.equal(secondCalls, 1)
})

test("a failed check coalesces in flight, clears pending and recovers on the next call", async () => {
  let fail = true
  let calls = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const fetchImpl = makeFetch(async () => {
    calls += 1
    await gate
    return fail ? releaseResponse("v0.7.0", 500) : releaseResponse("v0.7.0")
  })
  const env = envFor("failure")
  const pending = [checkForUpdate(env, fetchImpl), checkForUpdate(env, fetchImpl)]
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 1)
  release()
  const failed = await Promise.all(pending)
  for (const result of failed) {
    assert.equal(result.latest, null)
    assert.equal(result.error, "github releases answered 500")
    assert.equal(result.updateAvailable, false)
  }
  const cachedFailure = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 1, "a failure is cached briefly so the hot path does not hit github again")
  assert.equal(cachedFailure.error, "github releases answered 500")
  __expireUpdateCacheForTests()
  fail = false
  const recovered = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 2, "the failure cache expires and the next call recovers")
  assert.equal(recovered.error, undefined)
  assert.equal(recovered.latest, "0.7.0")
  const cached = await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 2)
  assert.equal(cached.latest, "0.7.0")
})

test("a rejected or timed-out fetch keeps its error semantics and is retried", async () => {
  let calls = 0
  const fetchImpl = makeFetch(async () => {
    calls += 1
    throw new Error("The operation was aborted due to timeout")
  })
  const env = envFor("timeout")
  const first = await checkForUpdate(env, fetchImpl)
  assert.match(String(first.error), /timeout/)
  assert.equal(first.latest, null)
  const second = await checkForUpdate(env, fetchImpl)
  assert.match(String(second.error), /timeout/)
  assert.equal(calls, 1, "a timeout is cached briefly")
  __expireUpdateCacheForTests()
  const third = await checkForUpdate(env, fetchImpl)
  assert.match(String(third.error), /timeout/)
  assert.equal(calls, 2, "after expiry a timeout is retried")
})

test("invalidation forces the next update check to ask github and applyUpdate keeps its status errors", async () => {
  let calls = 0
  const fetchImpl = makeFetch(async () => {
    calls += 1
    return releaseResponse("v0.8.0")
  })
  const env = envFor("invalidate")
  await checkForUpdate(env, fetchImpl)
  await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 1)
  invalidateUpdateCache()
  await checkForUpdate(env, fetchImpl)
  assert.equal(calls, 2)
  await assert.rejects(
    () => applyUpdate(env, fetchImpl),
    (error: unknown) => error instanceof UpdateError && error.status === 409,
  )
  assert.equal(calls, 2, "a refused apply does not fetch or invalidate anything")
})
