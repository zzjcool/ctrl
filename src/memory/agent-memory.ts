import type { DatabaseSync } from "node:sqlite"
import type { AgentMemory, MemoryEntry, MemoryKind } from "../engine/durable.ts"
import { addMemory, isMemoryKind, setMemorySources, type MemoryRow } from "./memories.ts"

const ENGINE_KINDS: readonly MemoryKind[] = ["fact", "preference", "decision", "event", "skill", "lesson"]

export interface AgentMemoryInput {
  kind: MemoryKind
  text: string
  tags?: string[]

  salience?: number

  sourceSeqs?: number[]
}

export interface AgentEventHit {
  seq: number
  ts: string
  type: string
  body: string
  score: number
}

export interface AgentEventIndex {
  search(query: string, opts?: { limit?: number; beforeSeq?: number }): AgentEventHit[]
  importEvents(): unknown
}

export interface SqliteAgentMemoryOptions {
  db: DatabaseSync | undefined

  defaultLimit?: number
  now?: () => Date
  warn?: (message: string) => void

  events?: AgentEventIndex
}

export function createSqliteAgentMemory(opts: SqliteAgentMemoryOptions): AgentMemory {
  const now = opts.now ?? (() => new Date())
  return {
    remember(input: AgentMemoryInput): MemoryEntry {
      const db = opts.db
      if (db === undefined) throw new Error("memory database unavailable: cannot remember anything right now")
      const kind = isMemoryKind(input.kind) ? input.kind : "fact"
      const written = addMemory(db, {
        text: input.text,
        kind,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.salience !== undefined ? { importance: input.salience } : {}),
        ...(input.sourceSeqs !== undefined ? { sourceSeqs: input.sourceSeqs } : {}),
        now: now(),
      })
      return toEntry(written.memory)
    },
    setSources(id: string, sourceFrom: number, sourceTo: number): MemoryEntry | undefined {
      const db = opts.db
      if (db === undefined) return undefined
      const row = setMemorySources(db, id, sourceFrom, sourceTo)
      return row === undefined ? undefined : toEntry(row)
    },
  }
}

export function engineKind(kind: string): MemoryKind {
  return isEngineKind(kind) ? kind : "fact"
}

function isEngineKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (ENGINE_KINDS as readonly string[]).includes(value)
}

export function toEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    seq: row.sourceTo ?? row.sourceFrom ?? 0,
    ts: row.updatedAt !== "" ? row.updatedAt : row.createdAt,
    kind: engineKind(row.kind),
    text: row.text,
    tags: row.tags,
    salience: row.importance,
    state: row.state,
  }
}
