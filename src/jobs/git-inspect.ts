import { statSync } from "node:fs"
import path from "node:path"
import { errorMessage, git, gitWorktreePrune, gitWorktreeRemove } from "../selfedit/git.ts"
import type { CommandResult, GitOptions, RunCommandFn } from "../selfedit/git.ts"
import { DELEGATE_BRANCH_PREFIX } from "./delegate-worktree.ts"
import { checkoutRefusal, checkoutRemovalNote } from "./checkout-removal.ts"
import type { CheckoutRemovalNote } from "./checkout-removal.ts"
import { appendNote } from "./runner-support.ts"
import { jobPaths, listJobs, readJobMeta } from "./store.ts"
import type { JobView } from "./store.ts"

export const DEFAULT_DIFF_MAX_BYTES = 16 * 1024

export const MAX_DIFF_MAX_BYTES = 1024 * 1024

export const DIFF_COMMAND_TIMEOUT_MS = 60_000

export const CLEANUP_COMMAND_TIMEOUT_MS = 90_000

const PRIMARY_REF_CANDIDATES: readonly string[] = ["main", "master", "origin/main", "origin/master"]

function commandFor(run: RunCommandFn | undefined, timeoutMs: number): { run?: RunCommandFn; timeoutMs: number } {
  return run === undefined ? { timeoutMs } : { run, timeoutMs }
}

function outputOf(result: CommandResult | undefined): string {
  if (result === undefined) return ""
  return result.stdout.trimEnd()
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? ""
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

function failureText(result: CommandResult): string {
  const detail = firstLine(result.stderr) || firstLine(result.stdout)
  if (detail !== "") return detail
  if (result.timedOut) return "git timed out"
  return result.code === null ? "git could not be started" : `git exit ${String(result.code)}`
}

export function clampDiffBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_DIFF_MAX_BYTES
  const floored = Math.floor(value)
  if (floored < 1) return DEFAULT_DIFF_MAX_BYTES
  return Math.min(floored, MAX_DIFF_MAX_BYTES)
}

export function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

async function repoRootOf(cwd: string, opts: { run?: RunCommandFn; timeoutMs: number }): Promise<string | undefined> {
  const common = await repoRootFromCommonDir(cwd, opts)
  if (common !== undefined) return common
  try {
    const result = await git(cwd, ["rev-parse", "--show-toplevel"], opts)
    const top = result.stdout.trim()
    return result.ok && top !== "" ? top : undefined
  } catch {
    return undefined
  }
}

async function repoRootFromCommonDir(
  cwd: string,
  opts: { run?: RunCommandFn; timeoutMs: number },
): Promise<string | undefined> {
  try {
    const result = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], opts)
    const dir = result.stdout.trim()
    if (!result.ok || dir === "") return undefined
    return path.basename(dir) === ".git" ? path.dirname(dir) : dir
  } catch {
    return undefined
  }
}

async function refExists(cwd: string, ref: string, opts: { run?: RunCommandFn; timeoutMs: number }): Promise<boolean> {
  try {
    const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], opts)
    return result.ok && result.stdout.trim() !== ""
  } catch {
    return false
  }
}

async function headRefOf(repo: string, opts: { run?: RunCommandFn; timeoutMs: number }): Promise<string | undefined> {
  try {
    const result = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"], opts)
    if (!result.ok) return undefined
    const name = result.stdout.trim()
    return name === "" || name === "HEAD" ? undefined : name
  } catch {
    return undefined
  }
}

async function mergeBaseOf(
  cwd: string,
  ref: string,
  opts: { run?: RunCommandFn; timeoutMs: number },
): Promise<string | undefined> {
  try {
    const result = await git(cwd, ["merge-base", "HEAD", ref], opts)
    const sha = result.stdout.trim()
    return result.ok && sha !== "" ? sha : undefined
  } catch {
    return undefined
  }
}

async function diffBase(
  worktree: string,
  repoRoot: string | undefined,
  opts: { run?: RunCommandFn; timeoutMs: number },
): Promise<string | undefined> {
  const candidates: string[] = []
  if (repoRoot !== undefined) {
    const head = await headRefOf(repoRoot, opts)
    if (head !== undefined) candidates.push(head)
  }
  candidates.push(...PRIMARY_REF_CANDIDATES)
  for (const ref of candidates) {
    if (!(await refExists(worktree, ref, opts))) continue
    const base = await mergeBaseOf(worktree, ref, opts)
    if (base !== undefined) return base
  }
  return undefined
}

async function primaryBranch(repoRoot: string, opts: { run?: RunCommandFn; timeoutMs: number }): Promise<string> {
  for (const ref of PRIMARY_REF_CANDIDATES) {
    if (await refExists(repoRoot, ref, opts)) return ref
  }
  return "HEAD"
}

export interface JobDiffOptions {
  maxBytes?: number
  statOnly?: boolean
  run?: RunCommandFn
  timeoutMs?: number
}

export interface JobDiffTarget {
  dir: string
  mode: "worktree" | "branch"
  repoRoot?: string
  base?: string
}

export async function resolveDiffTarget(
  job: JobView,
  opts: JobDiffOptions = {},
): Promise<JobDiffTarget | { missing: string }> {
  const command = commandFor(opts.run, opts.timeoutMs ?? DIFF_COMMAND_TIMEOUT_MS)
  const worktree = typeof job.worktree === "string" && job.worktree !== "" ? job.worktree : undefined
  const branch = typeof job.branch === "string" && job.branch !== "" ? job.branch : undefined
  const repoRoot =
    typeof job.repoRoot === "string" && job.repoRoot !== ""
      ? job.repoRoot
      : worktree !== undefined
        ? await repoRootOf(worktree, command)
        : undefined
  if (worktree !== undefined && isDirectory(worktree)) {
    const base = await diffBase(worktree, repoRoot, command)
    return {
      dir: worktree,
      mode: "worktree",
      ...(repoRoot === undefined ? {} : { repoRoot }),
      ...(base === undefined ? {} : { base }),
    }
  }
  if (branch !== undefined && repoRoot !== undefined && isDirectory(repoRoot)) {
    return { dir: repoRoot, mode: "branch", repoRoot, base: await primaryBranch(repoRoot, command) }
  }
  return {
    missing:
      `job ${job.id} has no worktree — it ran in place at ${job.cwd}, so there is no delegate diff to show ` +
      "(that checkout is the live one; whatever changed there is the user's own work tree state)",
  }
}

function truncatePatch(patch: string, maxBytes: number): { text: string; truncated: boolean } {
  const total = Buffer.byteLength(patch, "utf8")
  if (total <= maxBytes) return { text: patch, truncated: false }
  const sliced = Buffer.from(patch, "utf8").subarray(0, maxBytes).toString("utf8")
  const cut = sliced.endsWith("\n") ? sliced : sliced.slice(0, sliced.lastIndexOf("\n") + 1 || sliced.length)
  return { text: cut, truncated: true }
}

async function gitText(
  cwd: string,
  args: string[],
  opts: { run?: RunCommandFn; timeoutMs: number },
): Promise<{ text?: string; error?: string }> {
  try {
    const result = await git(cwd, args, opts)
    if (result.ok) return { text: outputOf(result) }
    return { error: failureText(result) }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

export async function jobDiffReport(job: JobView, opts: JobDiffOptions = {}): Promise<string> {
  const maxBytes = clampDiffBytes(opts.maxBytes)
  const command = commandFor(opts.run, opts.timeoutMs ?? DIFF_COMMAND_TIMEOUT_MS)
  const target = await resolveDiffTarget(job, opts)
  if ("missing" in target) return target.missing

  const header: string[] = [`job ${job.id}  state: ${job.state}`]
  header.push(`branch: ${job.branch ?? "(not recorded)"}`)
  header.push(
    target.mode === "worktree"
      ? `worktree: ${target.dir}${target.repoRoot === undefined ? "" : `  repo: ${target.repoRoot}`}`
      : `worktree: (removed)  repo: ${target.dir}`,
  )
  if (target.base !== undefined) {
    header.push(`base: ${target.mode === "worktree" ? `${target.base.slice(0, 12)} (merge-base)` : target.base}`)
  }

  const sections: string[] = []
  if (target.mode === "worktree") {
    const status = await gitText(target.dir, ["status", "--short"], command)
    const statusText = status.text === undefined ? undefined : truncatePatch(status.text, maxBytes).text
    const hasUntracked = status.text !== undefined && /^\?\?\s/m.test(status.text)
    sections.push(`--- status ---\n${statusText === undefined ? `(status failed: ${status.error})` : statusText || "(clean)"}`)
    const committed =
      target.base === undefined
        ? undefined
        : await gitText(target.dir, ["diff", "--stat", `${target.base}..HEAD`], command)
    sections.push(
      `--- committed diffstat${target.base === undefined ? "" : ` (${target.base.slice(0, 12)}..HEAD)`} ---\n` +
        (committed === undefined
          ? "(no base ref found — showing the working tree only)"
          : committed.text === undefined
            ? `(diffstat failed: ${committed.error})`
            : truncatePatch(committed.text, maxBytes).text || "(no committed changes)"),
    )
    const dirty = await gitText(target.dir, ["diff", "--stat", "HEAD"], command)
    sections.push(
      `--- uncommitted diffstat ---\n${
        dirty.text === undefined ? `(diffstat failed: ${dirty.error})` : truncatePatch(dirty.text, maxBytes).text || "(no uncommitted changes)"
      }`,
    )
    if (opts.statOnly !== true) {
      const parts: string[] = []
      if (target.base !== undefined) {
        const committedPatch = await gitText(target.dir, ["diff", `${target.base}..HEAD`], command)
        if (committedPatch.text !== undefined && committedPatch.text !== "") parts.push(committedPatch.text)
      }
      const dirtyPatch = await gitText(target.dir, ["diff", "HEAD"], command)
      if (dirtyPatch.text !== undefined && dirtyPatch.text !== "") parts.push(dirtyPatch.text)
      const patch = parts.join("\n")
      if (patch === "") {
        sections.push(
          hasUntracked
            ? "--- patch ---\n(no tracked changes; untracked files are listed in status above)"
            : "--- patch ---\n(no changes)",
        )
      } else {
        const clipped = truncatePatch(patch, maxBytes)
        sections.push(
          `--- patch ---\n${clipped.text}` +
            (clipped.truncated
              ? `\n(patch truncated to the first ${maxBytes} bytes of ${Buffer.byteLength(patch, "utf8")} — pass maxBytes to see more)`
              : ""),
        )
      }
    }
    return `${header.join("\n")}\n\n${sections.join("\n\n")}`
  }

  const base = target.base ?? "HEAD"
  const committed = await gitText(target.dir, ["diff", "--stat", `${base}...${job.branch ?? "HEAD"}`], command)
  sections.push(
    `--- committed diffstat (${base}...${job.branch ?? "HEAD"}) ---\n${
      committed.text === undefined ? `(diffstat failed: ${committed.error})` : committed.text || "(no committed changes)"
    }`,
  )
  if (opts.statOnly !== true) {
    const patch = await gitText(target.dir, ["diff", `${base}...${job.branch ?? "HEAD"}`], command)
    if (patch.text === undefined) {
      sections.push(`--- patch ---\n(diff failed: ${patch.error})`)
    } else if (patch.text === "") {
      sections.push("--- patch ---\n(no changes)")
    } else {
      const clipped = truncatePatch(patch.text, maxBytes)
      sections.push(
        `--- patch ---\n${clipped.text}` +
          (clipped.truncated
            ? `\n(patch truncated to the first ${maxBytes} bytes of ${Buffer.byteLength(patch.text, "utf8")} — pass maxBytes to see more)`
            : ""),
      )
    }
  }
  return `${header.join("\n")}\n\n${sections.join("\n\n")}`
}

export interface CleanupOptions {
  run?: RunCommandFn
  timeoutMs?: number
}

export interface CleanupReport {
  ok: boolean
  output: string
}

export function isDelegateBranch(branch: string | undefined): boolean {
  return branch !== undefined && branch.startsWith(DELEGATE_BRANCH_PREFIX)
}

interface CleanupOutcome {
  notes: string[]
  failed: boolean
}

function cleanupRecord(agentHome: string, job: JobView, note: CheckoutRemovalNote): string {
  const line = checkoutRemovalNote(note)
  appendNote(jobPaths(agentHome, job.id).logPath, `ctrl: ${line}`)
  return line
}

interface CleanupRemovalInput {
  agentHome: string
  job: JobView
  repoRoot: string
  checkout: string
  branch?: string
  opts: CleanupOptions
  command: GitOptions
}

async function removeCleanupCheckout(input: CleanupRemovalInput): Promise<CleanupOutcome> {
  const removal = {
    actor: "job_cleanup",
    jobId: input.job.id,
    checkout: input.checkout,
    reason: "把已退出 job 的 checkout 收掉",
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  }
  const refusal = await checkoutRefusal({
    repoRoot: input.repoRoot,
    checkout: input.checkout,
    jobs: listJobs(input.agentHome, { limit: 0 }),
    selfJobId: input.job.id,
    ...(input.opts.run === undefined ? {} : { run: input.opts.run }),
    ...(input.opts.timeoutMs === undefined ? {} : { timeoutMs: input.opts.timeoutMs }),
  })
  if (refusal !== undefined) {
    return { notes: [cleanupRecord(input.agentHome, input.job, { ...removal, refusal })], failed: true }
  }
  try {
    const removed = await gitWorktreeRemove(input.repoRoot, input.checkout, input.command)
    if (removed.ok) return { notes: [cleanupRecord(input.agentHome, input.job, removal)], failed: false }
    return { notes: [`could not remove worktree ${input.checkout}: ${failureText(removed)}`], failed: true }
  } catch (error) {
    return { notes: [`could not remove worktree ${input.checkout}: ${errorMessage(error)}`], failed: true }
  }
}

export async function jobCleanupReport(
  agentHome: string,
  job: JobView,
  opts: CleanupOptions = {},
): Promise<CleanupReport> {
  const command = commandFor(opts.run, opts.timeoutMs ?? CLEANUP_COMMAND_TIMEOUT_MS)
  const meta = readJobMeta(agentHome, job.id)
  const worktree = job.worktree ?? meta?.worktree
  const branch = job.branch ?? meta?.branch
  const repoRoot =
    job.repoRoot ??
    meta?.repoRoot ??
    (worktree !== undefined && isDirectory(worktree) ? await repoRootOf(worktree, command) : undefined)
  if (branch !== undefined && !isDelegateBranch(branch)) {
    return {
      ok: false,
      output:
        `refusing to delete branch ${branch}: only ${DELEGATE_BRANCH_PREFIX}* branches belong to delegate jobs ` +
        "(a self_edit branch is owned by its proposal)",
    }
  }
  if (worktree === undefined && branch === undefined) {
    return { ok: false, output: `job ${job.id} has no worktree and no branch — there is nothing to clean up` }
  }

  const notes: string[] = []
  let failed = false
  if (repoRoot === undefined) {
    failed = true
    notes.push(
      `could not resolve the repository root for job ${job.id} — the recorded worktree ${worktree ?? "(none)"} ` +
        "is gone, so the worktree cannot be removed by git; refusing to delete the branch blind",
    )
  } else {
    if (worktree !== undefined) {
      if (isDirectory(worktree)) {
        const attempted = await removeCleanupCheckout({
          agentHome,
          job,
          repoRoot,
          checkout: worktree,
          ...(branch === undefined ? {} : { branch }),
          opts,
          command,
        })
        notes.push(...attempted.notes)
        failed = attempted.failed
      } else {
        notes.push(`worktree ${worktree} was already gone`)
      }
      try {
        await gitWorktreePrune(repoRoot, command)
      } catch (error) {
        notes.push(`git worktree prune failed: ${errorMessage(error)}`)
      }
    }
    if (branch !== undefined && failed) {
      notes.push(`skipped deleting branch ${branch} because worktree removal failed`)
    } else if (branch !== undefined) {
      try {
        const deleted = await git(repoRoot, ["branch", "-D", branch], command)
        if (deleted.ok) notes.push(`deleted branch ${branch}`)
        else if (/not found|no such branch/i.test(deleted.stderr)) notes.push(`branch ${branch} was already gone`)
        else {
          failed = true
          notes.push(`could not delete branch ${branch}: ${failureText(deleted)}`)
        }
      } catch (error) {
        failed = true
        notes.push(`could not delete branch ${branch}: ${errorMessage(error)}`)
      }
    }
  }
  const kept = path.basename(repoRoot ?? job.cwd)
  return {
    ok: !failed,
    output: `${failed ? "cleanup incomplete" : "cleaned"} job ${job.id} (repo ${kept})\n${notes.join("\n")}`,
  }
}
