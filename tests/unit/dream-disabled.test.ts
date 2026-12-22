import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { agentHome, ensureAgent } from "../../src/server/agents.ts"
import { startServer } from "../../src/server/server.ts"
import { SETTING_SPECS } from "../../src/settings/registry.ts"
import { startFakeLlm } from "../support/fake-llm.ts"
import { rmTree } from "../support/scratch.ts"

function withDb<T>(home: string, read: (db: ReturnType<typeof openMemoryDb>) => T): T {
  const db = openMemoryDb(memoryDbPath(home))
  try {
    return read(db)
  } finally {
    db.close()
  }
}

async function waitFor(what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await ready()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}

function seedStaleRaw(home: string): void {
  const stale = new Date(Date.now() - 4 * 3_600_000).toISOString()
  withDb(home, (db) => {
    for (const text of ["deploy runs npm run deploy from /srv/app on port 8080", "the cache TTL is 300 seconds"]) {
      addMemory(db, { text })
    }
    db.prepare("UPDATE memories SET created_at = ? WHERE state = 'raw'").run(stale)
  })
}

function serverEnv(fakeUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PI_DURABLE_API_KEY: "dream-disabled-key",
    PI_DURABLE_BASE_URL: fakeUrl,
    PI_DURABLE_MODEL: "fake-model",
  }
}

test("the default server does not start dream automatically", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-disabled-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-dream-disabled-work-"))
  const fake = await startFakeLlm()
  let running: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    ensureAgent({ root, name: "manual", cwd: workspace, model: "fake-model" })
    const home = agentHome(root, "manual")
    const profile = path.join(home, "profile.md")
    const agentsMd = path.join(home, "AGENTS.md")
    const profileBefore = "# profile\n\nseeded profile\n"
    const agentsBefore = "# agents\n\nseeded agents\n"
    writeFileSync(profile, profileBefore, "utf8")
    writeFileSync(agentsMd, agentsBefore, "utf8")
    seedStaleRaw(home)
    fake.push({ content: "nothing worth changing" })
    running = await startServer({
      root,
      agent: "manual",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dreamIdleMs: 1,
      dreamIntervalMs: 50,
      scheduler: { enabled: false },
      selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
      env: serverEnv(fake.url),
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(fake.requests, 0, "the default server sends no dream LLM request")
    assert.equal(
      withDb(home, (db) => Number(db.prepare("SELECT count(*) AS n FROM compaction_runs").get()?.n ?? 0)),
      0,
      "the default server records no compaction run",
    )
    assert.equal(
      withDb(home, (db) => Number(db.prepare("SELECT count(*) AS n FROM usage WHERE kind = 'compaction'").get()?.n ?? 0)),
      0,
      "the default server records no compaction usage",
    )
    assert.equal(readFileSync(profile, "utf8"), profileBefore, "profile.md is untouched")
    assert.equal(readFileSync(agentsMd, "utf8"), agentsBefore, "AGENTS.md is untouched")
  } finally {
    await running?.close()
    await fake.close()
    await rmTree(root)
    await rmTree(workspace)
  }
})

test("dream true still runs the background compaction pass", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-dream-enabled-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-dream-enabled-work-"))
  const fake = await startFakeLlm()
  let running: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    ensureAgent({ root, name: "automatic", cwd: workspace, model: "fake-model" })
    const home = agentHome(root, "automatic")
    seedStaleRaw(home)
    fake.push({ content: "nothing worth changing" })
    running = await startServer({
      root,
      agent: "automatic",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: true,
      dreamIdleMs: 1,
      dreamIntervalMs: 50,
      scheduler: { enabled: false },
      selfEdit: { repoRoot: workspace, verifyCommands: ["true"] },
      env: serverEnv(fake.url),
    })
    await waitFor("the background pass to finish", () =>
      withDb(home, (db) => {
        const rows = db.prepare("SELECT stopped FROM compaction_runs").all() as Array<Record<string, unknown>>
        return rows.length === 1 && String(rows[0]?.stopped) !== "running"
      }),
    )
    const run = withDb(home, (db) => db.prepare("SELECT stopped, rounds FROM compaction_runs").get()) as
      | Record<string, unknown>
      | undefined
    assert.equal(run?.stopped, "no-progress")
    assert.equal(Number(run?.rounds), 1)
    const usage = withDb(home, (db) =>
      db.prepare("SELECT count(*) AS n FROM usage WHERE kind = 'compaction'").get(),
    ) as Record<string, unknown> | undefined
    assert.equal(Number(usage?.n), 1)
  } finally {
    await running?.close()
    await fake.close()
    await rmTree(root)
    await rmTree(workspace)
  }
})

test("the dream settings explain that automatic dream is off by default", () => {
  const expected =
    "默认仅手动：自动 dream 已默认关闭；POST /api/compaction force 与 ctrl compaction 仍可按需手动运行"
  for (const key of ["dreamIdleMinutes", "dreamModel", "dreamEffort"]) {
    const spec = SETTING_SPECS.find((entry) => entry.key === key)
    assert.ok(spec !== undefined, `${key} exists`)
    assert.ok(spec.notes.includes(expected), `${key} notes explain the manual-only default`)
  }
})
