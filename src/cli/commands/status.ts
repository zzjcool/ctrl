import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const STATUS_PATH = `${API_ROOT}/agent`

export interface CliTurn {
  running?: boolean
  startedAt?: string
  phase?: string
  tool?: string
  error?: string
  aborted?: boolean
}

export interface CliAgentDetail {
  agent?: string
  session?: { model?: string; cwd?: string; eventCount?: number; uptimeSeconds?: number }
  turn?: CliTurn
  memory?: { memories?: number | null; focusOpen?: number }
  proposals?: { open?: number }
  jobs?: { running?: number; max?: number }
  context?: { windowStart?: number; chars?: number }
}

export async function runStatusCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const detail = await apiRequest<CliAgentDetail>(STATUS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(detail, null, 2) : formatStatus(detail))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatStatus(detail: CliAgentDetail): string {
  const agent = detail.agent ?? "agent"
  const model = detail.session?.model ?? "unknown model"
  const lines = [`${agent} — ${model}`]
  lines.push(`  turn: ${formatTurn(detail.turn)}`)
  lines.push(
    `  focus: ${detail.memory?.focusOpen ?? 0} open` +
      `   jobs: ${detail.jobs?.running ?? 0}/${detail.jobs?.max ?? 0} running` +
      `   changes: ${detail.proposals?.open ?? 0} open`,
  )
  const memory = detail.memory?.memories
  lines.push(`  memories: ${typeof memory === "number" ? memory : "unknown"}`)
  if (detail.session?.cwd !== undefined) lines.push(`  workspace: ${detail.session.cwd}`)
  if (detail.session?.uptimeSeconds !== undefined) lines.push(`  uptime: ${formatUptime(detail.session.uptimeSeconds)}`)
  return lines.join("\n")
}

function formatTurn(turn: CliTurn | undefined): string {
  if (turn?.running !== true) {
    if (turn?.error !== undefined && turn.error !== "") return `idle (last turn failed: ${turn.error})`
    if (turn?.aborted === true) return "idle (last turn aborted)"
    return "idle"
  }
  const at = turn.phase !== undefined ? `phase ${turn.phase}` : "starting"
  const tool = turn.tool !== undefined && turn.tool !== "" ? `, tool ${turn.tool}` : ""
  const since = turn.startedAt !== undefined ? ` since ${turn.startedAt}` : ""
  return `running (${at}${tool}${since})`
}

function formatUptime(seconds: number): string {
  const value = Math.max(0, Math.trunc(seconds))
  if (value < 60) return `${value}s`
  if (value < 3_600) return `${Math.floor(value / 60)}m${value % 60 === 0 ? "" : `${value % 60}s`}`
  const hours = Math.floor(value / 3_600)
  const minutes = Math.floor((value % 3_600) / 60)
  return `${hours}h${minutes === 0 ? "" : `${minutes}m`}`
}
