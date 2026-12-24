import { existsSync } from "node:fs"
import { join } from "node:path"
import { DEFAULT_TURN_MODEL, createChatCompletionsClient } from "../engine/llm.ts"
import type { LlmClient } from "../engine/types.ts"
import { errorMessage } from "../memory/events.ts"
import type { CompactionRunSummary } from "../memory/compaction.ts"
import { memoryDbPath, openMemoryDb } from "../memory/db.ts"
import {
  COMPACTION_OWNER,
  SERVER_OWNER,
  acquireAgentLock,
  isProcessAlive,
  readAgentLock,
  releaseAgentLock,
} from "../server/agent-lock.ts"
import { agentHome, hasAgentLog, resolveRoot } from "../server/agents.ts"
import { COMPACTION_PATH } from "../server/compaction-routes.ts"
import { startCompactionRun } from "../server/compaction-runner.ts"
import { resolveEffortSetting, resolveModelSetting } from "../server/llm-factory.ts"
import { lastActivityMs } from "../server/session-activity.ts"
import { clearSettingsCache, loadSettings } from "../settings/settings.ts"
import { providerConnection } from "../settings/providers.ts"
import { resolveCtrlPiLocation } from "../shared/ctrl-pi.ts"
import { ApiError, apiRequest } from "./http.ts"

const COMPACTION_API_TIMEOUT_MS = 600_000

interface CompactionCommandOptions {
  root?: string
  agent: string
  force: boolean
  json: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  host?: string
  port?: number
  token?: string | null
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  out?: (line: string) => void
  err?: (line: string) => void
}

interface CompactionIo {
  root: string
  home: string
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  err: (line: string) => void
}

type ServerReply = CompactionRunSummary & { status?: unknown }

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
  const io: CompactionIo = { root, home, env, out, err }
  const holder = readAgentLock(home)
  if (holder !== undefined && holder.owner === SERVER_OWNER && isProcessAlive(holder.pid, holder.bootId)) {
    return await runOnServer(options, io)
  }
  try {
    acquireAgentLock(home, COMPACTION_OWNER)
  } catch (error) {
    err(`ctrl: compaction did not run: ${errorMessage(error)}\n`)
    return 1
  }
  try {
    return await runHere(options, io)
  } finally {
    releaseAgentLock(home)
  }
}

async function runHere(options: CompactionCommandOptions, io: CompactionIo): Promise<number> {
  const db = openMemoryDb(memoryDbPath(io.home))
  try {
    loadSettings(db)
    const built = buildLlm(io.root, io.env)
    if ("error" in built) {
      io.err(`ctrl: ${built.error}\n`)
      return 1
    }
    const llm = built.llm
    const lastActivity = lastActivityMs(io.home)
    const started = await startCompactionRun({
      db,
      llm: () => llm,
      home: io.home,
      cwd: options.cwd ?? process.cwd(),
      model: llm.model,
      force: options.force,
      trigger: "manual",
      lastEventAt: lastActivity === undefined ? null : new Date(lastActivity),
    })
    if (!started.ok) {
      io.err(`ctrl: compaction did not run: ${started.reason}\n`)
      return 1
    }
    io.out(options.json ? JSON.stringify(started.summary, null, 2) : formatSummary(started.summary))
    if (started.summary.stopped === "failed") {
      io.err(`ctrl: ${started.summary.error ?? "the compaction run failed"}\n`)
      return 1
    }
    return 0
  } finally {
    db.close()
    clearSettingsCache()
  }
}

async function runOnServer(options: CompactionCommandOptions, io: CompactionIo): Promise<number> {
  let reply: ServerReply
  try {
    reply = await apiRequest<ServerReply>(COMPACTION_PATH, {
      method: "POST",
      body: { force: options.force },
      env: io.env,
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.token === undefined ? {} : { token: options.token }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      timeoutMs: options.timeoutMs ?? COMPACTION_API_TIMEOUT_MS,
    })
  } catch (error) {
    if (options.json) printFailedSummary(error, io.out)
    io.err(`ctrl: compaction on the server failed: ${errorMessage(error)}\n`)
    if (error instanceof ApiError) io.err(`ctrl: the server answered ${JSON.stringify(error.body)}\n`)
    io.err(
      `ctrl: ${io.home} belongs to the running server — a pass forced outside it would write the same directory at the same time\n`,
    )
    return 1
  }
  io.out(options.json ? JSON.stringify(reply, null, 2) : formatSummary(reply))
  if (reply.stopped === "failed") {
    io.err(`ctrl: ${reply.error ?? "the compaction run failed"}\n`)
    return 1
  }
  return 0
}

function printFailedSummary(error: unknown, out: (line: string) => void): void {
  if (!(error instanceof ApiError)) return
  const body = error.body
  if (typeof body !== "object" || body === null) return
  const summary = (body as { summary?: unknown }).summary
  if (typeof summary !== "object" || summary === null) return
  out(JSON.stringify(summary, null, 2))
}

function buildLlm(root: string, env: NodeJS.ProcessEnv): { llm: LlmClient } | { error: string } {
  try {
    const connection = providerConnection({ root, env })
    return {
      llm: createChatCompletionsClient({
        model: resolveModelSetting("compaction", env.PI_DURABLE_MODEL?.trim() || DEFAULT_TURN_MODEL),
        env,
        authPath: join(resolveCtrlPiLocation({ ctrlRoot: root, env }).agentDir, "auth.json"),
        ...(connection === undefined
          ? {}
          : {
              baseUrl: connection.baseUrl,
              ...(connection.apiKey === undefined ? {} : { apiKey: connection.apiKey }),
              headers: connection.headers,
            }),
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
  const retired = Array.isArray(summary.retired) ? summary.retired : []
  if (retired.length > 0) lines.push(`  retired ${retired.length} idle memory(ies): ${retired.join(", ")}`)
  if (summary.error !== undefined) lines.push(`  error: ${summary.error}`)
  for (const entry of summary.rejected.slice(0, 5)) {
    lines.push(`  rejected ${entry.op} [${entry.ids.join(", ")}]: ${entry.reason}`)
  }
  return lines.join("\n")
}
