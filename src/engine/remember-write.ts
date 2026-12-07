import type { MemoryEntry, RememberInput, SessionEvent } from "./types.ts"

interface MemorySink {
  remember(input: RememberInput): MemoryEntry
  setSources?(id: string, sourceFrom: number, sourceTo: number): MemoryEntry | undefined
}

interface MemoryEventSink {
  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent
}

export function rememberWrite(opts: {
  memory: MemorySink
  session: MemoryEventSink
  turnSeq: number
  written: string[]
}): (input: RememberInput) => MemoryEntry {
  const from = Number.isFinite(opts.turnSeq) && opts.turnSeq >= 0 ? Math.trunc(opts.turnSeq) : undefined
  return (input) => {
    const entry = opts.memory.remember(from === undefined ? input : { ...input, sourceSeqs: [from] })
    opts.written.push(entry.id)
    const event = opts.session.appendMemoryWrite({ memoryId: entry.id, kind: entry.kind, text: entry.text })
    return opts.memory.setSources?.(entry.id, from ?? event.seq, event.seq) ?? entry
  }
}
