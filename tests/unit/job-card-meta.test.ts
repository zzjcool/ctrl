import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { readJob, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobView } from "../../src/jobs/store.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function summaryOf(extra: Partial<JobMeta>): Promise<Record<string, unknown>> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-card-meta-"))
  dirs.push(home)
  const id = extra.id ?? "20261214T040000Z-card01"
  const meta: JobMeta = {
    id,
    task: "修登录",
    cwd: home,
    model: "",
    thinking: "low",
    pid: 0,
    startedAt: "2026-12-14T04:00:00.000Z",
    ...extra,
  }
  writeJobMeta(home, meta)
  const view = readJob(home, id)
  assert.ok(view !== undefined, "the job meta the test wrote must read back")
  return jobSummary(view as JobView)
}

test("the jobs reply names the model, role, branch and token count a card prints", async () => {
  const summary = await summaryOf({
    model: "workbuddy/deepseek-v4.1-flash",
    role: "builder",
    branch: "delegate/20261214T044224Z-ffa7c5",
    usage: { calls: 2, promptTokens: 900, completionTokens: 500, cachedTokens: 3_000 },
  })
  assert.equal(summary.model, "workbuddy/deepseek-v4.1-flash", "the model the card's meta line prints")
  assert.equal(summary.role, "builder", "the role the card's meta line prints")
  assert.equal(summary.branch, "delegate/20261214T044224Z-ffa7c5", "the branch the card's meta line prints")
  assert.equal(summary.tokens, 1_400, "the token count is what the run spent: prompt plus completion")
})

test("a meta with no model answers the one the run actually used", async () => {
  const summary = await summaryOf({
    usage: { calls: 1, promptTokens: 10, completionTokens: 5, cachedTokens: 0, model: "any-endpoint/cursor/grok-4.7@500k" },
  })
  assert.equal(summary.model, "any-endpoint/cursor/grok-4.7@500k", "the usage model is the one the provider answered with")
})

test("a field the meta does not carry is a null, never a blank or a guess", async () => {
  const summary = await summaryOf({})
  assert.equal(summary.model, null)
  assert.equal(summary.role, null)
  assert.equal(summary.branch, null)
  assert.equal(summary.tokens, null)
})

test("an empty branch and a run that spent nothing answer null on the same keys", async () => {
  const summary = await summaryOf({
    model: "",
    branch: "",
    usage: { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
  })
  assert.equal(summary.model, null)
  assert.equal(summary.branch, null)
  assert.equal(summary.tokens, null, "a run that spent nothing is not a measured zero")
})
