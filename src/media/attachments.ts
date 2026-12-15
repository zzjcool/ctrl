import type { EventDraft } from "../engine/log.ts"
import { makeUserMessage } from "../engine/log.ts"
import type { SessionEvent, SessionSink } from "../engine/durable.ts"
import { VIEW_IMAGE_KIND, viewImageNote } from "../shared/media-markers.ts"

export function viewImageDraft(text: string): EventDraft<"user_message"> {
  return makeUserMessage(text, undefined, VIEW_IMAGE_KIND)
}

export class ImageAttachments {
  private readonly pending = new Map<string, string[]>()

  queue(sessionId: string, file: string): void {
    const waiting = this.pending.get(sessionId)
    const note = viewImageNote(file)
    if (waiting === undefined) this.pending.set(sessionId, [note])
    else waiting.push(note)
  }

  queued(sessionId: string): number {
    return this.pending.get(sessionId)?.length ?? 0
  }

  list(sessionId: string): string[] {
    return [...(this.pending.get(sessionId) ?? [])]
  }

  take(sessionId: string): string[] {
    const waiting = this.pending.get(sessionId)
    if (waiting === undefined) return []
    this.pending.delete(sessionId)
    return waiting
  }
}

export function hasDanglingCall(events: SessionEvent[]): boolean {
  const answered = new Set(
    events.filter((event) => event.type === "tool_result").map((event) => event.data.callId),
  )
  return events.some((event) => event.type === "tool_call" && !answered.has(event.data.callId))
}

export function attachmentSink(
  base: SessionSink,
  attachments: ImageAttachments,
  appendUserMessage?: (text: string) => void,
): SessionSink {
  const write =
    appendUserMessage ??
    ((text: string) => {
      if (base.append === undefined) base.appendUserMessage(text)
      else base.append(viewImageDraft(text))
    })
  const written = new Set<string>()
  const flush = (): void => {
    if (attachments.queued(base.sessionId) === 0) return
    if (hasDanglingCall(base.events())) return
    for (const note of attachments.take(base.sessionId)) {
      if (written.has(note)) continue
      write(note)
      written.add(note)
    }
  }
  return {
    sessionId: base.sessionId,
    events: () => base.events(),
    ...(base.contextEvents === undefined ? {} : { contextEvents: () => base.contextEvents!() }),
    ...(base.append === undefined
      ? {}
      : {
          append: (event) => {
            const appended = base.append!(event)
            if (event.type === "tool_result") flush()
            return appended
          },
        }),
    attachments,
    appendUserMessage: (text, promptTail) => base.appendUserMessage(text, promptTail),
    appendAssistantMessage: (input) => base.appendAssistantMessage(input),
    appendAssistantPending: (input) => base.appendAssistantPending(input),
    appendToolCall: (input) => base.appendToolCall(input),
    appendToolResult: (input) => {
      const result = base.appendToolResult(input)
      flush()
      return result
    },
    appendMemoryWrite: (input) => base.appendMemoryWrite(input),
    appendCompaction: (input) => base.appendCompaction(input),
    appendError: (input) => base.appendError(input),
  }
}
