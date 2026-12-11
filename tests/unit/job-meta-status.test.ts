import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { delegateInWorktree } from "../../src/jobs/delegate-worktree.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { jobPaths, readJob, readJobMeta, recordDelegateRefs, writeJobMeta } from "../../src/jobs/store.ts"
import { createJobTools, renderJobStatus } from "../../src/jobs/tools.ts"
import { resetSettings, seedSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
let counter = 0

after(async () => {
  resetSettings()
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-job-meta-"))
  scratch.push(dir)
  return dir
}

function nextId(): string {
  counter += 1
  return `20260101T000000Z-meta${String(counter).padStart(2, "0")}`
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

async function seed(
  home: string,
  id: string,
  meta: Partial<Parameters<typeof writeJobMeta>[1]> = {},
): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: "seeded",
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 0,
    ...meta,
  })
  return id
}

test("a worktree job keeps its branch, repo root and usage through meta.json", async () => {
  const home = await makeHome()
  const id = nextId()
  await seed(home, id, {
    worktree: "/scratch/tree",
    branch: "delegate/abc",
    repoRoot: "/scratch/repo",
    usageFrom: 17,
    usage: { calls: 2, promptTokens: 30, completionTokens: 4, cachedTokens: 9, model: "test-model" },
    continuedFrom: "20260101T000000Z-parent0",
  })

  const meta = readJobMeta(home, id)
  assert.ok(meta)
  assert.equal(meta.worktree, "/scratch/tree")
  assert.equal(meta.branch, "delegate/abc")
  assert.equal(meta.repoRoot, "/scratch/repo")
  assert.equal(meta.usageFrom, 17)
  assert.equal(meta.continuedFrom, "20260101T000000Z-parent0")
  assert.deepEqual(meta.usage, {
    calls: 2,
    promptTokens: 30,
    completionTokens: 4,
    cachedTokens: 9,
    model: "test-model",
  })

  const raw = JSON.parse(await readFile(jobPaths(home, id).metaPath, "utf8"))
  assert.deepEqual(Object.keys(raw.usage).sort(), ["cachedTokens", "calls", "completionTokens", "model", "promptTokens"])
})

test("writing a job drops keys outside the whitelist, in both directions", async () => {
  const home = await makeHome()
  const id = nextId()
  await seed(home, id, { branch: "delegate/keep" })
  const file = jobPaths(home, id).metaPath
  const raw = JSON.parse(await readFile(file, "utf8"))
  raw.branch = 42
  raw.repoRoot = ""
  raw.continuedFrom = ""
  raw.usageFrom = -3
  raw.usage = { calls: "3", promptTokens: 7, completionTokens: 1, cachedTokens: 0, junk: "dropped" }
  raw.unknownKey = "dropped"
  await writeFile(file, `${JSON.stringify(raw)}\n`)

  const meta = readJobMeta(home, id)
  assert.ok(meta)
  assert.equal(meta.branch, undefined)
  assert.equal(meta.repoRoot, undefined)
  assert.equal(meta.continuedFrom, undefined)
  assert.equal(meta.usageFrom, undefined)
  assert.deepEqual(meta.usage, { calls: 3, promptTokens: 7, completionTokens: 1, cachedTokens: 0 })
  assert.equal((meta as unknown as Record<string, unknown>).unknownKey, undefined)

  const zeroId = await seed(home, nextId(), {
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
  })
  const written = JSON.parse(await readFile(jobPaths(home, zeroId).metaPath, "utf8"))
  assert.equal(written.usage, undefined, "an all-zero usage is not worth storing")
})

test("an in-place run records neither worktree nor branch nor repo root", async () => {
  const home = await makeHome()
  const id = await seed(home, nextId())
  const isolation = await delegateInWorktree({
    cwd: home,
    task: "只读 看看",
    planner: async (opts) => ({ cwd: opts.cwd, mode: "auto", warnings: [] }),
  })
  assert.ok(!("refused" in isolation))
  const warnings = recordDelegateRefs(home, id, {
    worktree: isolation.worktree,
    branch: isolation.branch,
    repoRoot: isolation.root,
  })
  assert.deepEqual(warnings, [])
  const meta = readJobMeta(home, id)
  assert.ok(meta)
  assert.equal(meta.worktree, undefined)
  assert.equal(meta.branch, undefined)
  assert.equal(meta.repoRoot, undefined)
  const view = readJob(home, id)
  assert.ok(view)
  const text = renderJobStatus(home, view)
  assert.doesNotMatch(text, /^branch:/m)
  assert.doesNotMatch(text, /^worktree:/m)

  const withRefs = recordDelegateRefs(home, id, { worktree: "/w/t", branch: "delegate/z", repoRoot: "/w" })
  assert.deepEqual(withRefs, [])
  const updated = readJobMeta(home, id)
  assert.equal(updated?.branch, "delegate/z")
  assert.equal(updated?.usage, undefined)
})

test("a job written before the new fields still reads and renders", async () => {
  const home = await makeHome()
  const id = nextId()
  const paths = jobPaths(home, id)
  await mkdir(paths.dir, { recursive: true })
  await writeFile(
    paths.metaPath,
    `${JSON.stringify({
      id,
      task: "old job",
      cwd: home,
      model: "test-model",
      thinking: "low",
      startedAt: "2026-01-01T00:00:00.000Z",
      exitedAt: "2026-01-01T00:01:00.000Z",
      code: 0,
      signal: null,
      pid: 1,
    })}\n`,
  )
  const meta = readJobMeta(home, id)
  assert.ok(meta)
  assert.equal(meta.branch, undefined)
  assert.equal(meta.repoRoot, undefined)
  assert.equal(meta.usage, undefined)
  const view = readJob(home, id)
  assert.ok(view)
  assert.equal(view.state, "exited")
  const text = renderJobStatus(home, view)
  assert.match(text, /state: exited/)
  assert.doesNotMatch(text, /^usage:/m)
})

test("job_status names the branch, worktree, orphan reason and usage of a finished job", async () => {
  const home = await makeHome()
  const id = await seed(home, nextId(), {
    exitedAt: "2026-01-01T00:05:00.000Z",
    code: 0,
    worktree: "/scratch/tree",
    branch: "delegate/abc",
    repoRoot: "/scratch/repo",
    orphanReason: "server restarted while the job was running",
    usage: { calls: 3, promptTokens: 1200, completionTokens: 300, cachedTokens: 400, model: "test-model" },
  })
  const view = readJob(home, id)
  assert.ok(view)
  const text = renderJobStatus(home, view)
  assert.match(text, /^branch: delegate\/abc$/m)
  assert.match(text, /^worktree: \/scratch\/tree$/m)
  assert.match(text, /^orphan: server restarted while the job was running$/m)
  assert.match(text, /^usage: calls: 3 {2}tokens: 1500 {2}cached: 400 {2}model: test-model$/m)
})

test("a queued job shows its place in line, alone and in the list", async () => {
  const home = await makeHome()
  seedSettings({ maxWorkers: 0 })
  try {
    const first = await seed(home, nextId(), {
      queuedAt: 1_700_000_000_000,
      startedAt: undefined,
      model: "",
      thinking: "",
    })
    const second = await seed(home, nextId(), {
      queuedAt: 1_700_000_000_001,
      startedAt: undefined,
      model: "",
      thinking: "",
    })
    const runner = new JobRunner({ agentHome: home, piBin: process.execPath, model: "m", thinking: "low" })
    assert.equal(runner.queuePosition(first), 1)
    assert.equal(runner.queuePosition(second), 2)
    assert.equal(runner.queueSize(), 2)

    const tools = createJobTools({ runner, agentHome: home })
    const status = tools.find((tool) => tool.name === "job_status")
    assert.ok(status)

    const single = await status.execute({ id: second }, toolContext(home))
    assert.match(single.output, /^state: queued/m)
    assert.match(single.output, /^queue: #2\/2$/m)

    const list = await status.execute({}, toolContext(home))
    const lines = list.output.split("\n")
    assert.equal(lines.length, 2)
    const byId = new Map(lines.map((line) => [line.split("  ")[0] as string, line]))
    assert.match(byId.get(first) as string, /queue #1\/2/)
    assert.match(byId.get(second) as string, /queue #2\/2/)
  } finally {
    resetSettings()
  }
})
