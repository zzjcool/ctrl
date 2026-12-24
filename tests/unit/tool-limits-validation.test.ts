import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { buildTools } from "../../src/engine/tools.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { createJobTools } from "../../src/jobs/tools.ts"
import type { JobRunner } from "../../src/jobs/runner.ts"
import { createAskTool } from "../../src/memory/ask.ts"
import { createAnswerQuestionTool } from "../../src/memory/answer-question.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createRecallTool, RECALL_TOOL_DESCRIPTION } from "../../src/memory/recall.ts"
import { createSharedRememberTool, parseRememberArgs } from "../../src/memory/remember-tool.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createViewImageTool } from "../../src/media/tool.ts"
import { createRemoteFocusTools } from "../../src/runtime/focus-tool-bridge.ts"
import { createPreviewTool, PREVIEW_TOOL_MAX_BYTES, PREVIEW_TOOL_MAX_BYTES_HARD, PREVIEW_TOOL_NAME_MAX_CHARS, PREVIEW_TOOL_NAME_MAX_HARD } from "../../src/tools/preview.ts"
import { MAX_FOCUS_CHECKS, MAX_FOCUS_CHECKS_HARD, MAX_FOCUS_CHECK_TEXT, MAX_FOCUS_CHECK_TEXT_HARD, focusChecksRefusal, focusCheckProblem, normalizeFocusChecks } from "../../src/kernel/focus/checks.ts"
import { QUESTION_ANSWER_MAX, QUESTION_ANSWER_MAX_HARD, QUESTION_KEY_MAX, QUESTION_KEY_MAX_HARD, QUESTION_OPTIONS_MAX, QUESTION_OPTIONS_MAX_HARD, QUESTION_OPTION_MAX, QUESTION_OPTION_MAX_HARD, QUESTION_TEXT_MAX, QUESTION_TEXT_MAX_HARD } from "../../src/kernel/ask/questions.ts"
import { MAX_MEMORY_TAGS, MAX_MEMORY_TAGS_HARD, MAX_MEMORY_TEXT, MAX_MEMORY_TEXT_HARD } from "../../src/memory/domain.ts"
import { MAX_MEMORY_POINTER_REFS, MAX_MEMORY_POINTER_REFS_HARD } from "../../src/memory/pointers.ts"
import { REMEMBER_BATCH_MAX, REMEMBER_BATCH_MAX_HARD, REMEMBER_TAG_MAX, REMEMBER_TAG_MAX_HARD } from "../../src/memory/remember-tool.ts"
import { RECALL_DEFAULT_LIMIT, RECALL_GREP_MAX_PATTERNS, RECALL_GREP_MAX_PATTERNS_HARD, RECALL_MAX_CONTEXT, RECALL_MAX_CONTEXT_HARD, RECALL_MAX_LIMIT, RECALL_MAX_LIMIT_HARD, RECALL_READ_MAX_IDS, RECALL_READ_MAX_IDS_HARD } from "../../src/memory/recall.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

function findTool(tools: ToolSpec[], name: string): ToolSpec {
  const tool = tools.find((entry) => entry.name === name)
  assert.ok(tool !== undefined, `missing tool ${name}`)
  return tool
}

test("ask_user advertises nominal limits, accepts the buffer up to hard and rejects hard+1 question/options", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createAskTool({ db })
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.ok(tool.description.includes(`at most ${QUESTION_TEXT_MAX} Unicode characters`), tool.description)
    assert.ok(tool.description.includes(`at most ${QUESTION_OPTIONS_MAX} items each at most ${QUESTION_OPTION_MAX} characters`), tool.description)
    assert.ok(tool.description.includes(`max ${QUESTION_KEY_MAX} characters`), tool.description)
    assert.match(tool.description, /never truncated/u)
    assert.match(String(props.question?.description), new RegExp(`1–${QUESTION_TEXT_MAX}`, "u"))
    assert.match(String(props.options?.description), new RegExp(`${QUESTION_OPTIONS_MAX} options and ${QUESTION_OPTION_MAX} chars each`, "u"))
    assert.equal(props.options?.maxItems, QUESTION_OPTIONS_MAX)
    assert.match(String(props.key?.description), new RegExp(`at most ${QUESTION_KEY_MAX} characters`, "u"))

    for (const length of [QUESTION_TEXT_MAX + 1, QUESTION_TEXT_MAX_HARD]) {
      const accepted = await tool.execute({ question: "问".repeat(length), key: `q-len-${length}` }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const questionOver = QUESTION_TEXT_MAX_HARD + 1
    const longQuestion = await tool.execute({ question: "问".repeat(questionOver) }, CTX)
    assert.equal(longQuestion.ok, false)
    assert.ok(longQuestion.output.includes(`ask_user: question 当前 ${questionOver} 字，超过上限（提示上限 ${QUESTION_TEXT_MAX} 字，实际可接受至 ${QUESTION_TEXT_MAX_HARD} 字；超出 1 字）`), longQuestion.output)
    assert.ok(longQuestion.output.includes(`has ${questionOver} characters, hint max ${QUESTION_TEXT_MAX}, hard max ${QUESTION_TEXT_MAX_HARD}`), longQuestion.output)
    assert.ok(longQuestion.output.includes(`≤${QUESTION_TEXT_MAX} 字`), longQuestion.output)
    assert.ok(longQuestion.output.includes(`容错上限 ${QUESTION_TEXT_MAX_HARD} 字`), longQuestion.output)
    assert.ok(longQuestion.output.includes("拆成多个问题"), longQuestion.output)

    for (const count of [QUESTION_OPTIONS_MAX + 1, QUESTION_OPTIONS_MAX_HARD]) {
      const accepted = await tool.execute(
        {
          question: `options count ${count}`,
          options: Array.from({ length: count }, (_, index) => `选项${index}`),
          key: `opt-count-${count}`,
        },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const optionsOver = QUESTION_OPTIONS_MAX_HARD + 1
    const tooMany = await tool.execute(
      { question: "选哪个？", options: Array.from({ length: optionsOver }, (_, index) => `选项 ${index}`) },
      CTX,
    )
    assert.equal(tooMany.ok, false)
    assert.ok(tooMany.output.includes(`ask_user: options 收到 当前 ${optionsOver} 项，超过上限（提示上限 ${QUESTION_OPTIONS_MAX} 项，实际可接受至 ${QUESTION_OPTIONS_MAX_HARD} 项；超出 1 项）`), tooMany.output)
    assert.ok(tooMany.output.includes(`has ${optionsOver} entries, hint max ${QUESTION_OPTIONS_MAX}, hard max ${QUESTION_OPTIONS_MAX_HARD}`), tooMany.output)
    assert.ok(tooMany.output.includes(`≤${QUESTION_OPTIONS_MAX} 个选项`), tooMany.output)
    assert.ok(tooMany.output.includes(`容错上限 ${QUESTION_OPTIONS_MAX_HARD} 个`), tooMany.output)
  } finally {
    db.close()
  }
})

test("ask_user accepts buffered option lengths and keys up to hard and rejects hard+1", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createAskTool({ db })
    for (const length of [QUESTION_OPTION_MAX + 1, QUESTION_OPTION_MAX_HARD]) {
      const accepted = await tool.execute(
        { question: `option length ${length}`, options: ["可行", "选".repeat(length)], key: `opt-len-${length}` },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const optionOver = QUESTION_OPTION_MAX_HARD + 1
    const longOption = await tool.execute({ question: "选哪个？", options: ["可行", "选".repeat(optionOver)] }, CTX)
    assert.equal(longOption.ok, false)
    assert.ok(longOption.output.includes(`ask_user: options[1]（第 2 项）`), longOption.output)
    assert.ok(longOption.output.includes(`当前 ${optionOver} 字，超过上限（提示上限 ${QUESTION_OPTION_MAX} 字，实际可接受至 ${QUESTION_OPTION_MAX_HARD} 字；超出 1 字）`), longOption.output)
    assert.ok(longOption.output.includes(`has ${optionOver} characters, hint max ${QUESTION_OPTION_MAX}, hard max ${QUESTION_OPTION_MAX_HARD}`), longOption.output)
    assert.ok(longOption.output.includes(`缩短该选项到 ≤${QUESTION_OPTION_MAX} 字`), longOption.output)
    assert.ok(longOption.output.includes(`容错上限 ${QUESTION_OPTION_MAX_HARD} 字`), longOption.output)

    for (const length of [QUESTION_KEY_MAX + 1, QUESTION_KEY_MAX_HARD]) {
      const accepted = await tool.execute({ question: `key length ${length}`, key: "a".repeat(length) }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const keyOver = QUESTION_KEY_MAX_HARD + 1
    const longKey = await tool.execute({ question: "按 key 去重", key: "a".repeat(keyOver) }, CTX)
    assert.equal(longKey.ok, false)
    assert.ok(longKey.output.includes(`ask_user: key 归一化后为 "${"a".repeat(keyOver)}"`), longKey.output)
    assert.ok(longKey.output.includes(`当前 ${keyOver} 字，超过上限（提示上限 ${QUESTION_KEY_MAX} 字，实际可接受至 ${QUESTION_KEY_MAX_HARD} 字；超出 1 字）`), longKey.output)
    assert.ok(longKey.output.includes(`has ${keyOver} characters, hint max ${QUESTION_KEY_MAX}, hard max ${QUESTION_KEY_MAX_HARD}`), longKey.output)
    assert.ok(longKey.output.includes(`≤${QUESTION_KEY_MAX} 字`), longKey.output)
    assert.ok(longKey.output.includes(`容错上限 ${QUESTION_KEY_MAX_HARD} 字`), longKey.output)
    assert.ok(longKey.output.includes("rail-width-persist"), longKey.output)

    const badFocus = await tool.execute({ question: "绑定 focus", focus_id: 42 }, CTX)
    assert.equal(badFocus.ok, false)
    assert.match(badFocus.output, /focus_id must be a string/u)

    const valid = await tool.execute(
      {
        question: "问".repeat(QUESTION_TEXT_MAX),
        options: Array.from({ length: QUESTION_OPTIONS_MAX }, () => "答".repeat(QUESTION_OPTION_MAX)),
        key: "a".repeat(QUESTION_KEY_MAX),
      },
      CTX,
    )
    assert.equal(valid.ok, true, valid.output)
  } finally {
    db.close()
  }
})

test("focus_ask_user remote schema and bridge describe the same nominal ask_user limits", () => {
  const tools = createRemoteFocusTools("f1", async () => ({ ok: true, output: "" }))
  const ask = tools.find((tool) => tool.name === "focus_ask_user")
  assert.ok(ask !== undefined)
  assert.match(ask.description, new RegExp(`1–${QUESTION_TEXT_MAX} Unicode characters`, "u"))
  assert.match(ask.description, new RegExp(`at most ${QUESTION_OPTIONS_MAX} items, each 1–${QUESTION_OPTION_MAX} characters`, "u"))
  assert.match(ask.description, /never truncated/u)
  const schema = ask.parameters as { properties?: Record<string, Record<string, unknown>> }
  assert.match(String(schema.properties?.question?.description), new RegExp(String(QUESTION_TEXT_MAX), "u"))
  assert.match(String(schema.properties?.options?.description), new RegExp(`${QUESTION_OPTIONS_MAX} options`, "u"))
  assert.equal(schema.properties?.options?.maxItems, QUESTION_OPTIONS_MAX)
})

test("answer_question advertises the nominal limit, accepts up to hard and rejects hard+1 with length, max and fix hint", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createAnswerQuestionTool({ db })
    assert.ok(tool.description.includes(`at most ${QUESTION_ANSWER_MAX} characters`), tool.description)
    for (const length of [QUESTION_ANSWER_MAX + 1, QUESTION_ANSWER_MAX_HARD]) {
      const accepted = await tool.execute({ question_id: "q-1", answer: "答".repeat(length) }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const answerOver = QUESTION_ANSWER_MAX_HARD + 1
    const long = await tool.execute({ question_id: "q-1", answer: "答".repeat(answerOver) }, CTX)
    assert.equal(long.ok, false)
    assert.ok(long.output.includes(`answer_question: answer 当前 ${answerOver} 字，超过上限（提示上限 ${QUESTION_ANSWER_MAX} 字，实际可接受至 ${QUESTION_ANSWER_MAX_HARD} 字；超出 1 字）`), long.output)
    assert.ok(long.output.includes(`has ${answerOver} characters, hint max ${QUESTION_ANSWER_MAX}, hard max ${QUESTION_ANSWER_MAX_HARD}`), long.output)
    assert.ok(long.output.includes(`≤${QUESTION_ANSWER_MAX} 字`), long.output)
    assert.ok(long.output.includes(`容错上限 ${QUESTION_ANSWER_MAX_HARD} 字`), long.output)
    const empty = await tool.execute({ question_id: "q-1", answer: "   " }, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /non-empty answer/u)
  } finally {
    db.close()
  }
})

test("remember advertises nominal limits, accepts the hard text buffer and rejects hard+1 without silently clipping", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db })
    assert.ok(tool.description.includes(`1–${MAX_MEMORY_TEXT} Unicode characters`), tool.description)
    assert.ok(tool.description.includes(`at most ${MAX_MEMORY_TAGS} unique tags, each 1–${REMEMBER_TAG_MAX} characters`), tool.description)
    assert.ok(tool.description.includes(`up to ${REMEMBER_BATCH_MAX} memories`), tool.description)
    assert.match(tool.description, /tags/u)
    assert.match(tool.description, /salience/u)
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.match(String(props.text?.description), new RegExp(`1–${MAX_MEMORY_TEXT} Unicode`, "u"))
    assert.match(String(props.tags?.description), new RegExp(`at most ${MAX_MEMORY_TAGS} unique tags`, "u"))
    assert.equal(props.tags?.maxItems, MAX_MEMORY_TAGS)
    assert.equal(props.refs?.maxItems, MAX_MEMORY_POINTER_REFS)
    assert.equal(props.entries?.maxItems, REMEMBER_BATCH_MAX)
    assert.match(String(props.salience?.description), /0–1/u)

    for (const length of [MAX_MEMORY_TEXT + 1, MAX_MEMORY_TEXT_HARD]) {
      const accepted = await tool.execute({ kind: "fact", text: "长".repeat(length) }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const textOver = MAX_MEMORY_TEXT_HARD + 1
    const longText = await tool.execute({ kind: "fact", text: "长".repeat(textOver) }, CTX)
    assert.equal(longText.ok, false)
    assert.ok(longText.output.includes(`remember: text 当前 ${textOver} 字，超过上限（提示上限 ${MAX_MEMORY_TEXT} 字，实际可接受至 ${MAX_MEMORY_TEXT_HARD} 字；超出 1 字）`), longText.output)
    assert.ok(longText.output.includes(`has ${textOver} characters, hint max ${MAX_MEMORY_TEXT}, hard max ${MAX_MEMORY_TEXT_HARD}`), longText.output)
    assert.ok(longText.output.includes(`≤${MAX_MEMORY_TEXT} 字`), longText.output)
    assert.ok(longText.output.includes(`容错上限 ${MAX_MEMORY_TEXT_HARD} 字`), longText.output)
    assert.ok(longText.output.includes("拆成多条 entries"), longText.output)

    const badTags = await tool.execute({ kind: "fact", text: "bad tags", tags: "a,b" }, CTX)
    assert.equal(badTags.ok, false)
    assert.match(badTags.output, /tags must be an array of strings/u)
    assert.ok(badTags.output.includes(`提示上限 ${MAX_MEMORY_TAGS} 个不重复标签`), badTags.output)
    assert.ok(badTags.output.includes(`容错上限 ${MAX_MEMORY_TAGS_HARD} 个`), badTags.output)
    assert.ok(badTags.output.includes(`每个 1–${REMEMBER_TAG_MAX} 字，容错上限 ${REMEMBER_TAG_MAX_HARD} 字`), badTags.output)

    const mixedTags = await tool.execute({ kind: "fact", text: "mixed tags", tags: ["ok", 7] }, CTX)
    assert.equal(mixedTags.ok, false)
    assert.match(mixedTags.output, /tags\[1\]（第 2 个）必须是字符串/u)
  } finally {
    db.close()
  }
})

test("remember accepts buffered tag lengths and counts up to hard and rejects hard+1", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db })
    for (const length of [REMEMBER_TAG_MAX + 1, REMEMBER_TAG_MAX_HARD]) {
      const accepted = await tool.execute({ kind: "fact", text: `tag length ${length}`, tags: ["标".repeat(length)] }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const tagOver = REMEMBER_TAG_MAX_HARD + 1
    const longTag = await tool.execute({ kind: "fact", text: "long tag", tags: ["标".repeat(tagOver)] }, CTX)
    assert.equal(longTag.ok, false)
    assert.ok(longTag.output.includes(`remember: tags[0]（第 1 个）`), longTag.output)
    assert.ok(longTag.output.includes(`当前 ${tagOver} 字，超过上限（提示上限 ${REMEMBER_TAG_MAX} 字，实际可接受至 ${REMEMBER_TAG_MAX_HARD} 字；超出 1 字）`), longTag.output)
    assert.ok(longTag.output.includes(`has ${tagOver} characters, hint max ${REMEMBER_TAG_MAX}, hard max ${REMEMBER_TAG_MAX_HARD}`), longTag.output)
    assert.ok(longTag.output.includes(`≤${REMEMBER_TAG_MAX} 字`), longTag.output)
    assert.ok(longTag.output.includes(`容错上限 ${REMEMBER_TAG_MAX_HARD} 字`), longTag.output)

    for (const count of [MAX_MEMORY_TAGS + 1, MAX_MEMORY_TAGS_HARD]) {
      const accepted = await tool.execute(
        { kind: "fact", text: `many tags ${count}`, tags: Array.from({ length: count }, (_, index) => `t${index}`) },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const tagsOver = MAX_MEMORY_TAGS_HARD + 1
    const manyTags = await tool.execute(
      { kind: "fact", text: "many tags", tags: Array.from({ length: tagsOver }, (_, index) => `t${index}`) },
      CTX,
    )
    assert.equal(manyTags.ok, false)
    assert.ok(manyTags.output.includes(`remember: tags 当前 ${tagsOver} 项，超过上限（提示上限 ${MAX_MEMORY_TAGS} 项，实际可接受至 ${MAX_MEMORY_TAGS_HARD} 项；超出 1 项）`), manyTags.output)
    assert.ok(manyTags.output.includes(`has ${tagsOver} entries, hint max ${MAX_MEMORY_TAGS}, hard max ${MAX_MEMORY_TAGS_HARD}`), manyTags.output)
    assert.ok(manyTags.output.includes(`≤${MAX_MEMORY_TAGS} 个标签`), manyTags.output)
    assert.ok(manyTags.output.includes(`容错上限 ${MAX_MEMORY_TAGS_HARD} 个`), manyTags.output)
  } finally {
    db.close()
  }
})

test("remember bounds refs, salience and entry batches with hard limits", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createSharedRememberTool({ db })
    for (const count of [MAX_MEMORY_POINTER_REFS + 1, MAX_MEMORY_POINTER_REFS_HARD]) {
      const accepted = await tool.execute(
        { refs: Array.from({ length: count }, (_, index) => index), note: `ptr ${count}` },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const refsOver = MAX_MEMORY_POINTER_REFS_HARD + 1
    const tooManyRefs = await tool.execute(
      { refs: Array.from({ length: refsOver }, (_, index) => index), note: "too many refs" },
      CTX,
    )
    assert.equal(tooManyRefs.ok, false)
    assert.ok(tooManyRefs.output.includes(`remember: refs 当前 ${refsOver} 项，超过上限（提示上限 ${MAX_MEMORY_POINTER_REFS} 项，实际可接受至 ${MAX_MEMORY_POINTER_REFS_HARD} 项；超出 1 项）`), tooManyRefs.output)
    assert.ok(tooManyRefs.output.includes(`has ${refsOver} entries, hint max ${MAX_MEMORY_POINTER_REFS}, hard max ${MAX_MEMORY_POINTER_REFS_HARD}`), tooManyRefs.output)
    assert.ok(tooManyRefs.output.includes(`≤${MAX_MEMORY_POINTER_REFS} 个 seq`), tooManyRefs.output)
    assert.ok(tooManyRefs.output.includes(`容错上限 ${MAX_MEMORY_POINTER_REFS_HARD} 个`), tooManyRefs.output)

    for (const salience of [2, -1, "0.5"]) {
      const bad = await tool.execute({ kind: "fact", text: `salience ${String(salience)}`, salience }, CTX)
      assert.equal(bad.ok, false, `salience=${String(salience)} must be rejected`)
      assert.match(bad.output, /salience 当前/u)
      assert.match(bad.output, /0–1/u)
      assert.match(bad.output, /默认 0\.5/u)
    }

    for (const count of [REMEMBER_BATCH_MAX + 1, REMEMBER_BATCH_MAX_HARD]) {
      const accepted = await tool.execute(
        { entries: Array.from({ length: count }, (_, index) => ({ kind: "fact", text: `entry accept ${count} ${index}` })) },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const entriesOver = REMEMBER_BATCH_MAX_HARD + 1
    const manyEntries = await tool.execute(
      { entries: Array.from({ length: entriesOver }, (_, index) => ({ kind: "fact", text: `entry ${index}` })) },
      CTX,
    )
    assert.equal(manyEntries.ok, false)
    assert.ok(manyEntries.output.includes(`remember: entries 当前 ${entriesOver} 项，超过上限（提示上限 ${REMEMBER_BATCH_MAX} 项，实际可接受至 ${REMEMBER_BATCH_MAX_HARD} 项；超出 1 项）`), manyEntries.output)
    assert.ok(manyEntries.output.includes(`has ${entriesOver} entries, hint max ${REMEMBER_BATCH_MAX}, hard max ${REMEMBER_BATCH_MAX_HARD}`), manyEntries.output)
    assert.ok(manyEntries.output.includes(`≤${REMEMBER_BATCH_MAX} 条`), manyEntries.output)
    assert.ok(manyEntries.output.includes(`容错上限 ${REMEMBER_BATCH_MAX_HARD} 条`), manyEntries.output)

    const valid = await tool.execute(
      {
        kind: "fact",
        text: "合".repeat(MAX_MEMORY_TEXT),
        tags: Array.from({ length: MAX_MEMORY_TAGS }, (_, i) => `t${i}`),
        salience: 0,
      },
      CTX,
    )
    assert.equal(valid.ok, true, valid.output)
    assert.equal(parseRememberArgs({ kind: "fact", text: "ok", salience: 1 }).ok, true)
  } finally {
    db.close()
  }
})

test("recall advertises nominal ranges and bounds limit and context with hard limits", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createRecallTool({ db })
    const props = tool.parameters.properties as Record<string, Record<string, unknown>>
    assert.ok(RECALL_TOOL_DESCRIPTION.includes(`limit 1–${RECALL_MAX_LIMIT}`), RECALL_TOOL_DESCRIPTION)
    assert.ok(RECALL_TOOL_DESCRIPTION.includes(`context 0–${RECALL_MAX_CONTEXT}`), RECALL_TOOL_DESCRIPTION)
    assert.ok(RECALL_TOOL_DESCRIPTION.includes(`patterns ≤${RECALL_GREP_MAX_PATTERNS}`), RECALL_TOOL_DESCRIPTION)
    assert.ok(RECALL_TOOL_DESCRIPTION.includes(`ids ≤${RECALL_READ_MAX_IDS}`), RECALL_TOOL_DESCRIPTION)
    assert.match(RECALL_TOOL_DESCRIPTION, /never clamped/u)
    assert.match(String(props.limit?.description), new RegExp(`1–${RECALL_MAX_LIMIT}`, "u"))
    assert.match(String(props.context?.description), new RegExp(`0–${RECALL_MAX_CONTEXT}`, "u"))
    assert.equal(props.limit?.maximum, RECALL_MAX_LIMIT)
    assert.equal(props.context?.maximum, RECALL_MAX_CONTEXT)
    assert.equal(props.patterns?.maxItems, RECALL_GREP_MAX_PATTERNS)
    assert.equal(props.ids?.maxItems, RECALL_READ_MAX_IDS)

    for (const limitValue of [RECALL_MAX_LIMIT + 1, RECALL_MAX_LIMIT_HARD]) {
      const accepted = await tool.execute({ mode: "ls", limit: limitValue }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const limitOver = RECALL_MAX_LIMIT_HARD + 1
    const limit = await tool.execute({ mode: "ls", limit: limitOver }, CTX)
    assert.equal(limit.ok, false)
    assert.ok(limit.output.includes(`recall: limit 当前 ${limitOver} 项，超过上限（提示上限 ${RECALL_MAX_LIMIT} 项，实际可接受至 ${RECALL_MAX_LIMIT_HARD} 项；超出 1 项）`), limit.output)
    assert.ok(limit.output.includes(`has ${limitOver} entries, hint max ${RECALL_MAX_LIMIT}, hard max ${RECALL_MAX_LIMIT_HARD}`), limit.output)
    assert.ok(limit.output.includes(`≤${RECALL_MAX_LIMIT}`), limit.output)
    assert.ok(limit.output.includes(`容错上限 ${RECALL_MAX_LIMIT_HARD}`), limit.output)
    assert.ok(limit.output.includes(`例如 limit:${RECALL_DEFAULT_LIMIT}`), limit.output)

    const contextLow = await tool.execute({ mode: "grep", pattern: "x", context: -1 }, CTX)
    assert.equal(contextLow.ok, false)
    assert.ok(contextLow.output.includes("recall: context 当前 -1，低于下限 0"), contextLow.output)
    assert.ok(contextLow.output.includes("got -1, min 0"), contextLow.output)
    assert.ok(contextLow.output.includes(`≤${RECALL_MAX_CONTEXT}`), contextLow.output)

    for (const contextValue of [RECALL_MAX_CONTEXT + 1, RECALL_MAX_CONTEXT_HARD]) {
      const accepted = await tool.execute({ mode: "grep", pattern: "x", context: contextValue }, CTX)
      assert.equal(accepted.ok, true, accepted.output)
    }
    const contextOver = RECALL_MAX_CONTEXT_HARD + 1
    const contextHigh = await tool.execute({ mode: "grep", pattern: "x", context: contextOver }, CTX)
    assert.equal(contextHigh.ok, false)
    assert.ok(contextHigh.output.includes(`recall: context 当前 ${contextOver} 字，超过上限（提示上限 ${RECALL_MAX_CONTEXT} 字，实际可接受至 ${RECALL_MAX_CONTEXT_HARD} 字；超出 1 字）`), contextHigh.output)
    assert.ok(contextHigh.output.includes(`has ${contextOver} characters, hint max ${RECALL_MAX_CONTEXT}, hard max ${RECALL_MAX_CONTEXT_HARD}`), contextHigh.output)
    assert.ok(contextHigh.output.includes(`≤${RECALL_MAX_CONTEXT} 字`), contextHigh.output)
    assert.ok(contextHigh.output.includes(`容错上限 ${RECALL_MAX_CONTEXT_HARD} 字`), contextHigh.output)
  } finally {
    db.close()
  }
})

test("recall accepts buffered patterns and ids up to hard and rejects hard+1 instead of clamping", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createRecallTool({ db })
    for (const count of [RECALL_GREP_MAX_PATTERNS + 1, RECALL_GREP_MAX_PATTERNS_HARD]) {
      const accepted = await tool.execute(
        { mode: "grep", patterns: Array.from({ length: count }, (_, index) => `pat${index}`) },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const patternsOver = RECALL_GREP_MAX_PATTERNS_HARD + 1
    const patterns = Array.from({ length: patternsOver }, (_, index) => `p${index}`)
    const tooManyPatterns = await tool.execute({ mode: "grep", patterns }, CTX)
    assert.equal(tooManyPatterns.ok, false)
    assert.ok(tooManyPatterns.output.includes(`recall: patterns 当前 ${patternsOver} 项，超过上限（提示上限 ${RECALL_GREP_MAX_PATTERNS} 项，实际可接受至 ${RECALL_GREP_MAX_PATTERNS_HARD} 项；超出 1 项）`), tooManyPatterns.output)
    assert.ok(tooManyPatterns.output.includes(`has ${patternsOver} entries, hint max ${RECALL_GREP_MAX_PATTERNS}, hard max ${RECALL_GREP_MAX_PATTERNS_HARD}`), tooManyPatterns.output)
    assert.ok(tooManyPatterns.output.includes(`≤${RECALL_GREP_MAX_PATTERNS} 项`), tooManyPatterns.output)
    assert.ok(tooManyPatterns.output.includes(`容错上限 ${RECALL_GREP_MAX_PATTERNS_HARD} 项`), tooManyPatterns.output)

    for (const count of [RECALL_READ_MAX_IDS + 1, RECALL_READ_MAX_IDS_HARD]) {
      const accepted = await tool.execute(
        { mode: "read", ids: Array.from({ length: count }, (_, index) => `mem-${index}`) },
        CTX,
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const idsOver = RECALL_READ_MAX_IDS_HARD + 1
    const ids = Array.from({ length: idsOver }, (_, index) => `mem-${index}`)
    const tooManyIds = await tool.execute({ mode: "read", ids }, CTX)
    assert.equal(tooManyIds.ok, false)
    assert.ok(tooManyIds.output.includes(`recall read: ids 当前 ${idsOver} 项，超过上限（提示上限 ${RECALL_READ_MAX_IDS} 项，实际可接受至 ${RECALL_READ_MAX_IDS_HARD} 项；超出 1 项）`), tooManyIds.output)
    assert.ok(tooManyIds.output.includes(`has ${idsOver} entries, hint max ${RECALL_READ_MAX_IDS}, hard max ${RECALL_READ_MAX_IDS_HARD}`), tooManyIds.output)
    assert.ok(tooManyIds.output.includes(`请保留最关键的前 ${RECALL_READ_MAX_IDS} 个 id`), tooManyIds.output)
    assert.ok(tooManyIds.output.includes(`容错上限 ${RECALL_READ_MAX_IDS_HARD} 个`), tooManyIds.output)
    assert.ok(tooManyIds.output.includes('["mem-xxx","mem-yyy"]'), tooManyIds.output)
  } finally {
    db.close()
  }
})

test("checks advertise nominal limits, accept the buffer up to hard and reject hard+1 with index and fix", () => {
  const checksOver = MAX_FOCUS_CHECKS_HARD + 1
  const thirteen = focusChecksRefusal(Array.from({ length: checksOver }, () => ({ kind: "command", run: "npm test" })))
  assert.ok(String(thirteen).includes(`checks 收到 当前 ${checksOver} 项，超过上限（提示上限 ${MAX_FOCUS_CHECKS} 项，实际可接受至 ${MAX_FOCUS_CHECKS_HARD} 项；超出 1 项）`), String(thirteen))
  assert.ok(String(thirteen).includes(`has ${checksOver} entries, hint max ${MAX_FOCUS_CHECKS}, hard max ${MAX_FOCUS_CHECKS_HARD}`), String(thirteen))
  assert.ok(String(thirteen).includes(`≤${MAX_FOCUS_CHECKS} 条`), String(thirteen))
  assert.ok(String(thirteen).includes(`容错上限 ${MAX_FOCUS_CHECKS_HARD} 条`), String(thirteen))
  for (const count of [MAX_FOCUS_CHECKS + 1, MAX_FOCUS_CHECKS_HARD]) {
    const buffered = Array.from({ length: count }, () => ({ kind: "command", run: "npm test" }))
    assert.equal(focusChecksRefusal(buffered), undefined)
    assert.notEqual(normalizeFocusChecks(buffered), undefined)
  }
  const runOver = MAX_FOCUS_CHECK_TEXT_HARD + 1
  const longRun = focusChecksRefusal([
    { kind: "command", run: "npm test" },
    { kind: "command", run: "x".repeat(runOver) },
  ])
  assert.ok(String(longRun).startsWith(`checks[1]（第 2 项）：run 当前 ${runOver} 字，超过上限（提示上限 ${MAX_FOCUS_CHECK_TEXT} 字，实际可接受至 ${MAX_FOCUS_CHECK_TEXT_HARD} 字；超出 1 字）`), String(longRun))
  assert.ok(String(longRun).includes(`has ${runOver} characters, hint max ${MAX_FOCUS_CHECK_TEXT}, hard max ${MAX_FOCUS_CHECK_TEXT_HARD}`), String(longRun))
  assert.ok(String(longRun).includes(`≤${MAX_FOCUS_CHECK_TEXT} 字`), String(longRun))
  assert.ok(String(longRun).includes(`容错上限 ${MAX_FOCUS_CHECK_TEXT_HARD} 字`), String(longRun))
  assert.ok(String(longRun).includes(`当前值 ${JSON.stringify("x".repeat(runOver))}`), String(longRun))
  for (const length of [MAX_FOCUS_CHECK_TEXT + 1, MAX_FOCUS_CHECK_TEXT_HARD]) {
    const buffered = [{ kind: "command", run: "x".repeat(length), timeoutMs: 600_000 }]
    assert.equal(focusChecksRefusal(buffered), undefined)
    assert.notEqual(normalizeFocusChecks(buffered), undefined)
  }
  for (const bad of [999, 600_001, 1.5, "1000"]) {
    const problem = focusCheckProblem({ kind: "command", run: "npm test", timeoutMs: bad })
    assert.match(String(problem), /^timeoutMs 当前/u)
    assert.match(String(problem), /range 1000–600000/u)
    assert.match(String(problem), /如 120000/u)
  }
  assert.match(
    String(focusCheckProblem({ kind: "command", run: "npm test", extra: true })),
    /不支持的字段 extra/u,
  )
  assert.equal(normalizeFocusChecks(Array.from({ length: checksOver }, () => ({ kind: "command", run: "npm test" }))), undefined)
  assert.equal(focusChecksRefusal([{ kind: "command", run: "x".repeat(MAX_FOCUS_CHECK_TEXT), timeoutMs: 600_000 }]), undefined)
})

test("example engine tools advertise hard limits and reject empty or non-string paths", async () => {
  const tools = buildTools({ allowBash: true })
  const read = findTool(tools, "read_file")
  const write = findTool(tools, "write_file")
  const list = findTool(tools, "list_dir")
  const bash = findTool(tools, "bash")
  assert.match(read.description, /20000/u)
  assert.match(read.description, /never silently/u)
  assert.match(write.description, /4096/u)
  assert.match(list.description, /non-empty/u)
  assert.match(bash.description, /4096/u)
  assert.match(bash.description, /disabled/u)
  const emptyPath = await write.execute({ path: "   ", content: "x" }, CTX)
  assert.equal(emptyPath.ok, false)
  assert.match(emptyPath.output, /path 不能为空/u)
  const nonString = await read.execute({ path: 42 }, CTX)
  assert.equal(nonString.ok, false)
  assert.match(nonString.output, /path 必须是字符串/u)
  const emptyBash = await bash.execute({ command: "   " }, { ...CTX, allowBash: true })
  assert.equal(emptyBash.ok, false)
  assert.match(emptyBash.output, /command 必须是非空字符串且 ≤4096 字符/u)
})

test("preview schema states its hard limits and enforces name and content buffers", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-tool-limits-preview-"))
  try {
    const preview = createPreviewTool({ previewDir: path.join(root, "preview") })
    const previewProps = preview.parameters.properties as Record<string, Record<string, unknown>>
    assert.ok(preview.description.includes(`${PREVIEW_TOOL_MAX_BYTES}`), preview.description)
    assert.ok(preview.description.includes(`1–${PREVIEW_TOOL_NAME_MAX_CHARS}`), preview.description)
    assert.match(preview.description, /exactly one of content or file/u)
    assert.ok(String(previewProps.content?.description).includes("1 MB"))
    assert.ok(String(previewProps.name?.description).includes(`1–${PREVIEW_TOOL_NAME_MAX_CHARS}`))
    const unexpected = await preview.execute({ content: "# hi", extra: 1 }, { ...CTX, cwd: root })
    assert.equal(unexpected.ok, false)
    assert.match(unexpected.output, /unexpected parameter\(s\): extra; accepted: content, file, format, name/u)
    for (const length of [PREVIEW_TOOL_NAME_MAX_CHARS + 1, PREVIEW_TOOL_NAME_MAX_HARD]) {
      const accepted = await preview.execute(
        { content: "# hi", format: "html", name: "a".repeat(length) },
        { ...CTX, cwd: root },
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const nameOver = PREVIEW_TOOL_NAME_MAX_HARD + 1
    const badName = await preview.execute({ content: "# hi", name: "a".repeat(nameOver) }, { ...CTX, cwd: root })
    assert.equal(badName.ok, false)
    assert.ok(badName.output.includes(`当前 ${nameOver} 字，超过上限（提示上限 ${PREVIEW_TOOL_NAME_MAX_CHARS} 字，实际可接受至 ${PREVIEW_TOOL_NAME_MAX_HARD} 字；超出 1 字）`), badName.output)
    assert.ok(badName.output.includes(`has ${nameOver} characters, hint max ${PREVIEW_TOOL_NAME_MAX_CHARS}, hard max ${PREVIEW_TOOL_NAME_MAX_HARD}`), badName.output)
    assert.ok(badName.output.includes(`≤${PREVIEW_TOOL_NAME_MAX_CHARS} 字符`), badName.output)
    assert.ok(badName.output.includes(`容错上限 ${PREVIEW_TOOL_NAME_MAX_HARD} 字符`), badName.output)
    assert.ok(badName.output.includes("report.html"), badName.output)
    for (const length of [PREVIEW_TOOL_MAX_BYTES + 1, PREVIEW_TOOL_MAX_BYTES_HARD]) {
      const accepted = await preview.execute(
        { content: "a".repeat(length), format: "html" },
        { ...CTX, cwd: root },
      )
      assert.equal(accepted.ok, true, accepted.output)
    }
    const bytesOver = PREVIEW_TOOL_MAX_BYTES_HARD + 1
    const tooBig = await preview.execute(
      { content: "a".repeat(bytesOver), format: "html" },
      { ...CTX, cwd: root },
    )
    assert.equal(tooBig.ok, false)
    assert.ok(tooBig.output.includes(`content 当前 ${bytesOver} 字节，超过上限（提示上限 ${PREVIEW_TOOL_MAX_BYTES} 字节，实际可接受至 ${PREVIEW_TOOL_MAX_BYTES_HARD} 字节；超出 1 字节）`), tooBig.output)
    assert.ok(tooBig.output.includes(`has ${bytesOver} bytes, hint max ${PREVIEW_TOOL_MAX_BYTES}, hard max ${PREVIEW_TOOL_MAX_BYTES_HARD}`), tooBig.output)
    assert.ok(tooBig.output.includes("split it into a few smaller previews"), tooBig.output)
    const notString = await preview.execute({ content: 42 }, { ...CTX, cwd: root })
    assert.equal(notString.ok, false)
    assert.match(notString.output, /content must be a string/u)
  } finally {
    rmTreeSync(root)
  }
})

test("job, view_image and focus bridge schemas state their hard limits", async () => {
  const jobs = createJobTools({ agentHome: "/tmp", runner: {} as JobRunner })
  const status = findTool(jobs, "job_status")
  const stop = findTool(jobs, "job_stop")
  const statusProps = status.parameters.properties as Record<string, Record<string, unknown>>
  assert.match(status.description, /up to 16 jobs/u)
  assert.match(status.description, /lines defaults to 40/u)
  assert.match(status.description, /capped at 20000 characters/u)
  assert.equal(statusProps.ids?.maxItems, 16)
  assert.equal(statusProps.lines?.minimum, 1)
  assert.match(stop.description, /up to 16 jobs/u)
  const badLines = await status.execute({ id: "j1", lines: 0 }, CTX)
  assert.equal(badLines.ok, false)
  assert.match(badLines.output, /job_status: lines 当前 0，必须是 ≥1 的整数/u)
  assert.match(badLines.output, /默认 40/u)

  const view = createViewImageTool({ agentHome: "/tmp", sessionId: "s", attachments: new ImageAttachments() })
  const viewProps = view.parameters.properties as Record<string, Record<string, unknown>>
  assert.match(view.description, /5 MB/u)
  assert.match(view.description, /up to 8 images/u)
  assert.equal(viewProps.paths?.maxItems, 8)

  const remote = createRemoteFocusTools("f1", async () => ({ ok: true, output: "" }))
  const wait = remote.find((tool) => tool.name === "subagent_wait")
  const dispatch = remote.find((tool) => tool.name === "dispatch_workers")
  assert.ok(wait !== undefined && dispatch !== undefined)
  assert.match(wait.description, /600000/u)
  assert.match(String((wait.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.timeoutMs?.description), /range 1–600000/u)
  assert.match(dispatch.description, /at most 16 tasks per batch/u)
  assert.match(String((dispatch.parameters as { properties?: Record<string, Record<string, unknown>> }).properties?.tasks?.description), /1–16/u)
})
