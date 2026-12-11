import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createJobPaths, writeJobMeta } from "../../src/jobs/store.ts"
import { rmTree } from "../support/scratch.ts"

export const scratch: string[] = []

export async function scratchDir(prefix: string, name = ""): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  if (name === "") return dir
  const target = path.join(dir, name)
  await mkdir(target, { recursive: true })
  return target
}

export async function dropScratch(): Promise<void> {
  for (const dir of scratch.splice(0)) await rmTree(dir)
}

export interface JobSpec {
  focusId?: string
  cwd?: string
  worktree?: string
  state?: "exited" | "failed" | "killed" | "running" | "queued"
  session?: boolean
  startedAt?: string
  code?: number
}

export async function makeJob(agentHome: string, spec: JobSpec = {}): Promise<string> {
  const paths = createJobPaths(agentHome)
  const state = spec.state ?? "exited"
  if (spec.session !== false) {
    await writeFile(path.join(paths.piDir, "session.jsonl"), '{"type":"session"}\n', "utf8")
  }
  const startedAt = spec.startedAt ?? new Date().toISOString()
  const base = {
    id: paths.id,
    task: `任务 ${paths.id}`,
    cwd: spec.cwd ?? agentHome,
    model: "test-model",
    thinking: "max",
    ...(spec.focusId === undefined ? {} : { focusId: spec.focusId }),
    ...(spec.worktree === undefined ? {} : { worktree: spec.worktree }),
  }
  if (state === "queued") {
    writeJobMeta(agentHome, { ...base, pid: 0, queuedAt: Date.parse(startedAt) })
    return paths.id
  }
  writeJobMeta(agentHome, { ...base, pid: state === "running" ? process.pid : 0, startedAt })
  if (state === "running") return paths.id
  const exit =
    state === "exited"
      ? { code: spec.code ?? 0, signal: null }
      : state === "failed"
        ? { code: spec.code ?? 1, signal: null }
        : { code: null, signal: "SIGTERM" }
  writeJobMeta(agentHome, { ...base, pid: 0, startedAt, exitedAt: new Date().toISOString(), ...exit })
  return paths.id
}
