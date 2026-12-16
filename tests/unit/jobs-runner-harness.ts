import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { TestContext } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import type { JobWorkerHandle, JobWorkerLauncher, JobWorkerStartSpec } from "../../src/jobs/worker-handle.ts"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobState } from "../../src/jobs/store.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

export async function makeHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

export async function cleanupHomes(): Promise<void> {
  for (const dir of scratch.splice(0)) await rmTree(dir)
}

export interface FakeWorkerLauncher extends JobWorkerLauncher {
  readonly started: JobWorkerStartSpec[]
  readonly cancelled: Array<{ jobId: string; reason: string }>
  bind(
    runner: JobRunner,
    opts?: { alive?: Set<number>; firstPid?: number; onStart?: (spec: JobWorkerStartSpec) => void },
  ): void
  handle(jobId: string, daemonPid?: number): JobWorkerHandle
}

export function fakeLauncher(): FakeWorkerLauncher {
  const handles = new Map<string, JobWorkerHandle>()
  const started: JobWorkerStartSpec[] = []
  const cancelled: Array<{ jobId: string; reason: string }> = []
  let runner: JobRunner | undefined
  let alive: Set<number> | undefined
  let nextPid = process.pid
  let fixedPid = true
  let onStart: ((spec: JobWorkerStartSpec) => void) | undefined
  const getHandle = (jobId: string, daemonPid?: number): JobWorkerHandle => {
    const existing = handles.get(jobId)
    if (existing !== undefined) return existing
    const pid = daemonPid !== undefined && daemonPid > 0 ? daemonPid : fixedPid ? process.pid : nextPid++
    if (alive !== undefined && daemonPid === undefined) alive.add(pid)
    const handle: JobWorkerHandle = {
      pid,
      steerable: true,
      steer: async () => ({ ok: true, disposition: "queued" }),
      abort: async () => ({ ok: true, disposition: "handled" }),
      cancel: (reason: string): void => {
        cancelled.push({ jobId, reason })
        if (pid !== process.pid) {
          try {
            process.kill(pid, "SIGTERM")
          } catch {

          }
        }
        alive?.delete(pid)
        const frame = {
          v: 1,
          type: "settled" as const,
          jobId,
          outcome: "killed" as const,
          code: null,
          reason,
          at: new Date().toISOString(),
        }
        if (runner !== undefined) void runner.settleWorker(jobId, frame, undefined)
      },
      close: (): void => undefined,
      detach: (): void => undefined,
    }
    handles.set(jobId, handle)
    return handle
  }
  return {
    started,
    cancelled,
    bind(
      target: JobRunner,
      opts: { alive?: Set<number>; firstPid?: number; onStart?: (spec: JobWorkerStartSpec) => void } = {},
    ): void {
      runner = target
      alive = opts.alive
      onStart = opts.onStart
      if (opts.firstPid !== undefined) {
        nextPid = opts.firstPid + 1
        fixedPid = false
      } else {
        fixedPid = true
      }
      target.setWorkerLauncher({
        handle: getHandle,
        start: async (spec: JobWorkerStartSpec) => {
          started.push(spec)
          onStart?.(spec)
          return { ok: true }
        },
      })
    },
    handle: getHandle,
    start: async (spec: JobWorkerStartSpec) => {
      started.push(spec)
      return { ok: true }
    },
  }
}

export function makeRunner(home: string): JobRunner {
  const runner = new JobRunner({
    agentHome: home,
    model: "test-model",
    thinking: "max",
  })
  fakeLauncher().bind(runner)
  return runner
}

export async function seedJob(
  home: string,
  id: string,
  startedAt: number,
  meta: Partial<JobMeta> = {},
): Promise<string> {
  await mkdir(jobPaths(home, id).dir, { recursive: true })
  writeJobMeta(home, {
    id,
    task: `seeded ${id}`,
    cwd: home,
    model: "test-model",
    thinking: "max",
    startedAt: meta.queuedAt === undefined ? new Date(startedAt).toISOString() : undefined,
    pid: 0,
    ...meta,
  })
  return id
}

export function fakeProcs(t: TestContext, pids: number[]): Set<number> {
  const alive = new Set(pids)
  const real = process.kill.bind(process)
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number): boolean => {
    const target = Math.abs(pid)
    if (!alive.has(target)) return real(pid, signal) as boolean
    if (signal === undefined || signal === 0) return true
    if (pid < 0) throw Object.assign(new Error(`no such process group: ${target}`), { code: "ESRCH" })
    alive.delete(target)
    return true
  })
  return alive
}

export interface StartInput {
  id: string
  task: string
  cwd: string
  model: string
  thinking: string
  startedAt: string
}

export function stubSpawn(runner: JobRunner, _home: string, alive: Set<number>, firstPid: number): void {
  fakeLauncher().bind(runner, { alive, firstPid })
}
