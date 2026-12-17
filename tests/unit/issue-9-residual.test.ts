import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { executeTool } from "../../src/engine/tools.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { createJobPaths, jobsDir } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { rmTreeSync } from "../support/scratch.ts"

const scratch: string[] = []

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

function ctx(cwd: string, maxOutputChars = 8_000): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars }
}

after(() => {
  for (const dir of scratch.splice(0)) rmTreeSync(dir)
})

test("executeTool truncateMode head-tail keeps the head metadata and the tail conclusion", async () => {
  const head = "HEAD-METADATA: job 20260101T000000Z-aaaaaa state=exited\n"
  const body = "x".repeat(40_000)
  const tail = "\nTAIL-CONCLUSION: all four gates are green\n"
  const result = await executeTool(
    {
      name: "long-output",
      description: "a job log with a long middle",
      parameters: { type: "object", properties: {} },
      truncateMode: "head-tail",
      execute: async () => ({ ok: true, output: `${head}${body}${tail}` }),
    },
    {},
    ctx("/w", 800),
  )
  assert.equal(result.ok, true)
  assert.ok(result.output.startsWith("HEAD-METADATA"), "the head metadata survives")
  assert.ok(result.output.trimEnd().endsWith("all four gates are green"), "the tail conclusion survives")
  assert.match(result.output, /\.\.\. \[truncated \d+ chars\] \.\.\./, "the omission marker names how much was dropped")
  assert.ok(result.output.length <= 1_200, "the marker does not blow the budget")
})

test("executeTool defaults to the head mode when a spec sets no truncateMode", async () => {
  const result = await executeTool(
    {
      name: "long-output-default",
      description: "a job log with a long middle",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ ok: true, output: `HEAD-KEPT\n${"y".repeat(40_000)}\nTAIL-DROPPED` }),
    },
    {},
    ctx("/w", 400),
  )
  assert.ok(result.output.startsWith("HEAD-KEPT"), "the head is what the default keeps")
  assert.ok(!result.output.includes("TAIL-DROPPED"), "the default still cuts the tail")
  assert.match(result.output, /\.\.\. \[truncated \d+ chars\]$/)
})

test("executeTool truncateMode tail keeps only the end", async () => {
  const result = await executeTool(
    {
      name: "long-output-tail",
      description: "a log whose end matters",
      parameters: { type: "object", properties: {} },
      truncateMode: "tail",
      execute: async () => ({ ok: true, output: `HEAD-DROPPED\n${"z".repeat(40_000)}\nTAIL-KEPT` }),
    },
    {},
    ctx("/w", 400),
  )
  assert.ok(result.output.trimEnd().endsWith("TAIL-KEPT"), "the tail survives")
  assert.ok(!result.output.includes("HEAD-DROPPED"), "the head is gone")
  assert.match(result.output, /^\.\.\. \[truncated \d+ chars\]/)
})

test("job_status declares the head-tail truncation mode", () => {
  const db = openMemoryDb(":memory:")
  const home = scratchDir("ctrl-issue9-tools-")
  try {
    const tools = createJobTools({ runner: { focusMaxPerFocus: 1 } as unknown as JobRunner, agentHome: home, db })
    const status = tools.find((tool) => tool.name === "job_status")
    assert.ok(status, "job_status is missing")
    assert.equal(status.truncateMode, "head-tail", "the tail of a worker log is the conclusion")
  } finally {
    db.close()
  }
})

test("createJobPaths retries an EEXIST id instead of giving up", () => {
  const home = scratchDir("ctrl-issue9-paths-")
  const fixed = new Date("2026-11-30T10:00:00Z")
  const taken = ["20261130T100000Z-retry1", "20261130T100000Z-retry2"]
  for (const id of taken) mkdirSync(path.join(jobsDir(home), id), { recursive: true })
  const ids = [...taken, "20261130T100000Z-retry3"]
  let cursor = 0
  const paths = createJobPaths(home, fixed, () => {
    const id = ids[cursor]
    cursor += 1
    assert.ok(id !== undefined, "the allocator ran out of ids")
    return id
  })
  assert.equal(paths.id, "20261130T100000Z-retry3", "the third attempt wins")
  assert.equal(cursor, 3, "both collisions were retried")
  assert.ok(statSync(paths.dir).isDirectory(), "the winner owns the directory")
  assert.throws(
    () => createJobPaths(home, fixed, () => "20261130T100000Z-retry1"),
    /could not allocate a job id/,
    "eight collisions give the friendly error, not a raw EEXIST",
  )
})

