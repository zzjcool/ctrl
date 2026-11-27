import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

export const REPO_LEDGER_FILENAME = "repo-ledger.json"

export const REPO_LEDGER_VERSION = 1

export const REPO_LEDGER_GIT_TIMEOUT_MS = 2_000

export const REPO_LEDGER_MAX_REPOS = 24

export const REPO_LEDGER_MAX_FILES = 6

export const REPO_LEDGER_IGNORED_UNTRACKED = ["node_modules"]

export const REPO_ALERT_TITLE = "⚠️ 主仓库被写脏"

export interface GitCall {
  ok: boolean
  stdout: string
  error?: string
  notRepo?: boolean
}

export type GitRunner = (args: string[], cwd: string) => GitCall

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
    return { warning: `repo ledger skipped: git rev-parse failed in ${cwd}: ${top.error ?? "unknown git failure"}` }
  }
  const root = top.stdout.trim()
  if (root === "") return {}

  const trees = callGit(run, ["worktree", "list", "--porcelain"], cwd)
  if (!trees.ok) {
    return { warning: `repo ledger skipped: git worktree list failed in ${cwd}: ${trees.error ?? "unknown git failure"}` }
  }
  const worktrees = parseWorktrees(trees.stdout)
  const main = worktrees[0]
  if (main !== undefined && samePath(main, root) === false) return {}

  const branch = callGit(run, ["rev-parse", "--abbrev-ref", "HEAD"], cwd)
  if (!branch.ok) {
    return { warning: `repo ledger skipped: git rev-parse HEAD failed in ${cwd}: ${branch.error ?? "unknown git failure"}` }
  }
  const head = callGit(run, ["rev-parse", "HEAD"], cwd)
  if (!head.ok) {
    return { warning: `repo ledger skipped: git rev-parse HEAD failed in ${cwd}: ${head.error ?? "unknown git failure"}` }
  }
  const status = callGit(run, ["status", "--porcelain=v1"], cwd)
  if (!status.ok) {
    return { warning: `repo ledger skipped: git status failed in ${cwd}: ${status.error ?? "unknown git failure"}` }
  }

  const noise = noiseFilter(root, worktrees.slice(1), options.agentHome)
  const dirty = parsePorcelain(status.stdout).filter((entry) => !noise(entry))
  const at = new Date(options.now ?? Date.now()).toISOString()
  return { snapshot: { root: canonical(root), branch: branch.stdout.trim(), head: head.stdout.trim(), dirty, at } }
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

export function repoAlertBanner(changes: RepoChange[], context: { root: string; cause: RepoAlertCause }): string {
  const cause =
    context.cause === "orphan"
      ? "上个 job 没有收尾快照（被信号杀掉或服务重启），它退出之后主仓库才被改"
      : context.cause === "residual"
        ? "上个 job 收尾之后主仓库又变了（它派生的子任务可能在父 job 退出后继续写）"
        : "worker 在 job 运行期间动了主仓库"
  const lines = [`${REPO_ALERT_TITLE} — ${cause}`, `repo: ${context.root}`]
  for (const change of changes) {
    if (change.kind === "commit") lines.push(`- worker 在主仓库产生了 commit: ${change.detail}`)
    else if (change.kind === "branch") lines.push(`- worker 切换了主仓库分支: ${change.detail}`)
    else lines.push(`- worker 在主仓库留下未提交改动（${change.files.length} 个）: ${fileList(change.files)}`)
  }
  lines.push(
    `补救: git -C ${context.root} status 看清清单；换错分支 → git -C ${context.root} checkout <旧分支>；` +
      `只撤回未提交改动 → git -C ${context.root} restore -- <路径>；多出来的 commit → ` +
      `git -C ${context.root} reset --soft <旧 HEAD>（旧 HEAD 就是上面箭头左边的 sha），确认干净后再继续`,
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

  private sample(jobId: string, cwd: string, phase: "start" | "finish"): LedgerNotice {
    if (cwd === "") return {}
    try {
      const result = snapshotRepo(cwd, {
        ...(this.options.run === undefined ? {} : { run: this.options.run }),
        ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
        agentHome: this.agentHome,
        now: (this.options.now ?? Date.now)(),
      })
      const snapshot = result.snapshot
      if (snapshot === undefined) {
        if (result.warning === undefined) return {}
        return { warning: `repo ledger ${phase} ${result.warning.replace(/^repo ledger /u, "")}` }
      }
      const ledger = readLedger(this.agentHome)
      const previous = ledger.repos[snapshot.root]
      const mine = previous !== undefined && previous.jobId === jobId
      const changes = phase === "start" ? compare(previous, snapshot) : mine ? compare(previous, snapshot) : []
      const alert =
        changes.length === 0
          ? undefined
          : repoAlertBanner(changes, {
              root: snapshot.root,
              cause: phase === "start" ? (previous?.open === true ? "orphan" : "residual") : "exit",
            })
      if (phase === "start" || previous === undefined || mine) {
        ledger.repos[snapshot.root] = {
          branch: snapshot.branch,
          head: snapshot.head,
          dirty: snapshot.dirty,
          at: snapshot.at,
          jobId,
          open: phase === "start",
        }
        writeLedger(this.agentHome, ledger)
      }
      return alert === undefined ? {} : { alert }
    } catch (error) {
      return { warning: `repo ledger ${phase} sampling failed: ${errorMessage(error)}` }
    }
  }
}

function compare(previous: LedgerEntry | undefined, snapshot: RepoSnapshot): RepoChange[] {
  if (previous === undefined) return []
  return compareSnapshots(previous, snapshot)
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
