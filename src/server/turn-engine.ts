import type { DatabaseSync } from "node:sqlite"
import { runAgent } from "../engine/durable.ts"
import type { DurableAgentRunOptions, SessionSink } from "../engine/durable.ts"
import { DurableEngineError, runDurableAgent } from "../engine/durable/engine.ts"
import { resolveEngine } from "../engine/engine-choice.ts"
import { openUserMessage } from "../kernel/events/repair.ts"
import { errorMessage } from "../shared/strings.ts"

export async function runTurnAgent(options: {
  runOptions: DurableAgentRunOptions
  agentHome: string
  memoryDb: DatabaseSync | undefined
  report: (message: string) => void
}): Promise<void> {
  if (resolveEngine() === "durable") {
    const runOptions = { ...options.runOptions, session: oneQuestion(options.runOptions.session) }
    try {
      await runDurableAgent(runOptions)
      return
    } catch (error) {
      if (!(error instanceof DurableEngineError)) throw error
      options.report(`durable engine unavailable, this turn ran on the sdk engine: ${errorMessage(error)}`)
    }
    await runAgent(runOptions)
    return
  }
  await runAgent(options.runOptions)
}

function oneQuestion(sink: SessionSink): SessionSink {
  return {
    sessionId: sink.sessionId,
    events: () => sink.events(),
    ...(sink.contextEvents === undefined ? {} : { contextEvents: () => sink.contextEvents!() }),
    ...(sink.append === undefined ? {} : { append: (event) => sink.append!(event) }),
    ...(sink.attachments === undefined ? {} : { attachments: sink.attachments }),
    appendUserMessage: (text, promptTail) =>
      openUserMessage(sink.events(), text) ?? sink.appendUserMessage(text, promptTail),
    appendAssistantMessage: (input) => sink.appendAssistantMessage(input),
    appendAssistantPending: (input) => sink.appendAssistantPending(input),
    appendToolCall: (input) => sink.appendToolCall(input),
    appendToolResult: (input) => sink.appendToolResult(input),
    appendMemoryWrite: (input) => sink.appendMemoryWrite(input),
    appendCompaction: (input) => sink.appendCompaction(input),
    appendError: (input) => sink.appendError(input),
  }
}
