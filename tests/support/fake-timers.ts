import type { SchedulerTimers } from "../../src/server/scheduler-timers.ts"

export interface ArmedTimer {
  kind: "after" | "every"
  ms: number
  due: number
}

export interface FakeTimers {
  timers: SchedulerTimers
  now(): number
  armed(): ArmedTimer[]
  advance(ms: number): void
}

interface Entry extends ArmedTimer {
  run: () => void
  cancelled: boolean
  seq: number
}

const RUNAWAY = 1_000

export function fakeSchedulerTimers(startAt: number): FakeTimers {
  let clock = startAt
  let seq = 0
  const entries: Entry[] = []
  const add = (kind: ArmedTimer["kind"], ms: number, run: () => void): (() => void) => {
    seq += 1
    const entry: Entry = { kind, ms, due: clock + ms, run, cancelled: false, seq }
    entries.push(entry)
    return () => {
      entry.cancelled = true
    }
  }
  const byDue = (left: Entry, right: Entry): number => left.due - right.due || left.seq - right.seq
  const timers: SchedulerTimers = {
    after: (ms, run) => add("after", ms, run),
    every: (ms, run) => add("every", ms, run),
  }
  const armed = (): ArmedTimer[] =>
    entries
      .filter((entry) => !entry.cancelled)
      .sort(byDue)
      .map((entry) => ({ kind: entry.kind, ms: entry.ms, due: entry.due }))
  const advance = (ms: number): void => {
    const target = clock + ms
    for (let fired = 0; ; fired += 1) {
      if (fired > RUNAWAY) throw new Error("the fake clock ran away")
      const next = entries.filter((entry) => !entry.cancelled && entry.due <= target).sort(byDue)[0]
      if (next === undefined) break
      clock = next.due
      next.run()
      if (next.kind === "every" && !next.cancelled) {
        seq += 1
        next.due = clock + next.ms
        next.seq = seq
      } else {
        next.cancelled = true
      }
    }
    clock = target
  }
  return { timers, now: () => clock, armed, advance }
}
