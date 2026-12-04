import type { MemoryHit, MemoryOrigin } from "../engine/types.ts"
import { UNVERIFIED_TAG } from "./claims.ts"
import type { MemoryRow } from "./memories.ts"

export const DAY_MS = 86_400_000

export const RECALL_CONFIDENCE_FLOOR = 0.5

export function memoryAgeDays(
  createdAt: string | undefined,
  updatedAt: string | undefined,
  now: Date = new Date(),
): number | undefined {
  const stamp = typeof createdAt === "string" && createdAt !== "" ? createdAt : updatedAt
  if (typeof stamp !== "string" || stamp === "") return undefined
  const at = Date.parse(stamp)
  if (!Number.isFinite(at)) return undefined
  const days = Math.floor((now.getTime() - at) / DAY_MS)
  return days >= 0 ? days : undefined
}

export function memoryOrigin(row: MemoryRow): MemoryOrigin {
  return {
    ...(row.createdAt !== "" ? { createdAt: row.createdAt } : {}),
    ...(row.updatedAt !== "" ? { updatedAt: row.updatedAt } : {}),
    ...(Number.isFinite(row.confidence) ? { confidence: row.confidence } : {}),
    ...(row.sourceFrom !== undefined ? { sourceFrom: row.sourceFrom } : {}),
    ...(row.sourceTo !== undefined ? { sourceTo: row.sourceTo } : {}),
  }
}

export function recallLine(hit: MemoryHit): string {
  const origin = hit.origin
  const tags = [hit.entry.kind, hit.entry.id, ...facts(origin?.confidence, origin?.sourceFrom, origin?.sourceTo, origin?.createdAt, origin?.updatedAt)]
  return `- [${tags.join("; ")}] ${hit.entry.text}`.replace(/[\s\u0085]+/g, " ").trim()
}

export function memoryLine(row: MemoryRow): string {
  return [`memory ${row.id}`, ...facts(row.confidence, row.sourceFrom, row.sourceTo, row.createdAt, row.updatedAt)].join(" ")
}

function facts(
  confidence: number | undefined,
  sourceFrom: number | undefined,
  sourceTo: number | undefined,
  createdAt: string | undefined,
  updatedAt: string | undefined,
): string[] {
  const out: string[] = []
  if (confidence !== undefined && confidence < RECALL_CONFIDENCE_FLOOR) out.push(UNVERIFIED_TAG)
  const seq = Math.max(sourceTo ?? 0, sourceFrom ?? 0)
  if (seq > 0) out.push(`seq${seq}`)
  const days = memoryAgeDays(createdAt, updatedAt)
  if (days !== undefined && days > 0) out.push(`${days}d`)
  return out
}
