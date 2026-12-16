import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  DEFAULT_REPEAT_CALL_LIMIT,
  noteRepeatCall,
  runMinimalAgent,
  type RepeatCallTracker,
} from "../../src/engine/minimal.ts"
import { closeStore, createSession } from "../../src/engine/log.ts"
import type { LlmClient, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { COMPACTION_ROUND_MAX_STEPS, runCompaction } from "../../src/memory/compaction.ts"
import { call, closeFixture, newFixture, seedTexts } from "./compaction-fixture.ts"
import { rmTreeSync } from "../support/scratch.ts"

const USAGE = { promptTokens: 10, completionTokens: 2, totalTokens: 12, cacheReadTokens: 0 }

function countedLlm(responseFor: (index: number) => LlmResponse): { llm: LlmClient; calls: () => number } {
  let count = 0
  return {
    calls: () => count,
    llm: {
      model: "fake-model",
      async complete() {
        count += 1
        return responseFor(count)
      },
    },
  }
}

function recallTool(): ToolSpec {
  return {
    name: "recall",
    description: "fake recall",
    parameters: {
      type: "object",
      properties: { mode: { type: "string" }, limit: { type: "number" } },
      required: ["mode"],
      additionalProperties: false,
    },
    async execute() {
      return { ok: true, output: "rows" }
    },
  }
}

function newMinimalSession(): { session: ReturnType<typeof createSession>; cleanup: () => void } {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-minimal-guard-"))
  const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
  return {
    session,
    cleanup: () => {
      closeStore()
      rmTreeSync(home)
    },
  }
}

test("runMinimalAgent stops after maxSteps without throwing or asking the model again", async () => {
  const { session, cleanup } = newMinimalSession()
  try {
    const scripted = countedLlm((index) => ({
      text: `step ${index}`,
      toolCalls: [call("recall", { mode: "ls", limit: index }, `c-${index}`)],
      usage: USAGE,
      finishReason: "tool_calls",
    }))
    const result = await runMinimalAgent({
      sessionId: "main",
      input: "go",
      session,
      llm: scripted.llm,
      tools: [recallTool()],
      cwd: "/w",
      maxSteps: 4,
    })
    assert.equal(result.steps, 4)
    assert.equal(scripted.calls(), 4, "the model is called exactly maxSteps times")
    assert.equal(result.toolCalls, 4)
    assert.equal(result.usage.promptTokens, 40)
  } finally {
    cleanup()
  }
})

test("noteRepeatCall counts consecutive identical signatures regardless of argument key order", () => {
  const tracker: RepeatCallTracker = { count: 0 }
  const first = { name: "recall", args: { mode: "ls", limit: 5 } }
  const reordered = { name: "recall", args: { limit: 5, mode: "ls" } }
  assert.equal(DEFAULT_REPEAT_CALL_LIMIT, 3)
  assert.equal(noteRepeatCall(tracker, first), 1)
  assert.equal(noteRepeatCall(tracker, reordered), 2)
  assert.equal(noteRepeatCall(tracker, first), 3)
  assert.equal(noteRepeatCall(tracker, { name: "recall", args: { mode: "ls", limit: 6 } }), 1)
})

test("runMinimalAgent stops a model stuck on the same call when no write succeeded", async () => {
  const { session, cleanup } = newMinimalSession()
  try {
    const scripted = countedLlm((index) => ({
      text: "I don't see the batch contents in the prompt",
      toolCalls: [call("recall", { mode: "ls", limit: 5 }, `r-${index}`)],
      usage: USAGE,
      finishReason: "tool_calls",
    }))
    const result = await runMinimalAgent({
      sessionId: "main",
      input: "go",
      session,
      llm: scripted.llm,
      tools: [recallTool()],
      cwd: "/w",
      maxSteps: 20,
      repeatCallLimit: 3,
      isWriteTool: (name) => name === "memory_keep",
    })
    assert.equal(result.steps, 3)
    assert.equal(scripted.calls(), 3)
    assert.equal(result.toolCalls, 3)
  } finally {
    cleanup()
  }
})

test("a successful write keeps the repeat guard from stopping the round early", async () => {
  const { session, cleanup } = newMinimalSession()
  try {
    const keepTool: ToolSpec = {
      ...recallTool(),
      name: "memory_keep",
      async execute() {
        return { ok: true, output: "kept" }
      },
    }
    const scripted = countedLlm((index) => ({
      text: index === 1 ? "keeping one" : "reading more",
      toolCalls:
        index === 1
          ? [call("memory_keep", { ids: ["m-1"] }, "k-1")]
          : [call("recall", { mode: "ls", limit: 5 }, `r-${index}`)],
      usage: USAGE,
      finishReason: "tool_calls",
    }))
    const result = await runMinimalAgent({
      sessionId: "main",
      input: "go",
      session,
      llm: scripted.llm,
      tools: [keepTool, recallTool()],
      cwd: "/w",
      maxSteps: 5,
      repeatCallLimit: 3,
      isWriteTool: (name) => name === "memory_keep",
    })
    assert.equal(result.steps, 5, "the repeat guard stays out of the way after a real write")
    assert.equal(scripted.calls(), 5)
  } finally {
    cleanup()
  }
})

test("a model that only repeats recall ends compaction as no-progress with bounded tokens", async () => {
  const fixture = newFixture("ctrl-compaction-loop-")
  try {
    seedTexts(fixture, ["alpha memory", "beta memory", "gamma memory"])
    const looping = countedLlm((index) => ({
      text: "I'll start by looking at the batch...",
      toolCalls: [call("recall", { mode: "ls", limit: 20 }, `r-${index}`)],
      usage: { promptTokens: 10_000, completionTokens: 50, totalTokens: 10_050, cacheReadTokens: 0 },
      finishReason: "tool_calls",
    }))
    const summary = await runCompaction({
      db: fixture.db,
      llm: looping.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date("2026-12-07T00:00:00.000Z"),
    })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.error, undefined)
    assert.equal(summary.rounds, 1)
    assert.equal(summary.opsAccepted, 0)
    assert.equal(looping.calls(), 3, "three identical recall calls trip the repeat guard")
    assert.equal(summary.tokensIn, 30_000)
    assert.equal(summary.tokensOut, 150)
  } finally {
    closeFixture(fixture)
  }
})

test("maxStepsPerRound bounds a round that keeps making distinct calls", async () => {
  const fixture = newFixture("ctrl-compaction-steps-")
  try {
    assert.equal(COMPACTION_ROUND_MAX_STEPS, 40)
    seedTexts(fixture, ["alpha memory", "beta memory", "gamma memory"])
    const scripted = countedLlm((index) => ({
      text: "still looking",
      toolCalls: [call("recall", { mode: "ls", limit: index }, `r-${index}`)],
      usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25, cacheReadTokens: 0 },
      finishReason: "tool_calls",
    }))
    const summary = await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date("2026-12-07T00:00:00.000Z"),
      maxStepsPerRound: 5,
      tokenBudget: 1_000_000,
    })
    assert.equal(summary.stopped, "no-progress")
    assert.equal(summary.rounds, 1)
    assert.equal(scripted.calls(), 5)
    assert.equal(summary.tokensIn, 100)
    assert.equal(summary.tokensOut, 25)
  } finally {
    closeFixture(fixture)
  }
})

test("the token budget stops a round before its next model call", async () => {
  const fixture = newFixture("ctrl-compaction-budget-mid-")
  try {
    seedTexts(fixture, ["alpha memory", "beta memory", "gamma memory"])
    const scripted = countedLlm((index) => ({
      text: "still looking",
      toolCalls: [call("recall", { mode: "ls", limit: index }, `r-${index}`)],
      usage: { promptTokens: 400, completionTokens: 100, totalTokens: 500, cacheReadTokens: 0 },
      finishReason: "tool_calls",
    }))
    const summary = await runCompaction({
      db: fixture.db,
      llm: scripted.llm,
      home: fixture.home,
      cwd: fixture.home,
      now: () => new Date("2026-12-07T00:00:00.000Z"),
      tokenBudget: 1_000,
      maxStepsPerRound: 40,
    })
    assert.equal(summary.stopped, "budget")
    assert.equal(summary.rounds, 1)
    assert.equal(scripted.calls(), 2)
    assert.equal(summary.tokensIn, 800)
    assert.equal(summary.tokensOut, 200)
  } finally {
    closeFixture(fixture)
  }
})
