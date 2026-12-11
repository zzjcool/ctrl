import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

test("a retried empty answer resets the client stream before the second pass arrives", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-empty-retry-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })

  let calls = 0
  const llm = {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      throw new Error("the turn streams")
    },
    async completeStream(_request: LlmCompleteRequest, onDelta: (text: string, info?: { reset?: boolean }) => void): Promise<LlmResponse> {
      calls += 1
      if (calls === 1) return { text: "", toolCalls: [], usage: zero(), finishReason: "stop" }
      onDelta("the answer")
      return { text: "the answer", toolCalls: [], usage: zero(), finishReason: "stop" }
    },
  }

  const deltas: Array<{ text: string; reset: boolean }> = []
  await runDurableAgent({
    sessionId: "main",
    input: "hi",
    session,
    llm,
    tools: [],
    cwd: "/w",
    agentDir: home,
    onDelta: (text, info) => deltas.push({ text, reset: info?.reset === true }),
  })

  assert.equal(calls, 2, "an empty answer is retried once")
  const firstReset = deltas.findIndex((delta) => delta.reset)
  const answer = deltas.findIndex((delta) => delta.text === "the answer" && !delta.reset)
  assert.ok(firstReset >= 0, `the retry must reset the streamed answer, saw ${JSON.stringify(deltas)}`)
  assert.ok(answer > firstReset, "the reset lands before the second answer, so the two passes cannot stack up")

  const answered = session.events().filter((event) => event.type === "assistant_message")
  assert.equal(answered.length, 1)
  const only = answered[0]
  assert.equal(only?.type === "assistant_message" ? only.data.text : "", "the answer")
})
