import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { entryText, openDurableHost } from "../../src/engine/durable/host.ts"
import { engineDatabase } from "../../src/engine/durable/paths.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/types.ts"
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
