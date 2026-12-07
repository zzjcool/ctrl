import { existsSync } from "node:fs"
import { createChatCompletionsClient } from "../engine/llm.ts"
import type { LlmClient } from "../engine/types.ts"
import { errorMessage } from "../memory/events.ts"
import type { CompactionRunSummary } from "../memory/compaction.ts"
import { memoryDbPath, openMemoryDb } from "../memory/db.ts"
import { agentHome, hasAgentLog, resolveRoot } from "../server/agents.ts"
import { startCompactionRun } from "../server/compaction-run.ts"
import { resolveEffortSetting, resolveModelSetting } from "../server/llm-factory.ts"
import { lastActivityMs } from "../server/session-activity.ts"
import { DEFAULT_MODEL } from "../server/server.ts"
import { clearSettingsCache, loadSettings } from "../settings/settings.ts"

export interface CompactionCommandOptions {
  root?: string
  agent: string
  force: boolean
  json: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  out?: (line: string) => void
  err?: (line: string) => void
}

export async function runCompactionCommand(options: CompactionCommandOptions): Promise<number> {
  const out = options.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const err = options.err ?? ((line: string) => process.stderr.write(line))
  const env = options.env ?? process.env
  const root = resolveRoot(options.root, env)
  const home = agentHome(root, options.agent)
  if (!existsSync(home) || !hasAgentLog(home)) {
    err(`ctrl: no agent ${options.agent} in ${root}\n`)
    return 1
  }
  const db = openMemoryDb(memoryDbPath(home))
  try {
    loadSettings(db)
    const built = buildLlm(env)
    if ("error" in built) {
      err(`ctrl: ${built.error}\n`)
      return 1
    }
    const llm = built.llm
    const lastActivity = lastActivityMs(home)
    const started = await startCompactionRun({
      db,
      llm: () => llm,
      home,
      cwd: options.cwd ?? process.cwd(),
      model: llm.model,
      force: options.force,
      lastEventAt: lastActivity === undefined ? null : new Date(lastActivity),
    })
    if (!started.ok) {
      err(`ctrl: compaction did not run: ${started.reason}\n`)
      return 1
    }
    out(options.json ? JSON.stringify(started.summary, null, 2) : formatSummary(started.summary))
    if (started.summary.stopped === "failed") {
      err(`ctrl: ${started.summary.error ?? "the compaction run failed"}\n`)
      return 1
    }
    return 0
  } finally {
    db.close()
    clearSettingsCache()
  }
}

function buildLlm(env: NodeJS.ProcessEnv): { llm: LlmClient } | { error: string } {
  try {
    return {
      llm: createChatCompletionsClient({
        model: resolveModelSetting("compaction", env.PI_DURABLE_MODEL?.trim() || DEFAULT_MODEL),
        env,
        reasoningEffort: () => resolveEffortSetting("compaction", undefined),
      }),
    }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

function formatSummary(summary: CompactionRunSummary): string {
  const lines = [
    `compaction ${summary.runId} stopped: ${summary.stopped}`,
    `  batch ${summary.pendingAtStart} raw, ${summary.pending.length} left unprocessed, ${summary.rounds} round(s)`,
    `  ops ${summary.opsAccepted} accepted, ${summary.opsRejected} rejected, ${summary.hallucinated} invented id(s), ${summary.digested} digested`,
    `  chars ${summary.charsIn} -> ${summary.charsOut}, tokens ${summary.tokensIn} in / ${summary.tokensOut} out`,
  ]
  if (summary.error !== undefined) lines.push(`  error: ${summary.error}`)
  for (const entry of summary.rejected.slice(0, 5)) {
    lines.push(`  rejected ${entry.op} [${entry.ids.join(", ")}]: ${entry.reason}`)
  }
  return lines.join("\n")
}
