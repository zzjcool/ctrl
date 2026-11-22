import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { GIT_NEUTRAL_HOOKS_PATH } from "./git.ts"

export const GIT_GUARD_TABLE = "git_guard_baseline"

export const GIT_GUARD_MARKER_KEY = "git_guard_baseline_at"

export const GIT_CONFIG_ENTRY = "config"

export const GIT_HOOKS_ENTRY_PREFIX = "hooks/"

export const GIT_HOOK_SAMPLE_SUFFIX = ".sample"

const GIT_GUARD_DDL = `
CREATE TABLE IF NOT EXISTS ${GIT_GUARD_TABLE} (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`

const FALSE_VALUES = new Set(["", "false", "0", "no", "off"])

export interface GitGuardEntry {
  path: string
  sha256: string
}

export interface GitGuardCheck {
  ok: boolean
  gitDir: string | undefined
  recorded: boolean
  findings: string[]
  baseline: GitGuardEntry[]
  current: GitGuardEntry[]
}

export function sha256OfFile(file: string): string {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) return sha256Text(`symlink:${readlinkSync(file)}:${sha256OfContent(file)}`)
    if (!stat.isFile()) return sha256Text(`other:${stat.mode}`)
    return sha256OfContent(file)
  } catch {
    return sha256Text("unreadable")
  }
}

function sha256OfContent(file: string): string {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex")
  } catch {
    return "unreadable"
  }
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function resolveGitDir(repoRoot: string): string | undefined {
  const dotGit = join(repoRoot, ".git")
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(dotGit)
  } catch {
    return undefined
  }
  if (stat.isDirectory()) return dotGit
  let text: string
  try {
    text = readFileSync(dotGit, "utf8")
  } catch {
    return undefined
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text)
  if (match === null) return undefined
  const target = match[1].trim()
  const full = isAbsolute(target) ? target : resolve(repoRoot, target)
  try {
    return statSync(full).isDirectory() ? full : undefined
  } catch {
    return undefined
  }
}

export function gitHookNames(gitDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(join(gitDir, "hooks"))
  } catch {
    return []
  }
  return names.filter((name) => !name.endsWith(GIT_HOOK_SAMPLE_SUFFIX)).sort()
}

export function gitFingerprint(gitDir: string): GitGuardEntry[] {
  const entries: GitGuardEntry[] = []
  const config = join(gitDir, "config")
  try {
    if (statSync(config).isFile()) entries.push({ path: GIT_CONFIG_ENTRY, sha256: sha256OfFile(config) })
  } catch {

  }
  for (const name of gitHookNames(gitDir)) {
    entries.push({ path: `${GIT_HOOKS_ENTRY_PREFIX}${name}`, sha256: sha256OfFile(join(gitDir, "hooks", name)) })
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return entries
}

export function readGitConfig(gitDir: string): string {
  try {
    return readFileSync(join(gitDir, "config"), "utf8")
  } catch {
    return ""
  }
}

export function gitConfigCoreValues(text: string): Map<string, string[]> {
  const values = new Map<string, string[]>()
  let section = ""
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue
    if (line.startsWith("[")) {
      const close = line.indexOf("]")
      const header = close === -1 ? line.slice(1) : line.slice(1, close)
      section = (header.split(/[\s"]/)[0] ?? "").toLowerCase()
      continue
    }
    if (section !== "core") continue
    const equals = line.indexOf("=")
    const key = (equals === -1 ? line : line.slice(0, equals)).trim().toLowerCase()
    if (key !== "hookspath" && key !== "fsmonitor") continue
    const value = equals === -1 ? "true" : unquote(line.slice(equals + 1).trim())
    const existing = values.get(key)
    if (existing === undefined) values.set(key, [value])
    else existing.push(value)
  }
  return values
}

export function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1)
  return value
}

export function gitConfigFindings(text: string): string[] {
  const values = gitConfigCoreValues(text)
  const findings: string[] = []
  for (const value of values.get("hookspath") ?? []) {
    if (value === GIT_NEUTRAL_HOOKS_PATH) continue
    findings.push(
      `config: core.hooksPath is set to "${value}" (expected unset) — git runs the hooks stored there, and a hook executes arbitrary code`,
    )
  }
  for (const value of values.get("fsmonitor") ?? []) {
    if (FALSE_VALUES.has(value.toLowerCase())) continue
    findings.push(`config: core.fsmonitor is set to "${value}" (expected unset or false) — git runs that program on status and diff`)
  }
  return findings
}

export function ensureGitGuardTable(db: DatabaseSync): void {
  db.exec(GIT_GUARD_DDL)
}

export function readGitGuardMarker(db: DatabaseSync): string | undefined {
  ensureGitGuardTable(db)
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(GIT_GUARD_MARKER_KEY) as Record<string, unknown> | undefined
  if (row === undefined) return undefined
  const value = row.value
  if (typeof value === "string") return value
  return value === null || value === undefined ? undefined : String(value)
}

export function readGitGuardBaseline(db: DatabaseSync): GitGuardEntry[] {
  ensureGitGuardTable(db)
  const rows = db.prepare(`SELECT path, sha256 FROM ${GIT_GUARD_TABLE} ORDER BY path`).all() as Array<Record<string, unknown>>
  const entries: GitGuardEntry[] = []
  for (const row of rows) {
    const path = typeof row.path === "string" ? row.path : ""
    const digest = typeof row.sha256 === "string" ? row.sha256 : ""
    if (path === "" || digest === "") continue
    entries.push({ path, sha256: digest })
  }
  return entries
}

export function recordGitGuardBaseline(db: DatabaseSync, entries: GitGuardEntry[], at: string): void {
  ensureGitGuardTable(db)
  const insert = db.prepare(`INSERT INTO ${GIT_GUARD_TABLE}(path, sha256, recorded_at) VALUES (?, ?, ?)`)
  db.exec(`DELETE FROM ${GIT_GUARD_TABLE}`)
  for (const entry of entries) insert.run(entry.path, entry.sha256, at)
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(GIT_GUARD_MARKER_KEY, at)
}

export function compareGitGuard(baseline: GitGuardEntry[], current: GitGuardEntry[]): string[] {
  const findings: string[] = []
  const now = new Map(current.map((entry) => [entry.path, entry.sha256]))
  const before = new Set(baseline.map((entry) => entry.path))
  for (const entry of baseline) {
    const actual = now.get(entry.path)
    if (actual === undefined) {
      findings.push(`${entry.path}: removed since the baseline (expected ${entry.sha256}, actual absent)`)
      continue
    }
    if (actual !== entry.sha256) findings.push(`${entry.path}: content changed (expected ${entry.sha256}, actual ${actual})`)
  }
  for (const entry of current) {
    if (before.has(entry.path)) continue
    findings.push(`${entry.path}: added since the baseline (actual ${entry.sha256})`)
  }
  return findings
}

export function checkGitGuard(db: DatabaseSync, repoRoot: string, now: Date = new Date()): GitGuardCheck {
  const gitDir = resolveGitDir(repoRoot)
  if (gitDir === undefined) {
    return { ok: true, gitDir: undefined, recorded: false, findings: [], baseline: [], current: [] }
  }
  const current = gitFingerprint(gitDir)
  const configFindings = gitConfigFindings(readGitConfig(gitDir))
  const at = now.toISOString()
  const marker = readGitGuardMarker(db)
  if (marker === undefined) {
    recordGitGuardBaseline(db, current, at)
    return { ok: configFindings.length === 0, gitDir, recorded: true, findings: configFindings, baseline: current, current }
  }
  const baseline = readGitGuardBaseline(db)
  const findings = [...configFindings, ...compareGitGuard(baseline, current)]
  if (baseline.length === 0) {
    findings.unshift(`config: no fingerprint rows survive although a baseline was recorded at ${marker} — ${GIT_GUARD_TABLE} was emptied`)
  }
  return { ok: findings.length === 0, gitDir, recorded: false, findings, baseline, current }
}
