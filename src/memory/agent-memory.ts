import type { AgentMemory, MemoryEntry, MemoryKind, RememberInput } from "../engine/types.ts"
import { addMemory, isMemoryKind, setMemorySources, type MemoryRow } from "./memories.ts"
import { addMemoryPointer, memoryPointerEntry } from "./pointers.ts"
import type { MemoryDb } from "./store-ask.ts"

const ENGINE_KINDS: readonly MemoryKind[] = ["fact", "preference", "decision", "event", "skill", "lesson"]

interface AgentEventHit {
  seq: number
  ts: string
  type: string
  body: string
  score: number
}

interface AgentEventIndex {
  search(query: string, opts?: { limit?: number; beforeSeq?: number }): AgentEventHit[]
  importEvents(): unknown
}

interface SqliteAgentMemoryOptions {
  db: MemoryDb | undefined

  defaultLimit?: number
  now?: () => Date
  warn?: (message: string) => void

  origin?: string

  events?: AgentEventIndex
}

export function createSqliteAgentMemory(opts: SqliteAgentMemoryOptions): AgentMemory {
  const now = opts.now ?? (() => new Date())
  return {
    remember(input: RememberInput): MemoryEntry {
      const db = opts.db
      if (db === undefined) throw new Error("memory database unavailable: cannot remember anything right now")
      if (input.refs !== undefined) {
        const pointer = addMemoryPointer(db, {
          refs: input.refs,
          note: input.note !== undefined ? input.note : input.text,
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          pinned: input.pinned === true,
          ...(opts.origin === undefined ? {} : { origin: opts.origin }),
          now: now(),
        })
        return memoryPointerEntry(pointer)
      }
      const kind = isMemoryKind(input.kind) ? input.kind : "fact"
      const written = addMemory(db, {
        text: input.text,
        kind,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.salience !== undefined ? { importance: input.salience } : {}),
        ...(input.sourceSeqs !== undefined ? { sourceSeqs: input.sourceSeqs } : {}),
        ...(opts.origin === undefined ? {} : { origin: opts.origin }),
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
    ...(row.origin === undefined ? {} : { origin: row.origin }),
  }
}
