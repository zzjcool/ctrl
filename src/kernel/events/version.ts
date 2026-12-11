export const EVENT_VERSION = 1

export class EventVersionError extends Error {
  readonly version: unknown

  constructor(version: unknown) {
    super(`unsupported event version: ${String(version)} (this build reads up to ${EVENT_VERSION})`)
    this.name = "EventVersionError"
    this.version = version
  }
}

export function eventVersionOf(record: { v?: unknown }): number {
  const raw = record.v
  if (raw === undefined) return 1
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) throw new EventVersionError(raw)
  if (raw > EVENT_VERSION) throw new EventVersionError(raw)
  return raw
}

export function versionedEvent<E extends { v?: unknown; seq?: unknown }>(
  event: E,
  slot: number,
): E & { seq: number; v: number } {
  const seq = Number(event.seq)
  return { ...event, seq: Number.isFinite(seq) && seq >= 0 ? Math.trunc(seq) : slot, v: eventVersionOf(event) }
}
