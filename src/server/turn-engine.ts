import type { DatabaseSync } from "node:sqlite"
import { runAgent } from "../engine/durable.ts"
import type { DurableAgentRunOptions } from "../engine/durable.ts"
import { DurableEngineError, runDurableAgent } from "../engine/durable/engine.ts"
import { resolveEngine } from "../engine/engine-choice.ts"
import { errorMessage } from "../shared/strings.ts"

export async function runTurnAgent(options: {
  runOptions: DurableAgentRunOptions
  agentHome: string
  memoryDb: DatabaseSync | undefined
  report: (message: string) => void
}): Promise<void> {
  if (resolveEngine() === "durable") {
    try {
      await runDurableAgent(options.runOptions)
      return
    } catch (error) {
      if (!(error instanceof DurableEngineError)) throw error
      options.report(`durable engine unavailable, this turn ran on the sdk engine: ${errorMessage(error)}`)
    }
  }
  await runAgent(options.runOptions)
}
