import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { CommandResult, RunCommandFn } from "../selfedit/git.ts"
import { errorMessage, git, gitWorktreeAdd, gitWorktreeRemove } from "../selfedit/git.ts"
import { checkoutRefusal, checkoutRemovalNote } from "./checkout-removal.ts"
import type { JobView } from "./store.ts"

export const DELEGATE_WORKTREE_DIRNAME = "delegate"

export const DELEGATE_BRANCH_PREFIX = "delegate/"

export const DELEGATE_PROBE_TIMEOUT_MS = 20_000

export const DELEGATE_WORKTREE_TIMEOUT_MS = 90_000

export const DELEGATE_SUPPORT_DIRS = ["node_modules"]

export const WORKTREE_MODES = ["auto", "on", "off"] as const

export type WorktreeMode = (typeof WORKTREE_MODES)[number]

export interface WorktreePlan {
  cwd: string
  mode: WorktreeMode
  root?: string
  worktree?: string
  branch?: string
  warnings: string[]
  refusal?: string
  inGitWorkTree?: boolean
}

export type WorktreeCreator = (repo: string, worktree: string, branch: string) => Promise<CommandResult>

export interface WorktreeOptions {
  cwd: string
  mode?: WorktreeMode
  agentHome?: string
  run?: RunCommandFn
  create?: WorktreeCreator
  id?: string
  now?: Date
}

export interface WorktreeModeReading {
  mode?: WorktreeMode
  error?: string
}

export function isWorktreeMode(value: string): value is WorktreeMode {
  return (WORKTREE_MODES as readonly string[]).includes(value)
}

export function readWorktreeMode(value: unknown): WorktreeModeReading {
  if (value === undefined || value === null) return { mode: "auto" }
  if (typeof value === "string") {
    const mode = value.trim()
    if (mode === "") return { mode: "auto" }
    if (isWorktreeMode(mode)) return { mode }
  }
  return {
    error: `delegate worktree must be "auto", "on" or "off" — got ${typeof value === "string" ? JSON.stringify(value) : String(value)}`,
  }
}

export function delegateWorktreeRoot(agentHome: string | undefined, repoRoot: string): string {
  const base =
    agentHome !== undefined
      ? join(agentHome, "worktrees")
      : join(tmpdir(), "ctrl-worktrees", basename(repoRoot))
  return join(base, DELEGATE_WORKTREE_DIRNAME)
}

function worktreeStamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "T",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
    "Z",
  ].join("")
}

export function delegateWorktreeId(now: Date = new Date()): string {
  return `${worktreeStamp(now)}-${randomBytes(4).toString("hex").slice(0, 6)}`
}

export const DELEGATE_PREAMBLE_MARKER = "[工作目录]"

export const DELEGATE_PREAMBLE_SEPARATOR = "\n\n"

export function delegateWorktreeTaskLine(worktree: string, branch: string, repoRoot: string): string {
  return (
    `${DELEGATE_PREAMBLE_MARKER} 你已在 ${worktree}——这是为这个 job 单独开的 git worktree（分支 ${branch}），不是主仓库。` +
    `不要 cd 到其它目录，不要读写主仓库 ${repoRoot}；改动留在本 worktree 里。`
  )
}

export interface DelegateWorktreeRefs {
  worktree?: string
  branch?: string
  repoRoot?: string
}

export function withoutDelegatePreamble(task: string, refs: DelegateWorktreeRefs = {}): string {
  const { worktree, branch, repoRoot } = refs
  const preamble =
    worktree === undefined || branch === undefined || repoRoot === undefined
      ? undefined
      : `${delegateWorktreeTaskLine(worktree, branch, repoRoot)}${DELEGATE_PREAMBLE_SEPARATOR}`
  if (preamble !== undefined && task.startsWith(preamble)) return task.slice(preamble.length)
  if (!task.startsWith(`${DELEGATE_PREAMBLE_MARKER} `)) return task
  const cut = task.indexOf(DELEGATE_PREAMBLE_SEPARATOR)
  return cut === -1 ? task : task.slice(cut + DELEGATE_PREAMBLE_SEPARATOR.length)
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

function probeText(result: CommandResult): string {
  const detail = firstLine(result.stderr) || firstLine(result.stdout)
  if (detail !== "") return detail
  if (result.timedOut) return "git timed out"
  return result.code === null ? "git could not be started" : `git exit ${String(result.code)}`
}

function commandFor(opts: WorktreeOptions): { run?: RunCommandFn } {
  return opts.run === undefined ? {} : { run: opts.run }
}

export async function probeGitWorkTree(cwd: string, opts: WorktreeOptions): Promise<{ git: boolean; warnings: string[] }> {
  let result: CommandResult
  try {
    result = await git(cwd, ["rev-parse", "--is-inside-work-tree"], {
      ...commandFor(opts),
      timeoutMs: DELEGATE_PROBE_TIMEOUT_MS,
    })
  } catch (error) {
    return {
      git: false,
      warnings: [`the git work tree probe failed in ${cwd}: ${errorMessage(error)} — the worker runs in place`],
    }
  }
  if (result.ok) return { git: result.stdout.trim() === "true", warnings: [] }
  if (result.timedOut || result.code === null) {
    return {
      git: false,
      warnings: [`the git work tree probe could not run in ${cwd} (${probeText(result)}) — the worker runs in place`],
    }
  }
  if (/not a git repository/i.test(result.stderr)) return { git: false, warnings: [] }
  return {
    git: false,
    warnings: [`the git work tree probe failed in ${cwd} (${probeText(result)}) — the worker runs in place`],
  }
}

async function repoRootOf(cwd: string, opts: WorktreeOptions): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"], {
    ...commandFor(opts),
    timeoutMs: DELEGATE_PROBE_TIMEOUT_MS,
  })
  const top = result.stdout.trim()
  return result.ok && top !== "" ? top : undefined
}

function linkSupport(repoRoot: string, worktree: string): string[] {
  const warnings: string[] = []
  for (const name of DELEGATE_SUPPORT_DIRS) {
    const source = join(repoRoot, name)
    const target = join(worktree, name)
    if (!existsSync(source) || existsSync(target)) continue
    try {
      symlinkSync(source, target, "dir")
    } catch (error) {
      warnings.push(`could not link ${name} into ${worktree}: ${errorMessage(error)}`)
    }
  }
  return warnings
}

type Creation = { ok: true; warnings: string[] } | { ok: false; warning: string }

async function createWorktree(repoRoot: string, worktree: string, branch: string, opts: WorktreeOptions): Promise<Creation> {
  const create =
    opts.create ??
    ((repo: string, target: string, name: string) =>
      gitWorktreeAdd(repo, target, name, { timeoutMs: DELEGATE_WORKTREE_TIMEOUT_MS }))
  try {
    mkdirSync(dirname(worktree), { recursive: true })
    const added = await create(repoRoot, worktree, branch)
    if (!added.ok) {
      return {
        ok: false,
        warning: `could not create the delegate worktree ${worktree} (${probeText(added)}) — the worker runs in place`,
      }
    }
  } catch (error) {
    return {
      ok: false,
      warning: `could not create the delegate worktree ${worktree}: ${errorMessage(error)} — the worker runs in place`,
    }
  }
  return { ok: true, warnings: linkSupport(repoRoot, worktree) }
}

export async function planDelegateWorktree(opts: WorktreeOptions): Promise<WorktreePlan> {
  const mode = opts.mode ?? "auto"
  const inPlace: WorktreePlan = { cwd: opts.cwd, mode, warnings: [] }
  if (mode === "off") return inPlace

  const probe = await probeGitWorkTree(opts.cwd, opts)
  const warnings = [...probe.warnings]
  if (!probe.git) {
    if (mode === "on") {
      return {
        cwd: opts.cwd,
        mode,
        warnings,
        inGitWorkTree: false,
        refusal:
          `delegate worktree is "on" but ${opts.cwd} is not a git work tree — ` +
          'refusing to dispatch without the isolation you asked for (use worktree:"auto" or "off" to run in place)',
      }
    }
    return { ...inPlace, warnings, inGitWorkTree: false }
  }

  const root = await repoRootOf(opts.cwd, opts)
  if (root === undefined) {
    return {
      ...inPlace,
      inGitWorkTree: true,
      warnings: [...warnings, `could not resolve the repository root of ${opts.cwd} — the worker runs in place`],
    }
  }

  const id = opts.id ?? delegateWorktreeId(opts.now ?? new Date())
  const branch = `${DELEGATE_BRANCH_PREFIX}${id}`
  const worktree = join(delegateWorktreeRoot(opts.agentHome, root), id)
  const created = await createWorktree(root, worktree, branch, opts)
  if (!created.ok) {
    return { ...inPlace, inGitWorkTree: true, root, branch, warnings: [...warnings, created.warning] }
  }
  return {
    cwd: worktree,
    mode,
    root,
    worktree,
    branch,
    inGitWorkTree: true,
    warnings: [...warnings, ...created.warnings],
  }
}

export type WorktreePlanner = (opts: WorktreeOptions) => Promise<WorktreePlan>

export interface DelegateIsolationInput {
  cwd: string
  task: string
  agentHome?: string
  mode?: unknown
  planner?: WorktreePlanner
  requireIsolation?: boolean
}

export interface DelegateIsolation {
  cwd: string
  task: string
  preamble?: string
  mode: WorktreeMode
  root?: string
  worktree?: string
  branch?: string
  warnings: string[]
}

export type DelegateIsolationResult = DelegateIsolation | { refused: string }

export function isDelegateRefusal(value: DelegateIsolationResult): value is { refused: string } {
  return "refused" in value
}

export type WorktreeRemover = (repo: string, worktree: string) => Promise<CommandResult>

export interface DiscardWorktreeInput {
  root: string
  worktree: string
  reason?: string
  jobId?: string
  branch?: string
  jobs?: readonly JobView[]
  warn?: (line: string) => void
  remove?: WorktreeRemover
}

function reportDiscard(input: DiscardWorktreeInput, line: string): string {
  const warn = input.warn ?? ((text: string) => process.stderr.write(`ctrl: ${text}\n`))
  warn(line)
  return line
}

export async function discardDelegateWorktree(input: DiscardWorktreeInput): Promise<string[]> {
  const reason = input.reason ?? "the dispatch was rolled back"
  const note = {
    actor: "abandonDelegate",
    checkout: input.worktree,
    reason,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  }
  const refusal = await checkoutRefusal({
    repoRoot: input.root,
    checkout: input.worktree,
    jobs: input.jobs ?? [],
    requireClean: true,
    timeoutMs: DELEGATE_WORKTREE_TIMEOUT_MS,
  })
  if (refusal !== undefined) return [reportDiscard(input, checkoutRemovalNote({ ...note, refusal }))]
  const remove =
    input.remove ??
    ((repo: string, worktree: string) =>
      gitWorktreeRemove(repo, worktree, { force: false, timeoutMs: DELEGATE_WORKTREE_TIMEOUT_MS }))
  try {
    const removed = await remove(input.root, input.worktree)
    if (!removed.ok) {
      return [reportDiscard(input, `could not remove the delegate worktree ${input.worktree}: ${probeText(removed)}`)]
    }
    return [reportDiscard(input, checkoutRemovalNote(note))]
  } catch (error) {
    return [reportDiscard(input, `could not remove the delegate worktree ${input.worktree}: ${errorMessage(error)}`)]
  }
}

export async function delegateInWorktree(input: DelegateIsolationInput): Promise<DelegateIsolationResult> {
  const reading = readWorktreeMode(input.mode)
  if (reading.error !== undefined) return { refused: reading.error }
  const mode = reading.mode ?? "auto"
  const plan = await (input.planner ?? planDelegateWorktree)({
    cwd: input.cwd,
    mode,
    ...(input.agentHome === undefined ? {} : { agentHome: input.agentHome }),
  })
  if (plan.refusal !== undefined) return { refused: plan.refusal }
  if (input.requireIsolation === true && plan.worktree === undefined && plan.inGitWorkTree === true) {
    const detail = plan.warnings.length === 0 ? "the worktree could not be created" : plan.warnings.join("; ")
    return {
      refused:
        `${detail} — ${input.cwd} is the live checkout, and a scheduler worker must not run there ` +
        "unattended (fix the worktree or run the focus by hand)",
    }
  }
  const preamble =
    plan.worktree === undefined || plan.branch === undefined || plan.root === undefined
      ? undefined
      : delegateWorktreeTaskLine(plan.worktree, plan.branch, plan.root)
  return {
    cwd: plan.cwd,
    task: input.task,
    ...(preamble === undefined ? {} : { preamble }),
    mode,
    ...(plan.root === undefined ? {} : { root: plan.root }),
    ...(plan.worktree === undefined ? {} : { worktree: plan.worktree }),
    ...(plan.branch === undefined ? {} : { branch: plan.branch }),
    warnings: plan.warnings,
  }
}

export function delegatePromptText(isolation: DelegateIsolation): string {
  const preamble = isolation.preamble
  return preamble === undefined || preamble === ""
    ? isolation.task
    : `${preamble}${DELEGATE_PREAMBLE_SEPARATOR}${isolation.task}`
}
