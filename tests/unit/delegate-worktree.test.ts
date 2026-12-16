import assert from "node:assert/strict"
import { existsSync, realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  delegateInWorktree,
  delegatePromptText,
  delegateWorktreeRoot,
  discardDelegateWorktree,
  isDelegateRefusal,
  planDelegateWorktree,
  readWorktreeMode,
} from "../../src/jobs/delegate-worktree.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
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
    ["config", "user.email", "worker@example.com"],
    ["config", "user.name", "worker"],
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

