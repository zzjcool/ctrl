import type { DatabaseSync } from "node:sqlite"
import type { DurableAgentRunOptions, SessionSink } from "../engine/durable.ts"
import type { EventDraft } from "../engine/log.ts"
import type { SessionEvent } from "../engine/types.ts"
import { DurableEngineError, runDurableAgent } from "../engine/durable/engine.ts"
import { openUserMessage } from "../kernel/events/repair.ts"
import { errorMessage } from "../shared/strings.ts"

const ENGINE_UNAVAILABLE_NOTE = "durable engine unavailable, this turn could not run"

export async function runTurnAgent(options: {
  runOptions: DurableAgentRunOptions
  agentHome: string
  memoryDb: DatabaseSync | undefined
}): Promise<void> {
  const runOptions = { ...options.runOptions, session: oneQuestion(options.runOptions.session) }
  try {
    await runDurableAgent(runOptions)
  } catch (error) {
    if (!(error instanceof DurableEngineError)) throw error
    runOptions.session.appendError({ message: `${ENGINE_UNAVAILABLE_NOTE}: ${errorMessage(error)}`, fatal: true })
  }
}

function oneQuestion(sink: SessionSink): SessionSink {
  let asked: SessionEvent | undefined
  const append = (event: EventDraft): SessionEvent => {
    const written = sink.append!(event)
    if (written.type === "user_message") asked = written
    return written
  }
  return {
    sessionId: sink.sessionId,
    events: () => sink.events(),
    ...(sink.contextEvents === undefined ? {} : { contextEvents: () => sink.contextEvents!() }),
    ...(sink.append === undefined ? {} : { append }),
    ...(sink.attachments === undefined ? {} : { attachments: sink.attachments }),
    appendUserMessage: (text, promptTail) => {
      if (asked !== undefined && asked.type === "user_message" && asked.data.text === text) return asked
      return openUserMessage(sink.events(), text) ?? sink.appendUserMessage(text, promptTail)
    },
    appendAssistantMessage: (input) => sink.appendAssistantMessage(input),
    appendAssistantPending: (input) => sink.appendAssistantPending(input),
    appendToolCall: (input) => sink.appendToolCall(input),
    appendToolResult: (input) => sink.appendToolResult(input),
    appendMemoryWrite: (input) => sink.appendMemoryWrite(input),
    appendCompaction: (input) => sink.appendCompaction(input),
    appendError: (input) => sink.appendError(input),
  }
}
