import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { jobPaths, jobsDir } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

const JOB_ID = "20261130T000000Z-aa0001"

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return { lines, restore: () => (process.stderr.write = original) }
}

function brokenDb(): never {
  throw new Error("SQLITE_CORRUPT: database disk image is malformed")
}

const unreadableCursors = { prepare: () => ({ get: brokenDb }) }

function context(memory: () => unknown): AppContext {
  return {
    jobs: { liveJobIds: () => new Set<string>() },
    liveJobs: { jobs: () => [] as string[] },
    memory: { handle: memory },
  } as unknown as AppContext
}

function jobView(): JobView {
  return {
    id: JOB_ID,
    task: "count the files",
    cwd: "/w",
    model: "fake-model",
    thinking: "max",
    pid: 1,
    startedAt: new Date().toISOString(),
    state: "exited",
    elapsedMs: 0,
  }
}

test("an unreadable memory database names itself and leaves every count unknown", () => {
  const captured = captureStderr()
  let counts
  try {
    counts = readCounts(
      context(() => {
        throw new Error("EACCES: permission denied, open memory.db")
      }),
    )
  } finally {
    captured.restore()
  }
  for (const key of ["focus", "changes", "memories"] as const) {
    assert.deepEqual(counts[key], { count: null, known: false }, `${key} stays unknown, so the rail paints a dash`)
  }
  const said = captured.lines.join("")
  assert.match(said, /ctrl: the memory database unavailable: EACCES: permission denied/, "the trace says which read failed")
})

test("each unreadable count names its own source, not a shared one", () => {
  const captured = captureStderr()
  let counts
  try {
    counts = readCounts(context(() => unreadableCursors))
  } finally {
    captured.restore()
  }
  for (const key of ["focus", "changes", "memories"] as const) {
    assert.deepEqual(counts[key], { count: null, known: false }, `${key} keeps the unknown shape`)
  }
  const said = captured.lines.join("")
  for (const what of ["the focus count", "the changes count", "the memories count"]) {
    assert.match(said, new RegExp(`ctrl: ${what} unavailable: SQLITE_CORRUPT`), `${what} must be locatable on its own`)
  }
})

test("readable counts write nothing to stderr", async () => {
  const home = await scratchDir("ctrl-counts-ok-")
  const db = openMemoryDb(memoryDbPath(home))
  const captured = captureStderr()
  let counts
  try {
    counts = readCounts(context(() => db))
  } finally {
    captured.restore()
    db.close()
  }
  for (const key of ["focus", "changes", "memories"] as const) {
    assert.deepEqual(counts[key], { count: 0, known: true }, `${key} was measured from an empty database`)
  }
  assert.deepEqual(captured.lines, [], "a healthy read says nothing")
})

test("an unreadable log stamp stays empty and names the job on stderr", async () => {
  const home = await scratchDir("ctrl-stamp-bad-")
  await writeFile(jobsDir(home), "not a directory\n", "utf8")
  const captured = captureStderr()
  let summary: Record<string, unknown>
  try {
    summary = jobSummary(jobView(), home)
  } finally {
    captured.restore()
  }
  assert.equal(summary.output, "", "an unreadable log stamp still leaves the summary with an empty tail")
  assert.equal(summary.lastLine, "")
  assert.match(
    captured.lines.join(""),
    new RegExp(`ctrl: the log stamp for ${JOB_ID} unavailable: ENOTDIR`),
    "the trace names the job whose stamp could not be read",
  )
})

test("a readable log stamp writes nothing to stderr", async () => {
  const home = await scratchDir("ctrl-stamp-ok-")
  await mkdir(path.dirname(jobPaths(home, JOB_ID).logPath), { recursive: true })
  await writeFile(jobPaths(home, JOB_ID).logPath, "line one\nline two\n", "utf8")
  const captured = captureStderr()
  let summary: Record<string, unknown>
  try {
    summary = jobSummary(jobView(), home)
  } finally {
    captured.restore()
  }
  assert.match(String(summary.output), /line two/)
  assert.deepEqual(captured.lines, [], "a healthy stamp says nothing")
})
