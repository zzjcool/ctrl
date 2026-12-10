import { createChatCompletionsClient, createSession } from "../../../src/engine/durable.ts"
import { runDurableAgent } from "../../../src/engine/durable/engine.ts"

const [home, input] = process.argv.slice(2)
if (home === undefined || input === undefined) {
  process.stderr.write("usage: durable-crash-child.mjs <home> <input>\n")
  process.exit(2)
}

const llm = createChatCompletionsClient({
  baseUrl: process.env.PI_DURABLE_BASE_URL,
  apiKey: "test",
  model: "fake-model",
  attempts: 1,
  baseDelayMs: 0,
})
const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
const result = await runDurableAgent({
  sessionId: "main",
  input,
  session,
  llm,
  tools: [],
  cwd: home,
  agentDir: home,
  allowBash: false,
})
process.stdout.write(`${JSON.stringify({ phase: "done", reply: result.reply })}\n`)
