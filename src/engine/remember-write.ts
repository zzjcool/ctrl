import type { AgentMemory, MemoryEntry, MemoryWriteEventSink, RememberInput, SessionEvent } from "./types.ts"

export function rememberWrite(opts: {
  memory: Pick<AgentMemory, "remember" | "setSources">
  session: MemoryWriteEventSink
  turnSeq: number
  written: string[]
}): (input: RememberInput) => MemoryEntry {
  const from = Number.isFinite(opts.turnSeq) && opts.turnSeq >= 0 ? Math.trunc(opts.turnSeq) : undefined
  return (input) => {
    const entry = opts.memory.remember(from === undefined ? input : { ...input, sourceSeqs: [from] })
    let event: SessionEvent
    try {
      event = opts.session.appendMemoryWrite({ memoryId: entry.id, kind: entry.kind, text: entry.text })
    } catch (error) {
      if (from !== undefined) settleSources(opts.memory, entry.id, from, from)
      throw error
    }
    opts.written.push(entry.id)
    return settleSources(opts.memory, entry.id, from ?? event.seq, event.seq) ?? entry
  }
}

function settleSources(
  memory: Pick<AgentMemory, "setSources">,
  id: string,
  sourceFrom: number,
  sourceTo: number,
): MemoryEntry | undefined {
  try {
    return memory.setSources(id, sourceFrom, sourceTo)
  } catch {
    return undefined
  }
}
