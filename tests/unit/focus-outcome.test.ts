import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { JobView } from "../../src/jobs/store.ts"
import { LOG_FILENAME, META_FILENAME, jobsDir } from "../../src/jobs/store.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { EXITED_WITHOUT_CODE_DETAIL, completeFocus, getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import { FOCUS_OUTCOME_MARKER, focusOutcomeTaskLines, schedulerWorkerTask } from "../../src/server/scheduler.ts"
import { applyFocusOutcome, parseFocusOutcome } from "../../src/server/focus-outcome.ts"
import { jobExitHandler, settleJobFocus } from "../../src/server/server.ts"
import type { JobExitWiring } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const JOB_ID = "20261128T014359Z-abc123"

const JOB: JobView = {
  id: JOB_ID,
  task: "自动派单：focus foc-review",
  cwd: "/tmp",
  model: "fake-model",
  thinking: "max",
  startedAt: "2026-11-28T01:43:59.000Z",
  pid: 1,
  state: "exited",
  elapsedMs: 1_500,
  code: 0,
  focusId: "foc-review",
}

function seedReview(evidence: string[] = ["做到一半"]): ReturnType<typeof openMemoryDb> {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, {
    id: "foc-review",
    text: "把 pump 改成直接派 worker",
    accept: "npm test 全绿并且 worker 真的起来了",
    evidence,
    state: "review",
  })
  return db
}

function seedDoing(): ReturnType<typeof openMemoryDb> {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, {
    id: "foc-review",
    text: "跑完就结账",
    accept: "worker 报出结论",
    state: "open",
  })
  upsertFocusStrict(db, { id: "foc-review", state: "doing", evidence: ["派单出去了"] })
  return db
}

function jobHome(log: string): string {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-outcome-"))
  mkdirSync(jobsDir(home), { recursive: true })
  const dir = path.join(jobsDir(home), JOB_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, LOG_FILENAME), log)
  writeFileSync(path.join(dir, META_FILENAME), JSON.stringify({ id: JOB_ID, task: JOB.task, cwd: "/tmp", model: "", thinking: "", pid: 1, focusId: "foc-review" }))
  return home
}

test("the worker task book carries the closing instruction it must report", () => {
  const text = schedulerWorkerTask({ ...JOB, id: "foc-review", text: "把 pump 改成直接派 worker", state: "review", updatedAt: "2026-11-20T00:00:00.000Z" })
  assert.match(text, /收尾（必须做）/u, "the task book states the closing step")
  assert.match(text, /FOCUS_OUTCOME: done — /u, "done is spelled out")
  assert.match(text, /FOCUS_OUTCOME: partial — /u, "partial is spelled out")
  assert.match(text, /FOCUS_OUTCOME: dropped — /u, "dropped is spelled out")
  assert.match(text, /不要只报告不改结论/u)
  assert.match(text, /会被再次派发，造成重复劳动/u, "the worker is told what silence costs")
  const lines = focusOutcomeTaskLines()
  assert.equal(lines.filter((line) => line.includes(FOCUS_OUTCOME_MARKER)).length, 3)
})

test("the parser reads the last outcome line and its detail", () => {
  assert.deepEqual(parseFocusOutcome("干活\nFOCUS_OUTCOME: done — 改了 schedular.ts"), {
    outcome: "done",
    detail: "改了 schedular.ts",
  })
  assert.deepEqual(parseFocusOutcome("FOCUS_OUTCOME: partial - 还差 e2e"), {
    outcome: "partial",
    detail: "还差 e2e",
  })
  assert.deepEqual(parseFocusOutcome("FOCUS_OUTCOME:dropped: 环境缺依赖"), {
    outcome: "dropped",
    detail: "环境缺依赖",
  })
  assert.equal(
    parseFocusOutcome("FOCUS_OUTCOME: done — 第一稿\nFOCUS_OUTCOME: partial — 第二稿")?.outcome,
    "partial",
    "the last line wins",
  )
  assert.equal(parseFocusOutcome("没有任何结论"), undefined)
  assert.equal(parseFocusOutcome(""), undefined)
})

test("a done report with no executable checks lands review and keeps the evidence it found", () => {
  const db = seedReview()
  try {
    const settled = applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, {
      outcome: "done",
      detail: "npm test 全绿",
    })
    assert.equal(settled?.state, "review", "a done claim is not a delivery without machine checks")
    assert.match(String(settled?.why), /没有可机器执行的检查/u)
    const item = getFocus(db, "foc-review")
    assert.equal(item?.state, "review")
    assert.ok(
      item?.evidence?.some((entry) => typeof entry === "object" && entry.kind === "job" && entry.id === JOB_ID),
      "the verifying job is the evidence",
    )
    assert.ok(item?.evidence?.includes("npm test 全绿"), "the reported proof lands in evidence")
    assert.ok(item?.evidence?.includes("做到一半"), "the earlier evidence is kept")
  } finally {
    db.close()
  }
})

test("a partial report keeps the focus open and writes what is missing", () => {
  const db = seedReview()
  try {
    const settled = applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, {
      outcome: "partial",
      detail: "还差 e2e",
    })
    assert.equal(settled?.state, "open", "a partial report reopens the focus")
    assert.match(settled?.text ?? "", /还差 e2e/u, "the missing part is written into the text")
    assert.equal(getFocus(db, "foc-review")?.state, "open")
    const again = applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, {
      outcome: "partial",
      detail: "还差 e2e",
    })
    assert.equal(
      (again?.text ?? "").split("（还差：还差 e2e）").length - 1,
      1,
      "the same missing note is never appended twice",
    )
  } finally {
    db.close()
  }
})

test("a dropped report drops the focus with the reason the worker gave", () => {
  const db = seedReview()
  try {
    const settled = applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, {
      outcome: "dropped",
      detail: "环境里没有 pi 二进制",
    })
    assert.equal(settled?.state, "dropped")
    assert.equal(settled?.reason, "环境里没有 pi 二进制")
    assert.equal(getFocus(db, "foc-review")?.state, "dropped")
  } finally {
    db.close()
  }
})

test("a stale or unknown report never moves a settled focus", () => {
  const db = seedReview()
  try {
    assert.equal(
      applyFocusOutcome(db, { focusId: "missing", jobId: JOB_ID }, { outcome: "done", detail: "" }),
      undefined,
      "an unknown focus is ignored",
    )
    applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, { outcome: "done", detail: "全绿" })
    assert.equal(getFocus(db, "foc-review")?.state, "review", "the done claim waits in review")
    completeFocus(db, "foc-review")
    assert.equal(
      applyFocusOutcome(db, { focusId: "foc-review", jobId: JOB_ID }, { outcome: "partial", detail: "又不行了" }),
      undefined,
      "a settled focus is never reopened by a late report",
    )
    assert.equal(getFocus(db, "foc-review")?.state, "done")
  } finally {
    db.close()
  }
})

function seedApplied(): ReturnType<typeof openMemoryDb> {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, {
    id: "foc-review",
    text: "已经合入的票",
    accept: "worker 报什么都不改状态",
    state: "open",
  })
  upsertFocusStrict(db, { id: "foc-review", state: "doing", evidence: ["派单出去了", "applied:abc123"] })
  return db
}

test("a report never rewrites a focus that already carries applied evidence", () => {
  const db = seedApplied()
  try {
    const before = getFocus(db, "foc-review")
    for (const outcome of ["done", "partial", "dropped"] as const) {
      const kept = applyFocusOutcome(
        db,
        { focusId: "foc-review", jobId: JOB_ID },
        { outcome, detail: "worker 想改状态" },
        new Date("2026-12-04T00:00:00.000Z"),
      )
      assert.equal(kept?.state, "doing", `a ${outcome} report leaves the merged ticket where the merge put it`)
      assert.deepEqual(kept?.evidence, before?.evidence, "no evidence entry is appended")
      assert.equal(kept?.updatedAt, before?.updatedAt, "no transition is written")
    }
    assert.equal(getFocus(db, "foc-review")?.state, "doing", "the stored row never moved")
  } finally {
    db.close()
  }
})

function seedBlocked(): ReturnType<typeof openMemoryDb> {
  const db = openMemoryDb(":memory:")
  upsertFocusStrict(db, {
    id: "foc-review",
    text: "等提案合入",
    accept: "提案合入 main",
    state: "open",
  })
  upsertFocusStrict(db, {
    id: "foc-review",
    state: "blocked",
    why: "提案失败: gate went red",
    blockedBy: [{ kind: "proposal", id: "20261121-123456" }],
    evidence: ["提案失败"],
  })
  return db
}

test("a done report never overwrites a blocked focus", () => {
  const db = seedBlocked()
  try {
    const before = getFocus(db, "foc-review")
    const settled = applyFocusOutcome(
      db,
      { focusId: "foc-review", jobId: JOB_ID },
      { outcome: "done", detail: "代码改完了" },
    )
    assert.ok(settled, "the report still lands as evidence")
    assert.equal(settled.state, "blocked", "the park wins over the worker's done report")
    assert.equal(settled.why, before?.why, "the parking reason survives")
    assert.deepEqual(settled.blockedBy, before?.blockedBy, "the park ref survives")
    assert.ok(
      (settled.evidence ?? []).some((entry) => typeof entry === "object" && entry.kind === "job" && entry.id === JOB_ID),
      "the job is recorded on the parked focus",
    )
    assert.ok((settled.evidence ?? []).includes("代码改完了"), "the worker detail is recorded")

    const partial = applyFocusOutcome(
      db,
      { focusId: "foc-review", jobId: JOB_ID },
      { outcome: "partial", detail: "还差 e2e" },
    )
    assert.equal(partial?.state, "blocked", "a partial report does not reopen the park either")
    assert.equal(partial?.text, before?.text, "the still-missing note is not glued onto a parked focus")
  } finally {
    db.close()
  }
})

test("the job exit handler settles the focus from the worker log before the wake", async () => {
  const home = jobHome("读了仓库\nFOCUS_OUTCOME: done — npm test 全绿\n")
  const db = seedReview()
  const order: string[] = []
  try {
    const handler = jobExitHandler({
      handleExit: async () => undefined,
      settleFocus: (job) => {
        const settled = settleJobFocus({ db, agentHome: home, job })
        order.push(`settle:${settled?.state ?? "none"}`)
      },
      notifyScheduler: () => {
        order.push("scheduler")
      },
      wake: () => {
        order.push("wake")
      },
      warn: () => undefined,
    })
    assert.equal(await handler(JOB), undefined)
    assert.deepEqual(
      order,
      ["settle:review", "scheduler", "wake"],
      "the done claim is parked for review before the scheduler reads it and before the wake",
    )
    assert.equal(getFocus(db, "foc-review")?.state, "review")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a worker log without an outcome line leaves the focus exactly as it was", async () => {
  const home = jobHome("只跑了一半，没有结论\n")
  const db = seedReview()
  try {
    const handler = jobExitHandler({
      handleExit: async () => undefined,
      settleFocus: (job) => {
        assert.equal(settleJobFocus({ db, agentHome: home, job }), undefined)
      },
      notifyScheduler: () => undefined,
      wake: () => undefined,
      warn: () => undefined,
    })
    await handler(JOB)
    assert.equal(getFocus(db, "foc-review")?.state, "review", "a silent worker changes nothing")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a job that exited without a code but wrote its report lands review, not done", () => {
  const home = jobHome("跑了 28 秒\n完整报告：四条改动全部运行时实证通过\n")
  const db = seedDoing()
  try {
    const settled = settleJobFocus({ db, agentHome: home, job: { ...JOB, code: null } })
    assert.equal(settled?.state, "review", "output alone never stands in for a closing declaration")
    assert.match(settled?.why ?? "", /未给出 FOCUS_OUTCOME 结案声明/u)
    assert.match(settled?.why ?? "", /待核实/u)
    assert.ok(settled?.evidence?.includes(EXITED_WITHOUT_CODE_DETAIL), JSON.stringify(settled?.evidence))
    assert.ok(
      settled?.evidence?.some((entry) => typeof entry !== "string" && entry.kind === "job" && entry.id === JOB_ID),
      "the job stays as evidence",
    )
    assert.deepEqual(settled?.blockedBy?.map((ref) => ref.kind), ["job", "user"], "the review waits on a human")
    assert.equal(getFocus(db, "foc-review")?.state, "review")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a job that exited without a code and wrote nothing is still parked", () => {
  const home = jobHome("")
  const db = seedDoing()
  try {
    const settled = settleJobFocus({ db, agentHome: home, job: { ...JOB, code: null } })
    assert.equal(settled?.state, "blocked", "no code and no output is still unknown")
    assert.match(settled?.why ?? "", /exit=\?/u)
    assert.equal(getFocus(db, "foc-review")?.state, "blocked")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("a settle that throws is logged and the wake still lands", async () => {
  const warnings: string[] = []
  const order: string[] = []
  const wiring: JobExitWiring = {
    handleExit: async () => undefined,
    settleFocus: () => {
      throw new Error("the memory database is gone")
    },
    notifyScheduler: () => {
      order.push("scheduler")
    },
    wake: () => {
      order.push("wake")
    },
    warn: (line) => {
      warnings.push(line)
    },
  }
  await jobExitHandler(wiring)(JOB)
  assert.deepEqual(order, ["scheduler", "wake"], "a failed settle never swallows the wake")
  assert.equal(warnings.length, 1, JSON.stringify(warnings))
  assert.ok(warnings[0]?.includes(JOB_ID), warnings[0])
  assert.ok(warnings[0]?.includes("the memory database is gone"), warnings[0])
})

test("the runner wires the focus settle into the ordered exit handler", () => {
  const source = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(source, /settleFocus: \(job\) => \{/, "the exit path settles the focus a worker reported on")
  const settle = /settleJobFocus\(\{([\s\S]*?)\}\)\n/.exec(source)?.[1] ?? ""
  for (const field of ["db: ctx.memory.handle()", "agentHome: ctx.agentHome", "job", "repo: ctx.repoRoot"]) {
    assert.ok(settle.includes(field), `the settle gets ${field} and the repo ctrl owns: ${settle}`)
  }
  assert.match(settle, /advance: focusAdvanceDeps\(ctx\)/, "the settle carries the advance wiring")
  assert.match(source, /worker \$\{job\.id\} settled focus \$\{settled\.id\} as \$\{settled\.state\}/)
})
