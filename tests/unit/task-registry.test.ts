import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { after, beforeEach, test } from "node:test"
import { DreamController } from "../../src/memory/dream.ts"
import type { DreamResult } from "../../src/memory/dream.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { describeRunningTasks } from "../../src/server/loop-lag.ts"
import type { TaskSources } from "../../src/server/loop-lag.ts"
import {
  __resetTaskRegistryForTests,
  activeTaskNames,
  describeActiveTasks,
  registerTask,
} from "../../src/server/task-registry.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const dirs: string[] = []

function idleCtx(turnsRunning = false, dreaming = false): TaskSources {
  return {
    turns: { isRunning: () => turnsRunning },
    dreams: { running: dreaming },
  }
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const DREAM_RESULT: DreamResult = {
  id: "dream-1",
  startedAt: "2026-11-23T01:00:00.000Z",
  endedAt: "2026-11-23T01:00:01.000Z",
  fromSeq: 0,
  toSeq: 0,
  added: 0,
  merged: 0,
  superseded: 0,
  profileRewritten: false,
  batchEvents: 0,
  lessons: 0,
}

beforeEach(() => {
  __resetTaskRegistryForTests()
})

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

test("registerTask marks a name active and unregister clears it", () => {
  const handle = registerTask("verify")
  assert.equal(handle.name, "verify")
  assert.deepEqual(activeTaskNames(), ["verify"])
  handle.unregister()
  assert.deepEqual(activeTaskNames(), [])
})

test("unregister is idempotent", () => {
  const handle = registerTask("sweep")
  handle.unregister()
  handle.unregister()
  handle.unregister()
  assert.deepEqual(activeTaskNames(), [])
  assert.equal(describeActiveTasks(), "none")
})

test("the same name can run twice and only clears when every handle releases", () => {
  const first = registerTask("verify")
  const second = registerTask("verify")
  assert.deepEqual(activeTaskNames(), ["verify"])
  first.unregister()
  assert.deepEqual(activeTaskNames(), ["verify"])
  second.unregister()
  assert.deepEqual(activeTaskNames(), [])
})

test("activeTaskNames dedupes and sorts", () => {
  const turn = registerTask("turn")
  const verify = registerTask("verify")
  const dream = registerTask("dream")
  const sweep = registerTask("sweep")
  assert.deepEqual(activeTaskNames(), ["dream", "sweep", "turn", "verify"])
  assert.equal(describeActiveTasks(), "dream,sweep,turn,verify")
  turn.unregister()
  verify.unregister()
  dream.unregister()
  sweep.unregister()
  assert.deepEqual(activeTaskNames(), [])
})

test("a blank task name is refused", () => {
  assert.throws(() => registerTask("   "), /non-empty task name/)
})

test("describeRunningTasks reports a registered task instead of none", () => {
  assert.equal(describeRunningTasks(idleCtx(), "s"), "none")
  const handle = registerTask("verify")
  assert.equal(describeRunningTasks(idleCtx(), "s"), "verify")
  handle.unregister()
  assert.equal(describeRunningTasks(idleCtx(), "s"), "none")
})

test("describeRunningTasks keeps the ctx fallback and merges it with the registry", () => {
  assert.equal(describeRunningTasks(idleCtx(true), "s"), "turn")
  assert.equal(describeRunningTasks(idleCtx(false, true), "s"), "dream")
  assert.equal(describeRunningTasks(idleCtx(true, true), "s"), "dream,turn")
  const handle = registerTask("sweep")
  assert.equal(describeRunningTasks(idleCtx(true, false), "s"), "sweep,turn")
  handle.unregister()
  assert.equal(describeRunningTasks(idleCtx(), "s"), "none")
})

test("a real turn is registered while it runs and released when it settles", async () => {
  const turns = new TurnRegistry()
  const gate = deferred()
  assert.equal(
    turns.start("session-1", async () => {
      await gate.promise
    }),
    true,
  )
  assert.deepEqual(activeTaskNames(), ["turn"])
  assert.equal(describeRunningTasks(idleCtx(), "session-1"), "turn")
  gate.release()
  await turns.settled("session-1")
  assert.deepEqual(activeTaskNames(), [])
  assert.equal(describeRunningTasks(idleCtx(), "session-1"), "none")
})

test("a real dream is registered while it runs and released when it settles", async () => {
  const gate = deferred()
  const controller = new DreamController({
    run: async () => {
      await gate.promise
      return DREAM_RESULT
    },
  })
  const running = controller.start()
  assert.equal(controller.running, true)
  assert.deepEqual(activeTaskNames(), ["dream"])
  assert.equal(describeRunningTasks(idleCtx(), "s"), "dream")
  gate.release()
  assert.equal(await running, DREAM_RESULT)
  assert.equal(controller.running, false)
  assert.deepEqual(activeTaskNames(), [])
})

test("a real proposal that settles keeps selfedit registered until the gate is done", async () => {
  const repo = await scratch("ctrl-task-registry-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "registry@example.com"])
  await mustGit(repo, ["config", "user.name", "registry"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# registry\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])

  let counter = 0
  const runner: SelfEditRunner = {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `job-${counter}` }
    },
  }
  const db: DatabaseSync = openMemoryDb(memoryDbPath(await scratch("ctrl-task-registry-home-")))
  try {
    const gate = new SelfEditGate({
      repoRoot: repo,
      runner,
      db,
      verifyCommands: ["true"],
    worktree: false,
      now: () => new Date(2026, 10, 23, 1, 18, 50),
      restart: () => {},
      warn: () => {},
    })
    const started = await gate.start("wire the task registry")
    assert.equal(started.ok, true, started.output)
    const settling = gate.handleExit({ id: started.jobId ?? "", code: 0 })
    assert.deepEqual(activeTaskNames(), ["selfedit"])
    assert.equal(describeRunningTasks(idleCtx(), "s"), "selfedit")
    await settling
    assert.deepEqual(activeTaskNames(), [])
  } finally {
    db.close()
  }
})

test("every wired task path registers and releases in a finally block", () => {
  const wired = [
    ["src/server/turns.ts", 'registerTask\\("turn"\\)'],
    ["src/memory/dream.ts", 'registerTask\\("dream"\\)'],
    ["src/selfedit/gate.ts", 'registerTask\\("selfedit"\\)'],
    ["src/selfedit/gate.ts", 'registerTask\\("promote"\\)'],
    ["src/jobs/runner.ts", 'registerTask\\("sweep"\\)'],
  ] as const
  for (const [file, pattern] of wired) {
    const source = readFileSync(path.join(repoRoot, file), "utf8")
    const handle = new RegExp(pattern)
    assert.ok(handle.test(source), `${file} no longer calls ${pattern}`)
    assert.match(source, /finally\s*\{[^}]*\.unregister\(\)/, `${file} no longer releases the task in finally`)
  }
  const runnerSource = readFileSync(path.join(repoRoot, "src/jobs/runner.ts"), "utf8")
  assert.equal(runnerSource.match(/registerTask\("sweep"\)/g)?.length, 2)
  assert.equal(runnerSource.match(/\.unregister\(\)/g)?.length, 2)
  const cliSource = readFileSync(path.join(repoRoot, "src/cli/index.ts"), "utf8")
  assert.match(cliSource, /startLoopLagMonitor\(\{ tasks: \(\) => describeRunningTasks\(/)
  assert.match(readFileSync(path.join(repoRoot, "src/engine/log.ts"), "utf8"), /timed\("session\.append"/)
  assert.match(readFileSync(path.join(repoRoot, "src/memory/memories.ts"), "utf8"), /timed\("memories\.search"/)
  assert.match(readFileSync(path.join(repoRoot, "src/memory/index.ts"), "utf8"), /timed\("recall\.select"/)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}
