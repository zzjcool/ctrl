import assert from "node:assert/strict"
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, afterEach, before, beforeEach, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import {
  delegateInWorktree,
  delegatePromptText,
  delegateWorktreeRoot,
  discardDelegateWorktree,
  isDelegateRefusal,
  planDelegateWorktree,
  readWorktreeMode,
} from "../../src/jobs/delegate-worktree.ts"
import type { WorktreeOptions } from "../../src/jobs/delegate-worktree.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { listJobIds, readJobMeta, recordDelegateWorktree } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import type { CommandResult, RunCommandFn } from "../../src/selfedit/git.ts"
import { git } from "../../src/selfedit/git.ts"
import { resetSettings } from "./settings-harness.ts"
import { rmTree } from "../support/scratch.ts"

const FAKE_PI_SOURCE = `#!/bin/sh
pwd > "\${FAKE_PI_CWD_FILE}"
IFS= read -r line
printf '%s' "$line" > "\${FAKE_PI_TASK_FILE}.json"
node -e 'const fs=require("node:fs");const env=process.env;const record=JSON.parse(fs.readFileSync(env.FAKE_PI_TASK_FILE+".json","utf8"));fs.writeFileSync(env.FAKE_PI_TASK_FILE, record.message ?? "")'
exit 0
`

const PROBE_ENV = ["FAKE_PI_CWD_FILE", "FAKE_PI_TASK_FILE"]

const scratch: string[] = []

const running: { runner: JobRunner; id: string }[] = []

let fakePi = ""

before(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-delegate-wt-pi-"))
  scratch.push(dir)
  fakePi = path.join(dir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })
})

after(async () => {
  for (const job of running.splice(0)) {
    try {
      await job.runner.stop(job.id)
    } catch {

    }
  }
  for (const name of PROBE_ENV) delete process.env[name]
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

beforeEach(() => {
  resetSettings()
})

afterEach(async () => {
  for (const name of PROBE_ENV) delete process.env[name]
  for (const job of running.splice(0)) {
    try {
      await job.runner.stop(job.id)
    } catch {

    }
  }
})

function real(dir: string): string {
  return realpathSync(dir)
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeRepo(withSupport: boolean): Promise<string> {
  const repo = await scratchDir("ctrl-delegate-wt-repo-")
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "delegate@example.com"],
    ["config", "user.name", "delegate"],
    ["config", "commit.gpgsign", "false"],
  ]) {
    await mustGit(repo, args)
  }
  await writeFile(path.join(repo, "README.md"), "# scratch\n", "utf8")
  if (withSupport) await mkdir(path.join(repo, "node_modules"), { recursive: true })
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

function makeRunner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "test-model",
    thinking: "max",
  })
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 25_000, maxOutputChars: 8_000 }
}

function delegateTool(
  runner: JobRunner,
  home: string,
  planWorktree?: (options: WorktreeOptions) => ReturnType<typeof planDelegateWorktree>,
) {
  const tool = createJobTools({ runner, agentHome: home, ...(planWorktree === undefined ? {} : { planWorktree }) }).find(
    (candidate) => candidate.name === "delegate",
  )
  assert.ok(tool, "delegate is missing")
  return tool
}

function onlyMeta(home: string) {
  const ids = listJobIds(home)
  assert.equal(ids.length, 1, `exactly one job should exist, got ${ids.join(", ")}`)
  const id = ids[0] as string
  const meta = readJobMeta(home, id)
  assert.ok(meta, `no meta for ${id}`)
  return { id, meta }
}

function setProbeFiles(dir: string): { cwd: string; task: string } {
  const cwdFile = path.join(dir, "worker-cwd.txt")
  const taskFile = path.join(dir, "worker-task.txt")
  process.env.FAKE_PI_CWD_FILE = cwdFile
  process.env.FAKE_PI_TASK_FILE = taskFile
  return { cwd: cwdFile, task: taskFile }
}

async function waitForFile(file: string, ms = 10_000): Promise<string> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      return await readFile(file, "utf8")
    } catch {
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  assert.fail(`timed out waiting for ${file}`)
}

async function collect(runner: JobRunner, home: string): Promise<{ id: string; meta: NonNullable<ReturnType<typeof readJobMeta>> }> {
  const { id, meta } = onlyMeta(home)
  running.push({ runner, id })
  return { id, meta }
}

test("auto in a git work tree runs the worker inside a fresh delegate worktree", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(true)
  const probes = setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 where am i", wait: 0 }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  assert.notEqual(real(meta.cwd), real(repo), "the worker must not run in the live checkout")
  assert.ok(real(meta.cwd).startsWith(`${real(delegateWorktreeRoot(home, repo))}${path.sep}`), `unexpected cwd ${meta.cwd}`)
  assert.equal(meta.worktree, meta.cwd, "the worktree path is recorded in the job meta")
  assert.equal(existsSync(meta.cwd), true)
  const branch = (await mustGit(meta.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()
  assert.equal(branch, `delegate/${path.basename(meta.cwd)}`)
  assert.equal(real((await waitForFile(probes.cwd)).trim()), real(meta.cwd), "the worker process really ran in the worktree")
  assert.match(String(reply.output), /worktree: /)
  const list = await mustGit(repo, ["worktree", "list", "--porcelain"])
  assert.ok(list.includes(meta.cwd), "git knows the worktree")
})

test("auto in a plain directory runs the worker in place", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const work = await scratchDir("ctrl-delegate-wt-plain-")
  const probes = setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 run here", wait: 0 }, toolContext(work))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  assert.equal(real(meta.cwd), real(work))
  assert.equal(meta.worktree, undefined)
  assert.equal(existsSync(path.join(home, "worktrees")), false, "no worktree root is created for a non-git cwd")
  assert.equal(real((await waitForFile(probes.cwd)).trim()), real(work))
  assert.doesNotMatch(String(reply.output), /worktree:/)
})

test('on refuses to dispatch when cwd is not a git work tree', async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const work = await scratchDir("ctrl-delegate-wt-plain-")
  setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 must be isolated", worktree: "on" }, toolContext(work))
  assert.equal(reply.ok, false, "a forced worktree that cannot be built must not start a worker")
  assert.match(String(reply.output), /not a git work tree/)
  assert.match(String(reply.output), /refusing to dispatch/)
  assert.deepEqual(listJobIds(home), [])
  assert.equal(existsSync(path.join(home, "worktrees")), false)
})

test("off runs the worker in the live checkout even for a git repo", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const probes = setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 stay put", worktree: "off" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  assert.equal(real(meta.cwd), real(repo))
  assert.equal(meta.worktree, undefined)
  assert.equal(real((await waitForFile(probes.cwd)).trim()), real(repo))
  assert.equal((await mustGit(repo, ["worktree", "list", "--porcelain"])).trim().split("\n\n").length, 1)
})

test("a worktree that cannot be created degrades to the live checkout with a warning", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const probes = setProbeFiles(home)
  const runner = makeRunner(home)
  const tool = delegateTool(runner, home, async (options) =>
    await planDelegateWorktree({
      ...options,
      create: () => {
        throw new Error("no worktrees today")
      },
    }),
  )
  const reply = await tool.execute({ task: "只读 still start", worktree: "on" }, toolContext(repo))
  assert.equal(reply.ok, true, "a missing worktree must never stop the job from starting")
  assert.match(String(reply.output), /warning: could not create the delegate worktree/)
  assert.match(String(reply.output), /no worktrees today/)
  const { meta } = await collect(runner, home)
  assert.equal(real(meta.cwd), real(repo), "the job fell back to the checkout")
  assert.equal(meta.worktree, undefined)
  assert.equal(real((await waitForFile(probes.cwd)).trim()), real(repo))
})

test("a failed git probe degrades to the live checkout with a warning", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  setProbeFiles(home)
  const runner = makeRunner(home)
  const failing: RunCommandFn = async (): Promise<CommandResult> => ({
    ok: false,
    code: 1,
    signal: null,
    stdout: "",
    stderr: "boom: rev-parse exploded",
    timedOut: false,
  })
  const tool = delegateTool(runner, home, async (options) => await planDelegateWorktree({ ...options, run: failing }))
  const reply = await tool.execute({ task: "只读 probe broke", worktree: "auto" }, toolContext(repo))
  assert.equal(reply.ok, true, "a broken probe must never stop the job from starting")
  assert.match(String(reply.output), /warning: the git work tree probe failed/)
  assert.match(String(reply.output), /rev-parse exploded/)
  const { meta } = await collect(runner, home)
  assert.equal(real(meta.cwd), real(repo))
})

test("the delegate worktree carries the node_modules support link", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(true)
  setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 link check" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  const link = path.join(meta.cwd, "node_modules")
  assert.equal(lstatSync(link).isSymbolicLink(), true, "without the link the worker cannot run any command")
  assert.equal(real(readlinkSync(link)), real(path.join(repo, "node_modules")))
})

test("the worker task opens with the work directory boundary", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const probes = setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 report the cwd" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  const first = meta.task.split("\n")[0] ?? ""
  assert.ok(first.startsWith("[工作目录]"), `the task must open with the boundary line, got: ${first}`)
  assert.ok(first.includes(meta.cwd), "the boundary line names the worktree")
  assert.ok(first.includes(real(repo)), "the boundary line names the repo the worker must leave alone")
  assert.ok(first.includes("不要 cd 到其它目录"))
  assert.ok(meta.task.endsWith("只读 report the cwd"), "the original task text survives")
  assert.equal(await waitForFile(probes.task), meta.task, "the worker's -p text carries the boundary line")
})

test("on always opens a worktree when cwd is a git work tree", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  setProbeFiles(home)
  const runner = makeRunner(home)
  const reply = await delegateTool(runner, home).execute({ task: "只读 forced isolation", worktree: "on" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  const { meta } = await collect(runner, home)
  assert.notEqual(real(meta.cwd), real(repo))
  assert.equal(meta.worktree, meta.cwd)
  assert.ok(real(meta.cwd).startsWith(`${real(delegateWorktreeRoot(home, repo))}${path.sep}`))
})

test("the delegate schema exposes worktree auto|on|off and defaults to auto", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const runner = makeRunner(home)
  const tool = delegateTool(runner, home)
  const properties = tool.parameters.properties as Record<string, { type?: string; enum?: unknown[] }>
  assert.equal(properties.worktree?.type, "string")
  assert.deepEqual(properties.worktree?.enum, ["auto", "on", "off"])
  assert.deepEqual(tool.parameters.required, ["task"], "worktree stays optional")
  assert.deepEqual(readWorktreeMode(undefined), { mode: "auto" })
  assert.deepEqual(readWorktreeMode("on"), { mode: "on" })
  assert.match(readWorktreeMode("maybe").error ?? "", /must be "auto", "on" or "off"/)
  const refused = await tool.execute({ task: "只读 wrong value", worktree: "maybe" }, toolContext(home))
  assert.equal(refused.ok, false)
  assert.deepEqual(listJobIds(home), [])
})

test('off keeps the live checkout even when the caller demands isolation', async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const isolation = await delegateInWorktree({
    cwd: repo,
    task: "只读 stay put",
    mode: "off",
    agentHome: home,
    requireIsolation: true,
  })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  assert.equal(real(isolation.cwd), real(repo))
  assert.equal(isolation.worktree, undefined)
  assert.equal(isolation.task, "只读 stay put", "no boundary line is added without a worktree")
  assert.equal(isolation.preamble, undefined, "and nothing is left to prepend either")
  assert.equal(existsSync(path.join(home, "worktrees")), false)
})

test('isolation required refuses a git work tree whose worktree cannot be created', async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const isolation = await delegateInWorktree({
    cwd: repo,
    task: "只读 must be isolated",
    agentHome: home,
    requireIsolation: true,
    planner: async (options) =>
      await planDelegateWorktree({
        ...options,
        create: () => {
          throw new Error("no branch today")
        },
      }),
  })
  if (!isDelegateRefusal(isolation)) assert.fail("the live checkout must be refused")
  assert.match(isolation.refused, /no branch today/u)
  assert.match(isolation.refused, /must not run there/u)
})

test('isolation required keeps a plain directory in place because it has no checkout to pollute', async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const work = await scratchDir("ctrl-delegate-wt-plain-")
  const isolation = await delegateInWorktree({
    cwd: work,
    task: "只读 run here",
    agentHome: home,
    requireIsolation: true,
  })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  assert.equal(real(isolation.cwd), real(work))
  assert.equal(isolation.worktree, undefined)
})

test("on still refuses a plain directory when isolation is required", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const work = await scratchDir("ctrl-delegate-wt-plain-")
  const isolation = await delegateInWorktree({
    cwd: work,
    task: "只读 must be isolated",
    mode: "on",
    agentHome: home,
    requireIsolation: true,
  })
  if (!isDelegateRefusal(isolation)) assert.fail("on must not fall back to a plain directory")
  assert.match(isolation.refused, /refusing to dispatch/u)
})

test("the shared path opens the task with the boundary and records the worktree in the job meta", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(true)
  setProbeFiles(home)
  const runner = makeRunner(home)
  const isolation = await delegateInWorktree({ cwd: repo, task: "只读 where am i", agentHome: home })
  if (isDelegateRefusal(isolation)) assert.fail(isolation.refused)
  assert.match(isolation.preamble ?? "", /^\[工作目录\] 你已在 /u)
  assert.equal(isolation.task, "只读 where am i", "the task field carries the task, not the note")
  assert.notEqual(real(isolation.cwd), real(repo))
  const prompt = delegatePromptText(isolation)
  const reply = runner.delegate({ task: prompt, cwd: isolation.cwd }, repo)
  assert.equal(reply.ok, true, reply.output)
  assert.equal(typeof reply.id, "string")
  running.push({ runner, id: reply.id as string })
  assert.deepEqual(recordDelegateWorktree(home, reply.id as string, isolation.worktree), [])
  const { meta } = await collect(runner, home)
  assert.equal(meta.task, prompt, "the worker is handed the note in front of the task")
  assert.equal(meta.worktree, isolation.worktree)
  assert.equal(meta.worktree, meta.cwd)
})

async function rollbackTree(home: string, id: string) {
  const repo = await makeRepo(false)
  const plan = await planDelegateWorktree({ cwd: repo, mode: "on", agentHome: home, id })
  assert.ok(plan.worktree, "the delegate worktree must exist")
  assert.ok(plan.branch, "the delegate branch must exist")
  return { repo, worktree: plan.worktree as string, branch: plan.branch as string }
}

test("the rollback removes a clean checkout and logs the job, the path and the reason", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const { repo, worktree, branch } = await rollbackTree(home, "rollback01")
  const notes = await discardDelegateWorktree({ root: repo, worktree: worktree, branch, reason: "the dispatch failed", jobId: "20260101T000000Z-rb0001" })
  assert.equal(notes.length, 1)
  assert.match(notes[0] as string, new RegExp(`删除了 checkout ${worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  assert.match(notes[0] as string, /job 20260101T000000Z-rb0001/)
  assert.match(notes[0] as string, /分支 delegate\/rollback01/)
  assert.match(notes[0] as string, /谁 abandonDelegate/)
  assert.match(notes[0] as string, /原因：the dispatch failed/)
  assert.equal(existsSync(worktree), false)
})

test("the rollback keeps a checkout the worker left changes in", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const { repo, worktree, branch } = await rollbackTree(home, "rollback02")
  await writeFile(path.join(worktree, "half-done.txt"), "work in progress\n", "utf8")
  const notes = await discardDelegateWorktree({ root: repo, worktree: worktree, branch, reason: "the dispatch failed" })
  assert.match(notes[0] as string, /保留了 checkout/)
  assert.match(notes[0] as string, /拒绝：这个 checkout 里有未提交的改动/)
  assert.equal(existsSync(path.join(worktree, "half-done.txt")), true)
})

test("the rollback keeps a checkout that carries commits the repository does not have", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const { repo, worktree, branch } = await rollbackTree(home, "rollback03")
  await writeFile(path.join(worktree, "landed.txt"), "committed\n", "utf8")
  await mustGit(worktree, ["add", "-A"])
  await mustGit(worktree, ["commit", "-q", "-m", "a commit only this branch has"])
  const notes = await discardDelegateWorktree({ root: repo, worktree: worktree, branch, reason: "the dispatch failed" })
  assert.match(notes[0] as string, /保留了 checkout/)
  assert.match(notes[0] as string, /拒绝：.*未合并的提交/)
  assert.equal(existsSync(worktree), true)
})

test("the rollback keeps a checkout a live job is still working in", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const { repo, worktree, branch } = await rollbackTree(home, "rollback04")
  const live = { id: "20260101T000000Z-live01", state: "running", cwd: worktree, worktree } as unknown as JobView
  const notes = await discardDelegateWorktree({
    root: repo,
    worktree: worktree,
    branch,
    reason: "the dispatch failed",
    jobs: [live],
  })
  assert.match(notes[0] as string, /保留了 checkout/)
  assert.match(notes[0] as string, /job 20260101T000000Z-live01/)
  assert.match(notes[0] as string, /拒绝：job .* 还是 running/)
  assert.equal(existsSync(worktree), true)
})

test("a dispatch that fails after the checkout was opened removes it and logs why", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  const missing = path.join(home, "no-such-pi")
  const runner = new JobRunner({ agentHome: home, piBin: missing, piProvider: "any-endpoint", model: "m", thinking: "low" })
  const tool = delegateTool(runner, home, async (options) => await planDelegateWorktree(options))
  const reply = await tool.execute({ task: "只读 never starts", worktree: "on" }, toolContext(repo))
  assert.equal(reply.ok, false, reply.output)
  assert.match(String(reply.output), /删除了 checkout/)
  assert.match(String(reply.output), /谁 abandonDelegate/)
  assert.match(String(reply.output), /原因：派单失败，删掉这次为它开的 checkout/)
  assert.match(String(reply.output), /分支 delegate\//)
  assert.equal(existsSync(path.join(home, "worktrees", "delegate")), true)
  assert.equal(readdirSync(path.join(home, "worktrees", "delegate")).length, 0, "the rolled-back checkout must not be left behind")
})

test("a dispatch whose id was already known removes the duplicate checkout and says which id", async () => {
  const home = await scratchDir("ctrl-delegate-wt-home-")
  const repo = await makeRepo(false)
  setProbeFiles(home)
  const runner = makeRunner(home)
  const tool = delegateTool(runner, home, async (options) => await planDelegateWorktree(options))
  const first = await tool.execute({ task: "只读 first", worktree: "on" }, toolContext(repo))
  assert.equal(first.ok, true, first.output)
  const { id } = await collect(runner, home)
  const duplicate = { ok: true, id, output: `started job ${id}` } as const
  const replay = delegateTool({ delegate: () => duplicate } as unknown as JobRunner, home, async (options) =>
    await planDelegateWorktree(options),
  )
  const reply = await replay.execute({ task: "只读 again", worktree: "on" }, toolContext(repo))
  assert.equal(reply.ok, true, reply.output)
  assert.match(String(reply.output), /删除了 checkout/)
  assert.match(String(reply.output), new RegExp(`job ${id} 已经存在，删掉这次重复开出的 checkout`))
  assert.equal(readdirSync(path.join(home, "worktrees", "delegate")).length, 1, "only the first job's checkout stays")
})
