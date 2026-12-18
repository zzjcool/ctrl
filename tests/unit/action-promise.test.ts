import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ACTION_PROMISE_CONTINUATION_PROMPT,
  MAIN_ACTION_TOOLS,
  MAX_ACTION_PROMISE_CONTINUATIONS,
  detectUnfulfilledFocusPromise,
  isMainActionTool,
} from "../../src/kernel/focus/action-promise.ts"

test("main action tools include every routing write tool", () => {
  assert.deepEqual(
    [...MAIN_ACTION_TOOLS],
    [
      "focus_open",
      "focus_message",
      "focus_update",
      "focus_drop",
      "ask_user",
      "answer_question",
      "proposal_action",
    ],
  )
  for (const name of MAIN_ACTION_TOOLS) assert.equal(isMainActionTool(name), true, name)
  assert.equal(isMainActionTool("focus_read"), false)
  assert.equal(isMainActionTool(""), false)
  assert.equal(isMainActionTool("focus_open_extra"), false)
})

test("continuation constants are stable", () => {
  assert.equal(MAX_ACTION_PROMISE_CONTINUATIONS, 1)
  assert.match(ACTION_PROMISE_CONTINUATION_PROMPT, /focus_open/)
  assert.match(ACTION_PROMISE_CONTINUATION_PROMPT, /depends_on/)
})

test("real incident sentence is detected with a clipped snippet", () => {
  const text =
    "**6 个并行包 A–F 全部完成并合入 runnel main**。接下来我开集成验收 Focus：合并后全量构建/测试 → 切换 7334 默认到 wasm 新 UI"
  const hit = detectUnfulfilledFocusPromise(text)
  assert.ok(hit !== undefined, "expected the incident sentence to be flagged")
  assert.match(hit, /接下来我开集成验收 Focus/u)
  assert.ok(hit.length <= 160)
})

test("chinese immediate promises are detected", () => {
  const positives = [
    "下面我启动一个新的 focus，跑完整回归。",
    "现在我派发集成 Focus。",
    "马上 reopen 这个 focus。",
    "我开一个 focus 跟进这个问题。",
    "我先新开 focus 处理构建。",
    "随后我拉起 Focus 做验收。",
    "接下来我会创建 Focus 跟踪任务。",
  ]
  for (const text of positives) {
    assert.ok(detectUnfulfilledFocusPromise(text) !== undefined, text)
  }
})

test("chinese false positives are skipped", () => {
  const negatives = [
    "已开集成验收 Focus。",
    "已经启动了 Focus。",
    "等 A–F 交付后我再开集成验收 Focus。",
    "要我开集成验收 Focus 吗？",
    "A、B 仍在跑，等完成后做集成验收。",
    "如果需要开新 Focus，请告诉我。",
    "等待前置任务完成后再开 Focus。",
    "无需新开 Focus。",
    "暂不启动新的 Focus。",
    "不要派发 Focus。",
    "接下来我开集成验收 Focus？",
  ]
  for (const text of negatives) {
    assert.equal(detectUnfulfilledFocusPromise(text), undefined, text)
  }
})

test("code blocks, inline code and urls are stripped before matching", () => {
  const fenced = "```\n接下来我开集成验收 Focus\n```"
  assert.equal(detectUnfulfilledFocusPromise(fenced), undefined)
  const inline = "说明里写着 `接下来我开集成验收 Focus`，仅此而已。"
  assert.equal(detectUnfulfilledFocusPromise(inline), undefined)
  const url = "https://example.com/接下来我开集成验收Focus"
  assert.equal(detectUnfulfilledFocusPromise(url), undefined)
})

test("english immediate promises are detected", () => {
  const positives = [
    "I'll open a new Focus to track the integration.",
    "Let me start a focus for the build.",
    "Next, I will launch the focus.",
    "I am going to create a focus now.",
    "Let me dispatch a Focus for the migration.",
  ]
  for (const text of positives) {
    assert.ok(detectUnfulfilledFocusPromise(text) !== undefined, text)
  }
})

test("english false positives are skipped", () => {
  const negatives = [
    "Once the packages merge, I'll open a new Focus.",
    "If you want, I'll create a new focus.",
    "Would you like me to open a new focus?",
    "I already opened a focus for that.",
    "Do not open a new focus.",
    "I won't open a focus.",
    "After the build finishes I will start a focus.",
    "When all jobs are done, let me launch a focus.",
  ]
  for (const text of negatives) {
    assert.equal(detectUnfulfilledFocusPromise(text), undefined, text)
  }
})

test("long matched sentences are clipped to the snippet budget", () => {
  const tail = "确认所有验证步骤全部通过".repeat(20)
  const text = `接下来我开集成验收 Focus：${tail}`
  const hit = detectUnfulfilledFocusPromise(text)
  assert.ok(hit !== undefined)
  assert.equal(hit.length, 160)
  assert.ok(hit.endsWith("…"))
})
