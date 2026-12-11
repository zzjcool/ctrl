import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, beforeEach, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { listJobIds, readJob } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

const liveJobs: { runner: JobRunner; id: string }[] = []

interface Harness {
  home: string
  runner: JobRunner
  delegate: ToolSpec
  marker: string
}

async function harness(): Promise<Harness> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-delegate-declaration-home-"))
  const piDir = await mkdtemp(path.join(tmpdir(), "ctrl-delegate-declaration-pi-"))
  scratch.push(home, piDir)
  const marker = path.join(piDir, "spawned.txt")
  const pi = path.join(piDir, "pi")
  await writeFile(pi, `#!/bin/sh\nprintf 'spawned\\n' >> "${marker}"\nexit 0\n`, { mode: 0o755 })
  const runner = new JobRunner({
    agentHome: home,
    piBin: pi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
  const delegate = createJobTools({ runner, agentHome: home }).find((tool) => tool.name === "delegate")
  assert.ok(delegate, "delegate is missing from the job tools")
  return { home, runner, delegate, marker }
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }
}

async function waitForMarker(marker: string): Promise<boolean> {
  const deadline = Date.now() + 5_000
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return existsSync(marker)
}

beforeEach(() => {
  resetSettings()
})

afterEach(async () => {
  for (const item of liveJobs.splice(0)) await item.runner.stop(item.id)
})

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

test("delegate refuses a task with no declaration and never starts a worker", async () => {
  const h = await harness()
  const reply = await h.delegate.execute({ task: "统计 src 目录下所有 .ts 文件的数量" }, toolContext(h.home))
  assert.equal(reply.ok, false)
  assert.match(reply.output, /self_edit/)
  assert.match(reply.output, /只读/)
  assert.match(reply.output, /手工合并/)
  assert.deepEqual(listJobIds(h.home), [])
  assert.equal(existsSync(h.marker), false, "no pi process may be spawned for a refused task")
})

test("delegate starts a task that opens with 只读", async () => {
  const h = await harness()
  const reply = await h.delegate.execute({ task: "只读：统计 src 目录下所有 .ts 文件的数量" }, toolContext(h.home))
  assert.equal(reply.ok, true, reply.output)
  const id = /job (\S+)/.exec(reply.output)?.[1]
  assert.ok(id, reply.output)
  liveJobs.push({ runner: h.runner, id })
  assert.equal(await waitForMarker(h.marker), true, "the worker must be spawned for a declared task")
  assert.deepEqual(listJobIds(h.home), [id])
})

test("delegate starts a task that opens with 手工合并", async () => {
  const h = await harness()
  const task =
    "手工合并：把已验证分支 self/20261127-x 用 git merge --no-ff 合进 main，补审计记录并回写提案行。"
  const reply = await h.delegate.execute({ task }, toolContext(h.home))
  assert.equal(reply.ok, true, reply.output)
  const id = /job (\S+)/.exec(reply.output)?.[1]
  assert.ok(id, reply.output)
  liveJobs.push({ runner: h.runner, id })
  assert.equal(readJob(h.home, id)?.task, task)
  assert.equal(await waitForMarker(h.marker), true, "a manual-merge task must reach the worker")
  assert.deepEqual(listJobIds(h.home), [id])
})

test("the delegate description names both legal declarations", async () => {
  const h = await harness()
  assert.match(h.delegate.description, /只读/)
  assert.match(h.delegate.description, /手工合并/)
  assert.match(h.delegate.description, /self_edit/)
})

test("delegate refuses a task that only mentions git merge without declaring a manual merge", async () => {
  const h = await harness()
  const reply = await h.delegate.execute(
    { task: "解释 git merge --no-ff 和 rebase 的区别，把结论写在回复里" },
    toolContext(h.home),
  )
  assert.equal(reply.ok, false)
  assert.match(reply.output, /手工合并/)
  assert.deepEqual(listJobIds(h.home), [])
  assert.equal(existsSync(h.marker), false)
})
