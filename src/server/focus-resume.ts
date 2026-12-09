import type { DatabaseSync } from "node:sqlite"
import { listJobRecords } from "../jobs/records.ts"
import { isAgentOwnedFocusState } from "../memory/focus.ts"
import type { FocusItem } from "../memory/focus.ts"
import {
  appendFocusResumeEvent,
  countFocusResumes,
  focusPlanLines,
  lastFocusResumeAt,
} from "../memory/focus-progress.ts"
import { DEFAULT_FOCUS_RESUME_MINUTES } from "../settings/defaults.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"

export const SCHEDULER_RESUME_PREFIX = "[ctrl] 继续"

export const FOCUS_RESUME_COOLDOWN_MS = 1_800_000

export const FOCUS_RESUME_WINDOW_MS = 86_400_000

export const FOCUS_RESUME_MAX_PER_WINDOW = 3

export interface SchedulerResumeDeps {
  minutes: () => number
  focusJobRunning: (focusId: string) => boolean
  lastResumeAt: (focusId: string) => number | null
  countResumes: (focusId: string, since: number) => number
  recordResume: (focusId: string, at: number) => void
}

export interface ResumeHost {
  resume?: SchedulerResumeDeps
  now?: () => number
  start: (text: string, settled: (ok: boolean) => void) => boolean
  log: (line: string) => void
}

export interface ResumeAsk {
  listFocus: () => FocusItem[]
  turnRunning: () => boolean
  now: number
  source: string
}

export interface ResumeWake {
  item: FocusItem
  idleMinutes: number
}

export interface ResumePing {
  now: number
  items: FocusItem[]
  minutes: number
  focusJobRunning: (focusId: string) => boolean
  lastResumeAt: (focusId: string) => number | null
  countResumes: (focusId: string, since: number) => number
}

export function focusResumeExitLines(): string[] {
  return [
    "接着做这一条；或者把它改成别的状态，别让一条 doing 就这么悬着：",
    "- open（交回队列）：这一轮不做了，交回给 scheduler 重新排期；",
    "- blocked（等谁）：把在等的人或信号写进 why；",
    "- dropped（不做了）：把不做的理由写进 reason。",
  ]
}

export function schedulerResumeMessage(item: FocusItem, idleMinutes: number): string {
  const idle = Math.max(0, Math.floor(Number.isFinite(idleMinutes) ? idleMinutes : 0))
  const lines = [
    `${SCHEDULER_RESUME_PREFIX} focus ${item.id}（doing 已闲置 ${idle} 分钟）：${oneLine(item.text)}`,
  ]
  const plan = focusPlanLines(item)
  if (plan.length > 0) lines.push("", ...plan)
  lines.push("", ...focusResumeExitLines())
  return lines.join("\n")
}

export function resumeWake(ping: ResumePing): ResumeWake | undefined {
  if (!(ping.minutes > 0)) return undefined
  const idleMs = ping.minutes * 60_000
  const cooldownMs = Math.max(idleMs, FOCUS_RESUME_COOLDOWN_MS)
  const since = ping.now - FOCUS_RESUME_WINDOW_MS
  const doing = ping.items
    .filter((item) => isAgentOwnedFocusState(item.state))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
  for (const item of doing) {
    const updated = Date.parse(item.updatedAt)
    if (!Number.isFinite(updated) || ping.now - updated < idleMs) continue
    if (ping.focusJobRunning(item.id)) continue
    const last = ping.lastResumeAt(item.id)
    if (last !== null && ping.now - last < cooldownMs) continue
    if (ping.countResumes(item.id, since) >= FOCUS_RESUME_MAX_PER_WINDOW) continue
    return { item, idleMinutes: Math.max(ping.minutes, Math.floor((ping.now - updated) / 60_000)) }
  }
  return undefined
}

export function createFocusResumer(host: ResumeHost, onWake: (at: number) => void): (ask: ResumeAsk) => boolean {
  return (ask) => {
    const resume = host.resume
    if (resume === undefined) return false
    const minutes = readMinutes(resume, host.log)
    if (minutes <= 0) return false
    if (readTurnRunning(ask, host.log)) return false
    const items = readItems(ask, host.log)
    if (items === undefined) return false
    const wake = resumeWake({
      now: ask.now,
      items,
      minutes,
      focusJobRunning: (focusId) => readJobRunning(resume, focusId, host.log),
      lastResumeAt: (focusId) => readLastAt(resume, focusId, host.log),
      countResumes: (focusId, since) => readCount(resume, focusId, since, host.log),
    })
    if (wake === undefined) return false
    return deliverWake(host, resume, wake, ask, onWake)
  }
}

function deliverWake(
  host: ResumeHost,
  resume: SchedulerResumeDeps,
  wake: ResumeWake,
  ask: ResumeAsk,
  onWake: (at: number) => void,
): boolean {
  let settled = false
  const settle = (ok: boolean): void => {
    if (settled) return
    settled = true
    if (!ok) {
      host.log(`scheduler resume wake for ${wake.item.id} did not settle: no resume event is written`)
      return
    }
    try {
      resume.recordResume(wake.item.id, host.now?.() ?? ask.now)
    } catch (error) {
      host.log(`scheduler could not record the resume of ${wake.item.id}: ${errorMessage(error)}`)
    }
  }
  let started = false
  try {
    started = host.start(schedulerResumeMessage(wake.item, wake.idleMinutes), settle)
  } catch (error) {
    host.log(`scheduler could not wake the agent to resume ${wake.item.id}: ${errorMessage(error)}`)
    started = false
  }
  if (!started) {
    host.log(`scheduler did not deliver the resume wake for ${wake.item.id} from ${ask.source}: no resume event is written`)
    return false
  }
  onWake(ask.now)
  host.log(
    `scheduler woke the agent to resume ${wake.item.id} from ${ask.source} instead of dispatching a worker ` +
      `(doing idle ${wake.idleMinutes} min)`,
  )
  return true
}

function readMinutes(resume: SchedulerResumeDeps, log: (line: string) => void): number {
  let asked: number
  try {
    asked = resume.minutes()
  } catch (error) {
    log(`scheduler could not read focusResumeMinutes: ${errorMessage(error)}`)
    return DEFAULT_FOCUS_RESUME_MINUTES
  }
  return Math.max(0, Math.floor(Number.isFinite(asked) ? asked : DEFAULT_FOCUS_RESUME_MINUTES))
}

function readTurnRunning(ask: ResumeAsk, log: (line: string) => void): boolean {
  try {
    return ask.turnRunning()
  } catch (error) {
    log(`scheduler could not read the running turn: ${errorMessage(error)}`)
    return true
  }
}

function readItems(ask: ResumeAsk, log: (line: string) => void): FocusItem[] | undefined {
  try {
    return ask.listFocus()
  } catch (error) {
    log(`scheduler could not read the doing focus list: ${errorMessage(error)}`)
    return undefined
  }
}

function readJobRunning(resume: SchedulerResumeDeps, focusId: string, log: (line: string) => void): boolean {
  try {
    return resume.focusJobRunning(focusId) === true
  } catch (error) {
    log(`scheduler could not read the running jobs of ${focusId}: ${errorMessage(error)}`)
    return true
  }
}

function readLastAt(resume: SchedulerResumeDeps, focusId: string, log: (line: string) => void): number | null {
  try {
    const at = resume.lastResumeAt(focusId)
    return typeof at === "number" && Number.isFinite(at) ? at : null
  } catch (error) {
    log(`scheduler could not read the last resume of ${focusId}: ${errorMessage(error)}`)
    return null
  }
}

function readCount(resume: SchedulerResumeDeps, focusId: string, since: number, log: (line: string) => void): number {
  try {
    return Math.max(0, Math.trunc(resume.countResumes(focusId, since)))
  } catch (error) {
    log(`scheduler could not count the resumes of ${focusId}: ${errorMessage(error)}`)
    return 0
  }
}

export function focusResumeWiring(
  handle: () => DatabaseSync | undefined,
  minutes: () => number | undefined,
): SchedulerResumeDeps {
  const read = <T>(fallback: T, from: (db: DatabaseSync) => T): T => {
    const db = handle()
    if (db === undefined) return fallback
    try {
      return from(db)
    } catch {
      return fallback
    }
  }
  return {
    minutes: () => minutes() ?? DEFAULT_FOCUS_RESUME_MINUTES,
    focusJobRunning: (focusId) =>
      read(false, (db) => listJobRecords(db, { state: "running", focusId }).length > 0),
    lastResumeAt: (focusId) => read<number | null>(null, (db) => lastFocusResumeAt(db, focusId)),
    countResumes: (focusId, since) => read(0, (db) => countFocusResumes(db, focusId, since)),
    recordResume: (focusId, at) => {
      read(false, (db) => appendFocusResumeEvent(db, { focusId, now: new Date(at) }))
    },
  }
}
