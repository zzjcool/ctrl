import { lstatSync, readdirSync, readlinkSync } from "node:fs"
import type { Dirent } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { GIT_NEUTRAL_HOOKS_PATH, errorMessage, git } from "./git.ts"

export const GIT_HOOK_SAMPLE_SUFFIX = ".sample"

export const GIT_CONFIG_LIST_ARGS: readonly string[] = ["config", "--no-includes", "--list", "--show-origin"]

const FALSE_VALUES = new Set(["", "false", "0", "no", "off"])

export type GitProperty =
  | "repository"
  | "config"
  | "hooks-entries"
  | "hooks-path"
  | "fsmonitor"
  | "include"
  | "hooks-directory"

const PROPERTY_ORDER: readonly GitProperty[] = [
  "repository",
  "hooks-entries",
  "hooks-path",
  "fsmonitor",
  "include",
  "hooks-directory",
  "config",
]

export interface GitPropertyViolation {
  property: GitProperty
  message: string
}

export interface GitConfigEntry {
  origin: string
  key: string
  value: string
}

export function normalizeConfigOrigin(origin: string, repo: string): string {
  if (!origin.startsWith("file:")) return origin
  const raw = origin.slice("file:".length)
  return `file:${isAbsolute(raw) ? raw : resolve(repo, raw)}`
}

export function parseGitConfigList(stdout: string, repo: string): GitConfigEntry[] {
  const entries: GitConfigEntry[] = []
  for (const line of stdout.split("\n")) {
    if (line === "") continue
    const tab = line.indexOf("\t")
    if (tab === -1) continue
    const origin = normalizeConfigOrigin(line.slice(0, tab), repo)
    const body = line.slice(tab + 1)
    const equals = body.indexOf("=")
    const key = (equals === -1 ? body : body.slice(0, equals)).trim().toLowerCase()
    const value = equals === -1 ? "true" : body.slice(equals + 1)
    if (key === "") continue
    entries.push({ origin, key, value })
  }
  return entries
}

export async function gitCommonDir(repo: string): Promise<string | undefined> {
  const result = await git(repo, ["rev-parse", "--git-common-dir"])
  const raw = result.stdout.trim()
  if (!result.ok || raw === "") return undefined
  return isAbsolute(raw) ? raw : resolve(repo, raw)
}

export async function readGitConfigEntries(repo: string): Promise<GitConfigEntry[]> {
  const result = await git(repo, GIT_CONFIG_LIST_ARGS)
  if (!result.ok) {
    const detail = result.stderr.trim() === "" ? `git exited with code ${String(result.code)}` : result.stderr.trim()
    throw new Error(`cannot list the git configuration of ${repo}: ${detail}`)
  }
  return parseGitConfigList(result.stdout, repo)
}

function collectHookEntries(dir: string, prefix: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (!entry.name.endsWith(GIT_HOOK_SAMPLE_SUFFIX)) out.push(name)
    if (entry.isDirectory()) collectHookEntries(join(dir, entry.name), name, out)
  }
}

function linkTarget(path: string): string {
  try {
    return ` -> ${readlinkSync(path)}`
  } catch {
    return ""
  }
}

export function inspectHooksDirectory(hooksDir: string): GitPropertyViolation[] {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(hooksDir)
  } catch {
    return []
  }
  if (stat.isSymbolicLink()) {
    return [
      {
        property: "hooks-directory",
        message: `hooks: ${hooksDir} is a symbolic link${linkTarget(hooksDir)}, not a real directory — a link hands hook execution to another location`,
      },
    ]
  }
  if (!stat.isDirectory()) {
    return [{ property: "hooks-directory", message: `hooks: ${hooksDir} exists but is not a directory` }]
  }
  const names: string[] = []
  collectHookEntries(hooksDir, "", names)
  names.sort()
  return names.map((name) => ({
    property: "hooks-entries" as const,
    message: `hooks: ${name} in ${hooksDir} is not a *${GIT_HOOK_SAMPLE_SUFFIX} entry — git executes every executable hook it finds there`,
  }))
}

export interface ConfigViolationOptions {
  localOrigin?: string
}

export function localConfigOrigin(commonDir: string): string {
  return `file:${resolve(commonDir, "config")}`
}

export function configViolations(
  entries: GitConfigEntry[],
  opts: ConfigViolationOptions = {},
): GitPropertyViolation[] {
  const local = opts.localOrigin
  const violations: GitPropertyViolation[] = []
  for (const entry of entries) {
    if (entry.key === "core.hookspath") {
      if (entry.value === GIT_NEUTRAL_HOOKS_PATH) continue
      violations.push({
        property: "hooks-path",
        message: `config: core.hooksPath is "${entry.value}" in ${entry.origin}, and it must be unset or ${GIT_NEUTRAL_HOOKS_PATH} — git runs every hook stored there, and a hook is arbitrary code`,
      })
      continue
    }
    if (entry.key === "core.fsmonitor") {
      if (FALSE_VALUES.has(entry.value.toLowerCase())) continue
      violations.push({
        property: "fsmonitor",
        message: `config: core.fsmonitor is "${entry.value}" in ${entry.origin}, and it must be unset or false — git runs that value as a program on status and diff`,
      })
      continue
    }
    if (entry.key === "include.path") {
      if (local !== undefined && entry.origin !== local) continue
      violations.push({
        property: "include",
        message:
          `config: include.path is set in ${entry.origin}, and include is not allowed in the repository config — it ` +
          "pulls arbitrary core.hooksPath and core.fsmonitor values in from another file (a user level include is ignored)",
      })
      continue
    }
    if (entry.key.startsWith("includeif.")) {
      violations.push({
        property: "include",
        message: `config: ${entry.key} is set in ${entry.origin}, and includeIf is not allowed — it pulls arbitrary core.hooksPath and core.fsmonitor values in from another file`,
      })
    }
  }
  return violations
}

function propertyRank(property: GitProperty): number {
  const index = PROPERTY_ORDER.indexOf(property)
  return index === -1 ? PROPERTY_ORDER.length : index
}

export async function inspectGitProperties(repo: string): Promise<GitPropertyViolation[]> {
  const commonDir = await gitCommonDir(repo)
  if (commonDir === undefined) {
    return [
      {
        property: "repository",
        message: `repository: cannot resolve the git common directory of ${repo} through git rev-parse --git-common-dir — the .git properties cannot be inspected`,
      },
    ]
  }
  const hooksDir = join(commonDir, "hooks")
  const violations = inspectHooksDirectory(hooksDir)
  try {
    violations.push(
      ...configViolations(await readGitConfigEntries(repo), { localOrigin: localConfigOrigin(commonDir) }),
    )
  } catch (error) {
    violations.push({ property: "config", message: `config: ${errorMessage(error)}` })
  }
  return violations.sort((left, right) => propertyRank(left.property) - propertyRank(right.property))
}
