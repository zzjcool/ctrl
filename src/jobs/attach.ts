import { isProcessAlive, isQueuedJob, listJobIds, readJob, readJobMeta, updateJobMeta } from "./store.ts"
import type { JobMeta, JobView } from "./store.ts"
import { errorMessage } from "../shared/strings.ts"

const DEFAULT_ATTACH_POLL_MS = 2_000

export interface LiveJobsHandle {
  stop(): void

  jobs(): string[]
}

interface AttachLiveJobsOptions {
  agentHome: string

  exitHandler?: () => ((job: JobView) => void) | undefined

  onExit?: (job: JobView) => void

  onSettled?: (jobId: string) => void

  hasPendingEdit?: (jobId: string) => boolean

  isAlive?: (pid: number) => boolean

  now?: () => number

  pollMs?: number

  warn?: (message: string) => void
}

interface Poller {
  timer: NodeJS.Timeout
  ids: string[]
  liveAtAttach: boolean
}

function defaultWarn(message: string): void {
  process.stderr.write(`ctrl: ${message}\n`)
}

function pollMsOr(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_ATTACH_POLL_MS
}

function isJobFinished(meta: JobMeta): boolean {
  if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return true
  if (meta.orphaned === true) return true
  if (meta.recovered === true) return true
  return isQueuedJob(meta)
}

function isJobLiveOnDisk(agentHome: string, id: string): boolean {
  try {
    const meta = readJobMeta(agentHome, id)
    if (meta === undefined) return false
    return !isJobFinished(meta)
  } catch {
    return true
  }
}

export function attachLiveJobs(opts: AttachLiveJobsOptions): LiveJobsHandle {
  const warn = opts.warn ?? defaultWarn
  const isAlive = opts.isAlive ?? isProcessAlive
  const now = opts.now ?? Date.now
  const pollMs = pollMsOr(opts.pollMs)
  const pollers = new Map<number, Poller>()
  const settled = new Set<string>()
  let stopped = false

  const exitCallback = (): ((job: JobView) => void) | undefined => {
    if (opts.onExit !== undefined) return opts.onExit
    if (opts.exitHandler === undefined) return undefined
    try {
      return opts.exitHandler()
    } catch (error) {
      warn(`could not read the job exit handler: ${errorMessage(error)}`)
      return undefined
    }
  }

  const hasPendingEdit = (id: string): boolean => {
    if (opts.hasPendingEdit === undefined) return false
    try {
      return opts.hasPendingEdit(id) === true
    } catch (error) {
      warn(`could not check the pending self-edit for job ${id}: ${errorMessage(error)}`)
      return false
    }
  }

  const notifySettled = (id: string): void => {
    const callback = opts.onSettled
    if (callback === undefined) return
    try {
      callback(id)
    } catch (error) {
      warn(`job ${id} settled handler failed: ${errorMessage(error)}`)
    }
  }

  const invokeExit = (callback: (job: JobView) => void, job: JobView): void => {
    try {
      const returned: unknown = callback(job)
      if (returned !== null && typeof returned === "object" && "catch" in returned) {
        void (returned as Promise<unknown>).catch((error: unknown) =>
          warn(`job ${job.id} exit handler failed: ${errorMessage(error)}`),
        )
      }
    } catch (error) {
      warn(`job ${job.id} exit handler failed: ${errorMessage(error)}`)
    }
  }

  const recordExit = (id: string): boolean => {
    const meta = readJobMeta(opts.agentHome, id)
    if (meta === undefined || isJobFinished(meta)) return true
    if (isAlive(meta.pid)) return false
    const callback = exitCallback()
    if (callback === undefined) return false
    const updated = updateJobMeta(opts.agentHome, id, {
      exitedAt: new Date(now()).toISOString(),
      code: null,
      signal: null,
      recovered: true,
    })
    if (updated === undefined) {
      warn(`could not read job ${id} back after recovering it`)
      return true
    }
    const job = readJob(opts.agentHome, id, now())
    if (job !== undefined) invokeExit(callback, job)
    return true
  }

  const finish = (id: string): boolean => {
    if (stopped || settled.has(id)) return true
    let done: boolean
    try {
      done = recordExit(id)
    } catch (error) {
      warn(`could not recover job ${id}: ${errorMessage(error)}`)
      done = true
    }
    if (!done) return false
    settled.add(id)
    notifySettled(id)
    return true
  }

  const tick = (pid: number): void => {
    if (stopped) return
    const poller = pollers.get(pid)
    if (poller === undefined) return
    const alive = poller.liveAtAttach && isAlive(pid)
    for (const id of poller.ids) if (!settled.has(id) && (!alive || !isJobLiveOnDisk(opts.agentHome, id))) finish(id)
    if (poller.ids.every((id) => settled.has(id))) {
      clearInterval(poller.timer)
      pollers.delete(pid)
    }
  }

  const claim = (id: string, pid: number, liveAtAttach: boolean): void => {
    const existing = pollers.get(pid)
    if (existing !== undefined) {
      if (!existing.ids.includes(id)) existing.ids.push(id)
      return
    }
    const timer = setInterval(() => tick(pid), pollMs)
    timer.unref?.()
    pollers.set(pid, { timer, ids: [id], liveAtAttach })
  }

  const scan = (): void => {
    for (const id of listJobIds(opts.agentHome)) {
      try {
        const meta = readJobMeta(opts.agentHome, id)
        if (meta === undefined) continue
        if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") continue
        if (meta.orphaned === true) continue
        if (isQueuedJob(meta)) continue
        if (isAlive(meta.pid)) {
          claim(id, meta.pid, true)
          continue
        }
        if (hasPendingEdit(id)) claim(id, meta.pid, false)
      } catch (error) {
        warn(`could not attach job ${id}: ${errorMessage(error)}`)
      }
    }
  }

  try {
    scan()
  } catch (error) {
    warn(`could not scan the running jobs: ${errorMessage(error)}`)
  }

  return {
    stop(): void {
      if (stopped) return
      stopped = true
      for (const poller of pollers.values()) clearInterval(poller.timer)
      pollers.clear()
    },
    jobs(): string[] {
      if (stopped) return []
      const ids: string[] = []
      for (const poller of pollers.values()) {
        if (!poller.liveAtAttach) continue
        for (const id of poller.ids) if (!settled.has(id) && isJobLiveOnDisk(opts.agentHome, id)) ids.push(id)
      }
      return ids
    },
  }
}
