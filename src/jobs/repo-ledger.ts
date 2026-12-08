import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"

export const REPO_LEDGER_FILENAME = "repo-ledger.json"

export const REPO_LEDGER_VERSION = 1

export const REPO_LEDGER_GIT_TIMEOUT_MS = 2_000

export const REPO_LEDGER_MAX_REPOS = 24

export const REPO_LEDGER_MAX_FILES = 6

export const REPO_LEDGER_MAX_COMMITS = 6

export const REPO_LEDGER_WINDOW_LIMIT = 200

export const REPO_LEDGER_SELF_EDIT_MERGE_PREFIX = "self-edit: merge "

export const REPO_LEDGER_MEMORY_DB = "memory.db"

export const REPO_LEDGER_APPLIED_QUERY =
  "SELECT merged_commit, branch FROM proposals WHERE status = 'applied' AND merged_commit IS NOT NULL AND merged_commit <> ''"

export const REPO_LEDGER_PENDING_BRANCH_QUERY =
  "SELECT branch FROM proposals WHERE status <> 'discarded' AND (merged_commit IS NULL OR merged_commit = '') AND branch IS NOT NULL AND branch <> ''"

const FIELD_SEPARATOR = "\u001f"

export const REPO_LEDGER_IGNORED_UNTRACKED = ["node_modules"]

export const REPO_ALERT_TITLE = "⚠️ 主仓库被写脏"

export interface GitCall {
  ok: boolean
  stdout: string
  error?: string
  notRepo?: boolean
}

export type GitRunner = (args: string[], cwd: string) => GitCall

export type GitRunnerAsync = (args: string[], cwd: string) => Promise<GitCall>

export interface SnapshotOptions {
  run?: GitRunner
  agentHome?: string
  now?: number
  timeoutMs?: number
}

export interface RepoSnapshot {
  root: string
  branch: string
  head: string
  dirty: string[]
  at: string
}

export interface SnapshotResult {
  snapshot?: RepoSnapshot
  warning?: string
}

export type RepoChangeKind = "branch" | "commit" | "dirty"

export interface RepoChange {
  kind: RepoChangeKind
  detail: string
  files: string[]
}

export interface WindowCommit {
  sha: string
  parents: number
  parentShas: string[]
  subject: string
}

export interface AppliedMerge {
  sha: string
  branch: string
}

export type LedgerRows<T> = { rows: T[] } | { error: string }

export type AppliedMergeReader = (agentHome: string) => LedgerRows<AppliedMerge>

export type PendingBranchReader = (agentHome: string) => LedgerRows<string>

export interface CommitWindow {
  commits: WindowCommit[]
  truncated: boolean
}

export type RepoAlertCause = "exit" | "orphan" | "residual"

export interface LedgerEntry {
  branch: string
  head: string
  dirty: string[]
  at: string
  jobId: string
  open: boolean
}

export interface RepoLedgerFile {
  version: number
  repos: Record<string, LedgerEntry>
}

export interface LedgerNotice {
  alert?: string
  warning?: string
}

export interface LedgerOptions {
  run?: GitRunner
  now?: () => number
  timeoutMs?: number
  appliedMerges?: AppliedMergeReader
  pendingBranches?: PendingBranchReader
}

export interface CommitAttribution {
  changes: RepoChange[]
  pending: string[]
}

export interface AsyncSnapshotOptions {
  run?: GitRunnerAsync
  agentHome?: string
  now?: number
  timeoutMs?: number
}

export function runGit(args: string[], cwd: string, timeoutMs: number = REPO_LEDGER_GIT_TIMEOUT_MS): GitCall {
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    })
    const stdout = typeof result.stdout === "string" ? result.stdout : ""
    if (result.error !== undefined && result.error !== null) {
      return { ok: false, stdout, error: errorMessage(result.error) }
    }
    if (result.status === 0) return { ok: true, stdout }
    const stderr = (typeof result.stderr === "string" ? result.stderr : "").trim()
    const error = stderr === "" ? `git ${args.join(" ")} exited ${String(result.status)}` : stderr
    const call: GitCall = { ok: false, stdout, error }
    if (isNotRepo(error)) call.notRepo = true
    return call
  } catch (error) {
    return { ok: false, stdout: "", error: errorMessage(error) }
  }
}

export async function runGitAsync(
  args: string[],
  cwd: string,
  timeoutMs: number = REPO_LEDGER_GIT_TIMEOUT_MS,
): Promise<GitCall> {
  return await new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const finish = (call: GitCall): void => {
      if (settled) return
      settled = true
      resolve(call)
    }
    let child: ChildProcess
    try {
      child = spawn("git", args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      })
    } catch (error) {
      finish({ ok: false, stdout: "", error: errorMessage(error) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {

      }
      finish({ ok: false, stdout, error: `git ${args.join(" ")} timed out after ${String(timeoutMs)}ms` })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      finish({ ok: false, stdout, error: errorMessage(error) })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) {
        finish({ ok: true, stdout })
        return
      }
      const text = stderr.trim()
      const error = text === "" ? `git ${args.join(" ")} exited ${String(code)}` : text
      const call: GitCall = { ok: false, stdout, error }
      if (isNotRepo(error)) call.notRepo = true
      finish(call)
    })
  })
}

export function parsePorcelain(text: string): string[] {
  const entries: string[] = []
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/u, "")
    if (line.trim() === "") continue
    entries.push(line)
  }
  return entries
}

export function parseWorktrees(text: string): string[] {
  const paths: string[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.replace(/\r$/u, "")
    if (!trimmed.startsWith("worktree ")) continue
    const value = trimmed.slice("worktree ".length).trim()
    if (value !== "") paths.push(value)
  }
  return paths
}

export function snapshotRepo(cwd: string, options: SnapshotOptions = {}): SnapshotResult {
  const startedAt = Date.now()
  const budget = options.timeoutMs ?? REPO_LEDGER_GIT_TIMEOUT_MS
  const run =
    options.run ??
    ((args: string[], dir: string) => runGit(args, dir, Math.max(1, budget - (Date.now() - startedAt))))
  const top = callGit(run, ["rev-parse", "--show-toplevel"], cwd)
  if (!top.ok) {
    if (top.notRepo === true) return {}
    return skipWarning("git rev-parse", cwd, top)
  }
  const root = top.stdout.trim()
  if (root === "") return {}

  const trees = callGit(run, ["worktree", "list", "--porcelain"], cwd)
  if (!trees.ok) return skipWarning("git worktree list", cwd, trees)
  const worktrees = parseWorktrees(trees.stdout)
  const main = worktrees[0]
  if (main !== undefined && samePath(main, root) === false) return {}

  const branch = callGit(run, ["rev-parse", "--abbrev-ref", "HEAD"], cwd)
  if (!branch.ok) return skipWarning("git rev-parse HEAD", cwd, branch)
  const head = callGit(run, ["rev-parse", "HEAD"], cwd)
  if (!head.ok) return skipWarning("git rev-parse HEAD", cwd, head)
  const status = callGit(run, ["status", "--porcelain=v1"], cwd)
  if (!status.ok) return skipWarning("git status", cwd, status)

  return snapshotResult(root, worktrees, branch.stdout, head.stdout, status.stdout, options)
}

export async function snapshotRepoAsync(cwd: string, options: AsyncSnapshotOptions = {}): Promise<SnapshotResult> {
  const startedAt = Date.now()
  const budget = options.timeoutMs ?? REPO_LEDGER_GIT_TIMEOUT_MS
  const run =
    options.run ??
    ((args: string[], dir: string) => runGitAsync(args, dir, Math.max(1, budget - (Date.now() - startedAt))))
  const top = await callGitAsync(run, ["rev-parse", "--show-toplevel"], cwd)
  if (!top.ok) {
    if (top.notRepo === true) return {}
    return skipWarning("git rev-parse", cwd, top)
  }
  const root = top.stdout.trim()
  if (root === "") return {}

  const trees = await callGitAsync(run, ["worktree", "list", "--porcelain"], cwd)
  if (!trees.ok) return skipWarning("git worktree list", cwd, trees)
  const worktrees = parseWorktrees(trees.stdout)
  const main = worktrees[0]
  if (main !== undefined && samePath(main, root) === false) return {}

  const branch = await callGitAsync(run, ["rev-parse", "--abbrev-ref", "HEAD"], cwd)
  if (!branch.ok) return skipWarning("git rev-parse HEAD", cwd, branch)
  const head = await callGitAsync(run, ["rev-parse", "HEAD"], cwd)
  if (!head.ok) return skipWarning("git rev-parse HEAD", cwd, head)
  const status = await callGitAsync(run, ["status", "--porcelain=v1"], cwd)
  if (!status.ok) return skipWarning("git status", cwd, status)

  return snapshotResult(root, worktrees, branch.stdout, head.stdout, status.stdout, options)
}

function skipWarning(label: string, cwd: string, call: GitCall): SnapshotResult {
  return { warning: `repo ledger skipped: ${label} failed in ${cwd}: ${call.error ?? "unknown git failure"}` }
}

function snapshotResult(
  root: string,
  worktrees: string[],
  branch: string,
  head: string,
  status: string,
  options: { agentHome?: string; now?: number },
): SnapshotResult {
  const noise = noiseFilter(root, worktrees.slice(1), options.agentHome)
  const dirty = parsePorcelain(status).filter((entry) => !noise(entry))
  const at = new Date(options.now ?? Date.now()).toISOString()
  return { snapshot: { root: canonical(root), branch: branch.trim(), head: head.trim(), dirty, at } }
}

export function compareSnapshots(before: RepoSnapshot | LedgerEntry, after: RepoSnapshot | LedgerEntry): RepoChange[] {
  const changes: RepoChange[] = []
  if (before.branch !== after.branch) {
    changes.push({ kind: "branch", detail: `${show(before.branch)} → ${show(after.branch)}`, files: [] })
  }
  if (before.head !== after.head) {
    changes.push({ kind: "commit", detail: `${shortSha(before.head)} → ${shortSha(after.head)}`, files: [] })
  }
  const known = new Set(before.dirty)
  const added = after.dirty.filter((entry) => !known.has(entry))
  if (added.length > 0) {
    changes.push({ kind: "dirty", detail: String(added.length), files: added })
  }
  return changes
}

export function firstParentWindow(run: GitRunner, cwd: string, before: string, after: string): CommitWindow | undefined {
  if (before === "" || after === "") return undefined
  if (before === after) return { commits: [], truncated: false }
  const listing = callGit(run, windowArgs(before, after), cwd)
  if (!listing.ok) return undefined
  return parseCommitWindow(listing.stdout)
}

export async function firstParentWindowAsync(
  run: GitRunnerAsync,
  cwd: string,
  before: string,
  after: string,
): Promise<CommitWindow | undefined> {
  if (before === "" || after === "") return undefined
  if (before === after) return { commits: [], truncated: false }
  const listing = await callGitAsync(run, windowArgs(before, after), cwd)
  if (!listing.ok) return undefined
  return parseCommitWindow(listing.stdout)
}

function windowArgs(before: string, after: string): string[] {
  return [
    "log",
    "--first-parent",
    `--max-count=${String(REPO_LEDGER_WINDOW_LIMIT + 1)}`,
    `--format=%H${FIELD_SEPARATOR}%P${FIELD_SEPARATOR}%s`,
    `${before}..${after}`,
  ]
}

function parseCommitWindow(text: string): CommitWindow {
  const commits: WindowCommit[] = []
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/u, "")
    if (line.trim() === "") continue
    const fields = line.split(FIELD_SEPARATOR)
    const sha = (fields[0] ?? "").trim()
    if (sha === "") continue
    const parentField = (fields[1] ?? "").trim()
    const parentShas = parentField === "" ? [] : parentField.split(/\s+/u)
    commits.push({
      sha,
      parents: parentShas.length,
      parentShas,
      subject: fields.slice(2).join(FIELD_SEPARATOR),
    })
  }
  const truncated = commits.length > REPO_LEDGER_WINDOW_LIMIT
  return { commits: truncated ? commits.slice(0, REPO_LEDGER_WINDOW_LIMIT) : commits, truncated }
}

export function isSelfEditMerge(commit: WindowCommit, accepted?: ReadonlySet<string>): boolean {
  if (commit.parents >= 2 && commit.subject.startsWith(REPO_LEDGER_SELF_EDIT_MERGE_PREFIX)) return true
  return accepted !== undefined && accepted.has(commit.sha)
}

export function unattributedCommits(window: CommitWindow, accepted?: ReadonlySet<string>): WindowCommit[] {
  return window.commits.filter((commit) => !isSelfEditMerge(commit, accepted))
}

export function repoAlertBanner(changes: RepoChange[], context: { root: string; cause: RepoAlertCause }): string {
  const cause =
    context.cause === "orphan"
      ? "上个 job 没有收尾快照（被信号杀掉或服务重启），它退出之后主仓库才被改"
      : context.cause === "residual"
        ? "上个 job 收尾之后主仓库又变了（它派生的子任务可能在父 job 退出后继续写）"
        : "job 运行期间主仓库变了（先按下面的 git log 归因，未必是 worker）"
  const lines = [`${REPO_ALERT_TITLE} — ${cause}`, `repo: ${context.root}`]
  for (const change of changes) {
    if (change.kind === "commit") lines.push(`- 主仓库多出 commit: ${change.detail}`)
    else if (change.kind === "branch") lines.push(`- 主仓库分支被切换: ${change.detail}`)
    else lines.push(`- 主仓库留下未提交改动（${change.files.length} 个）: ${fileList(change.files)}`)
  }
  lines.push(
    `先归因: git -C ${context.root} log --oneline -10 和 git -C ${context.root} reflog -10 看清每个 commit 的来路；` +
      `\`${REPO_LEDGER_SELF_EDIT_MERGE_PREFIX.trim()}\` 开头且有两个 parent 的 commit 是 apply_proposal 的自查合入；` +
      `status=applied 且 merged_commit 命中的提案（含用户手工合入）也不是 worker；` +
      `确认归属之后：先把当前 HEAD 存成分支 git -C ${context.root} branch ledger-rescue HEAD，` +
      `再用 git -C ${context.root} status 看清清单，确认是 worker 留下的再决定怎么处理`,
  )
  return lines.join("\n")
}

export function repoAlertText(job: { repoAlert?: string; repoStartAlert?: string }): string {
  const parts: string[] = []
  if (typeof job.repoStartAlert === "string" && job.repoStartAlert !== "") parts.push(job.repoStartAlert)
  if (typeof job.repoAlert === "string" && job.repoAlert !== "") parts.push(job.repoAlert)
  return parts.join("\n\n")
}

export function stripRepoAlertLines(text: string, job: { repoAlert?: string; repoStartAlert?: string }): string {
  const alert = repoAlertText(job)
  if (alert === "" || text === "") return text
  const banner = new Set(alert.split("\n"))
  return text
    .split(alert)
    .join("")
    .split("\n")
    .filter((line) => !banner.has(line))
    .join("\n")
}

export function ledgerPath(agentHome: string): string {
  return path.join(agentHome, REPO_LEDGER_FILENAME)
}

export function readAppliedMerges(agentHome: string): LedgerRows<AppliedMerge> {
  const file = path.join(agentHome, REPO_LEDGER_MEMORY_DB)
  if (!existsSync(file)) return { rows: [] }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db.prepare(REPO_LEDGER_APPLIED_QUERY).all() as Array<Record<string, unknown>>
    const merges: AppliedMerge[] = []
    for (const row of rows) {
      const sha = typeof row.merged_commit === "string" ? row.merged_commit.trim() : ""
      if (sha === "") continue
      const branch = typeof row.branch === "string" ? row.branch.trim() : ""
      merges.push({ sha, branch })
    }
    return { rows: merges }
  } catch (error) {
    return { error: errorMessage(error) }
  } finally {
    if (db !== undefined) {
      try {
        db.close()
      } catch {}
    }
  }
}

export function readPendingProposalBranches(agentHome: string): LedgerRows<string> {
  const file = path.join(agentHome, REPO_LEDGER_MEMORY_DB)
  if (!existsSync(file)) return { rows: [] }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db.prepare(REPO_LEDGER_PENDING_BRANCH_QUERY).all() as Array<Record<string, unknown>>
    const branches: string[] = []
    for (const row of rows) {
      const branch = typeof row.branch === "string" ? row.branch.trim() : ""
      if (branch === "") continue
      if (branches.includes(branch)) continue
      branches.push(branch)
    }
    return { rows: branches }
  } catch (error) {
    return { error: errorMessage(error) }
  } finally {
    if (db !== undefined) {
      try {
        db.close()
      } catch {}
    }
  }
}

export function readLedger(agentHome: string): RepoLedgerFile {
  const empty: RepoLedgerFile = { version: REPO_LEDGER_VERSION, repos: {} }
  let raw: string
  try {
    raw = readFileSync(ledgerPath(agentHome), "utf8")
  } catch {
    return empty
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return empty
    const repos = (parsed as { repos?: unknown }).repos
    if (typeof repos !== "object" || repos === null) return empty
    const kept: Record<string, LedgerEntry> = {}
    for (const [key, value] of Object.entries(repos as Record<string, unknown>)) {
      const entry = readEntry(value)
      if (entry !== undefined) kept[key] = entry
    }
    return { version: REPO_LEDGER_VERSION, repos: kept }
  } catch {
    return empty
  }
}

export function writeLedger(agentHome: string, ledger: RepoLedgerFile): void {
  const file = ledgerPath(agentHome)
  const entries = Object.entries(ledger.repos).sort((left, right) => right[1].at.localeCompare(left[1].at))
  const repos: Record<string, LedgerEntry> = {}
  for (const [key, entry] of entries.slice(0, REPO_LEDGER_MAX_REPOS)) repos[key] = entry
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ version: REPO_LEDGER_VERSION, repos }, null, 2)}\n`, "utf8")
  renameSync(tmp, file)
}

export class RepoLedger {
  private readonly agentHome: string
  private readonly options: LedgerOptions

  constructor(agentHome: string, options: LedgerOptions = {}) {
    this.agentHome = agentHome
    this.options = options
  }

  start(jobId: string, cwd: string): LedgerNotice {
    return this.sample(jobId, cwd, "start")
  }

  finish(jobId: string, cwd: string): LedgerNotice {
    return this.sample(jobId, cwd, "finish")
  }

  startAsync(jobId: string, cwd: string): Promise<LedgerNotice> {
    return this.sampleAsync(jobId, cwd, "start")
  }

  finishAsync(jobId: string, cwd: string): Promise<LedgerNotice> {
    return this.sampleAsync(jobId, cwd, "finish")
  }

  private syncRunner(): GitRunner {
    const startedAt = Date.now()
    const budget = this.options.timeoutMs ?? REPO_LEDGER_GIT_TIMEOUT_MS
    return this.options.run ?? ((args: string[], dir: string) => runGit(args, dir, Math.max(1, budget - (Date.now() - startedAt))))
  }

  private asyncRunner(): GitRunnerAsync {
    const run = this.options.run
    if (run !== undefined) return async (args: string[], dir: string) => run(args, dir)
    const startedAt = Date.now()
    const budget = this.options.timeoutMs ?? REPO_LEDGER_GIT_TIMEOUT_MS
    return (args: string[], dir: string) =>
      runGitAsync(args, dir, Math.max(1, budget - (Date.now() - startedAt)))
  }

  private sample(jobId: string, cwd: string, phase: "start" | "finish"): LedgerNotice {
    if (cwd === "") return {}
    try {
      const run = this.syncRunner()
      const result = snapshotRepo(cwd, {
        run,
        agentHome: this.agentHome,
        now: (this.options.now ?? Date.now)(),
      })
      const snapshot = result.snapshot
      if (snapshot === undefined) return skippedSample(phase, result)
      const ledger = readLedger(this.agentHome)
      const previous = ledger.repos[snapshot.root]
      const mine = previous !== undefined && previous.jobId === jobId
      const rawChanges = phase === "start" ? compare(previous, snapshot) : mine ? compare(previous, snapshot) : []
      const attribution =
        previous === undefined
          ? { changes: rawChanges, pending: [] }
          : attributeCommits(
              rawChanges,
              previous.head,
              snapshot.head,
              run,
              snapshot.root,
              this.applied(),
              this.pendingBranches(),
            )
      return withPendingNote(storeSample(this.agentHome, jobId, phase, snapshot, previous, attribution.changes), attribution.pending)
    } catch (error) {
      return { warning: `repo ledger ${phase} sampling failed: ${errorMessage(error)}` }
    }
  }

  private async sampleAsync(jobId: string, cwd: string, phase: "start" | "finish"): Promise<LedgerNotice> {
    if (cwd === "") return {}
    try {
      const run = this.asyncRunner()
      const result = await snapshotRepoAsync(cwd, {
        run,
        agentHome: this.agentHome,
        now: (this.options.now ?? Date.now)(),
      })
      const snapshot = result.snapshot
      if (snapshot === undefined) return skippedSample(phase, result)
      const ledger = readLedger(this.agentHome)
      const previous = ledger.repos[snapshot.root]
      const mine = previous !== undefined && previous.jobId === jobId
      const rawChanges = phase === "start" ? compare(previous, snapshot) : mine ? compare(previous, snapshot) : []
      const attribution =
        previous === undefined
          ? { changes: rawChanges, pending: [] }
          : await attributeCommitsAsync(
              rawChanges,
              previous.head,
              snapshot.head,
              run,
              snapshot.root,
              this.applied(),
              this.pendingBranches(),
            )
      return withPendingNote(storeSample(this.agentHome, jobId, phase, snapshot, previous, attribution.changes), attribution.pending)
    } catch (error) {
      return { warning: `repo ledger ${phase} sampling failed: ${errorMessage(error)}` }
    }
  }

  private applied(): AppliedMerge[] {
    return ledgerRows(this.options.appliedMerges ?? readAppliedMerges, this.agentHome, "applied merges")
  }

  private pendingBranches(): string[] {
    return ledgerRows(this.options.pendingBranches ?? readPendingProposalBranches, this.agentHome, "pending branches")
  }
}

function ledgerRows<T>(read: (agentHome: string) => LedgerRows<T>, agentHome: string, what: string): T[] {
  const result = read(agentHome)
  if ("error" in result) throw new Error(`repo ledger ${what} unreadable: ${result.error}`)
  return result.rows
}

function skippedSample(phase: "start" | "finish", result: SnapshotResult): LedgerNotice {
  if (result.warning === undefined) return {}
  return { warning: `repo ledger ${phase} ${result.warning.replace(/^repo ledger /u, "")}` }
}

function storeSample(
  agentHome: string,
  jobId: string,
  phase: "start" | "finish",
  snapshot: RepoSnapshot,
  previous: LedgerEntry | undefined,
  changes: RepoChange[],
): LedgerNotice {
  const alert =
    changes.length === 0
      ? undefined
      : repoAlertBanner(changes, {
          root: snapshot.root,
          cause: phase === "start" ? (previous?.open === true ? "orphan" : "residual") : "exit",
        })
  if (phase === "start" || previous === undefined || previous.jobId === jobId) {
    const ledger = readLedger(agentHome)
    ledger.repos[snapshot.root] = {
      branch: snapshot.branch,
      head: snapshot.head,
      dirty: snapshot.dirty,
      at: snapshot.at,
      jobId,
      open: phase === "start",
    }
    writeLedger(agentHome, ledger)
  }
  return alert === undefined ? {} : { alert }
}

function compare(previous: LedgerEntry | undefined, snapshot: RepoSnapshot): RepoChange[] {
  if (previous === undefined) return []
  return compareSnapshots(previous, snapshot)
}

function attributeCommits(
  changes: RepoChange[],
  before: string,
  after: string,
  run: GitRunner,
  cwd: string,
  applied: readonly AppliedMerge[],
  branches: readonly string[],
): CommitAttribution {
  if (!changes.some((change) => change.kind === "commit")) return { changes, pending: [] }
  const window = firstParentWindow(run, cwd, before, after)
  if (window === undefined) return { changes, pending: [] }
  const accepted = appliedAttribution(run, cwd, after, window, applied)
  const pending = pendingBranchAttribution(run, cwd, window, branches)
  for (const sha of pending) accepted.add(sha)
  return { changes: applyWindow(changes, window, accepted), pending: [...pending] }
}

async function attributeCommitsAsync(
  changes: RepoChange[],
  before: string,
  after: string,
  run: GitRunnerAsync,
  cwd: string,
  applied: readonly AppliedMerge[],
  branches: readonly string[],
): Promise<CommitAttribution> {
  if (!changes.some((change) => change.kind === "commit")) return { changes, pending: [] }
  const window = await firstParentWindowAsync(run, cwd, before, after)
  if (window === undefined) return { changes, pending: [] }
  const accepted = await appliedAttributionAsync(run, cwd, after, window, applied)
  const pending = await pendingBranchAttributionAsync(run, cwd, window, branches)
  for (const sha of pending) accepted.add(sha)
  return { changes: applyWindow(changes, window, accepted), pending: [...pending] }
}

function pendingBranchAttribution(
  run: GitRunner,
  cwd: string,
  window: CommitWindow,
  branches: readonly string[],
): Set<string> {
  const accepted = new Set<string>()
  const merges = window.commits.filter((commit) => commit.parents >= 2)
  if (branches.length === 0 || merges.length === 0) return accepted
  for (const branch of branches) {
    if (branch === "") continue
    let tip: string | undefined
    for (const commit of merges) {
      if (accepted.has(commit.sha)) continue
      if (mentionsBranch(commit, branch)) {
        accepted.add(commit.sha)
        continue
      }
      if (tip === undefined) tip = branchTip(run, cwd, branch)
      if (broughtBranch(run, cwd, commit, tip)) accepted.add(commit.sha)
    }
  }
  return accepted
}

async function pendingBranchAttributionAsync(
  run: GitRunnerAsync,
  cwd: string,
  window: CommitWindow,
  branches: readonly string[],
): Promise<Set<string>> {
  const accepted = new Set<string>()
  const merges = window.commits.filter((commit) => commit.parents >= 2)
  if (branches.length === 0 || merges.length === 0) return accepted
  for (const branch of branches) {
    if (branch === "") continue
    let tip: string | undefined
    for (const commit of merges) {
      if (accepted.has(commit.sha)) continue
      if (mentionsBranch(commit, branch)) {
        accepted.add(commit.sha)
        continue
      }
      if (tip === undefined) tip = await branchTipAsync(run, cwd, branch)
      if (await broughtBranchAsync(run, cwd, commit, tip)) accepted.add(commit.sha)
    }
  }
  return accepted
}

function withPendingNote(notice: LedgerNotice, pending: readonly string[]): LedgerNotice {
  if (pending.length === 0) return notice
  const shown = pending.slice(0, REPO_LEDGER_MAX_COMMITS).map(shortSha).join(", ")
  const note =
    `repo ledger: ${String(pending.length)} 个 commit 按提案分支在途归因（${shown}）——` +
    `对应提案的 merged_commit 还没回写，先当在途登记，不计入告警`
  return notice.warning === undefined ? { ...notice, warning: note } : { ...notice, warning: `${notice.warning} ${note}` }
}

function appliedAttribution(
  run: GitRunner,
  cwd: string,
  after: string,
  window: CommitWindow,
  applied: readonly AppliedMerge[],
): Set<string> {
  const accepted = new Set<string>()
  if (applied.length === 0) return accepted
  const windowShas = new Set(window.commits.map((commit) => commit.sha))
  const merges = window.commits.filter((commit) => commit.parents >= 2)
  for (const entry of applied) {
    if (entry.sha === "") continue
    const landed =
      entry.sha === after || windowShas.has(entry.sha) || merges.some((commit) => mentionsBranch(commit, entry.branch))
    if (!landed) continue
    accepted.add(entry.sha)
    if (entry.branch === "") continue
    let tip: string | undefined
    for (const commit of merges) {
      if (accepted.has(commit.sha)) continue
      if (mentionsBranch(commit, entry.branch)) {
        accepted.add(commit.sha)
        continue
      }
      if (tip === undefined) tip = branchTip(run, cwd, entry.branch)
      if (broughtBranch(run, cwd, commit, tip)) accepted.add(commit.sha)
    }
  }
  return accepted
}

async function appliedAttributionAsync(
  run: GitRunnerAsync,
  cwd: string,
  after: string,
  window: CommitWindow,
  applied: readonly AppliedMerge[],
): Promise<Set<string>> {
  const accepted = new Set<string>()
  if (applied.length === 0) return accepted
  const windowShas = new Set(window.commits.map((commit) => commit.sha))
  const merges = window.commits.filter((commit) => commit.parents >= 2)
  for (const entry of applied) {
    if (entry.sha === "") continue
    const landed =
      entry.sha === after || windowShas.has(entry.sha) || merges.some((commit) => mentionsBranch(commit, entry.branch))
    if (!landed) continue
    accepted.add(entry.sha)
    if (entry.branch === "") continue
    let tip: string | undefined
    for (const commit of merges) {
      if (accepted.has(commit.sha)) continue
      if (mentionsBranch(commit, entry.branch)) {
        accepted.add(commit.sha)
        continue
      }
      if (tip === undefined) tip = await branchTipAsync(run, cwd, entry.branch)
      if (await broughtBranchAsync(run, cwd, commit, tip)) accepted.add(commit.sha)
    }
  }
  return accepted
}

function mentionsBranch(commit: WindowCommit, branch: string): boolean {
  return branch !== "" && commit.subject.includes(branch)
}

function branchTip(run: GitRunner, cwd: string, branch: string): string {
  const call = callGit(run, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], cwd)
  return call.ok ? call.stdout.trim() : ""
}

async function branchTipAsync(run: GitRunnerAsync, cwd: string, branch: string): Promise<string> {
  const call = await callGitAsync(run, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], cwd)
  return call.ok ? call.stdout.trim() : ""
}

function broughtBranch(run: GitRunner, cwd: string, commit: WindowCommit, tip: string): boolean {
  if (tip === "") return false
  for (const parent of commit.parentShas.slice(1)) {
    if (parent === tip) return true
    if (callGit(run, ["merge-base", "--is-ancestor", parent, tip], cwd).ok) return true
  }
  return false
}

async function broughtBranchAsync(
  run: GitRunnerAsync,
  cwd: string,
  commit: WindowCommit,
  tip: string,
): Promise<boolean> {
  if (tip === "") return false
  for (const parent of commit.parentShas.slice(1)) {
    if (parent === tip) return true
    if ((await callGitAsync(run, ["merge-base", "--is-ancestor", parent, tip], cwd)).ok) return true
  }
  return false
}

function applyWindow(
  changes: RepoChange[],
  window: CommitWindow | undefined,
  accepted: ReadonlySet<string> | undefined,
): RepoChange[] {
  const index = changes.findIndex((change) => change.kind === "commit")
  if (index < 0) return changes
  if (window === undefined || window.truncated) return changes
  const unknown = unattributedCommits(window, accepted)
  if (unknown.length > 0) {
    const next = [...changes]
    next[index] = { kind: "commit", detail: commitList(unknown), files: [] }
    return next
  }
  if (window.commits.length === 0) return changes
  return changes.filter((change) => change.kind !== "commit")
}

function commitList(commits: readonly WindowCommit[]): string {
  const shown = commits.slice(0, REPO_LEDGER_MAX_COMMITS).map((commit) => shortSha(commit.sha))
  const extra = commits.length - shown.length
  return extra > 0 ? `${shown.join(", ")} (+${String(extra)} more)` : shown.join(", ")
}

function callGit(run: GitRunner, args: string[], cwd: string): GitCall {
  try {
    const call = run(args, cwd)
    if (typeof call !== "object" || call === null) return { ok: false, stdout: "", error: "git runner returned no result" }
    return { ...call, stdout: typeof call.stdout === "string" ? call.stdout : "" }
  } catch (error) {
    return { ok: false, stdout: "", error: errorMessage(error) }
  }
}

async function callGitAsync(run: GitRunnerAsync, args: string[], cwd: string): Promise<GitCall> {
  try {
    const call = await run(args, cwd)
    if (typeof call !== "object" || call === null) return { ok: false, stdout: "", error: "git runner returned no result" }
    return { ...call, stdout: typeof call.stdout === "string" ? call.stdout : "" }
  } catch (error) {
    return { ok: false, stdout: "", error: errorMessage(error) }
  }
}

function noiseFilter(root: string, worktrees: string[], agentHome: string | undefined): (entry: string) => boolean {
  const rootKey = canonical(root)
  const prefixes: string[] = []
  for (const worktree of worktrees) prefixes.push(...relativePrefix(rootKey, worktree))
  if (agentHome !== undefined) prefixes.push(...relativePrefix(rootKey, agentHome))
  return (entry: string) => {
    const primary = primaryPath(entry)
    if (primary === "") return false
    if (isIgnoredUntracked(entry, primary)) return true
    if (prefixes.some((prefix) => insideRel(primary, prefix))) return true
    if (!entry.startsWith("??")) return false
    const dir = primary.replace(/\/+$/u, "")
    return prefixes.some((prefix) => prefix.startsWith(`${dir}/`))
  }
}

function primaryPath(entry: string): string {
  const body = entry.length > 3 ? entry.slice(3) : ""
  const parts = body.split(" -> ")
  const last = parts[parts.length - 1] ?? ""
  return unquote(last.trim())
}

function isIgnoredUntracked(entry: string, primary: string): boolean {
  if (!entry.startsWith("??")) return false
  const flat = primary.replace(/\/+$/u, "")
  return REPO_LEDGER_IGNORED_UNTRACKED.includes(flat)
}

function relativePrefix(rootKey: string, target: string): string[] {
  const targetKey = canonical(target)
  const rel = path.relative(rootKey, targetKey)
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return []
  return [rel.split(path.sep).join("/")]
}

function insideRel(primary: string, prefix: string): boolean {
  const candidate = primary.replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/\/+$/u, "")
  if (prefix === "") return false
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function unquote(value: string): string {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value
  return value.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\")
}

function samePath(left: string, right: string): boolean {
  return canonical(left) === canonical(right)
}

function canonical(target: string): string {
  const resolved = path.resolve(target)
  try {
    return realpathSync(resolved)
  } catch {
    try {
      return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved))
    } catch {
      return resolved
    }
  }
}

function shortSha(sha: string): string {
  return sha === "" ? "(none)" : sha.slice(0, 7)
}

function show(value: string): string {
  return value === "" || value === "HEAD" ? `(${value === "" ? "unknown" : value})` : value
}

function fileList(files: string[]): string {
  const shown = files.slice(0, REPO_LEDGER_MAX_FILES).map((entry) => primaryPath(entry) || entry)
  const extra = files.length - shown.length
  return extra > 0 ? `${shown.join(", ")} (+${extra} more)` : shown.join(", ")
}

function isNotRepo(error: string): boolean {
  return /not a git repository|not a git work tree|not a repository/iu.test(error)
}

function readEntry(value: unknown): LedgerEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const candidate = value as Partial<LedgerEntry>
  const branch = typeof candidate.branch === "string" ? candidate.branch : ""
  const head = typeof candidate.head === "string" ? candidate.head : ""
  const at = typeof candidate.at === "string" ? candidate.at : ""
  const jobId = typeof candidate.jobId === "string" ? candidate.jobId : ""
  if (at === "" || jobId === "") return undefined
  const dirty = Array.isArray(candidate.dirty)
    ? candidate.dirty.filter((entry): entry is string => typeof entry === "string")
    : []
  return { branch, head, dirty, at, jobId, open: candidate.open === true }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
