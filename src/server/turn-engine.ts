import type { DatabaseSync } from "node:sqlite"
import { runAgent } from "../engine/durable.ts"
import type { DurableAgentRunOptions } from "../engine/durable.ts"
import { DurableEngineError, runDurableAgent } from "../engine/durable/engine.ts"
import type { CtrlSectionText } from "../engine/durable/registry.ts"
import { resolveEngine } from "../engine/engine-choice.ts"
import { readAgentsMd } from "../memory/agents-md.ts"
import { readProfile } from "../memory/profile.ts"
import { memoryCatalogueLine } from "../memory/recall.ts"
import { errorMessage } from "../shared/strings.ts"

export function promptSections(agentHome: string, memoryDb: DatabaseSync | undefined): CtrlSectionText {
  return {
    profile: readProfile(agentHome) ?? "",
    agentsMd: readAgentsMd(agentHome) ?? "",
    memory: memoryDb === undefined ? "" : memoryCatalogueLine(memoryDb),
  }
}

export async function runTurnAgent(options: {
  runOptions: DurableAgentRunOptions
  agentHome: string
  memoryDb: DatabaseSync | undefined
  report: (message: string) => void
}): Promise<void> {
  if (resolveEngine() === "durable") {
    try {
      await runDurableAgent({ ...options.runOptions, sections: promptSections(options.agentHome, options.memoryDb) })
      return
    } catch (error) {
      if (!(error instanceof DurableEngineError)) throw error
      options.report(`durable engine unavailable, this turn ran on the sdk engine: ${errorMessage(error)}`)
    }
  }
  await runAgent(options.runOptions)
}
