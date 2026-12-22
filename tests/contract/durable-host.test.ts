import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { entryText, openDurableHost } from "../../src/engine/durable/host.ts"
import { engineDatabase } from "../../src/engine/durable/paths.ts"
import { createCtrlRegistry } from "../../src/engine/durable/registry.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { readPromptInjection } from "../../src/server/prompt-injection.ts"
import { buildSystemPrompt } from "../../src/server/system-prompt.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../../src/tools/index.ts"
import { rmTree } from "../support/scratch.ts"

const ANSWER = "pong from the ctrl provider"
const CHUNKS = ["pong from the ", "ctrl provider"]

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function response(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 7, completionTokens: 5, totalTokens: 12 },
    finishReason: "stop",
  }
}

interface Scripted {
  llm: LlmClient
  requests: LlmCompleteRequest[]
}

function scriptedLlm(text: string): Scripted {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        requests.push(request)
        return response(text)
      },
      async completeStream(request, onDelta) {
        requests.push(request)
        for (const chunk of CHUNKS) onDelta(chunk)
        return response(text)
      },
    },
  }
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-"))
  dirs.push(home)
  return home
}

test("the ctrl provider answers a durable round trip and survives reopen", async () => {
  const home = await newHome()
  const scripted = scriptedLlm(ANSWER)
  const host = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
  })

  const answer = await host.ask("ping")
  assert.equal(answer.status, "done")
  assert.equal(answer.answer, ANSWER)
  assert.equal(scripted.requests.length, 1)
  assert.ok(JSON.stringify(scripted.requests[0]?.messages).includes("ping"))

  const transcript = await host.entries()
  const assistant = transcript.filter((entry) => entry.kind === "pi.assistant")
  assert.equal(assistant.length, 1)
  assert.equal(entryText(assistant[0]!), ANSWER)
  const user = transcript.filter((entry) => entry.kind === "pi.user")
  assert.equal(user.length, 1)
  assert.equal(entryText(user[0]!), "ping")

  await host.close()

  const database = engineDatabase(home)
  assert.equal(path.basename(database), "engine.sqlite")
  assert.equal(existsSync(database), true)
  assert.ok((await stat(database)).size > 0)

  const reopened = await openDurableHost({
    home,
    llm: scriptedLlm(ANSWER).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
  })
  const persisted = await reopened.entries()
  assert.deepEqual(
    persisted.map((entry) => [entry.kind, entryText(entry)]),
    [
      ["pi.user", "ping"],
      ["pi.assistant", ANSWER],
    ],
  )
  await reopened.close()
})

function dummyTool(name: string): ToolSpec {
  return {
    name,
    description: name,
    summary: name,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute() {
      return { ok: true, output: "" }
    },
  }
}

function fullRegistry() {
  return createCtrlRegistry({ tools: CONTROL_PLANE_TOOL_NAMES.map(dummyTool) })
}

test("reopening a durable host applies new instructions to the existing root and the next request", async () => {
  const home = await newHome()
  const first = await openDurableHost({
    home,
    llm: scriptedLlm(ANSWER).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    instructions: "old instructions without UI",
  })
  assert.equal((await first.ask("hello")).status, "done")
  await first.close()

  const scripted = scriptedLlm(ANSWER)
  const second = await openDurableHost({
    home,
    llm: scripted.llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: home,
    instructions: "new instructions with intelligent-ui fence",
  })
  try {
    assert.equal((await second.ask("again")).status, "done")
    const prompt = JSON.stringify(scripted.requests[0]?.messages)
    assert.ok(prompt.includes("new instructions with intelligent-ui fence"), "the next request carries the new instructions")
    assert.ok(prompt.includes("Updated system prompt section"), "the durable engine delivers the changed section as an update")
  } finally {
    await second.close()
  }
})

test("prompt injection self-check reads effective durable instructions and tools", async () => {
  const home = await newHome()
  const expected = buildSystemPrompt({ name: "main", cwd: "/srv/work" })
  const stale = "You are main. Old prompt without UI."
  const first = await openDurableHost({
    home,
    llm: scriptedLlm(ANSWER).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: "/srv/work",
    registry: fullRegistry(),
    instructions: stale,
  })
  assert.equal((await first.ask("stale")).status, "done")
  await first.close()
  const before = readPromptInjection(home, "main", "/srv/work")
  assert.equal(before.available, true)
  assert.equal(before.instructionsDrift, true)
  assert.equal(before.hasIntelligentUi, false)
  assert.ok(before.missingComponents.includes("chart"))
  assert.deepEqual(before.missingTools, [])
  assert.equal(before.ok, false)

  const second = await openDurableHost({
    home,
    llm: scriptedLlm(ANSWER).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
    cwd: "/srv/work",
    registry: fullRegistry(),
    instructions: expected,
  })
  assert.equal((await second.ask("fixed")).status, "done")
  await second.close()
  const after = readPromptInjection(home, "main", "/srv/work")
  assert.equal(after.available, true)
  assert.equal(after.instructionsDrift, false)
  assert.equal(after.hasIntelligentUi, true)
  assert.deepEqual(after.missingComponents, [])
  assert.deepEqual(after.missingTools, [])
  assert.deepEqual(after.staleTools, [])
  assert.equal(after.ok, true, after.problems.join("; "))
  assert.equal(after.effectiveInstructionsLength, expected.length + "<instructions>\n".length + "\n</instructions>".length)
})
