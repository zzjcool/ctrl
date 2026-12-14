import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { writeJobMeta } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { memoryDbPath } from "../../src/memory/db.ts"
import {
  appendFocusRevision,
  getFocus,
  listFocusRevisions,
  markFocusRevisionSteered,
  markFocusRevisionsConsumed,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import { getProposal } from "../../src/memory/proposals.ts"
import type { ReviewReworkInput } from "../../src/selfedit/gate.ts"
import { SelfEditGate } from "../../src/selfedit/gate.ts"
import type { SelfEditRunner } from "../../src/selfedit/gate.ts"
import { git } from "../../src/selfedit/git.ts"
import { createFocusBench, focusBenchJobId, focusBenchJson } from "../support/focus-bench.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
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

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-revision-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "revision@example.com"])
  await mustGit(repo, ["config", "user.name", "revision"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# revision\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

function fakeRunner(): SelfEditRunner {
  let counter = 0
  return {
    delegate() {
      counter += 1
      return { ok: true, output: "started", id: `20261201T09000${counter}Z-run${String(counter).padStart(3, "0")}` }
    },
  }
}

const NOW = new Date("2026-12-01T09:00:00.000Z")

interface GateBench {
  repo: string
  root: string
  home: string
  db: DatabaseSync
  warnings: string[]
  reworks: ReviewReworkInput[]
  gate: SelfEditGate
  focusId: string
}

async function gateBench(opts: {
  autoApply?: boolean
  rework?: boolean
  reviewer?: (input: { proposal: { id: string } }) => Promise<{ ok: boolean; verdict?: string }>
} = {}): Promise<GateBench> {
  const repo = await makeRepo()
  const root = await scratch("ctrl-revision-home-")
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  const db = openMemoryDb(memoryDbPath(home))
  if (opts.autoApply !== false) {
    await writeFile(path.join(root, "config.json"), JSON.stringify({ autoApply: true }), "utf8")
  }
  const focusId = "foc-selfedit"
  upsertFocusStrict(db, { id: focusId, text: "在 branch 上改一版", title: "改一版", accept: "四道门禁全绿", state: "open" })
  const warnings: string[] = []
  const reworks: ReviewReworkInput[] = []
  const gate = new SelfEditGate({
    repoRoot: repo,
    runner: fakeRunner(),
    db,
    agentHome: home,
    verifyCommands: ["true", "true", "true", "true"],
    worktree: false,
    now: () => NOW,
    restart: () => {},
    warn: (message: string) => {
      warnings.push(message)
    },
    experience: async () => ({ ok: true }),
    ...(opts.rework === false
      ? {}
      : {
          rework: async (input: ReviewReworkInput) => {
            reworks.push(input)
            return { ok: true }
          },
        }),
    ...(opts.reviewer === undefined
      ? {}
      : {
          reviewer: async (input: { proposal: { id: string } }) => opts.reviewer?.(input) ?? { ok: true },
        }),
  })
  return { repo, root, home, db, warnings, reworks, gate, focusId }
}

async function recordJob(bench: GateBench, jobId: string, focusId: string, code = 0): Promise<void> {
  await mkdir(path.join(bench.home, "jobs", jobId), { recursive: true })
  await writeFile(path.join(bench.home, "jobs", jobId, "out.log"), "worker output\n", "utf8")
  writeJobMeta(bench.home, {
    id: jobId,
    task: "self-edit: 改一版",
    cwd: bench.repo,
    model: "fake-model",
    thinking: "max",
    pid: 1,
    focusId,
    startedAt: NOW.toISOString(),
    exitedAt: new Date(NOW.getTime() + 60_000).toISOString(),
    code,
  })
}

test("a revision that lands while the worker exits refuses the done report and rides the next dispatch", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, { id: "foc-race", text: "把收件箱收尾", title: "收件箱", accept: "收尾完成", state: "open" })
    upsertFocusStrict(b.db, { id: "foc-race", state: "doing", evidence: ["派单出去了"] })
    const older = appendFocusRevision(b.db, { focusId: "foc-race", kind: "append", text: "早就做掉的那条" })
    markFocusRevisionsConsumed(b.db, "foc-race", [older.id], "20261130T000000Z-old001")
    const revision = appendFocusRevision(b.db, { focusId: "foc-race", kind: "append", text: "顺手把截图也贴上" })

    const settled = b.settle("foc-race", focusBenchJson({ outcome: "done", summary: "收件箱收完了" }))
    assert.equal(settled?.state, "open", "the done report is refused while a revision is unconsumed")
    assert.equal(settled?.relayCount, 1, "the re-dispatch spends one relay")
    assert.equal(settled?.leaseJobId, undefined, "the lease is released for the next worker")
    const pending = b.revisions("foc-race").filter((entry) => entry.status === "pending")
    assert.deepEqual(pending.map((entry) => `${entry.status}:${entry.text}`), [`pending:${revision.text}`])

    assert.equal(b.tick(), true, "the scheduler takes the item on the next tick")
    const dispatch = b.dispatches[0]
    assert.ok(dispatch)
    assert.match(dispatch?.task ?? "", /这次必须落实的新增修订（还没人做过/u)
    assert.match(dispatch?.task ?? "", /顺手把截图也贴上/u)
    assert.match(dispatch?.task ?? "", /已生效的历史修订/u)
    const bound = b.revisions("foc-race").find((entry) => entry.id === revision.id)
    assert.equal(bound?.status, "steered", "the pending revision is bound to the dispatch")
    assert.equal(bound?.deliveredJobId, dispatch?.jobId)

    const after = b.settle("foc-race", focusBenchJson({ outcome: "done", summary: "连截图一起收完" }), {
      jobId: dispatch?.jobId,
    })
    assert.equal(after?.state, "review", "once the revision is consumed the done report still needs a human")
    assert.match(String(after?.why), /没有可机器执行的检查/u)
    assert.equal(b.revisions("foc-race").find((entry) => entry.id === revision.id)?.status, "consumed")
  } finally {
    b.close()
  }
})

test("a revision that lands while the worktree is being created stays pending for the next relay", async () => {
  const tasks: string[] = []
  let release: (() => void) | undefined
  const b = createFocusBench([], {
    dispatch: (_focusId, task, jobId) => {
      tasks.push(task)
      return new Promise<string>((resolve) => {
        release = () => resolve(jobId)
      })
    },
  })
  try {
    upsertFocusStrict(b.db, { id: "foc-window", text: "异步派单窗口", title: "窗口", accept: "别吞修订", state: "open" })
    const first = appendFocusRevision(b.db, { focusId: "foc-window", kind: "append", text: "rev-1 派单前就写进了任务书" })
    assert.equal(b.tick(), true, "the tick returns while the worker is still being created")
    assert.match(tasks[0] ?? "", /rev-1 派单前就写进了任务书/u, "the first revision is in the prompt")

    const second = appendFocusRevision(b.db, { focusId: "foc-window", kind: "append", text: "rev-2 建 worktree 的窗口里刚到" })
    assert.equal(b.revisions("foc-window").find((entry) => entry.id === second.id)?.status, "pending")

    release?.()
    await new Promise((resolve) => setImmediate(resolve))

    const steered = b.revisions("foc-window")
    const bound = steered.find((entry) => entry.id === first.id)
    assert.equal(bound?.status, "steered", "only the revision that made it into the prompt is bound")
    assert.equal(bound?.deliveredJobId, b.dispatches[0]?.jobId)
    assert.equal(
      steered.find((entry) => entry.id === second.id)?.status,
      "pending",
      "the revision nobody saw is never marked steered",
    )

    const settled = b.settle("foc-window", focusBenchJson({ outcome: "done", summary: "第一轮做完" }), {
      jobId: b.dispatches[0]?.jobId,
    })
    assert.equal(settled?.state, "open", "the unread revision refuses the done report and continues the focus")
    assert.equal(b.revisions("foc-window").find((entry) => entry.id === second.id)?.status, "pending")
  } finally {
    b.close()
  }
})

test("a steered revision on a crashed worker drops back to pending instead of being lost", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, { id: "foc-crash", text: "跑到一半崩了", title: "崩了", accept: "重跑", state: "open" })
    upsertFocusStrict(b.db, { id: "foc-crash", state: "doing", evidence: ["派单出去了"] })
    const jobId = focusBenchJobId()
    const revision = appendFocusRevision(b.db, { focusId: "foc-crash", kind: "append", text: "崩溃前刚加的那条" })
    markFocusRevisionSteered(b.db, revision.id, jobId)
    assert.equal(b.revisions("foc-crash")[0]?.status, "steered")

    b.settle("foc-crash", "跑到一半进程没了\n", { jobId, state: "killed", code: null })
    const requeued = b.revisions("foc-crash")[0]
    assert.equal(requeued?.status, "pending", "a dead worker never eats the revision")
    assert.equal(requeued?.deliveredJobId, undefined)
    assert.equal(getFocus(b.db, "foc-crash")?.state, "blocked", "the crash itself still parks the item")
  } finally {
    b.close()
  }
})

test("a failed worker with a pending revision reopens the item so the revision is retried at once", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, { id: "foc-fail", text: "失败的活", title: "失败的活", accept: "重跑", state: "open" })
    upsertFocusStrict(b.db, { id: "foc-fail", state: "doing", evidence: ["派单出去了"] })
    appendFocusRevision(b.db, { focusId: "foc-fail", kind: "append", text: "重跑时别忘这条" })

    const settled = b.settle("foc-fail", "exit 1\n", { state: "failed", code: 1 })
    assert.equal(settled?.state, "open", "the pending revision outranks the failure park")
    assert.equal(b.revisions("foc-fail")[0]?.status, "pending")
    assert.equal(b.tick(), true, "the retry is dispatched without waiting for a human")
    assert.match(b.dispatches[0]?.task ?? "", /重跑时别忘这条/u)
  } finally {
    b.close()
  }
})

test("a self-edit with an unconsumed revision reworks the branch instead of applying the stale proposal", async () => {
  const bench = await gateBench()
  try {
    const started = await bench.gate.start("ui polish", { focusId: bench.focusId })
    assert.equal(started.ok, true, started.output)
    await recordJob(bench, started.jobId ?? "", bench.focusId)
    await mkdir(path.join(bench.repo, "src", "web", "public"), { recursive: true })
    await writeFile(path.join(bench.repo, "src", "web", "public", "app.js"), "const one = 1\n", "utf8")
    const revision = appendFocusRevision(bench.db, {
      focusId: bench.focusId,
      kind: "append",
      text: "暗色主题也一起调",
    })

    const proposal = await bench.gate.handleExit({ id: started.jobId ?? "", code: 0 })
    assert.ok(proposal)
    assert.equal(bench.reworks.length, 1, "the revision triggers a rework round instead of a merge")
    assert.match(bench.reworks[0]?.blockers[0]?.reason ?? "", /暗色主题也一起调/u)
    assert.equal(bench.reworks[0]?.round, 1)
    assert.equal(proposal?.status, "applied", "after the rework passes the four gates the proposal lands")
    assert.equal(getProposal(bench.db, proposal?.id ?? "")?.status, "applied")
    const revisions = listFocusRevisions(bench.db, bench.focusId)
    assert.equal(revisions.find((entry) => entry.id === revision.id)?.status, "consumed")
  } finally {
    bench.db.close()
  }
})

test("a self-edit with no rework wired leaves the stale proposal open instead of applying it", async () => {
  const bench = await gateBench({ rework: false })
  try {
    const started = await bench.gate.start("ui polish", { focusId: bench.focusId })
    assert.equal(started.ok, true, started.output)
    await recordJob(bench, started.jobId ?? "", bench.focusId)
    await mkdir(path.join(bench.repo, "src", "web", "public"), { recursive: true })
    await writeFile(path.join(bench.repo, "src", "web", "public", "app.js"), "const one = 1\n", "utf8")
    appendFocusRevision(bench.db, { focusId: bench.focusId, kind: "append", text: "还有一条没做" })

    const proposal = await bench.gate.handleExit({ id: started.jobId ?? "", code: 0 })
    assert.ok(proposal)
    assert.equal(proposal?.status, "open", "an unconsumed revision blocks the automatic merge")
    assert.ok(
      bench.warnings.some((line) => line.includes("no rework is wired")),
      JSON.stringify(bench.warnings),
    )
    assert.equal(listFocusRevisions(bench.db, bench.focusId)[0]?.status, "pending", "the words are never dropped")
  } finally {
    bench.db.close()
  }
})

test("a revision that arrives during the review stops the merge of the already reviewed branch", async () => {
  let bench: GateBench
  bench = await gateBench({
    reviewer: async () => {
      appendFocusRevision(bench.db, {
        focusId: "foc-selfedit",
        kind: "append",
        text: "评审期间用户又加了一条",
      })
      return { ok: true, verdict: "approve" }
    },
  })
  try {
    const started = await bench.gate.start("memory tweak", { focusId: bench.focusId })
    assert.equal(started.ok, true, started.output)
    await recordJob(bench, started.jobId ?? "", bench.focusId)
    await mkdir(path.join(bench.repo, "src", "memory"), { recursive: true })
    await writeFile(path.join(bench.repo, "src", "memory", "revision-guard.ts"), "export const guard = 1\n", "utf8")

    const proposal = await bench.gate.handleExit({ id: started.jobId ?? "", code: 0 })
    assert.ok(proposal)
    assert.equal(proposal?.status, "open", "the stale branch is never merged under a fresh revision")
    assert.equal(getProposal(bench.db, proposal?.id ?? "")?.status, "open")
    assert.ok(
      bench.warnings.some((line) => line.includes("new focus revisions arrived")),
      JSON.stringify(bench.warnings),
    )
    assert.equal(listFocusRevisions(bench.db, bench.focusId)[0]?.status, "pending")
  } finally {
    bench.db.close()
  }
})

test("a crashed self-edit job requeues the revision it was steered", async () => {
  const bench = await gateBench()
  try {
    const started = await bench.gate.start("ui polish", { focusId: bench.focusId })
    assert.equal(started.ok, true, started.output)
    const jobId = started.jobId ?? ""
    await recordJob(bench, jobId, bench.focusId, 1)
    await mkdir(path.join(bench.repo, "src", "web", "public"), { recursive: true })
    await writeFile(path.join(bench.repo, "src", "web", "public", "app.js"), "const one = 1\n", "utf8")
    const revision = appendFocusRevision(bench.db, { focusId: bench.focusId, kind: "append", text: "崩溃时那条" })
    markFocusRevisionSteered(bench.db, revision.id, jobId)

    await bench.gate.handleExit({ id: jobId, code: 1 })
    const after = listFocusRevisions(bench.db, bench.focusId)[0]
    assert.equal(after?.status, "pending", "the crashed job never consumes the revision")
    assert.ok(
      bench.warnings.some((line) => line.includes("did not finish 1 steered revision")),
      JSON.stringify(bench.warnings),
    )
  } finally {
    bench.db.close()
  }
})
