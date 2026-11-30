import { spawn } from "node:child_process"

export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000

export const GIT_NEUTRAL_HOOKS_PATH = "/dev/null"

export const GIT_QUOTE_PATH_ARGS: readonly string[] = ["-c", "core.quotePath=false"]

export const GIT_HARDENING_ARGS: readonly string[] = [
  "-c",
  `core.hooksPath=${GIT_NEUTRAL_HOOKS_PATH}`,
  "-c",
  "core.fsmonitor=false",
  ...GIT_QUOTE_PATH_ARGS,
]

export interface CommandResult {
  ok: boolean
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface CommandOptions {
  cwd: string
  timeoutMs?: number
  shell?: boolean
  env?: NodeJS.ProcessEnv
}

export type RunCommandFn = (command: string, args: string[], opts: CommandOptions) => Promise<CommandResult>

export interface GitOptions {
  timeoutMs?: number
  run?: RunCommandFn
}

export function runCommand(command: string, args: string[], opts: CommandOptions): Promise<CommandResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  return new Promise<CommandResult>((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: opts.shell === true,
        detached: true,
      })
    } catch (error) {
      resolve({ ok: false, code: null, signal: null, stdout, stderr: errorMessage(error), timedOut })
      return
    }

    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(result)
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killGroup(child.pid)
      }, timeoutMs)
      timer.unref()
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8")
    })
    child.on("error", (error) => {
      finish({ ok: false, code: null, signal: null, stdout, stderr: `${stderr}${errorMessage(error)}`, timedOut })
    })
    child.on("close", (code, signal) => {
      finish({
        ok: !timedOut && code === 0,
        code,
        signal: signal === null ? null : String(signal),
        stdout,
        stderr: timedOut ? `${stderr}\ncommand timed out after ${Math.round(timeoutMs / 1000)}s`.trim() : stderr,
        timedOut,
      })
    })
  })
}

export function hardenedGitArgs(args: readonly string[]): string[] {
  return [...GIT_HARDENING_ARGS, ...args]
}

export function git(repo: string, args: readonly string[], opts: GitOptions = {}): Promise<CommandResult> {
  const run = opts.run ?? runCommand
  const command: CommandOptions = { cwd: repo, shell: false }
  if (opts.timeoutMs !== undefined) command.timeoutMs = opts.timeoutMs
  return run("git", hardenedGitArgs(args), command)
}

export async function gitBranch(repo: string, opts: GitOptions = {}): Promise<string | undefined> {
  const result = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"], opts)
  const name = result.stdout.trim()
  return result.ok && name !== "" ? name : undefined
}

export async function gitStatusPorcelain(repo: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["status", "--porcelain"], opts)
}

export async function gitBranchExists(repo: string, branch: string, opts: GitOptions = {}): Promise<boolean> {
  const result = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], opts)
  return result.ok
}

export async function gitHasStagedChanges(repo: string, opts: GitOptions = {}): Promise<boolean> {
  const result = await git(repo, ["diff", "--cached", "--quiet"], opts)
  return result.code === 1
}

export async function gitCreateBranch(repo: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["checkout", "-b", branch], opts)
}

export async function gitWorktreeAdd(repo: string, worktree: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["worktree", "add", "-b", branch, worktree, "HEAD"], opts)
}

export async function gitWorktreeAddDetached(
  repo: string,
  worktree: string,
  ref: string,
  opts: GitOptions = {},
): Promise<CommandResult> {
  return await git(repo, ["worktree", "add", "--detach", worktree, ref], opts)
}

export interface WorktreeRemoveOptions extends GitOptions {
  force?: boolean
}

export async function gitWorktreeRemove(
  repo: string,
  worktree: string,
  opts: WorktreeRemoveOptions = {},
): Promise<CommandResult> {
  const force = opts.force ?? true
  return await git(repo, ["worktree", "remove", ...(force ? ["--force"] : []), worktree], opts)
}

export async function gitWorktreePrune(repo: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["worktree", "prune"], opts)
}

export interface WorktreeEntry {
  path: string
  head?: string
  branch?: string
  bare: boolean
  detached: boolean
  locked?: string
}

export function parseWorktreeList(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | undefined
  const flush = (): void => {
    if (current !== undefined) entries.push(current)
    current = undefined
  }
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trimEnd()
    if (line === "") {
      flush()
      continue
    }
    const space = line.indexOf(" ")
    const key = space === -1 ? line : line.slice(0, space)
    const value = space === -1 ? "" : line.slice(space + 1)
    switch (key) {
      case "worktree":
        flush()
        current = { path: value, bare: false, detached: false }
        break
      case "HEAD":
        if (current !== undefined) current.head = value
        break
      case "branch":
        if (current !== undefined) current.branch = value.replace(/^refs\/heads\//, "")
        break
      case "bare":
        if (current !== undefined) current.bare = true
        break
      case "detached":
        if (current !== undefined) current.detached = true
        break
      case "locked":
        if (current !== undefined) current.locked = value
        break
      default:
        break
    }
  }
  flush()
  return entries.filter((entry) => entry.path !== "")
}

export async function gitWorktreeList(repo: string, opts: GitOptions = {}): Promise<WorktreeEntry[] | undefined> {
  const result = await git(repo, ["worktree", "list", "--porcelain"], opts)
  if (!result.ok) return undefined
  return parseWorktreeList(result.stdout)
}

export async function gitWorktreeForBranch(
  repo: string,
  branch: string,
  opts: GitOptions = {},
): Promise<string | undefined> {
  const entries = await gitWorktreeList(repo, opts)
  if (entries === undefined) return undefined
  const wanted = branch.trim().replace(/^refs\/heads\//, "")
  if (wanted === "") return undefined
  const holder = entries.find((entry) => entry.branch === wanted)
  return holder === undefined ? undefined : holder.path
}

export async function gitCheckout(
  repo: string,
  branch: string,
  checkout: { force?: boolean } = {},
  opts: GitOptions = {},
): Promise<CommandResult> {
  return await git(repo, checkout.force === true ? ["checkout", "-f", branch] : ["checkout", branch], opts)
}

export async function gitAddAllExcept(repo: string, exclude: readonly string[], opts: GitOptions = {}): Promise<CommandResult> {
  const pathspecs = [".", ...exclude.map((name) => `:(exclude)${name}`)]
  return await git(repo, ["add", "-A", "--", ...pathspecs], opts)
}

export async function gitAddAll(repo: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["add", "-A"], opts)
}

export async function gitCommit(repo: string, message: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["commit", "-m", message, "--no-gpg-sign"], opts)
}

export async function gitDiffStat(repo: string, base: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["diff", `${base}...${branch}`, "--stat"], opts)
}

export async function gitDiffQuiet(repo: string, base: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["diff", "--quiet", `${base}...${branch}`], opts)
}

export async function gitDiff(repo: string, base: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["diff", `${base}...${branch}`], opts)
}

export async function gitDiffNameStatus(
  repo: string,
  base: string,
  branch: string,
  opts: GitOptions = {},
): Promise<CommandResult> {
  return await git(repo, ["diff", "--name-status", `${base}...${branch}`], opts)
}

export async function gitShowFile(repo: string, ref: string, file: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["show", `${ref}:${file}`], opts)
}

export async function gitRevParse(repo: string, ref: string, opts: GitOptions = {}): Promise<string | undefined> {
  const result = await git(repo, ["rev-parse", ref], opts)
  const sha = result.stdout.trim()
  return result.ok && sha !== "" ? sha : undefined
}

export async function gitMergeNoFf(
  repo: string,
  branch: string,
  message: string,
  opts: GitOptions = {},
): Promise<CommandResult> {
  return await git(repo, ["merge", "--no-ff", branch, "-m", message], opts)
}

export async function gitMergeFfOnly(repo: string, ref: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["merge", "--ff-only", ref], opts)
}

export async function gitIsAncestor(repo: string, ancestor: string, descendant: string, opts: GitOptions = {}): Promise<boolean | undefined> {
  const result = await git(repo, ["merge-base", "--is-ancestor", ancestor, descendant], opts)
  if (result.code === 0) return true
  if (!result.timedOut && result.code === 1) return false
  return undefined
}

export async function gitMergedBranches(repo: string, base: string, prefix: string, opts: GitOptions = {}): Promise<string[]> {
  const result = await git(repo, ["for-each-ref", `--merged=${base}`, "--format=%(refname:short)", `refs/heads/${prefix}`], opts)
  if (!result.ok) return []
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

export async function gitDeleteBranch(repo: string, branch: string, opts: GitOptions = {}): Promise<CommandResult> {
  return await git(repo, ["branch", "-D", branch], opts)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return
  try {
    process.kill(-pid, "SIGKILL")
    return
  } catch {

  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {

  }
}
