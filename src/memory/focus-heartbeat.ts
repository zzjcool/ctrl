import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { DEFAULT_FOCUS_WATCHDOG_MINUTES, DEFAULT_MAX_WATCHDOG_RENEWALS } from "../kernel/focus/watchdog.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { getFocus } from "./focus-read.ts"
import { extendFocusHeartbeat } from "./focus-watchdog.ts"
import type { MemoryDb } from "./store-focus.ts"

export const FOCUS_HEARTBEAT_TOOL = "focus_heartbeat"

export const MAX_HEARTBEAT_MINUTES = 1440

export const FOCUS_HEARTBEAT_DESCRIPTION =
  "Extend the watchdog deadline of one focus item you have just checked and found healthy. The low-priority watchdog " +
  "check asks for this: pass the `focus_id`, a `note` saying what you verified and why the work is really progressing, " +
  "and optionally `extend_minutes` (it defaults to the configured watch interval, at most 1440). A renewal past the cap " +
  "is refused on purpose — that item has to go to ask_user, focus_amend or focus_set instead of idling."

export const FOCUS_HEARTBEAT_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    focus_id: {
      type: "string",
      description: "The focus item the watchdog check flagged.",
    },
    extend_minutes: {
      type: "integer",
      minimum: 1,
      maximum: MAX_HEARTBEAT_MINUTES,
      description: "How long until the next check, in minutes. Defaults to the configured focusWatchdogMinutes.",
    },
    note: {
      type: "string",
      description: "One line saying what you checked and why the work is still moving.",
    },
  },
  required: ["focus_id", "note"],
  additionalProperties: false,
}

export interface FocusHeartbeatOptions {
  db: MemoryDb | undefined
  onFocusChange?: (id: string) => void
  now?: () => Date
}

export function createFocusHeartbeatTool(opts: FocusHeartbeatOptions): ToolSpec {
  return {
    name: FOCUS_HEARTBEAT_TOOL,
    description: FOCUS_HEARTBEAT_DESCRIPTION,
    parameters: FOCUS_HEARTBEAT_PARAMETERS,
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) {
        return { ok: true, output: "focus_heartbeat is unavailable: the memory database is not open" }
      }
      const id = textArg(args.focus_id)
      if (id === "") return { ok: true, output: "focus_heartbeat needs focus_id" }
      const note = textArg(args.note)
      if (note === "") {
        return { ok: true, output: "focus_heartbeat needs a note saying why this check found the work healthy" }
      }
      const extendMinutes = heartbeatMinutes(args.extend_minutes)
      if (extendMinutes === undefined) {
        return {
          ok: true,
          output: `focus_heartbeat failed: extend_minutes must be a whole number between 1 and ${MAX_HEARTBEAT_MINUTES}`,
        }
      }
      const maxRenewals = heartbeatRenewals()
      try {
        const result = extendFocusHeartbeat(db, {
          id,
          extendMinutes,
          note,
          maxRenewals,
          ...(opts.now === undefined ? {} : { now: opts.now() }),
        })
        if (result.ok) {
          notifyFocusChange(opts, id)
          return { ok: true, output: renewedOutput(id, result.renewals, maxRenewals, result.remaining, result.nextCheckAt) }
        }
        if (result.reason === "exhausted") return { ok: true, output: exhaustedOutput(id, result.renewals, result.maxRenewals) }
        if (result.reason === "settled") return { ok: true, output: settledOutput(db, id) }
        return { ok: true, output: `focus_heartbeat: no focus item ${id}` }
      } catch (error) {
        return { ok: true, output: `focus_heartbeat failed: ${errorMessage(error)}` }
      }
    },
  }
}

function textArg(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function heartbeatMinutes(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return defaultHeartbeatMinutes()
  const wanted = typeof raw === "number" ? raw : Number.parseInt(String(raw).trim(), 10)
  if (!Number.isFinite(wanted)) return undefined
  const minutes = Math.trunc(wanted)
  if (minutes < 1 || minutes > MAX_HEARTBEAT_MINUTES) return undefined
  return minutes
}

function defaultHeartbeatMinutes(): number {
  const asked = getIntSetting("focusWatchdogMinutes")
  const minutes = Number.isFinite(asked) ? Math.trunc(asked) : 0
  if (minutes < 1) return DEFAULT_FOCUS_WATCHDOG_MINUTES
  return Math.min(minutes, MAX_HEARTBEAT_MINUTES)
}

function heartbeatRenewals(): number {
  const asked = getIntSetting("focusWatchdogMaxRenewals")
  return Number.isFinite(asked) && asked >= 1 ? Math.trunc(asked) : DEFAULT_MAX_WATCHDOG_RENEWALS
}

function notifyFocusChange(opts: FocusHeartbeatOptions, id: string): void {
  try {
    opts.onFocusChange?.(id)
  } catch (error) {
    process.stderr.write(`ctrl: focus_heartbeat change hook failed: ${errorMessage(error)}\n`)
  }
}

export function renewedOutput(
  id: string,
  renewals: number,
  maxRenewals: number,
  remaining: number,
  nextCheckAt: string,
): string {
  return `已续期心跳：focus ${id} 下次体检 ${nextCheckAt}（第 ${renewals}/${maxRenewals} 次续命，剩余 ${remaining} 次）`
}

export function exhaustedOutput(id: string, renewals: number, maxRenewals: number): string {
  return (
    `focus ${id} 同一状态已续满 ${renewals}/${maxRenewals} 次心跳且仍无实质推进，禁止继续空转续命：` +
    "请立即用 ask_user 给出诊断与选项交用户拍板，或用 focus_amend/focus_set 修正/放弃！"
  )
}

function settledOutput(db: MemoryDb, id: string): string {
  const item = getFocus(db, id)
  if (item === undefined) return `focus_heartbeat: no focus item ${id}`
  return `focus ${id} 已经是 ${item.state} 的终态，不需要再续心跳：收尾用 focus_amend / focus_set 说明结果即可。`
}
