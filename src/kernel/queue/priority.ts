export type TurnSource = "user" | "post-boot" | "wake" | "scheduler" | "heartbeat"

export const TURN_SOURCES: readonly TurnSource[] = ["user", "post-boot", "wake", "scheduler", "heartbeat"]

export const TURN_PRIORITY: Record<TurnSource, number> = {
  user: 0,
  "post-boot": 1,
  wake: 2,
  scheduler: 3,
  heartbeat: 4,
}

export const TURN_QUEUE_LIMIT = 64

export interface TurnTicket {
  source: TurnSource
  key?: string
  run: () => void
}

export interface TurnQueueStats {
  queued: number
  dragged: number
  duplicates: number
  dropped: number
}

export function ticketKey(ticket: TurnTicket): string {
  return `${ticket.source}\u0000${ticket.key ?? ""}`
}

export class TurnQueue {
  private readonly tickets: TurnTicket[] = []

  private readonly limit: number

  private draining = false

  private duplicates = 0

  private dropped = 0

  constructor(limit: number = TURN_QUEUE_LIMIT) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : TURN_QUEUE_LIMIT
  }

  enqueue(ticket: TurnTicket): boolean {
    const key = ticketKey(ticket)
    const existing = this.tickets.findIndex((queued) => ticketKey(queued) === key)
    if (existing >= 0) {
      this.tickets[existing] = ticket
      this.duplicates += 1
      return false
    }
    if (this.tickets.length >= this.limit) {
      this.dropped += 1
      return false
    }
    this.tickets.push(ticket)
    return true
  }

  drop(source: TurnSource, key?: string): number {
    const wanted = `${source}\u0000${key ?? ""}`
    let removed = 0
    for (let index = this.tickets.length - 1; index >= 0; index -= 1) {
      const queued = this.tickets[index] as TurnTicket
      if (wanted !== "" && ticketKey(queued) !== wanted) continue
      this.tickets.splice(index, 1)
      removed += 1
    }
    return removed
  }

  next(): TurnTicket | undefined {
    if (this.tickets.length === 0) return undefined
    let picked = 0
    for (let index = 1; index < this.tickets.length; index += 1) {
      const candidate = this.tickets[index] as TurnTicket
      const best = this.tickets[picked] as TurnTicket
      if (TURN_PRIORITY[candidate.source] < TURN_PRIORITY[best.source]) picked = index
    }
    const [ticket] = this.tickets.splice(picked, 1)
    return ticket
  }

  drain(): number {
    if (this.draining) return 0
    this.draining = true
    let ran = 0
    try {
      for (;;) {
        const ticket = this.next()
        if (ticket === undefined) break
        ran += 1
        try {
          ticket.run()
        } catch {
          continue
        }
      }
    } finally {
      this.draining = false
    }
    return ran
  }

  size(): number {
    return this.tickets.length
  }

  sources(): TurnSource[] {
    return this.tickets.map((ticket) => ticket.source)
  }

  stats(): TurnQueueStats {
    return { queued: this.tickets.length, dragged: 0, duplicates: this.duplicates, dropped: this.dropped }
  }

  clear(): void {
    this.tickets.length = 0
  }
}
