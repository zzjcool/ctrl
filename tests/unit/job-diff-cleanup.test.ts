import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises"
import { existsSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { ToolContext } from "../../src/engine/durable.ts"
import { JobRunner } from "../../src/jobs/runner.ts"
import { jobPaths, readJob, writeJobMeta } from "../../src/jobs/store.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), "ctrl-no-gitconfig"),
  GIT_TERMINAL_PROMPT: "0",
}

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

function run(command: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (error) => resolve({ code: null, stdout, stderr: String(error) }))
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run("git", args, cwd)
  assert.equal(result.code, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-job-git-"))
  scratch.push(dir)
  return dir
}

async function makeRepo(home: string): Promise<string> {
  const repo = path.join(home, "repo")
  await mkdir(repo, { recursive: true })
  await git(repo, "init", "-b", "main")
  await git(repo, "config", "user.email", "worker@example.com")
  await git(repo, "config", "user.name", "worker")
  await git(repo, "config", "commit.gpgsign", "false")
  await writeFile(path.join(repo, "a.txt"), "one\n")
  await git(repo, "add", ".")
  await git(repo, "commit", "-m", "base")
  return repo
}

interface Tree {
  repo: string
  tree: string
  branch: string
}

async function makeWorktree(home: string, branch: string): Promise<Tree> {
  const repo = await makeRepo(home)
  const tree = path.join(home, "tree")
  await git(repo, "worktree", "add", "-b", branch, tree, "HEAD")
  await writeFile(path.join(tree, "b.txt"), "worker change\n")
  await git(tree, "add", ".")
  await git(tree, "commit", "-m", "worker commit")
  await writeFile(path.join(tree, "c.txt"), "uncommitted\n")
  return { repo, tree, branch }
}

const counter = { n: 0 }

function nextId(): string {
  counter.n += 1
  return `20260202T000000Z-diff${String(counter.n).padStart(2, "0")}`
}

async function seedJob(
  home: string,
  tree: Tree | undefined,
  patch: Partial<Parameters<typeof writeJobMeta>[1]> = {},
): Promise<string> {
  const id = nextId()
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: "worker task",
    cwd: tree?.tree ?? home,
    model: "test-model",
    thinking: "low",
    startedAt: "2026-02-02T00:00:00.000Z",
    exitedAt: "2026-02-02T00:10:00.000Z",
    code: 0,
    pid: 0,
    ...(tree === undefined ? {} : { worktree: tree.tree, branch: tree.branch, repoRoot: tree.repo }),
    ...patch,
  })
  return id
}

function toolContext(cwd: string): ToolContext {
  return { cwd, allowBash: false, timeoutMs: 60_000, maxOutputChars: 8_000 }
}

function jobTool(name: string, home: string, runner: JobRunner) {
  const tool = createJobTools({ runner, agentHome: home }).find((candidate) => candidate.name === name)
  assert.ok(tool, `${name} must exist`)
  return tool
}

function makeRunner(home: string): JobRunner {
  return new JobRunner({ agentHome: home, piBin: process.execPath, model: "m", thinking: "low" })
}

test("job_diff renders the status, both diffstats and the patch of a worktree job", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff01")
  const id = await seedJob(home, tree)
  const reply = await jobTool("job_diff", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /^branch: delegate\/diff01$/m)
  assert.match(reply.output, new RegExp(`^worktree: ${tree.tree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} {2}repo: `, "m"))
  assert.match(reply.output, /--- status ---/)
  assert.match(reply.output, /\?\? c\.txt/)
  assert.match(reply.output, /--- committed diffstat/)
  assert.match(reply.output, /b\.txt/)
  assert.match(reply.output, /--- uncommitted diffstat ---/)
  assert.match(reply.output, /--- patch ---/)
  assert.match(reply.output, /diff --git a\/b\.txt b\/b\.txt/)
  assert.match(reply.output, /\+worker change/)
})

test("job_diff honours statOnly and caps the patch with maxBytes", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff02")
  const id = await seedJob(home, tree)
  const runner = makeRunner(home)
  const tool = jobTool("job_diff", home, runner)

  const stats = await tool.execute({ id, statOnly: true }, toolContext(home))
  assert.equal(stats.ok, true, stats.output)
  assert.match(stats.output, /--- status ---/)
  assert.doesNotMatch(stats.output, /--- patch ---/)
  assert.doesNotMatch(stats.output, /diff --git/)

  const capped = await tool.execute({ id, maxBytes: 40 }, toolContext(home))
  assert.equal(capped.ok, true, capped.output)
  assert.match(capped.output, /patch truncated to the first 40 bytes/)
})

test("job_diff falls back to the branch after the worktree is gone", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff03")
  const id = await seedJob(home, tree)
  await git(tree.repo, "worktree", "remove", "--force", tree.tree)
  const reply = await jobTool("job_diff", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /worktree: \(removed\)/)
  assert.match(reply.output, /delegate\/diff03/)
  assert.match(reply.output, /b\.txt/)
  assert.match(reply.output, /diff --git a\/b\.txt b\/b\.txt/)
})

test("job_diff finds the repository root for a job recorded before repoRoot existed", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff06")
  const id = await seedJob(home, tree, { repoRoot: undefined })
  const job = readJob(home, id)
  assert.ok(job)
  assert.equal(job.repoRoot, undefined)
  const reply = await jobTool("job_diff", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /--- committed diffstat/)
  assert.match(reply.output, /b\.txt/)
  assert.match(reply.output, /diff --git a\/b\.txt b\/b\.txt/)
})

test("job_diff answers a plain note for a job that ran in place", async () => {
  const home = await makeHome()
  const id = await seedJob(home, undefined)
  const reply = await jobTool("job_diff", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /has no worktree/)
  assert.match(reply.output, /ran in place/)
})

test("job_cleanup refuses a running or queued job and an in-place job", async () => {
  const home = await makeHome()
  const runner = makeRunner(home)
  const tool = jobTool("job_cleanup", home, runner)

  const runningId = nextId()
  await mkdir(jobPaths(home, runningId).dir, { recursive: true })
  writeJobMeta(home, {
    id: runningId,
    task: "busy",
    cwd: home,
    model: "m",
    thinking: "low",
    startedAt: new Date().toISOString(),
    pid: process.pid,
  })
  const running = await tool.execute({ id: runningId }, toolContext(home))
  assert.equal(running.ok, false)
  assert.match(running.output, /still running/)
  assert.match(running.output, /job_stop/)

  const queuedId = nextId()
  await mkdir(jobPaths(home, queuedId).dir, { recursive: true })
  writeJobMeta(home, { id: queuedId, task: "waiting", cwd: home, model: "m", thinking: "low", pid: 0, queuedAt: Date.now() })
  const queued = await tool.execute({ id: queuedId }, toolContext(home))
  assert.equal(queued.ok, false)
  assert.match(queued.output, /still queued/)

  const inPlaceId = await seedJob(home, undefined)
  const inPlace = await tool.execute({ id: inPlaceId }, toolContext(home))
  assert.equal(inPlace.ok, false)
  assert.match(inPlace.output, /nothing to clean up/)
})

test("job_cleanup removes the worktree and the branch, then stays idempotent", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff04")
  const klTarget = path.join(tree.repo, "node_modules")
  await mkdir(klTarget, { recursive: true })
  await writeFile(path.join(klTarget, "keep.txt"), "keep me\n")
  await symlink(klTarget, path.join(tree.tree, "node_modules"), "dir")
  const id = await seedJob(home, tree)
  const tool = jobTool("job_cleanup", home, makeRunner(home))

  const first = await tool.execute({ id }, toolContext(home))
  assert.equal(first.ok, true, first.output)
  assert.match(first.output, new RegExp(`删除了 checkout ${tree.tree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  const note = first.output.split("\n").find((line) => line.startsWith("删除了 checkout"))
  assert.ok(note, "the removal must be one line of its own")
  assert.match(note, new RegExp(`job ${id}`))
  assert.match(note, /分支 delegate\/diff04/)
  assert.match(note, /谁 job_cleanup/)
  assert.match(note, /原因：/)
  assert.match(first.output, /deleted branch delegate\/diff04/)
  assert.equal(existsSync(tree.tree), false)
  const branches = await git(tree.repo, "branch", "--list", "delegate/diff04")
  assert.equal(branches.trim(), "")
  assert.equal(existsSync(path.join(klTarget, "keep.txt")), true, "the node_modules link target must survive")

  const second = await tool.execute({ id }, toolContext(home))
  assert.equal(second.ok, true, second.output)
  assert.match(second.output, /was already gone/)
  assert.match(second.output, /already gone/)
})

test("job_cleanup refuses to delete a self/ branch and leaves it in place", async () => {
  const home = await makeHome()
  const repo = await makeRepo(home)
  const branch = "self/cleanup01"
  await git(repo, "branch", branch)

  const id = nextId()
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: "self edit job",
    cwd: home,
    model: "m",
    thinking: "low",
    startedAt: "2026-02-02T00:00:00.000Z",
    exitedAt: "2026-02-02T00:10:00.000Z",
    code: 0,
    pid: 0,
    branch,
    repoRoot: repo,
  })
  const reply = await jobTool("job_cleanup", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, false)
  assert.match(reply.output, /refusing to delete branch/)
  assert.match(reply.output, /only delegate\/\*/)
  const left = await git(repo, "branch", "--list", branch)
  assert.match(left, new RegExp(branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
})

test("job_cleanup keeps the checkout a still-running job works in and logs why", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff06")
  const exitedId = await seedJob(home, tree)
  const liveId = nextId()
  await mkdir(jobPaths(home, liveId).dir, { recursive: true })
  writeJobMeta(home, {
    id: liveId,
    task: "continued worker",
    cwd: tree.tree,
    model: "m",
    thinking: "low",
    startedAt: new Date().toISOString(),
    pid: process.pid,
    worktree: tree.tree,
    branch: tree.branch,
    repoRoot: tree.repo,
  })
  await writeFile(jobPaths(home, exitedId).logPath, "worker output\n")

  const reply = await jobTool("job_cleanup", home, makeRunner(home)).execute({ id: exitedId }, toolContext(home))
  assert.equal(reply.ok, false, reply.output)
  assert.match(reply.output, new RegExp(`保留了 checkout ${tree.tree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
  const kept = reply.output.split("\n").find((line) => line.startsWith("保留了 checkout"))
  assert.ok(kept, "the refusal must be one line of its own")
  assert.match(kept, new RegExp(`job ${exitedId}`))
  assert.match(kept, new RegExp(`拒绝：job ${liveId} 还是 running`))
  assert.match(reply.output, /谁 job_cleanup/)
  assert.match(reply.output, /拒绝：/)
  assert.match(reply.output, /skipped deleting branch/)
  assert.equal(existsSync(tree.tree), true, "the checkout of the running job must survive")
  const branches = await git(tree.repo, "branch", "--list", tree.branch)
  assert.match(branches, /delegate\/diff06/)
  const log = await readFile(jobPaths(home, exitedId).logPath, "utf8")
  assert.match(log, /ctrl: 保留了 checkout/)
  assert.match(log, new RegExp(`job ${exitedId}`))
  assert.match(log, new RegExp(`job ${liveId}`))
})

test("job_cleanup keeps a checkout a live process still sits in", { skip: process.platform !== "linux" }, async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff07")
  const id = await seedJob(home, tree)
  const holder = spawn("sh", ["-c", `cd ${JSON.stringify(tree.tree)} && sleep 30`], { stdio: "ignore" })
  const deadline = Date.now() + 10_000
  let held = false
  while (!held && Date.now() < deadline) {
    try {
      held = realpathSync(`/proc/${String(holder.pid)}/cwd`) === realpathSync(tree.tree)
    } catch {
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  assert.equal(held, true, "a process must be sitting in the checkout")
  try {
    const reply = await jobTool("job_cleanup", home, makeRunner(home)).execute({ id }, toolContext(home))
    assert.equal(reply.ok, false, reply.output)
    assert.match(reply.output, /保留了 checkout/)
    assert.match(reply.output, /拒绝：还有活进程的 cwd 在这个 checkout 里/)
    assert.equal(existsSync(tree.tree), true, "the checkout of the live process must survive")
  } finally {
    holder.kill("SIGKILL")
  }
})

test("a cleaned job keeps its recorded branch and reports the removal of the worktree only", async () => {
  const home = await makeHome()
  const tree = await makeWorktree(home, "delegate/diff05")
  const id = await seedJob(home, tree)
  await git(tree.repo, "worktree", "remove", "--force", tree.tree)
  const job = readJob(home, id)
  assert.equal(job?.state, "exited")
  const reply = await jobTool("job_cleanup", home, makeRunner(home)).execute({ id }, toolContext(home))
  assert.equal(reply.ok, true, reply.output)
  assert.match(reply.output, /deleted branch delegate\/diff05/)
})
