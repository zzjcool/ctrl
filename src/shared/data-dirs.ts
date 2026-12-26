import { chmodSync, mkdirSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

export const DATA_DIR_ENV = "CTRL_DATA_DIR"

export const LEGACY_ROOT_ENV = "CTRL_ROOT"

export const LEGACY_HOME_ENV = "CTRL_HOME"

export const CACHE_DIR_ENV = "CTRL_CACHE_DIR"

export const TMP_DIR_ENV = "CTRL_TMP_DIR"

export const LOG_DIR_ENV = "CTRL_LOG_DIR"

export const DEFAULT_DIR_NAME = ".ctrl"

export const AGENTS_SUBDIR = "agents"

export const CACHE_SUBDIR = "cache"

export const LOGS_SUBDIR = "logs"

export const PI_AGENT_SUBDIR = "pi-agent"

export const SECRETS_SUBDIR = "secrets"

export const CAPABILITIES_SUBDIR = "capabilities"

export const BACKUPS_SUBDIR = "backups"

export const PREVIEW_SUBDIR = "preview"

export const TRASH_SUBDIR = "trash"

export const LAYOUT_MARKER = ".ctrl-layout.json"

export const LAYOUT_VERSION = 1

export type DataRootSource = "flag" | typeof DATA_DIR_ENV | typeof LEGACY_ROOT_ENV | typeof LEGACY_HOME_ENV | "default"

export type LayoutKind = "persistent" | "secret" | "cache" | "ephemeral"

export const LAYOUT_KINDS: readonly LayoutKind[] = ["persistent", "secret", "cache", "ephemeral"]

export interface ResolveDataDirOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  home?: string
  cwd?: string
}

export interface DataDirResolution {
  root: string
  source: DataRootSource
}

export interface DataLayout extends DataDirResolution {
  agentsDir: string
  configFile: string
  providersFile: string
  authTokenFile: string
  piAgentDir: string
  secretsDir: string
  capabilitiesDir: string
  backupsDir: string
  previewDir: string
  trashDir: string
  cacheDir: string
  logsDir: string
  tmpDir: string
  markerFile: string
}

export interface LayoutEntry {
  key: string
  path: string
  kind: LayoutKind
  note: string
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

export function expandHomePath(raw: string, home: string = homedir()): string {
  if (raw === "~") return home
  if (raw.startsWith("~/")) return path.join(home, raw.slice(2))
  return raw
}

export function resolvePathInput(raw: string, options: { home?: string; cwd?: string } = {}): string {
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? process.cwd()
  return path.resolve(cwd, expandHomePath(raw, home))
}

export function resolveDataDir(options: ResolveDataDirOptions = {}): DataDirResolution {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? process.cwd()
  const candidates: ReadonlyArray<[DataRootSource, string | undefined]> = [
    ["flag", nonEmpty(options.root)],
    [DATA_DIR_ENV, nonEmpty(env[DATA_DIR_ENV])],
    [LEGACY_ROOT_ENV, nonEmpty(env[LEGACY_ROOT_ENV])],
    [LEGACY_HOME_ENV, nonEmpty(env[LEGACY_HOME_ENV])],
  ]
  for (const [source, raw] of candidates) {
    if (raw === undefined) continue
    return { root: path.resolve(cwd, expandHomePath(raw, home)), source }
  }
  return { root: path.resolve(home, DEFAULT_DIR_NAME), source: "default" }
}

function configuredDir(
  key: string,
  fallback: string,
  env: NodeJS.ProcessEnv,
  home: string,
  cwd: string,
): string {
  const raw = nonEmpty(env[key])
  return raw === undefined ? fallback : path.resolve(cwd, expandHomePath(raw, home))
}

function defaultTmpDir(env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const raw = nonEmpty(env.TMPDIR) ?? nonEmpty(env.TMP) ?? nonEmpty(env.TEMP)
  return raw === undefined ? tmpdir() : path.resolve(cwd, expandHomePath(raw, home))
}

export function resolveDataLayout(options: ResolveDataDirOptions = {}): DataLayout {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? process.cwd()
  const { root, source } = resolveDataDir(options)
  return {
    root,
    source,
    agentsDir: path.join(root, AGENTS_SUBDIR),
    configFile: path.join(root, "config.json"),
    providersFile: path.join(root, "providers.json"),
    authTokenFile: path.join(root, "auth-token"),
    piAgentDir: path.join(root, PI_AGENT_SUBDIR),
    secretsDir: path.join(root, SECRETS_SUBDIR),
    capabilitiesDir: path.join(root, CAPABILITIES_SUBDIR),
    backupsDir: path.join(root, BACKUPS_SUBDIR),
    previewDir: path.join(root, PREVIEW_SUBDIR),
    trashDir: path.join(root, TRASH_SUBDIR),
    cacheDir: configuredDir(CACHE_DIR_ENV, path.join(root, CACHE_SUBDIR), env, home, cwd),
    logsDir: configuredDir(LOG_DIR_ENV, path.join(root, LOGS_SUBDIR), env, home, cwd),
    tmpDir: configuredDir(TMP_DIR_ENV, defaultTmpDir(env, home, cwd), env, home, cwd),
    markerFile: path.join(root, LAYOUT_MARKER),
  }
}

export function ensureDir700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
}

export function ensureDataLayoutDirs(layout: DataLayout): void {
  ensureDir700(layout.root)
  ensureDir700(layout.agentsDir)
  ensureDir700(layout.cacheDir)
  ensureDir700(layout.logsDir)
}

export function dataRootOfAgentHome(agentHome: string): string | undefined {
  const resolved = path.resolve(agentHome)
  const parent = path.dirname(resolved)
  if (path.basename(parent) !== AGENTS_SUBDIR) return undefined
  return path.dirname(parent)
}

export function mediaThumbsDirForAgent(
  agentHome: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const resolved = path.resolve(agentHome)
  const root = dataRootOfAgentHome(resolved)
  if (root === undefined) return path.join(resolved, "media-thumbs")
  const layout = resolveDataLayout({ root, env, home })
  return path.join(layout.cacheDir, "media-thumbs", path.basename(resolved))
}

export function focusDaemonLogPath(
  agentHome: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const resolved = path.resolve(agentHome)
  const root = dataRootOfAgentHome(resolved)
  if (root === undefined) return path.join(resolved, "focus-daemon.log")
  const layout = resolveDataLayout({ root, env, home })
  return agentLogTarget(layout, path.basename(resolved), "focus-daemon")
}

export function agentLogTarget(layout: DataLayout, agent: string, kind: string): string {
  return path.join(layout.logsDir, `${agent}-${kind}.log`)
}

export function resolveTmpDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const raw = nonEmpty(env[TMP_DIR_ENV]) ?? nonEmpty(env.TMPDIR) ?? nonEmpty(env.TMP) ?? nonEmpty(env.TEMP)
  if (raw !== undefined) return path.resolve(cwd, expandHomePath(raw, homedir()))
  return tmpdir()
}

export function describeDataLayout(layout: DataLayout): LayoutEntry[] {
  return [
    { key: "agents", path: layout.agentsDir, kind: "persistent", note: "agent homes: memory.db, store.sqlite, sessions/, focus/, durable/, jobs/, media/, archives" },
    { key: "config", path: layout.configFile, kind: "persistent", note: "manual settings overrides (workQueueLimit, models, autoApply, experienceUrl)" },
    { key: "providers", path: layout.providersFile, kind: "secret", note: "model providers and API keys" },
    { key: "auth-token", path: layout.authTokenFile, kind: "secret", note: "server bearer token (mode 0600)" },
    { key: "pi-agent", path: layout.piAgentDir, kind: "secret", note: "pi model credentials and settings (mode 0700)" },
    { key: "secrets", path: layout.secretsDir, kind: "secret", note: "capability credentials store (mode 0600)" },
    { key: "capabilities", path: layout.capabilitiesDir, kind: "persistent", note: "managed skills and extensions" },
    { key: "backups", path: layout.backupsDir, kind: "persistent", note: "ctrl backup archives" },
    { key: "preview", path: layout.previewDir, kind: "persistent", note: "shared preview HTML files" },
    { key: "trash", path: layout.trashDir, kind: "persistent", note: "removed agent archives until purged" },
    { key: "versions", path: path.join(layout.root, "versions"), kind: "persistent", note: "installed release copies when running a release install" },
    { key: "current", path: path.join(layout.root, "current"), kind: "persistent", note: "symlink to the active installed release" },
    { key: "known-good", path: path.join(layout.root, "known-good"), kind: "persistent", note: "boot verification checkpoint marker" },
    { key: "cache", path: layout.cacheDir, kind: "cache", note: "rebuildable caches such as media thumbnails" },
    { key: "logs", path: layout.logsDir, kind: "ephemeral", note: "ctrl-owned logs such as focus daemon logs" },
    { key: "tmp", path: layout.tmpDir, kind: "ephemeral", note: "runtime temp staging, worktrees, sockets and bash output" },
  ]
}
