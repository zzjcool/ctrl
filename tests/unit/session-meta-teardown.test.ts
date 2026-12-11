import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { closeStore, createSession, resolvePaths } from "../../src/engine/log.ts"
import { __resetAgentSessionCacheForTests, openSessionCached } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []
const META_FILE = (home: string): string => path.join(home, "sessions", LOG_ID, "meta.json")
const FLUSH_DEADLINE_MS = 5_000

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
})

async function tempHome(prefix: string): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(home)
  return home
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (existsSync(file)) return true
    if (Date.now() > deadline) return false
    await sleep(20)
  }
}

async function seed(home: string): Promise<void> {
  const session = createSession({ sessionId: LOG_ID, home, cwd: "/w", model: "m/one" })
  session.appendUserMessage("one")
  session.close()
}

test("only the session left open flushes meta again, so a teardown that removes the home cannot race a closed one", async () => {
  const openHome = await tempHome("ctrl-meta-open-")
  const closedHome = await tempHome("ctrl-meta-closed-")
  const evictedHome = await tempHome("ctrl-meta-evicted-")

  await seed(openHome)
  await seed(closedHome)
  await seed(evictedHome)

  const open = createSession({ sessionId: LOG_ID, home: openHome, cwd: "/w", model: "m/one" })
  open.appendUserMessage("two")
  open.appendUserMessage("three")

  const closed = createSession({ sessionId: LOG_ID, home: closedHome, cwd: "/w", model: "m/one" })
  closed.appendUserMessage("two")
  closed.appendUserMessage("three")
  closed.close()

  const evicted = openSessionCached(evictedHome, LOG_ID)
  evicted.appendUserMessage("two")
  evicted.appendUserMessage("three")
  __resetAgentSessionCacheForTests()

  await rm(META_FILE(openHome), { force: true })
  await rm(META_FILE(closedHome), { force: true })
  await rm(META_FILE(evictedHome), { force: true })

  const flushed = await waitForFile(META_FILE(openHome), FLUSH_DEADLINE_MS)
  assert.equal(flushed, true, "a session left open is the clock this test runs on")
  await sleep(50)

  assert.equal(existsSync(META_FILE(closedHome)), false, "a closed session writes no meta after the teardown started")
  assert.equal(
    existsSync(META_FILE(evictedHome)),
    false,
    "a session dropped by the cache reset writes no meta after the teardown started",
  )
})
