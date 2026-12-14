import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { jobRecordFromView, syncJobRecord } from "../../src/jobs/records.ts"
import { jobsDir } from "../../src/jobs/store.ts"
import { schedulerReworkSession } from "../../src/jobs/rework.ts"
import {
  completeFocus,
  getFocus,
  incrementFocusRelayCount,
  listFocus,
  reconcileTickets,
  transitionFocus,
  upsertFocusStrict,
} from "../../src/memory/focus.ts"
import { createAnswerQuestionTool } from "../../src/memory/answer-question.ts"
import { findOpenQuestionOnFocus, openQuestions } from "../../src/memory/questions.ts"
import { parseStructuredFocusOutcome } from "../../src/server/focus-outcome.ts"
import { createFocusBench, focusBenchJson, writeFocusBenchJob } from "../support/focus-bench.ts"

test("next keeps the background moving: stage and checkpoint move on, one worker after another", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-relay",
      text: "把三块拼图拼完",
      title: "三块拼图",
      accept: "三块都拼上",
      state: "open",
      plan: [
        { id: "s1", title: "第一块" },
        { id: "s2", title: "第二块" },
        { id: "s3", title: "第三块" },
      ],
      stage: "s1",
    })
    upsertFocusStrict(b.db, { id: "foc-relay", state: "doing", evidence: ["派单出去了"] })

    const first = b.settle(
      "foc-relay",
      focusBenchJson({ outcome: "next", completedStage: "s1", nextStage: "s2", checkpoint: "第一块拼好了", nextTask: "拼第二块" }),
    )
    assert.equal(first?.state, "open", "the relay hands the item straight back to the queue")
    assert.equal(first?.stage, "s2", "the stage moves to the one the worker named")
    assert.equal(first?.checkpoint, "第一块拼好了", "the checkpoint is what the next worker starts from")
    assert.equal(first?.relayCount, 1)
    assert.equal(first?.leaseJobId, undefined, "the lease is released so the next dispatch can take it")
    assert.equal(b.notices.length, 0, "an intermediate step never writes a focus notice")
    assert.ok(
      (first?.evidence ?? []).some((entry) => typeof entry === "string" && entry.includes("拼第二块")),
      "the next step is on the record",
    )

    assert.equal(b.tick(), true, "the scheduler picks the relayed item up on the next tick")
    assert.deepEqual(b.dispatches.map((entry) => entry.focusId), ["foc-relay"])
    const task = b.dispatches[0]?.task ?? ""
    assert.match(task, /断点：第一块拼好了/u, "the task book carries the checkpoint")
    assert.match(task, /当前阶段：2\/3 第二块/u, "the task book carries the moved stage")
    assert.match(task, /计划：1\. s1 第一块 → 2\. s2 第二块 → 3\. s3 第三块/u, "the plan line prints the ids the worker has to copy")
    assert.match(task, /nextStage 必须原样照抄/u, "and says the stage is an id verbatim, not its ordinal")
    assert.match(task, /拼第二块/u, "the task book carries the next step")
    assert.match(task, /FOCUS_OUTCOME_JSON/u, "the task book explains the structured hand-off")

    transitionFocus(b.db, {
      id: "foc-relay",
      state: "doing",
      evidence: ["第二步派单出去了"],
      system: true,
      systemKind: "dispatch-claim",
      systemReason: "test dispatch",
    })
    const second = b.settle(
      "foc-relay",
      "```focus-outcome\n" +
        JSON.stringify({ outcome: "next", completedStage: "s2", nextStage: "s3", checkpoint: "第二块拼好了", nextTask: "拼第三块" }, null, 2) +
        "\n```\n",
    )
    assert.equal(second?.stage, "s3")
    assert.equal(second?.relayCount, 2)

    transitionFocus(b.db, {
      id: "foc-relay",
      state: "doing",
      evidence: ["第三步派单出去了"],
      system: true,
      systemKind: "dispatch-claim",
      systemReason: "test dispatch",
    })
    const done = b.settle("foc-relay", focusBenchJson({ outcome: "done", summary: "三块都拼上了" }))
    assert.equal(done?.state, "review", "the last stage waits for the human because the accept has no checks")
    assert.equal(b.notices.length, 1, "the review is announced with the missing checks")
    assert.equal(b.notices[0]?.kind, "review")
    assert.match(b.notices[0]?.summary ?? "", /没有可机器执行的检查/u)
    assert.equal(b.dispatches.length, 1, "the scheduler was never asked to wake the main conversation")
  } finally {
    b.close()
  }
})

test("a next that names a stage the plan does not carry is refused with the legal ids", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-typo",
      text: "拼三块图",
      title: "拼三块图",
      accept: "三块都拼上",
      state: "open",
      plan: [
        { id: "s1", title: "第一块" },
        { id: "s2", title: "第二块" },
        { id: "s3", title: "第三块" },
      ],
      stage: "s1",
    })
    upsertFocusStrict(b.db, { id: "foc-typo", state: "doing", evidence: ["派单出去了"] })

    const refused = b.settle(
      "foc-typo",
      focusBenchJson({ outcome: "next", completedStage: "s1", nextStage: "2", checkpoint: "第一块拼好了", nextTask: "拼第二块" }),
    )
    assert.equal(refused?.state, "blocked", "a guessed stage parks the item instead of moving it silently")
    assert.match(refused?.why ?? "", /stage "2" 不是计划里的阶段 id/u, "the mistake is named")
    assert.match(refused?.why ?? "", /合法 id：s1, s2, s3/u, "and the legal ids are listed")
    assert.equal(refused?.stage, "s1", "the stage did not move to a guess")
    assert.equal(refused?.relayCount ?? 0, 0, "a refused relay burns no relay budget")
    assert.equal(refused?.leaseJobId, undefined, "the dead worker's lease is released")
    const notice = b.notices.at(-1)
    assert.equal(notice?.kind, "blocked_user", "the human sees the refusal")
    assert.match(notice?.summary ?? "", /合法 id：s1, s2, s3/u, "the notice carries the ids too")
    assert.equal(b.tick(), false, "a parked item is not dispatched again")
    assert.deepEqual(b.dispatches, [], "and no worker picks it up")
  } finally {
    b.close()
  }
})

test("a done lands on the last stage of its plan instead of the one it happened to stop on", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-finish",
      text: "走完三段",
      title: "走完三段",
      accept: "三段都过",
      state: "open",
      plan: [
        { id: "s1", title: "第一块" },
        { id: "s2", title: "第二块" },
        { id: "s3", title: "第三块" },
      ],
      stage: "s1",
    })
    upsertFocusStrict(b.db, { id: "foc-finish", state: "doing", evidence: ["派单出去了"] })
    const done = b.settle("foc-finish", focusBenchJson({ outcome: "done", summary: "一次做完了三段" }))
    assert.equal(done?.state, "review", "a done claim without checks waits for the human first")
    const closed = completeFocus(b.db, "foc-finish")
    assert.equal(closed?.state, "done")
    assert.equal(closed?.stage, "s3", "a done row reads as the last stage, never as step 1 of 3")
    assert.deepEqual(closed?.plan?.map((entry) => entry.id), ["s1", "s2", "s3"], "the plan stays what it finished with")
  } finally {
    b.close()
  }
})

test("a relayed focus continues on the same pi session instead of a cold start", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-session",
      text: "接着上一轮做",
      title: "接着做",
      accept: "做完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-session", state: "doing", evidence: ["派单出去了"] })
    const settled = b.settle(
      "foc-session",
      focusBenchJson({ outcome: "next", checkpoint: "做到一半", nextTask: "接着做", reuseSession: true }),
    )
    assert.equal(settled?.state, "open")
    const id = "20261201T090900Z-sess01"
    const view = writeFocusBenchJob(b.home, id, "foc-session", "这一轮做完了\n", { state: "exited" })
    syncJobRecord(b.db, jobRecordFromView(view))
    mkdirSync(path.join(jobsDir(b.home), id, "pi"), { recursive: true })
    writeFileSync(path.join(jobsDir(b.home), id, "pi", "session.jsonl"), '{"type":"session"}\n', "utf8")
    const session = schedulerReworkSession({
      agentHome: b.home,
      db: b.db,
      focusId: "foc-session",
      warn: () => {},
    })
    assert.ok(session, "the finished worker session is found")
    assert.equal(session?.jobId, id, "the next dispatch continues the same job")
    assert.match(session?.sessionPath ?? "", /session\.jsonl$/u, "and the same pi session file")
  } finally {
    b.close()
  }
})

test("a worker that asks for a fresh session gets one on the next relay", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, { id: "foc-fresh", text: "换个会话接着做", title: "换会话", accept: "做完", state: "open" })
    upsertFocusStrict(b.db, { id: "foc-fresh", state: "doing", evidence: ["派单出去了"] })
    upsertFocusStrict(b.db, { id: "foc-keep", text: "接着这个会话做", title: "接着做", accept: "做完", state: "open" })
    upsertFocusStrict(b.db, { id: "foc-keep", state: "doing", evidence: ["派单出去了"] })
    b.settle(
      "foc-fresh",
      focusBenchJson({ outcome: "next", checkpoint: "做到一半", nextTask: "接着做", reuseSession: false }),
      { jobId: "20261201T091000Z-fresh1" },
    )
    b.settle("foc-keep", focusBenchJson({ outcome: "next", checkpoint: "做到一半", nextTask: "接着做" }), {
      jobId: "20261201T091001Z-keep01",
    })
    for (const id of ["20261201T091000Z-fresh1", "20261201T091001Z-keep01"]) {
      mkdirSync(path.join(jobsDir(b.home), id, "pi"), { recursive: true })
      writeFileSync(path.join(jobsDir(b.home), id, "pi", "session.jsonl"), '{"type":"session"}\n', "utf8")
    }
    const fresh = schedulerReworkSession({ agentHome: b.home, db: b.db, focusId: "foc-fresh", warn: () => {} })
    assert.equal(fresh, undefined, "reuseSession:false leaves a marker that keeps the stale session closed")
    const kept = schedulerReworkSession({ agentHome: b.home, db: b.db, focusId: "foc-keep", warn: () => {} })
    assert.equal(kept?.jobId, "20261201T091001Z-keep01", "the default relay continues the session it came from")
  } finally {
    b.close()
  }
})

test("ask_user parks the item on a question and the answer releases it by itself", async () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-ask",
      text: "按方向改一版",
      title: "改一版",
      accept: "方向定了就改完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-ask", state: "doing", evidence: ["派单出去了"] })
    const parked = b.settle(
      "foc-ask",
      focusBenchJson({ outcome: "ask_user", question: "往哪个方向改", options: ["甲", "乙"], key: "direction" }),
    )
    assert.equal(parked?.state, "blocked", "the item waits instead of guessing")
    assert.equal(parked?.leaseJobId, undefined)
    const question = findOpenQuestionOnFocus(b.db, "foc-ask")
    assert.ok(question, "the question lands in the questions table")
    assert.deepEqual(question?.options, ["甲", "乙"])
    assert.deepEqual(parked?.blockedBy, [
      { kind: "user", id: question?.id, note: "往哪个方向改" },
    ])
    assert.equal(openQuestions(b.db).length, 1)
    assert.equal(b.notices.length, 1, "the human is told through a focus notice")
    assert.equal(b.notices[0]?.kind, "blocked_user")
    assert.equal(b.notices[0]?.questionId, question?.id)
    assert.match(b.notices[0]?.summary ?? "", /往哪个方向改/u)

    const answered = await createAnswerQuestionTool({
      db: b.db,
      onFocusChange: () => {},
    }).execute({ question_id: question?.id, answer: "往甲改" }, { cwd: "/tmp", allowBash: false, timeoutMs: 1_000, maxOutputChars: 1_000 })
    assert.equal(answered.ok, true, answered.output)
    const released = getFocus(b.db, "foc-ask")
    assert.equal(released?.state, "open", "the answer releases the parked item")
    assert.equal(b.tick(), true, "and the scheduler carries on")
    assert.deepEqual(b.dispatches.map((entry) => entry.focusId), ["foc-ask"])
  } finally {
    b.close()
  }
})

test("split fans out a topologically ordered set of children and the goal settles when they are all done", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-goal",
      text: "把大目标拆开做",
      title: "大目标",
      accept: "全部做完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-goal", state: "doing", evidence: ["派单出去了"] })
    const goal = b.settle(
      "foc-goal",
      focusBenchJson({
        outcome: "split",
        children: [
          { key: "a", title: "甲", text: "做甲", accept: "甲完成" },
          { key: "b", title: "乙", text: "做乙", accept: "乙完成" },
          { key: "c", title: "丙", text: "做丙", accept: "丙完成", dependsOn: ["a", "b"] },
        ],
      }),
    )
    assert.equal(goal?.state, "open")
    assert.equal(goal?.kind, "goal", "the parent becomes a goal held by its children")
    assert.equal(goal?.leaseJobId, undefined)
    const children = listFocus(b.db, { includeDone: true, limit: "all" }).filter((item) => item.parent === "foc-goal")
    assert.equal(children.length, 3)
    const byTitle = new Map(children.map((child) => [child.title, child]))
    const alpha = byTitle.get("甲")
    const beta = byTitle.get("乙")
    const gamma = byTitle.get("丙")
    assert.ok(alpha && beta && gamma)
    assert.deepEqual(gamma.blockedBy, [{ kind: "focus", id: alpha.id }, { kind: "focus", id: beta.id }])

    for (let round = 0; round < 4 && b.tick(); round += 1) {}
    assert.deepEqual(
      b.dispatches.map((entry) => entry.focusId).sort(),
      [alpha.id, beta.id].sort(),
      "the children without dependencies go out first, the dependent one waits",
    )
    assert.deepEqual(b.notices, [], "a healthy split writes no notice")

    for (const child of [alpha, beta]) {
      b.settle(child.id, focusBenchJson({ outcome: "done", summary: `${child.title}完成` }))
      completeFocus(b.db, child.id)
    }
    assert.equal(getFocus(b.db, gamma.id)?.state, "open", "the dependent child is ready now")
    assert.equal(getFocus(b.db, "foc-goal")?.state, "open", "the goal is still held by its live child")
    const reconciled = reconcileTickets({ db: b.db, agentHome: b.home, isJobAlive: () => false })
    assert.deepEqual(reconciled.changed, [], "nothing settles while a child is still live")

    b.settle(gamma.id, focusBenchJson({ outcome: "done", summary: "丙完成" }))
    completeFocus(b.db, gamma.id)
    const settled = reconcileTickets({ db: b.db, agentHome: b.home, isJobAlive: () => false })
    assert.deepEqual(settled.changed.map((entry) => entry.rule), ["goal-settled"])
    const done = getFocus(b.db, "foc-goal")
    assert.equal(done?.state, "done", "all children done settles the goal")
    assert.ok((done?.evidence ?? []).some((entry) => typeof entry === "string" && entry.includes("3/3")))
  } finally {
    b.close()
  }
})

test("a split over the fan-out cap parks the item on the human instead of exploding", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-boom",
      text: "一次拆一大把",
      title: "拆一大把",
      accept: "拆完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-boom", state: "doing", evidence: ["派单出去了"] })
    const children = Array.from({ length: 7 }, (_, index) => ({
      key: `k${index}`,
      title: `子 ${index}`,
      text: `做 ${index}`,
      accept: `子 ${index} 完成`,
    }))
    const parked = b.settle("foc-boom", focusBenchJson({ outcome: "split", children }))
    assert.equal(parked?.state, "blocked")
    assert.match(parked?.why ?? "", /拆解被拒绝/u)
    assert.match(parked?.why ?? "", /超过单次上限 6/u)
    assert.equal(listFocus(b.db, { includeDone: true, limit: "all" }).filter((item) => item.parent === "foc-boom").length, 0)
    assert.equal(b.notices.length, 1)
    assert.equal(b.notices[0]?.kind, "blocked_user")
    assert.match(b.notices[0]?.summary ?? "", /拆解被拒绝/u)
  } finally {
    b.close()
  }
})

test("the relay cap stops a next loop on the human instead of burning tokens forever", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-cap",
      text: "一直接力",
      title: "一直接力",
      accept: "接完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-cap", state: "doing", evidence: ["派单出去了"] })
    for (let index = 0; index < 8; index += 1) incrementFocusRelayCount(b.db, "foc-cap")
    const blocked = b.settle("foc-cap", focusBenchJson({ outcome: "next", checkpoint: "走到第八轮", nextTask: "还想继续" }))
    assert.equal(blocked?.state, "blocked", "the cap parks the work")
    assert.match(blocked?.why ?? "", /自动接力已达上限（8 轮）/u)
    assert.match(blocked?.why ?? "", /走到第八轮/u, "the checkpoint is kept in the why")
    assert.equal(blocked?.relayCount, 8, "the spent quota is not spent twice")
    assert.equal(b.notices.length, 1)
    assert.equal(b.notices[0]?.kind, "blocked_user")
    assert.equal(b.tick(), false, "a parked item is not dispatched again")
    assert.deepEqual(b.dispatches, [])
  } finally {
    b.close()
  }
})

test("blocked waits on the refs it names and dropped says why", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-blocked",
      text: "等接口上线",
      title: "等接口",
      accept: "接口上线",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-blocked", state: "doing", evidence: ["派单出去了"] })
    const parked = b.settle(
      "foc-blocked",
      focusBenchJson({ outcome: "blocked", why: "接口还没上线", blockedBy: [{ kind: "signal", name: "api", until: "2027-01-01T00:00:00.000Z" }] }),
    )
    assert.equal(parked?.state, "blocked")
    assert.deepEqual(parked?.blockedBy, [{ kind: "signal", name: "api", until: "2027-01-01T00:00:00.000Z" }])
    assert.match(parked?.why ?? "", /接口还没上线/u)

    upsertFocusStrict(b.db, {
      id: "foc-drop",
      text: "不做了",
      title: "不做了",
      accept: "撤掉",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-drop", state: "doing", evidence: ["派单出去了"] })
    const dropped = b.settle("foc-drop", focusBenchJson({ outcome: "dropped", reason: "需求撤了" }))
    assert.equal(dropped?.state, "dropped")
    assert.equal(dropped?.reason, "需求撤了")
    assert.equal(b.notices.at(-1)?.kind, "dropped")
    assert.match(b.notices.at(-1)?.summary ?? "", /需求撤了/u)
  } finally {
    b.close()
  }
})

test("a legacy done line still closes the item after the protocol change", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, {
      id: "foc-legacy",
      text: "老 worker",
      title: "老 worker",
      accept: "做完",
      state: "open",
    })
    upsertFocusStrict(b.db, { id: "foc-legacy", state: "doing", evidence: ["派单出去了"] })
    const settled = b.settle("foc-legacy", "写完了\nFOCUS_OUTCOME: done — npm test 全绿\n")
    assert.equal(settled?.state, "review", "an old done line waits for the human when the accept has no checks")
    assert.match(String(settled?.why), /没有可机器执行的检查/u)
    assert.ok((settled?.evidence ?? []).includes("npm test 全绿"))
  } finally {
    b.close()
  }
})

test("the task book never mistakes its own samples for a report", () => {
  const b = createFocusBench()
  try {
    upsertFocusStrict(b.db, { id: "foc-book", text: "读一下任务书", title: "任务书", accept: "读完", state: "open" })
    b.tick()
    const task = b.dispatches[0]?.task ?? ""
    assert.equal(parseStructuredFocusOutcome(task), undefined)
  } finally {
    b.close()
  }
})
