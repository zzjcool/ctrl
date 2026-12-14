import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import type { JobView } from "../../src/jobs/store.ts"
import { LOG_FILENAME, META_FILENAME, jobsDir } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import { syncFocusOnClosed } from "../../src/memory/proposal-focus.ts"
import { FOCUS_OUTCOME_MARKER, focusOutcomeTaskLines } from "../../src/server/scheduler.ts"
import {
  UNVERIFIED_DONE_NOTE,
  applyFocusOutcome,
  commitInMain,
  commitProofOf,
  parseFocusOutcome,
} from "../../src/server/focus-outcome.ts"
import { settleJobFocus } from "../../src/server/server.ts"
import { git } from "../../src/selfedit/git.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PROPOSAL_ID = "prop-20261209-abcdef"

const JOB_ID = "20261209T060124Z-prf001"

const scratch: string[] = []

interface ProofRepo {
  repo: string
  merged: string
  unmerged: string
}

function cleanup(): void {
  for (const dir of scratch.splice(0)) rmTreeSync(dir)
}

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function commit(repo: string, file: string, body: string): Promise<string> {
  const run = async (args: string[]): Promise<string> => {
    const result = await git(repo, args)
    assert.equal(result.ok, true, `git ${args.join(" ")} failed in ${repo}: ${result.stderr}`)
    return result.stdout.trim()
  }
  writeFileSync(path.join(repo, file), body)
  await run(["add", file])
  await run(["-c", "user.name=ctrl", "-c", "user.email=ctrl@example.com", "commit", "-q", "-m", body])
  return await run(["rev-parse", "HEAD"])
}

async function makeRepo(): Promise<ProofRepo> {
  const repo = makeDir("ctrl-focus-proof-repo-")
  const init = await git(repo, ["init", "-q", "-b", "main"])
  assert.equal(init.ok, true, `git init failed in ${repo}: ${init.stderr}`)
  const merged = await commit(repo, "a.txt", "first")
  await git(repo, ["branch", "side"])
  await git(repo, ["checkout", "-q", "side"])
  const unmerged = await commit(repo, "b.txt", "second")
  const back = await git(repo, ["checkout", "-q", "main"])
  assert.equal(back.ok, true, `git checkout main failed: ${back.stderr}`)
  assert.notEqual(merged, unmerged, "the side branch holds a commit main never saw")
  return { repo, merged, unmerged }
}

test.after(() => {
  cleanup()
})

function seedBlocked(evidence: string[] = ["提案失败"]): DatabaseSync {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, { id: "foc-park", text: "等提案合入", accept: "提案合入 main", state: "open" })
  upsertFocusStrict(db, {
    id: "foc-park",
    state: "blocked",
    why: "worker 20261209T000000Z-prev failed: exit=1",
    blockedBy: [{ kind: "proposal", id: PROPOSAL_ID }],
    evidence,
  })
  return db
}

function seedDoing(): DatabaseSync {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, { id: "foc-park", text: "跑完就结账", accept: "worker 报出结论", state: "open" })
  upsertFocusStrict(db, { id: "foc-park", state: "doing", evidence: ["派单出去了"] })
  return db
}

function jobView(home: string): JobView {
  return {
    id: JOB_ID,
    task: "自动派单：focus foc-park",
    cwd: home,
    model: "fake-model",
    thinking: "max",
    startedAt: "2026-12-09T06:01:24.000Z",
    pid: 1,
    state: "exited",
    elapsedMs: 1_500,
    code: 0,
    focusId: "foc-park",
  }
}

function jobHome(log: string): string {
  const home = makeDir("ctrl-focus-proof-home-")
  mkdirSync(jobsDir(home), { recursive: true })
  const dir = path.join(jobsDir(home), JOB_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, LOG_FILENAME), log)
  writeFileSync(
    path.join(dir, META_FILENAME),
    JSON.stringify({ id: JOB_ID, task: "自动派单", cwd: "/tmp", model: "", thinking: "", pid: 1, focusId: "foc-park" }),
  )
  return home
}

test("the proof reader takes the first sha-shaped token that carries a hex letter", () => {
  assert.equal(commitProofOf("该改动已在 HEAD baa0ef1 落地"), "baa0ef1")
  assert.equal(commitProofOf("merge 0123456789abcdef0123456789abcdef01234567 done"), "0123456789abcdef0123456789abcdef01234567")
  assert.equal(commitProofOf("HEAD BAA0EF1 落地"), "baa0ef1", "an upper case sha is the same sha")
  assert.equal(commitProofOf("改了 3 个文件，跑了 20261209 次"), undefined, "digits are never read as a sha")
  assert.equal(commitProofOf("abcdef"), undefined, "six characters is too short to be a sha")
  assert.equal(commitProofOf("foc-review 已结账"), undefined)
  assert.equal(commitProofOf(""), undefined)
})

test("the proof check reads main through the repo it is handed", async () => {
  const { repo, merged, unmerged } = await makeRepo()
  assert.equal(commitInMain(repo, merged), true, "a commit on main is proven")
  assert.equal(commitInMain(repo, unmerged), false, "a commit main never saw is not proven")
  assert.equal(commitInMain(repo, `${"z".repeat(7)}`), false, "a token that is not a commit is not proven")
  assert.equal(commitInMain(undefined, merged), false, "without a repo nothing can be proven")
  assert.equal(commitInMain(makeDir("ctrl-focus-proof-empty-"), merged), false, "a directory that is not a repo proves nothing")
})

test("a parked focus waits in review when the worker pins a commit main already has", async () => {
  const { repo, merged } = await makeRepo()
  const db = seedBlocked()
  try {
    const settled = applyFocusOutcome(
      db,
      { focusId: "foc-park", jobId: JOB_ID, repo },
      { outcome: "done", detail: `改完了，HEAD ${merged}` },
    )
    assert.equal(settled?.state, "review", "a merged commit still needs an executable accept before done")
    const item = getFocus(db, "foc-park")
    assert.equal(item?.state, "review")
    assert.match(String(item?.why), /没有可机器执行的检查/u, "the stale failure reason is replaced by the missing checks")
    assert.ok((item?.blockedBy ?? []).some((ref) => ref.kind === "user"), "the review waits on the human")
    assert.ok((item?.evidence ?? []).includes(`commit:${merged}`), "the proof is kept as evidence")
    assert.ok(
      (item?.evidence ?? []).some((entry) => typeof entry === "object" && entry.kind === "job" && entry.id === JOB_ID),
      "the reporting job is still the evidence",
    )
  } finally {
    db.close()
  }
})

test("a parked focus stays parked when the done report carries no sha", () => {
  const db = seedBlocked()
  try {
    const settled = applyFocusOutcome(
      db,
      { focusId: "foc-park", jobId: JOB_ID, repo: makeDir("ctrl-focus-proof-norepo-") },
      { outcome: "done", detail: "代码改完了" },
    )
    assert.equal(settled?.state, "blocked", "an unproven done never unpark a focus")
    assert.equal(settled?.why, "worker 20261209T000000Z-prev failed: exit=1", "the parking reason survives")
    assert.deepEqual(settled?.blockedBy, [{ kind: "proposal", id: PROPOSAL_ID }], "the park ref survives")
    assert.ok(
      (settled?.evidence ?? []).includes(`${UNVERIFIED_DONE_NOTE}: 代码改完了`),
      "the unverified report is recorded so the loop is visible",
    )
  } finally {
    db.close()
  }
})

test("a parked focus stays parked when the sha it names never reached main", async () => {
  const { repo, unmerged } = await makeRepo()
  const db = seedBlocked()
  try {
    const settled = applyFocusOutcome(
      db,
      { focusId: "foc-park", jobId: JOB_ID, repo },
      { outcome: "done", detail: `已在 ${unmerged} 落地` },
    )
    assert.equal(settled?.state, "blocked", "a side branch commit is not a done proof")
    assert.ok(
      (settled?.evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith(`${UNVERIFIED_DONE_NOTE}: 已在 ${unmerged}`)),
      "the refused proof is recorded",
    )
    assert.deepEqual(settled?.blockedBy, [{ kind: "proposal", id: PROPOSAL_ID }], "the park ref survives")
  } finally {
    db.close()
  }
})

test("an open focus lands review on a plain done report without a sha", () => {
  const db = seedDoing()
  try {
    const settled = applyFocusOutcome(db, { focusId: "foc-park", jobId: JOB_ID }, { outcome: "done", detail: "npm test 全绿" })
    assert.equal(settled?.state, "review", "no executable checks means no done")
    assert.equal(getFocus(db, "foc-park")?.state, "review")
  } finally {
    db.close()
  }
})

test("a doing focus lands review on a done report that pins a commit main has", async () => {
  const { repo, merged } = await makeRepo()
  const db = seedDoing()
  try {
    const settled = applyFocusOutcome(
      db,
      { focusId: "foc-park", jobId: JOB_ID, repo },
      { outcome: "done", detail: `全绿，HEAD ${merged}` },
    )
    assert.equal(settled?.state, "review", "a merged commit is evidence, not an executable accept")
    assert.ok((settled?.evidence ?? []).includes(`commit:${merged}`), "a verified commit carries its proof")
  } finally {
    db.close()
  }
})

test("a partial report on a parked focus keeps the old park behaviour", () => {
  const db = seedBlocked()
  const before = getFocus(db, "foc-park")
  try {
    const settled = applyFocusOutcome(db, { focusId: "foc-park", jobId: JOB_ID }, { outcome: "partial", detail: "还差 e2e" })
    assert.equal(settled?.state, "blocked", "a partial report does not unpark a focus")
    assert.equal(settled?.text, before?.text, "the still-missing note is not glued onto a parked focus")
    assert.equal(settled?.why, before?.why)
    assert.ok((settled?.evidence ?? []).includes("还差 e2e"), "the detail still lands as evidence")
    assert.ok(
      !(settled?.evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith(UNVERIFIED_DONE_NOTE)),
      "a partial report is never labelled as an unverified done",
    )
  } finally {
    db.close()
  }
})

test("a done focus is never dragged back to blocked by the failed proposal it followed", () => {
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-settled", text: "已经结账", evidence: ["shipped"], state: "done" })
    syncFocusOnClosed(db, PROPOSAL_ID, "failed", "post-boot 回滚: verify-boot FAIL")
    const item = getFocus(db, "foc-settled")
    assert.equal(item?.state, "done", "the failed sync leaves a done focus done")
    assert.equal(item?.why, undefined, "no failure reason is stamped on it")
    assert.deepEqual(item?.evidence, ["shipped"], "no failure note is glued onto it")
    assert.deepEqual(item?.blockedBy, undefined, "it gains no park ref, so the scheduler has nothing to redispatch")
  } finally {
    db.close()
  }
})

test("an applied report is never re-processed, even with a good sha", async () => {
  const { repo, merged } = await makeRepo()
  const db = openMemoryDb(":memory:")
  try {
    upsertFocusStrict(db, { id: "foc-merged", text: "已经合入", accept: "合入 main", evidence: ["applied:0123456789ab"], state: "open" })
    upsertFocusStrict(db, { id: "foc-merged", state: "doing", evidence: ["applied:0123456789ab"] })
    const before = getFocus(db, "foc-merged")
    const kept = applyFocusOutcome(
      db,
      { focusId: "foc-merged", jobId: JOB_ID, repo },
      { outcome: "done", detail: `HEAD ${merged}` },
    )
    assert.equal(kept?.state, "doing", "the applied evidence keeps the row where the merge put it")
    assert.deepEqual(kept?.evidence, before?.evidence, "no evidence entry is appended")
    assert.equal(kept?.updatedAt, before?.updatedAt, "no transition is written")
  } finally {
    db.close()
  }
})

test("the task book demands a main sha and spells out what a missing one costs", () => {
  const lines = focusOutcomeTaskLines()
  const text = lines.join("\n")
  assert.match(text, /报 done 必须给一个 main 上的 commit sha/u, "the worker is told the sha is mandatory")
  assert.match(text, /commit sha（改了哪些文件、跑了什么命令、输出是什么）/u, "the done template names the sha")
  assert.match(text, /没有 sha 的 done 会被记成 unverified，focus 不会关/u, "the worker is told what an unproven done costs")
  assert.equal(lines.filter((line) => line.includes(FOCUS_OUTCOME_MARKER)).length, 3, "the three markers stay three")
  const echoed = parseFocusOutcome(`${FOCUS_OUTCOME_MARKER}: done — 一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）`)
  assert.equal(echoed, undefined, "an echoed template line is still not a report")
})

test("the job exit lands a parked focus in review when the sha is on main", async () => {
  const { repo, merged } = await makeRepo()
  const home = jobHome(`读了仓库\n${FOCUS_OUTCOME_MARKER}: done — 该改动已在 HEAD ${merged} 落地\n`)
  const db = seedBlocked()
  try {
    const settled = settleJobFocus({ db, agentHome: home, job: jobView(home), repo })
    assert.equal(settled?.state, "review", "the log line with a real sha still needs executable checks")
    assert.ok((getFocus(db, "foc-park")?.evidence ?? []).includes(`commit:${merged}`))
  } finally {
    db.close()
  }
})

test("the job exit leaves a parked focus parked when its sha is not on main", async () => {
  const { repo, unmerged } = await makeRepo()
  const home = jobHome(`读了仓库\n${FOCUS_OUTCOME_MARKER}: done — 已在 ${unmerged} 落地\n`)
  const db = seedBlocked()
  try {
    const settled = settleJobFocus({ db, agentHome: home, job: jobView(home), repo })
    assert.equal(settled?.state, "blocked", "an unreachable sha never closes the focus")
    assert.ok(
      (getFocus(db, "foc-park")?.evidence ?? []).some(
        (entry) => typeof entry === "string" && entry.startsWith(UNVERIFIED_DONE_NOTE),
      ),
    )
  } finally {
    db.close()
  }
})
