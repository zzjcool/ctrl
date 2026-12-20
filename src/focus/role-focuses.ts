import { isActorFocusState, mapLegacyFocusState } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import { oneLine } from "../kernel/text.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { isFocusActorStatus } from "../ports/focus-actor.ts"
import type { FocusActorStatus } from "../ports/focus-actor.ts"

export const ROLE_FOCUS_DEFAULT_LIMIT = 20
export const ROLE_FOCUS_MAX_LIMIT = 100

const FOCUS_TABLES = ["focus", "focus_archive"] as const

export interface RoleFocusItem {
  id: string
  title: string
  summary: string
  state: string
  actorState: ActorFocusState
  actorStatus: FocusActorStatus
  roleId: string
  roleName: string
  updatedAt: string
  deliveredAt?: string
}

export interface RoleFocusList {
  role: { id: string; name: string }
  items: RoleFocusItem[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

interface MatchedRow {
  row: Record<string, unknown>
  id: string
  updatedAt: string
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function normalizeLimit(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return ROLE_FOCUS_DEFAULT_LIMIT
  return Math.min(ROLE_FOCUS_MAX_LIMIT, Math.max(1, Math.trunc(value)))
}

function normalizeOffset(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

function queryTable(
  db: MemoryDb,
  table: string,
  role: { id: string; name: string },
): Array<Record<string, unknown>> {
  try {
    const found = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
    if (found === undefined) return []
    const rows = db
      .prepare(`SELECT * FROM ${table} WHERE role_id = ? OR ((role_id IS NULL OR role_id = '') AND role_name = ?)`)
      .all(role.id, role.name)
    return rows as unknown as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

function compareMatched(left: MatchedRow, right: MatchedRow): number {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  return 0
}

function firstNonEmptyLine(value: unknown): string {
  if (typeof value !== "string") return ""
  for (const line of value.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== "") return trimmed
  }
  return ""
}

function titleOf(row: Record<string, unknown>, id: string): string {
  const title = firstNonEmptyLine(row.title)
  if (title !== "") return title
  const text = firstNonEmptyLine(row.text)
  return text !== "" ? text : id
}

function summaryOf(row: Record<string, unknown>): string {
  const stage = oneLine(typeof row.stage_summary === "string" ? row.stage_summary : "")
  if (stage !== "") return stage
  return oneLine(typeof row.deliverable === "string" ? row.deliverable : "", 280)
}

function actorStateOf(row: Record<string, unknown>): ActorFocusState {
  if (isActorFocusState(row.actor_state)) return row.actor_state
  return mapLegacyFocusState(typeof row.state === "string" ? row.state : undefined)
}

function actorStatusOf(row: Record<string, unknown>): FocusActorStatus {
  return isFocusActorStatus(row.actor_status) ? row.actor_status : "idle"
}

function viewStateOf(actorState: ActorFocusState, actorStatus: FocusActorStatus): string {
  if (actorState === "active" && actorStatus === "running") return "doing"
  if (actorState === "waiting_human") return "blocked"
  if (actorState === "queued") return "queued"
  if (actorState === "active") return "open"
  return actorState
}

function mapItem(row: Record<string, unknown>, role: { id: string; name: string }): RoleFocusItem {
  const id = typeof row.id === "string" ? row.id : ""
  const actorState = actorStateOf(row)
  const actorStatus = actorStatusOf(row)
  const updatedAt = row.updated_at === null || row.updated_at === undefined ? "" : String(row.updated_at)
  const deliveredAt = cleanText(row.delivered_at)
  return {
    id,
    title: titleOf(row, id),
    summary: summaryOf(row),
    state: viewStateOf(actorState, actorStatus),
    actorState,
    actorStatus,
    roleId: cleanText(row.role_id) ?? role.id,
    roleName: cleanText(row.role_name) ?? role.name,
    updatedAt,
    ...(deliveredAt === undefined ? {} : { deliveredAt }),
  }
}

export function listRoleFocuses(
  db: MemoryDb,
  role: { id: string; name: string },
  opts: { limit?: number; offset?: number } = {},
): RoleFocusList {
  const limit = normalizeLimit(opts.limit)
  const offset = normalizeOffset(opts.offset)
  const matched: MatchedRow[] = []
  for (const table of FOCUS_TABLES) {
    for (const row of queryTable(db, table, role)) {
      const id = typeof row.id === "string" ? row.id : ""
      const updatedAt = row.updated_at === null || row.updated_at === undefined ? "" : String(row.updated_at)
      matched.push({ row, id, updatedAt })
    }
  }
  matched.sort(compareMatched)
  const total = matched.length
  const items = matched.slice(offset, offset + limit).map((entry) => mapItem(entry.row, role))
  return {
    role: { id: role.id, name: role.name },
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
  }
}
