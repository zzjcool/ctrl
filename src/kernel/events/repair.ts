export type ResumePointOf<E> =
  | { kind: "clean" }
  | { kind: "dangling_tool_call"; toolCall: E }
  | { kind: "interrupted_turn"; pending: E }
  | { kind: "empty" }

interface EventShape {
  seq: number
  type: string
}

function callIdOf(event: EventShape): unknown {
  const data = (event as { data?: unknown }).data
  if (data === null || typeof data !== "object") return undefined
  return (data as { callId?: unknown }).callId
}

export function resumePointOf<E extends EventShape>(events: readonly E[]): ResumePointOf<E> {
  if (events.length === 0) return { kind: "empty" }
  const openCalls = new Map<unknown, E>()
  for (const event of events) {
    if (event.type === "tool_call") openCalls.set(callIdOf(event), event)
    if (event.type === "tool_result") openCalls.delete(callIdOf(event))
  }
  let dangling: E | undefined
  for (const event of openCalls.values()) {
    if (!dangling || event.seq > dangling.seq) dangling = event
  }
  if (dangling) return { kind: "dangling_tool_call", toolCall: dangling }

  const lastPending = [...events].reverse().find((event) => event.type === "assistant_pending")
  if (lastPending) {
    const answered = events.some((event) => event.type === "assistant_message" && event.seq > lastPending.seq)
    if (!answered) return { kind: "interrupted_turn", pending: lastPending }
  }
  return { kind: "clean" }
}

export function openUserMessage<E extends EventShape & { data?: unknown }>(
  events: readonly E[],
  text: string,
): E | undefined {
  const last = events[events.length - 1]
  if (last === undefined || last.type !== "user_message") return undefined
  const data = last.data
  if (data === null || typeof data !== "object") return undefined
  return (data as { text?: unknown }).text === text ? last : undefined
}
