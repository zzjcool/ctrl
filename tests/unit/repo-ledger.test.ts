import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import {
  REPO_ALERT_TITLE,
  REPO_LEDGER_IGNORED_UNTRACKED,
  RepoLedger,
  ledgerPath,
  readLedger,
  repoAlertBanner,
  repoAlertText,
  snapshotRepo,
} from "../../src/jobs/repo-ledger.ts"
import { jobPaths, readJob, readJobLog, readJobMeta, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"
import { renderJobStatus } from "../../src/jobs/tools.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { wakeText, wakeTextFor } from "../../src/server/wake.ts"
import { resetSettings } from "./settings-harness.ts"

const scratch: string[] = []

const JOB_A = "20260101T000000Z-aaaaaa"
const JOB_B = "20260101T000001Z-bbbbbb"

const FAKE_PI_SOURCE = `#!/bin/sh
if [ -n "$FAKE_REPO_TOUCH" ]; then
  printf 'worker wrote this\\n' > dirty.txt
fi
if [ -n "$FAKE_REPO_COMMIT" ]; then
  printf 'worker committed this\\n' > committed.txt
  git add committed.txt
  git -c user.email=w@example.com -c user.name=worker commit -qm "worker commit"
fi
if [ -n "$FAKE_REPO_BRANCH" ]; then
  git checkout -q -b worker-branch
fi
if [ -n "$FAKE_REPO_SLEEP" ]; then sleep 30; fi
printf 'worker done\\n'
exit 0
`

async function makeHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${String(result.stderr)}`)
  return String(result.stdout)
}

async function makeRepo(prefix: string): Promise<string> {
  const repo = await makeHome(prefix)
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.email", "test@example.com"])
  git(repo, ["config", "user.name", "test"])
  git(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "readme.txt"), "base\n")
  git(repo, ["add", "-A"])
  git(repo, ["commit", "-qm", "base commit"])
  return repo
}

function jobView(patch: Partial<JobView> = {}): JobView {
  return {
    id: JOB_A,
    task: "add the answer file",
    cwd: "/tmp",
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 1,
    state: "exited",
    elapsedMs: 1_000,
    code: 0,
    ...patch,
  }
}

function runEnv(vars: Record<string, string>): () => void {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key])
    process.env[key] = value
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function waitForJob(home: string, id: string, timeoutMs = 15_000): Promise<JobView> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = readJob(home, id)
    if (job !== undefined && job.state !== "running" && job.state !== "queued") return job
    if (Date.now() > deadline) throw new Error(`job ${id} never settled (last: ${JSON.stringify(job)})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} never appeared`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

after(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

test("a clean worker leaves the ledger quiet", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-clean")
  const home = await makeHome("ledger-clean-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {}, "a fresh start has nothing to compare against")
  assert.deepEqual(ledger.finish(JOB_A, repo), {}, "an untouched repo is not an alarm")
  assert.equal(existsSync(ledgerPath(home)), true, "the snapshot is written so the next job can compare")
  const saved = Object.values(readLedger(home).repos)[0]
  assert.equal(saved?.jobId, JOB_A)
  assert.equal(saved?.open, false, "a finished job closes its entry")
})

test("a commit in the main repo is reported with its sha", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-commit")
  const home = await makeHome("ledger-commit-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {})
  await writeFile(path.join(repo, "committed.txt"), "worker\n")
  git(repo, ["add", "committed.txt"])
  git(repo, ["commit", "-qm", "worker commit"])
  const sha = git(repo, ["rev-parse", "HEAD"]).trim()

  const exit = ledger.finish(JOB_A, repo)
  assert.ok(exit.alert !== undefined, "a commit must raise the alarm")
  assert.match(exit.alert, new RegExp(REPO_ALERT_TITLE))
  assert.match(exit.alert, /commit/)
  assert.ok(exit.alert.includes(sha.slice(0, 7)), `the banner must carry the new sha: ${exit.alert}`)
})

test("uncommitted changes are reported with the dirty paths", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-dirty")
  const home = await makeHome("ledger-dirty-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {})
  await writeFile(path.join(repo, "dirty.txt"), "worker\n")
  const exit = ledger.finish(JOB_A, repo)
  assert.ok(exit.alert !== undefined)
  assert.match(exit.alert, /未提交/)
  assert.match(exit.alert, /dirty\.txt/)
})

test("a branch switch is reported", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-branch")
  const home = await makeHome("ledger-branch-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {})
  git(repo, ["checkout", "-q", "-b", "worker-branch"])
  const exit = ledger.finish(JOB_A, repo)
  assert.ok(exit.alert !== undefined)
  assert.match(exit.alert, /分支/)
  assert.match(exit.alert, /worker-branch/)
})

test("the known node_modules symlink is untracked noise, not dirt", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-symlink")
  const home = await makeHome("ledger-symlink-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {})
  assert.ok(REPO_LEDGER_IGNORED_UNTRACKED.includes("node_modules"))
  await symlink("/nowhere/node_modules", path.join(repo, "node_modules"))
  const snapshot = snapshotRepo(repo)
  assert.deepEqual(snapshot.snapshot?.dirty, [], "the dependency symlink never counts as dirt")
  assert.deepEqual(ledger.finish(JOB_A, repo), {}, "only the symlink changed, so no alarm")
})

test("a git failure degrades to a warning instead of blocking the job", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-degrade")
  const home = await makeHome("ledger-degrade-home")
  const ledger = new RepoLedger(home, {
    run: () => {
      throw new Error("git exploded")
    },
  })

  const start = ledger.start(JOB_A, repo)
  assert.equal(start.alert, undefined)
  assert.match(String(start.warning), /git exploded/)

  const finish = ledger.finish(JOB_A, repo)
  assert.equal(finish.alert, undefined)
  assert.match(String(finish.warning), /git exploded/)
  assert.equal(existsSync(ledgerPath(home)), false, "a failed sample writes nothing")
})

test("a cwd outside a repository is skipped without a warning", async () => {
  resetSettings()
  const plain = await makeHome("ledger-norepo")
  const home = await makeHome("ledger-norepo-home")
  const ledger = new RepoLedger(home)
  assert.deepEqual(ledger.start(JOB_A, plain), {})
  assert.deepEqual(ledger.finish(JOB_A, plain), {})
})

test("a job killed without an exit sample is caught by the next job's start", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-orphan")
  const home = await makeHome("ledger-orphan-home")
  const ledger = new RepoLedger(home)

  assert.deepEqual(ledger.start(JOB_A, repo), {})
  await writeFile(path.join(repo, "leftover.txt"), "the grandchild kept writing\n")

  const startB = ledger.start(JOB_B, repo)
  assert.ok(startB.alert !== undefined, "job B must inherit the leftover alarm")
  assert.match(startB.alert, /没有收尾快照/)
  assert.match(startB.alert, /leftover\.txt/)
  const entry = Object.values(readLedger(home).repos)[0]
  assert.equal(entry?.jobId, JOB_B, "the baseline moved to the job that just started")
  assert.equal(entry?.open, true)
})

test("a write that lands after a clean exit is caught by the next job's start", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-late")
  const home = await makeHome("ledger-late-home")
  const ledger = new RepoLedger(home)

  ledger.start(JOB_A, repo)
  assert.deepEqual(ledger.finish(JOB_A, repo), {})
  await writeFile(path.join(repo, "late.txt"), "a surviving grandchild\n")

  const startB = ledger.start(JOB_B, repo)
  assert.ok(startB.alert !== undefined, "a post-exit write is not invisible")
  assert.match(startB.alert, /收尾之后/)
  assert.match(startB.alert, /late\.txt/)
})

test("job artifacts under the agent home and linked worktrees are not main-repo dirt", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-noise")
  const home = path.join(repo, ".ctrl", "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(home, "repo-ledger.json"), "{}\n")
  const worktree = path.join(repo, ".worktrees", "self")
  git(repo, ["worktree", "add", "-q", "--detach", worktree, "HEAD"])
  await writeFile(path.join(worktree, "scratch.txt"), "worktree only\n")

  const snapshot = snapshotRepo(repo, { agentHome: home })
  assert.ok(snapshot.snapshot !== undefined)
  await writeFile(path.join(repo, "..", "outside-the-repo.txt"), "not our problem\n")
  const dirty = (snapshotRepo(repo, { agentHome: home }).snapshot?.dirty ?? []).join("\n")
  assert.doesNotMatch(dirty, /\.ctrl/)
  assert.doesNotMatch(dirty, /\.worktrees/)
  assert.doesNotMatch(dirty, /scratch\.txt/)
  assert.doesNotMatch(dirty, /outside-the-repo/)

  const inWorktree = snapshotRepo(worktree, { agentHome: home })
  assert.equal(inWorktree.snapshot, undefined, "a job that stands in a worktree is not the main repo")
  assert.equal(inWorktree.warning, undefined, "standing in a worktree is normal, not a failure")
})

test("the banner is worded for each cause", () => {
  const changes = [
    { kind: "commit" as const, detail: "aaaaaaa → bbbbbbb", files: [] },
    { kind: "branch" as const, detail: "main → fix/x", files: [] },
    { kind: "dirty" as const, detail: "2", files: [" M a.txt", "?? b.txt", " M c.txt"] },
  ]
  const exit = repoAlertBanner(changes, { root: "/tmp/repo", cause: "exit" })
  assert.match(exit, /worker 在 job 运行期间/)
  assert.match(exit, /a\.txt, b\.txt, c\.txt/)
  assert.match(exit, /git -C \/tmp\/repo status/)
  const orphan = repoAlertBanner(changes, { root: "/tmp/repo", cause: "orphan" })
  assert.match(orphan, /没有收尾快照/)
  const residual = repoAlertBanner(changes, { root: "/tmp/repo", cause: "residual" })
  assert.match(residual, /收尾之后/)
})

test("the wake message carries the alarm after the head line", async () => {
  const repo = await makeRepo("ledger-wake")
  const home = await makeHome("ledger-wake-home")
  const ledger = new RepoLedger(home)
  ledger.start(JOB_A, repo)
  await writeFile(path.join(repo, "dirty.txt"), "worker\n")
  const alert = ledger.finish(JOB_A, repo).alert
  assert.ok(alert !== undefined)

  const job = jobView({ repoAlert: alert })
  const text = wakeText(job, home)
  assert.match(text, /^\[ctrl\] worker 20260101T000000Z-aaaaaa finished \(exited, 1\.0s\) — report the result to the user\./)
  assert.ok(text.includes(REPO_ALERT_TITLE), "the alarm is in the wake")
  assert.match(text, /dirty\.txt/)
  assert.match(repoAlertText(job), /主仓库被写脏/)

  const status = renderJobStatus(home, job)
  assert.match(status, /主仓库被写脏/)
  assert.equal(jobSummary(jobView()).repoAlert, undefined, "the frozen summary key set does not grow")
})

test("the start alarm and the exit alarm both reach the wake", () => {
  const job = jobView({ repoStartAlert: "⚠️ start alarm", repoAlert: "⚠️ exit alarm" })
  const text = wakeText(job)
  assert.ok(text.indexOf("start alarm") < text.indexOf("exit alarm"))
  assert.equal(repoAlertText(job), "⚠️ start alarm\n\n⚠️ exit alarm")
})

test("the runner samples around a real job and records the alarm", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-runner")
  const home = await makeHome("ledger-runner-home")
  const piDir = await makeHome("ledger-runner-pi")
  const fakePi = path.join(piDir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, piProvider: "any-endpoint", model: "m", thinking: "max" })
  const restore = runEnv({ FAKE_REPO_TOUCH: "1" })
  let id: string
  try {
    const reply = runner.delegate({ task: "touch the main repo" }, repo)
    assert.equal(reply.ok, true, reply.output)
    id = String(reply.id)
    const job = await waitForJob(home, id)
    assert.equal(job.state, "exited")
    assert.match(String(job.repoAlert), /dirty\.txt/)
    assert.equal(job.repoStartAlert, undefined, "the first job finds a clean ledger")
    const wake = wakeText(job, home)
    assert.match(wake, /主仓库被写脏/)
    assert.match(wake, /dirty\.txt/)
    assert.equal(wake.split(REPO_ALERT_TITLE).length - 1, 1, "the banner is not repeated by the log tail")
    const raw = readJobLog(home, id, { full: true }).text
    assert.match(raw, /主仓库被写脏/, "the drawer reads the alarm out of the job log")
    assert.doesNotMatch(raw, /repo ledger/s)
  } finally {
    restore()
  }
})

test("the runner starts and finishes a job even when git throws", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-runner-degrade")
  const home = await makeHome("ledger-runner-degrade-home")
  const piDir = await makeHome("ledger-runner-degrade-pi")
  const fakePi = path.join(piDir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })

  const runner = new JobRunner({
    agentHome: home,
    piBin: fakePi,
    piProvider: "any-endpoint",
    model: "m",
    thinking: "max",
    repoLedger: {
      run: () => {
        throw new Error("git exploded")
      },
    },
  })
  const reply = runner.delegate({ task: "be harmless" }, repo)
  assert.equal(reply.ok, true, "a broken ledger never blocks the start")
  const job = await waitForJob(home, String(reply.id))
  assert.equal(job.state, "exited", "a broken ledger never blocks the exit")
  assert.equal(job.repoAlert, undefined)
  assert.equal(job.repoStartAlert, undefined)
  const log = await waitForLog(home, String(reply.id), "git exploded")
  assert.match(log, /ctrl: repo ledger start skipped: git rev-parse failed/)
  assert.match(log, /ctrl: repo ledger finish skipped: git rev-parse failed/)
})

test("the runner records a commit alarm without touching how the job runs", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-runner-commit")
  const home = await makeHome("ledger-runner-commit-home")
  const piDir = await makeHome("ledger-runner-commit-pi")
  const fakePi = path.join(piDir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, piProvider: "any-endpoint", model: "m", thinking: "max" })
  const restore = runEnv({ FAKE_REPO_COMMIT: "1" })
  try {
    const reply = runner.delegate({ task: "commit in the main repo" }, repo)
    assert.equal(reply.ok, true, reply.output)
    const job = await waitForJob(home, String(reply.id))
    assert.match(String(job.repoAlert), /commit/)
    assert.match(String(job.repoAlert), /主仓库被写脏/)
    const meta = readJobMeta(home, String(reply.id))
    assert.match(String(meta?.repoAlert), /commit/)
    assert.equal(job.state, "exited", "the exit is derived from meta exactly as before")
  } finally {
    restore()
  }
})

test("a worker killed mid-flight still gets an exit comparison, and its late writes reach the next job", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-killed")
  const home = await makeHome("ledger-killed-home")
  const piDir = await makeHome("ledger-killed-pi")
  const fakePi = path.join(piDir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, piProvider: "any-endpoint", model: "m", thinking: "max" })
  const slow = runEnv({ FAKE_REPO_SLEEP: "1" })
  const touch = runEnv({ FAKE_REPO_TOUCH: "1" })
  try {
    const reply = runner.delegate({ task: "touch the repo then hang" }, repo)
    assert.equal(reply.ok, true, reply.output)
    const id = String(reply.id)
    await waitForFile(path.join(repo, "dirty.txt"))
    const stopped = await runner.stop(id)
    assert.equal(stopped.ok, true, stopped.output)
    const killed = readJob(home, id)
    assert.equal(killed?.state, "killed")
    assert.match(String(killed?.repoAlert), /dirty\.txt/, "a signal death is still compared at exit")

    slow()
    await writeFile(path.join(repo, "late.txt"), "a surviving grandchild\n")
    const second = runner.delegate({ task: "start after the kill" }, repo)
    assert.equal(second.ok, true, second.output)
    const job = await waitForJob(home, String(second.id))
    assert.match(String(job.repoStartAlert), /收尾之后/)
    assert.match(String(job.repoStartAlert), /late\.txt/)
  } finally {
    slow()
    touch()
  }
})

test("a second job inherits the leftover alarm from a job that never closed its ledger", async () => {
  resetSettings()
  const repo = await makeRepo("ledger-runner-residual")
  const home = await makeHome("ledger-runner-residual-home")
  const piDir = await makeHome("ledger-runner-residual-pi")
  const fakePi = path.join(piDir, "pi")
  await writeFile(fakePi, FAKE_PI_SOURCE, { mode: 0o755 })

  const killed = new RepoLedger(home)
  killed.start(JOB_A, repo)
  await writeFile(path.join(repo, "leftover.txt"), "survived the kill\n")

  const runner = new JobRunner({ agentHome: home, piBin: fakePi, piProvider: "any-endpoint", model: "m", thinking: "max" })
  const reply = runner.delegate({ task: "start after a kill" }, repo)
  assert.equal(reply.ok, true, reply.output)
  const job = await waitForJob(home, String(reply.id))
  assert.match(String(job.repoStartAlert), /没有收尾快照/)
  assert.match(String(job.repoStartAlert), /leftover\.txt/)
  assert.match(wakeText(job, home), /主仓库被写脏/)
})

test("the job detail surfaces the alarm for after-the-fact reading", async () => {
  resetSettings()
  const home = await makeHome("ledger-detail-home")
  const id = JOB_A
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  const alert = "⚠️ 主仓库被写脏 — worker 在 job 运行期间动了主仓库\nrepo: /tmp/repo"
  writeJobMeta(home, {
    id,
    task: "wrote the main repo",
    cwd: "/tmp",
    model: "m",
    thinking: "max",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 0,
    exitedAt: "2026-01-01T00:00:01.000Z",
    code: 0,
    signal: null,
    repoAlert: alert,
  })
  const job = readJob(home, id)
  assert.ok(job !== undefined)
  assert.equal(job.repoAlert, alert, "meta round-trips the alarm")
  assert.match(wakeTextFor(job, undefined, home), /主仓库被写脏/)
  assert.match(renderJobStatus(home, job), /主仓库被写脏/)
  assert.equal(Object.keys(jobSummary(job, home)).includes("repoAlert"), false)
})

async function waitForLog(home: string, id: string, needle: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const text = readJobLog(home, id, { full: true }).text
    if (text.includes(needle)) return text
    if (Date.now() > deadline) throw new Error(`the log never mentioned ${JSON.stringify(needle)}; log: ${text}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
