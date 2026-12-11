export const MEMORY_STATES = ["raw", "live", "merged", "superseded", "retired", "deleted"] as const

export type MemoryState = (typeof MEMORY_STATES)[number]

export const DEFAULT_MEMORY_STATE: MemoryState = "raw"
