import { realpathSync } from "node:fs"
import { cwdHeldByProcess } from "../server/worktree-gc-guards.ts"
import { gitIsAncestor, gitRevParse, gitStatusPorcelain } from "../selfedit/git.ts"
import type { GitOptions, RunCommandFn } from "../selfedit/git.ts"
import { containedStrict, sameDirectory } from "../util/path.ts"
import type { JobView } from "./store.ts"

export const CHECKOUT_REMOVAL_TIMEOUT_MS = 60_000

export interface CheckoutGuardInput {
  repoRoot: string
  checkout: string
  jobs?: readonly JobView[]
  selfJobId?: string
  requireClean?: boolean
  timeoutMs?: number
  run?: RunCommandFn
}

export interface CheckoutRemovalNote {
  actor: string
  checkout: string
  reason: string
  jobId?: string
  branch?: string
  refusal?: string
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export function liveJobInCheckout(
  checkout: string,
  jobs: readonly JobView[],
  selfJobId?: string,
): JobView | undefined {
  const real = realPath(checkout)
  for (const job of jobs) {
    if (job.id === selfJobId) continue
    if (job.state !== "running" && job.state !== "queued") continue
    for (const dir of [job.worktree, job.cwd]) {
      if (dir === undefined || dir === "") continue
      if (sameDirectory(dir, real) || containedStrict(real, dir)) return job
    }
  }
  return undefined
}

function gitOptions(input: CheckoutGuardInput): GitOptions {
  return { timeoutMs: input.timeoutMs ?? CHECKOUT_REMOVAL_TIMEOUT_MS, ...(input.run === undefined ? {} : { run: input.run }) }
}

export async function checkoutRefusal(input: CheckoutGuardInput): Promise<string | undefined> {
  const real = realPath(input.checkout)
  const live = liveJobInCheckout(real, input.jobs ?? [], input.selfJobId)
  if (live !== undefined) return `job ${live.id} 还是 ${live.state}，它的 cwd 就在这个 checkout 里`
  if (cwdHeldByProcess(real)) return "还有活进程的 cwd 在这个 checkout 里"
  if (input.requireClean !== true) return undefined
  const status = await gitStatusPorcelain(real, gitOptions(input))
  if (!status.ok) return `读不了这个 checkout 的 git status（${status.stderr.trim() || `git exit ${String(status.code)}`}）`
  if (status.stdout.trim() !== "") return "这个 checkout 里有未提交的改动"
  const head = await gitRevParse(real, "HEAD", gitOptions(input))
  if (head === undefined) return "读不了这个 checkout 的 HEAD"
  const merged = await gitIsAncestor(input.repoRoot, head, "HEAD", gitOptions(input))
  if (merged !== true) return `HEAD ${head.slice(0, 12)} 不在 ${input.repoRoot} 的 HEAD 里——分支上有未合并的提交`
  return undefined
}

function field(label: string, value: string | undefined): string {
  return `${label} ${value === undefined || value === "" ? "无" : value}`
}

export function checkoutRemovalNote(input: CheckoutRemovalNote): string {
  const fields = [
    field("job", input.jobId),
    field("分支", input.branch),
    field("谁", input.actor),
    `原因：${input.reason}`,
  ]
  if (input.refusal === undefined) return `删除了 checkout ${input.checkout}（${fields.join("、")}）`
  fields.push(`拒绝：${input.refusal}`)
  return `保留了 checkout ${input.checkout}（${fields.join("、")}）`
}
