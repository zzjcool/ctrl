import { compareUnreadFocus, isFocusUnread } from "../kernel/focus/state.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import { focusFromRow } from "./focus-from-row.ts"
import {
  clearFocusDeliveryRow,
  listFocusDeliveryRows,
  readFocusRow,
  updateFocusAckRow,
  updateFocusDeliveryRow,
  type MemoryDb,
} from "./store-focus.ts"

interface MarkFocusDeliveredInput {
  focusId: string
  deliveredAt: string
  noticeSeq?: number
  noticeSummary?: string
}

export function markFocusDelivered(db: MemoryDb, input: MarkFocusDeliveredInput): FocusItem | undefined {
  const current = readFocusRow(db, input.focusId)
  if (current === undefined) return undefined
  updateFocusDeliveryRow(db, {
    id: input.focusId,
    deliveredAt: input.deliveredAt,
    noticeSeq: input.noticeSeq ?? null,
    noticeSummary: input.noticeSummary ?? null,
  })
  return deliveredItem(db, input.focusId)
}

export function clearFocusDelivery(db: MemoryDb, id: string): void {
  clearFocusDeliveryRow(db, id)
}

export function ackFocus(db: MemoryDb, id: string, now: Date = new Date(), actor = "human"): FocusItem | undefined {
  const item = deliveredItem(db, id)
  if (item === undefined) return undefined
  updateFocusAckRow(db, id, ackStamp(item, now), actor)
  return deliveredItem(db, id)
}

export function ackAllFocus(db: MemoryDb, now: Date = new Date(), actor = "human"): number {
  let acked = 0
  for (const item of listUnreadFocus(db)) {
    updateFocusAckRow(db, item.id, ackStamp(item, now), actor)
    acked += 1
  }
  return acked
}

export function listUnreadFocus(db: MemoryDb): FocusItem[] {
  return deliveredItems(db).filter((item) => isFocusUnread(item)).sort(compareUnreadFocus)
}

export function unreadFocusCount(db: MemoryDb): number {
  return deliveredItems(db).filter((item) => isFocusUnread(item)).length
}

function deliveredItems(db: MemoryDb): FocusItem[] {
  return listFocusDeliveryRows(db)
    .map(focusFromRow)
    .filter((item) => item.id !== "")
}

function deliveredItem(db: MemoryDb, id: string): FocusItem | undefined {
  const row = readFocusRow(db, id)
  return row === undefined ? undefined : focusFromRow(row)
}

function ackStamp(item: FocusItem, now: Date): string {
  const delivered = item.deliveredAt === undefined ? Number.NaN : Date.parse(item.deliveredAt)
  if (Number.isFinite(delivered) && delivered > now.getTime()) return new Date(delivered).toISOString()
  return now.toISOString()
}
