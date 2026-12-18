import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { writeJobMeta } from "../../src/jobs/store.ts"
import {
  __resetHotCacheForTests,
  cachedHot,
  cachedHotSync,
  cachedJobsByFocus,
  invalidateHotCache,
  jobsMetaSignature,
  listJobsCached,
  memorySignature,
  sessionSignature,
} from "../../src/server/hot-cache.ts"
import { rmTree } from "../support/scratch.ts"

test("cachedHot coalesces concurrent loads and answers later reads from the cache", async () => {
  __resetHotCacheForTests()
  const owner = {}
  let loads = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const load = async (): Promise<{ value: number }> => {
    loads += 1
    await gate
    return { value: 42 }
  }
  const pending = [cachedHot(owner, "coalesce", load), cachedHot(owner, "coalesce", load), cachedHot(owner, "coalesce", load)]
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(loads, 1)
  release()
  const results = await Promise.all(pending)
  assert.equal(loads, 1)
  for (const result of results) assert.deepEqual(result, { value: 42 })
  const after = await cachedHot(owner, "coalesce", load)
  assert.deepEqual(after, { value: 42 })
  assert.equal(loads, 1)
})

test("cachedHot expires entries, clears on invalidation and keeps owners apart", async () => {
  __resetHotCacheForTests()
  const first = {}
  const second = {}
  let loads = 0
  const load = (): number => {
    loads += 1
    return loads
  }
  assert.equal(await cachedHot(first, "short", load, 10), 1)
  assert.equal(await cachedHot(first, "short", load, 10), 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(await cachedHot(first, "short", load, 10), 2)
  assert.equal(await cachedHot(second, "short", load, 10), 3)
  invalidateHotCache()
  assert.equal(await cachedHot(first, "short", load, 10), 4)
  assert.equal(cachedHotSync(first, "sync", load), 5)
  assert.equal(cachedHotSync(first, "sync", load), 5)
  invalidateHotCache()
  assert.equal(cachedHotSync(first, "sync", load), 6)
  assert.equal(await cachedHot(first, undefined, load), 7)
  assert.equal(await cachedHot(first, undefined, load), 8)
})

test("memorySignature catches writes on the same connection and from another connection", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-hot-memory-"))
  const file = path.join(dir, "memory.db")
  const first = new DatabaseSync(file)
  const second = new DatabaseSync(file)
  try {
    first.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)")
    const before = memorySignature(first)
    assert.ok(before !== undefined)
    assert.equal(memorySignature(first), before)
    first.prepare("INSERT INTO sample(id, value) VALUES (?, ?)").run(1, "a")
    const sameConnection = memorySignature(first)
    assert.notEqual(sameConnection, before)
    second.prepare("INSERT INTO sample(id, value) VALUES (?, ?)").run(2, "b")
    const otherConnection = memorySignature(first)
    assert.notEqual(otherConnection, sameConnection)
    assert.notEqual(otherConnection, before)
  } finally {
    first.close()
    second.close()
    await rmTree(dir)
  }
})

test("job signatures and cached scans follow new metadata immediately", async () => {
  __resetHotCacheForTests()
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-hot-jobs-"))
  try {
    const first = "20260101T000000Z-aaaaaa"
    const second = "20260101T000001Z-bbbbbb"
    writeJobMeta(home, {
      id: first,
      task: "first",
      cwd: home,
      model: "",
      thinking: "low",
      pid: 0,
      startedAt: "2026-01-01T00:00:00.000Z",
      focusId: "foc-one",
    })
    const firstSignature = jobsMetaSignature(home)
    assert.ok(firstSignature !== undefined)
    assert.equal(jobsMetaSignature(home), firstSignature)
    assert.equal(listJobsCached(home, { limit: 10 }).length, 1)
    assert.equal(listJobsCached(home, { limit: 10 }).length, 1)
    assert.deepEqual([...(cachedJobsByFocus(home).get("foc-one") ?? [])].map((job) => job.id), [first])

    writeJobMeta(home, {
      id: second,
      task: "second",
      cwd: home,
      model: "",
      thinking: "low",
      pid: 0,
      startedAt: "2026-01-01T00:00:01.000Z",
    })
    const secondSignature = jobsMetaSignature(home)
    assert.notEqual(secondSignature, firstSignature)
    assert.equal(listJobsCached(home, { limit: 10 }).length, 2, "a new job meta misses the cached list")
    assert.equal(jobsMetaSignature(home), secondSignature)

    writeJobMeta(home, {
      id: first,
      task: "first",
      cwd: home,
      model: "",
      thinking: "low",
      pid: 0,
      startedAt: "2026-01-01T00:00:00.000Z",
      exitedAt: "2026-01-01T00:00:02.000Z",
      code: 0,
      focusId: "foc-one",
    })
    assert.notEqual(jobsMetaSignature(home), secondSignature, "a state change rewrites meta and moves the signature")
    const updated = listJobsCached(home, { limit: 10 }).find((job) => job.id === first)
    assert.equal(updated?.state, "exited")
  } finally {
    await rmTree(home)
  }
})

test("sessionSignature moves when the session log changes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-hot-session-"))
  try {
    const events = path.join(home, "sessions", "main", "events.jsonl")
    await mkdir(path.dirname(events), { recursive: true })
    await writeFile(events, "{\"seq\":0}\n", "utf8")
    const before = sessionSignature(home, "main")
    assert.ok(before !== undefined)
    assert.equal(sessionSignature(home, "main"), before)
    await writeFile(events, "{\"seq\":0}\n{\"seq\":1}\n", "utf8")
    const after = sessionSignature(home, "main")
    assert.notEqual(after, before)
  } finally {
    await rmTree(home)
  }
})
