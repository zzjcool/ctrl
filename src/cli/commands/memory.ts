import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const MEMORIES_PATH = `${API_ROOT}/memories`

export const MEMORY_SEARCH_PATH = `${API_ROOT}/search`

export const MEMORY_TEXT_CHARS = 120

export const MEMORY_HIT_CHARS = 160

export interface CliMemory {
  id?: string
  kind?: string
  text?: string
  state?: string
  pinned?: boolean
  importance?: number
  tags?: string[]
  createdAt?: string
  updatedAt?: string
}

export interface CliMemoriesPayload {
  memories?: CliMemory[]
  count?: number
}

export interface CliMemoryHit {
  seq?: number
  ts?: string
  type?: string
  body?: string
  score?: number
}

export interface CliSearchPayload {
  query?: string
  hits?: CliMemoryHit[]
  count?: number
}

export interface MemorySearchOptions extends ClientOptions {
  query: string
}

export function memorySearchPath(query: string): string {
  return `${MEMORY_SEARCH_PATH}?q=${encodeURIComponent(query)}`
}

export async function runMemorySearchCommand(options: MemorySearchOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliSearchPayload>(memorySearchPath(options.query), requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatMemorySearch(payload))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runMemoryListCommand(options: ClientOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliMemoriesPayload>(MEMORIES_PATH, requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatMemories(payload))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatMemorySearch(payload: CliSearchPayload): string {
  const hits = payload.hits ?? []
  if (hits.length === 0) return `no matches for ${payload.query ?? "the query"}`
  const width = String(Math.max(...hits.map((hit) => hit.seq ?? 0))).length
  return hits
    .map((hit) => `${String(hit.seq ?? 0).padStart(width)} ${hit.type ?? "event"}  ${flatLine(hit.body ?? "", MEMORY_HIT_CHARS)}`)
    .join("\n")
}

export function formatMemories(payload: CliMemoriesPayload): string {
  const memories = payload.memories ?? []
  if (memories.length === 0) return "no memories"
  const kindWidth = Math.max(...memories.map((memory) => (memory.kind ?? "unknown").length))
  const stateWidth = Math.max(...memories.map((memory) => (memory.state ?? "unknown").length))
  return memories
    .map((memory) => {
      const pin = memory.pinned === true ? " *" : ""
      return (
        `${memory.id ?? "?"}  ${(memory.kind ?? "unknown").padEnd(kindWidth)}  ` +
        `${(memory.state ?? "unknown").padEnd(stateWidth)}  ${flatLine(memory.text ?? "", MEMORY_TEXT_CHARS)}${pin}`
      )
    })
    .join("\n")
}
