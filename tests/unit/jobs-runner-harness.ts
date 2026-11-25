import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { TestContext } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import type { RunnerReply } from "../../src/jobs/runner.ts"
import { jobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import type { JobMeta, JobState } from "../../src/jobs/store.ts"

const scratch: string[] = []

export async function makeHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `ctrl-${prefix}-`))
  scratch.push(dir)
  return dir
}

export async function cleanupHomes(): Promise<void> {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
}

export function makeRunner(home: string): JobRunner {
  return new JobRunner({
    agentHome: home,
    piBin: process.execPath,
    piProvider: "any-endpoint",
    piExtension: "",
    model: "test-model",
    thinking: "max",
  })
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

interface StubReply {
  ok: boolean
  output: string
  id?: string
  state?: JobState
}

export function stubSpawn(runner: JobRunner, home: string, alive: Set<number>, firstPid: number): void {
  const next = { pid: firstPid }
  const target = runner as unknown as { startJob: (input: StartInput) => StubReply }
  target.startJob = (input: StartInput): StubReply => {
    next.pid += 1
    const pid = next.pid
    alive.add(pid)
    writeJobMeta(home, {
      id: input.id,
      task: input.task,
      cwd: input.cwd,
      model: input.model,
      thinking: input.thinking,
      startedAt: input.startedAt,
      pid,
    })
    const reply: RunnerReply = { ok: true, output: `started job ${input.id}`, id: input.id, state: "running" }
    return reply
  }
}
