import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_MAX_GOAL_CHILDREN,
  DEFAULT_MAX_RELAYS_PER_FOCUS,
  DEFAULT_MAX_SPLIT_FAN_OUT,
  FOCUS_OUTCOME_JSON_MARKER,
  FOCUS_OUTCOME_JSON_SAMPLE_LINES,
  FOCUS_OUTCOME_SAMPLES,
  STRUCTURED_FOCUS_OUTCOMES,
  isTemplateFocusOutcome,
  parseLegacyFocusOutcome,
  parseStructuredFocusOutcome,
  validateSplitChildren,
} from "../../src/kernel/focus/outcome.ts"
import type { FocusOutcomeSplitChild } from "../../src/kernel/focus/outcome.ts"
import { schedulerWorkerTask } from "../../src/server/scheduler-task.ts"

function declared(payload: unknown): string {
  return `${FOCUS_OUTCOME_JSON_MARKER}: ${JSON.stringify(payload)}`
}

test("every structured hand-off kind is read from its own marker line", () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ outcome: "done", summary: "改了 a.ts", evidence: ["npm test 全绿"], commit: "baa0ef1" }, "done"],
    [
      { outcome: "next", completedStage: "s1", nextStage: "s2", checkpoint: "第一步做完了", nextTask: "做第二步" },
      "next",
    ],
    [{ outcome: "ask_user", question: "选哪个方向", options: ["甲", "乙"], key: "dir" }, "ask_user"],
    [{ outcome: "split", children: [{ title: "甲", text: "做甲", accept: "甲做完" }] }, "split"],
    [{ outcome: "blocked", why: "等接口", blockedBy: [{ kind: "signal", name: "api", until: "2026-12-30" }] }, "blocked"],
    [{ outcome: "dropped", reason: "需求撤了" }, "dropped"],
  ]
  for (const [payload, kind] of cases) {
    const reading = parseStructuredFocusOutcome(`干活\n${declared(payload)}\n`)
    assert.equal(reading?.kind, "structured", `${kind} is read as structured`)
    assert.equal(reading?.kind === "structured" ? reading.outcome.outcome : "", kind)
  }
})

test("each kind keeps the fields the executor needs", () => {
  const done = parseStructuredFocusOutcome(declared({ outcome: "done", summary: "全绿", commit: "BAA0EF1" }))
  assert.equal(done?.kind === "structured" ? done.outcome.outcome : "", "done")
  assert.deepEqual(done?.kind === "structured" && done.outcome.outcome === "done" ? done.outcome : undefined, {
    outcome: "done",
    summary: "全绿",
    commit: "baa0ef1",
  })
  const next = parseStructuredFocusOutcome(
    declared({ outcome: "next", nextStage: "s2", checkpoint: "断点", nextTask: "下一步", reuseSession: true }),
  )
  assert.deepEqual(next?.kind === "structured" ? next.outcome : undefined, {
    outcome: "next",
    checkpoint: "断点",
    nextTask: "下一步",
    nextStage: "s2",
    reuseSession: true,
  })
  const split = parseStructuredFocusOutcome(
    declared({
      outcome: "split",
      children: [
        { key: "a", title: "甲", text: "做甲", accept: "甲完", dispatchKind: "self-edit" },
        { key: "b", title: "乙", text: "做乙", accept: "乙完", dependsOn: ["a"] },
      ],
    }),
  )
  assert.equal(split?.kind === "structured" ? split.outcome.outcome : "", "split")
  const children = split?.kind === "structured" && split.outcome.outcome === "split" ? split.outcome.children : []
  assert.deepEqual(children[0], {
    title: "甲",
    text: "做甲",
    accept: "甲完",
    key: "a",
    dispatchKind: "self-edit",
  })
  assert.deepEqual(children[1]?.dependsOn, ["a"])
})

test("a fenced focus-outcome block carries a pretty printed payload", () => {
  const block = [
    "笔记",
    "```focus-outcome",
    JSON.stringify({ outcome: "next", checkpoint: "断点", nextTask: "下一步" }, null, 2),
    "```",
  ].join("\n")
  const reading = parseStructuredFocusOutcome(block)
  assert.equal(reading?.kind === "structured" ? reading.outcome.outcome : "", "next")
})

test("the last valid non-template declaration wins", () => {
  const text = [
    declared({ outcome: "done", summary: "第一次说的" }),
    declared({ outcome: "blocked", why: "后来发现缺依赖" }),
    declared({ outcome: "done", summary: "" }),
    declared({ outcome: "not-a-kind", summary: "看不懂的" }),
    "FOCUS_OUTCOME_JSON: { broken json",
  ].join("\n")
  const reading = parseStructuredFocusOutcome(text)
  assert.equal(reading?.kind === "structured" ? reading.outcome.outcome : "", "blocked")
})

test("the task book samples are never read as a worker report", () => {
  assert.equal(FOCUS_OUTCOME_SAMPLES.length, STRUCTURED_FOCUS_OUTCOMES.length)
  for (const sample of FOCUS_OUTCOME_SAMPLES) assert.equal(isTemplateFocusOutcome(sample), true)
  for (const line of FOCUS_OUTCOME_JSON_SAMPLE_LINES) {
    assert.equal(parseStructuredFocusOutcome(line), undefined, `the sample is not a report: ${line}`)
  }
  const task = schedulerWorkerTask({
    id: "foc-echo",
    text: "只读量一下字号",
    title: "量字号",
    accept: "给出数字",
    state: "open",
    updatedAt: "2026-12-01T00:00:00.000Z",
  })
  assert.equal(parseStructuredFocusOutcome(task), undefined, "echoing the task book says nothing about the work")
  const reported = parseStructuredFocusOutcome(`${task}\n${declared({ outcome: "done", summary: "量出来 14px" })}`)
  assert.equal(reported?.kind === "structured" ? reported.outcome.outcome : "", "done")
})

test("an old worker that only knows the single line keeps working", () => {
  assert.deepEqual(parseStructuredFocusOutcome("干活\nFOCUS_OUTCOME: done — 改了 schedular.ts"), {
    kind: "legacy",
    reading: { outcome: "done", detail: "改了 schedular.ts" },
  })
  assert.deepEqual(parseLegacyFocusOutcome("FOCUS_OUTCOME: partial - 还差 e2e"), {
    outcome: "partial",
    detail: "还差 e2e",
  })
  assert.deepEqual(parseLegacyFocusOutcome("FOCUS_OUTCOME:dropped: 环境缺依赖"), {
    outcome: "dropped",
    detail: "环境缺依赖",
  })
  assert.equal(parseLegacyFocusOutcome("FOCUS_OUTCOME: done — 第一稿\nFOCUS_OUTCOME: partial — 第二稿")?.outcome, "partial")
  assert.equal(parseLegacyFocusOutcome("没有任何结论"), undefined)
  assert.equal(parseStructuredFocusOutcome(""), undefined)
})

test("a structured declaration beats an older legacy line", () => {
  const text = ["FOCUS_OUTCOME: partial — 老格式", declared({ outcome: "done", summary: "新格式说做完了" })].join("\n")
  const reading = parseStructuredFocusOutcome(text)
  assert.equal(reading?.kind === "structured" ? reading.outcome.outcome : "", "done")
})

test("the template legacy lines never count as a report", () => {
  for (const detail of [
    "一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）",
    "还差什么",
    "为什么做不了",
  ]) {
    assert.equal(parseLegacyFocusOutcome(`FOCUS_OUTCOME: done — ${detail}`), undefined)
  }
})

function child(over: Partial<FocusOutcomeSplitChild> = {}): FocusOutcomeSplitChild {
  return { title: "子任务", text: "做这件事", accept: "做完", ...over }
}

test("a clean split passes and keeps its keys and dependencies", () => {
  const checked = validateSplitChildren(
    [child({ key: "a" }), child({ key: "b", dependsOn: ["a"] })],
    { existingActive: 1 },
  )
  assert.equal(checked.ok, true)
  assert.equal(checked.ok ? checked.children.length : 0, 2)
  assert.deepEqual(checked.ok ? checked.children[1]?.dependsOn : undefined, ["a"])
})

test("the fan-out and goal child caps refuse a split that would explode", () => {
  const overFanOut = validateSplitChildren(
    Array.from({ length: DEFAULT_MAX_SPLIT_FAN_OUT + 1 }, (_, index) => child({ title: `子 ${index}` })),
    { existingActive: 0 },
  )
  assert.equal(overFanOut.ok, false)
  assert.match(overFanOut.ok ? "" : overFanOut.why, new RegExp(`超过单次上限 ${DEFAULT_MAX_SPLIT_FAN_OUT}`, "u"))

  const overGoal = validateSplitChildren([child(), child({ title: "另一个" })], {
    existingActive: DEFAULT_MAX_GOAL_CHILDREN - 1,
  })
  assert.equal(overGoal.ok, false)
  assert.match(overGoal.ok ? "" : overGoal.why, new RegExp(`上限 ${DEFAULT_MAX_GOAL_CHILDREN}`, "u"))

  const custom = validateSplitChildren([child(), child({ title: "另一个" })], { existingActive: 0, maxFanOut: 1 })
  assert.equal(custom.ok, false, "a smaller configured cap is obeyed")
  assert.equal(DEFAULT_MAX_RELAYS_PER_FOCUS, 8)
})

test("a split with a blank field, a duplicate key or a bad dependency is refused", () => {
  const blank = validateSplitChildren([child({ accept: "  " })], { existingActive: 0 })
  assert.equal(blank.ok, false)
  assert.match(blank.ok ? "" : blank.why, /缺验收标准/u)

  const duplicate = validateSplitChildren([child({ key: "a" }), child({ key: "a", title: "另一个" })], {
    existingActive: 0,
  })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.ok ? "" : duplicate.why, /key 重复/u)

  const unknown = validateSplitChildren([child({ key: "a", dependsOn: ["ghost"] })], { existingActive: 0 })
  assert.equal(unknown.ok, false)
  assert.match(unknown.ok ? "" : unknown.why, /未知的 key "ghost"/u)

  const selfDependency = validateSplitChildren([child({ key: "a", dependsOn: ["a"] })], { existingActive: 0 })
  assert.equal(selfDependency.ok, false)
  assert.match(selfDependency.ok ? "" : selfDependency.why, /依赖它自己/u)

  const empty = validateSplitChildren([], { existingActive: 0 })
  assert.equal(empty.ok, false)
})

test("a dependency cycle is refused and named", () => {
  const checked = validateSplitChildren(
    [child({ key: "a", dependsOn: ["c"] }), child({ key: "b", dependsOn: ["a"] }), child({ key: "c", dependsOn: ["b"] })],
    { existingActive: 0 },
  )
  assert.equal(checked.ok, false)
  assert.match(checked.ok ? "" : checked.why, /成环：a → c → b → a/u)
})
