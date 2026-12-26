import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { isProcessAlive, readAgentLock } from "../server/agent-lock.ts"
import {
  LAYOUT_VERSION,
  agentLogTarget,
  describeDataLayout,
  ensureDataLayoutDirs,
  resolveDataDir,
  resolveDataLayout,
  type DataLayout,
  type LayoutEntry,
} from "../shared/data-dirs.ts"

const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/

const LOG_KINDS: ReadonlyArray<readonly [string, string]> = [
  ["focus-daemon.log", "focus-daemon"],
  ["focus-daemon-restart.log", "focus-daemon-restart"],
]

export type MigrationStatus = "moved" | "would-move" | "skipped" | "failed" | "none"

export interface MigrationAction {
  kind: "media-thumbs" | "log" | "marker"
  agent?: string
  from?: string
  to: string
  status: MigrationStatus
  detail?: string
}

export interface MigrateLayoutOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  home?: string
  agent?: string
  dryRun?: boolean
  moveLogs?: boolean
  requireOffline?: boolean
  now?: Date
}

export interface MigrateLayoutResult {
  root: string
  source: string
  dryRun: boolean
  moved: number
  skipped: number
  failed: number
  actions: MigrationAction[]
  errors: string[]
  busy: string[]
  marker: { path: string; version: number; written: boolean }
  layout: DataLayout
}

export interface DataLayoutInspection {
  layout: DataLayout
  marker: { exists: boolean; version?: number }
  agents: string[]
  entries: Array<LayoutEntry & { exists: boolean }>
  legacy: { thumbs: string[]; logs: string[] }
  hint?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readMarker(file: string): { exists: boolean; version?: number } {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }
    return { exists: true, ...(typeof parsed.version === "number" ? { version: parsed.version } : {}) }
  } catch {
    return { exists: existsSync(file) }
  }
}

function listAgents(layout: DataLayout): string[] {
  try {
    return readdirSync(layout.agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && AGENT_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

function selectedAgents(layout: DataLayout, only: string | undefined): string[] {
  if (only !== undefined) return AGENT_NAME.test(only) ? [only] : []
  return listAgents(layout)
}

function liveLocks(layout: DataLayout, names: readonly string[]): string[] {
  const busy: string[] = []
  for (const name of names) {
    const holder = readAgentLock(path.join(layout.agentsDir, name))
    if (holder !== undefined && isProcessAlive(holder.pid, holder.bootId)) busy.push(name)
  }
  return busy
}

function treeSignature(root: string): string {
  const parts: string[] = []
  const walk = (rel: string): void => {
    const full = rel === "" ? root : path.join(root, rel)
    const items = readdirSync(full, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
    for (const item of items) {
      const child = rel === "" ? item.name : `${rel}/${item.name}`
      if (item.isDirectory()) {
        parts.push(`d:${child}`)
        walk(child)
      } else if (item.isFile()) {
        parts.push(`f:${child}:${statSync(path.join(root, child)).size}`)
      } else if (item.isSymbolicLink()) {
        parts.push(`l:${child}`)
      }
    }
  }
  walk("")
  return parts.join("\n")
}

function moveEntry(from: string, to: string, dryRun: boolean): { status: MigrationStatus; detail?: string } {
  if (!existsSync(from)) return { status: "none" }
  if (existsSync(to)) return { status: "skipped", detail: "destination already exists" }
  if (dryRun) return { status: "would-move" }
  try {
    mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
    try {
      renameSync(from, to)
      return { status: "moved" }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    }
    const staging = `${to}.tmp-${process.pid}-${Date.now()}`
    try {
      cpSync(from, staging, { recursive: true, preserveTimestamps: true })
      if (treeSignature(from) !== treeSignature(staging)) throw new Error("copy verification failed")
      renameSync(staging, to)
    } catch (error) {
      rmSync(staging, { recursive: true, force: true })
      throw error
    }
    try {
      rmSync(from, { recursive: true, force: true })
    } catch {}
    return { status: "moved", detail: "copied across filesystems" }
  } catch (error) {
    return { status: "failed", detail: errorMessage(error) }
  }
}

function ensureMarker(layout: DataLayout, dryRun: boolean, now: Date | undefined): MigrationAction {
  const existing = readMarker(layout.markerFile)
  if (existing.exists && existing.version === LAYOUT_VERSION) {
    return { kind: "marker", to: layout.markerFile, status: "skipped", detail: "marker current" }
  }
  if (dryRun) return { kind: "marker", to: layout.markerFile, status: "would-move" }
  try {
    const temporary = `${layout.markerFile}.${process.pid}.tmp`
    const record = {
      version: LAYOUT_VERSION,
      layout: "unified",
      migratedAt: (now ?? new Date()).toISOString(),
    }
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, layout.markerFile)
    return { kind: "marker", to: layout.markerFile, status: "moved" }
  } catch (error) {
    return { kind: "marker", to: layout.markerFile, status: "failed", detail: errorMessage(error) }
  }
}

export function migrateDataLayout(options: MigrateLayoutOptions = {}): MigrateLayoutResult {
  const layout = resolveDataLayout(options)
  const dryRun = options.dryRun === true
  const names = selectedAgents(layout, options.agent)
  const busy = options.requireOffline === true ? liveLocks(layout, names) : []
  const actions: MigrationAction[] = []
  const errors: string[] = []
  const markerPath = layout.markerFile
  if (busy.length > 0) {
    return {
      root: layout.root,
      source: layout.source,
      dryRun,
      moved: 0,
      skipped: 0,
      failed: 0,
      actions,
      errors: [`agent is busy: ${busy.join(", ")} — stop the server before migrating`],
      busy,
      marker: { path: markerPath, version: 0, written: false },
      layout,
    }
  }
  if (!dryRun) ensureDataLayoutDirs(layout)
  for (const name of names) {
    const home = path.join(layout.agentsDir, name)
    const fromThumbs = path.join(home, "media-thumbs")
    if (existsSync(fromThumbs)) {
      const toThumbs = path.join(layout.cacheDir, "media-thumbs", name)
      const outcome = moveEntry(fromThumbs, toThumbs, dryRun)
      actions.push({ kind: "media-thumbs", agent: name, from: fromThumbs, to: toThumbs, ...outcome })
    }
    if (options.moveLogs !== true) continue
    for (const [file, kind] of LOG_KINDS) {
      const fromLog = path.join(home, file)
      if (!existsSync(fromLog)) continue
      const toLog = agentLogTarget(layout, name, kind)
      const outcome = moveEntry(fromLog, toLog, dryRun)
      actions.push({ kind: "log", agent: name, from: fromLog, to: toLog, ...outcome })
    }
  }
  const fileActions = actions.filter((action) => action.kind !== "marker")
  const moved = fileActions.filter((action) => action.status === "moved").length
  const skipped = fileActions.filter((action) => action.status === "skipped" || action.status === "none").length
  const failed = fileActions.filter((action) => action.status === "failed").length
  const markerAction = failed > 0
    ? { kind: "marker" as const, to: layout.markerFile, status: "skipped" as const, detail: "skipped because a file move failed" }
    : ensureMarker(layout, dryRun, options.now)
  actions.push(markerAction)
  for (const action of fileActions) {
    if (action.status !== "failed") continue
    errors.push(`${action.kind}${action.agent === undefined ? "" : ` (${action.agent})`}: ${action.detail ?? "failed"}`)
  }
  return {
    root: layout.root,
    source: layout.source,
    dryRun,
    moved,
    skipped,
    failed,
    actions,
    errors,
    busy,
    marker: { path: markerPath, version: LAYOUT_VERSION, written: !dryRun && markerAction.status === "moved" },
    layout,
  }
}

export function migrateLayoutOnBoot(
  root: string,
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  try {
    const result = migrateDataLayout({ root, env, agent, moveLogs: false, requireOffline: false })
    try {
      chmodSync(path.join(root, "agents", agent), 0o700)
    } catch {}
    return result.errors.map((line) => `data layout migration: ${line} (legacy files left in place)`)
  } catch (error) {
    return [`data layout migration failed: ${errorMessage(error)} (legacy files left in place)`]
  }
}

export function inspectDataLayout(
  options: { root?: string; env?: NodeJS.ProcessEnv; home?: string } = {},
): DataLayoutInspection {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const layout = resolveDataLayout({ ...options, env, home })
  const agents = listAgents(layout)
  const thumbs: string[] = []
  const logs: string[] = []
  for (const name of agents) {
    const agentHome = path.join(layout.agentsDir, name)
    if (existsSync(path.join(agentHome, "media-thumbs"))) thumbs.push(name)
    if (LOG_KINDS.some(([file]) => existsSync(path.join(agentHome, file)))) logs.push(name)
  }
  let hint: string | undefined
  if (layout.source !== "default" && agents.length === 0) {
    const fallback = resolveDataDir({ env: {}, home }).root
    if (fallback !== layout.root) {
      const legacy = resolveDataLayout({ root: fallback, env: {}, home })
      const legacyAgents = listAgents(legacy)
      if (legacyAgents.length > 0) {
        hint = `no agents in ${layout.root}, but legacy data exists at ${fallback} (agents: ${legacyAgents.join(", ")}); copy it or point ${layout.root} at the old directory`
      }
    }
  }
  return {
    layout,
    marker: readMarker(layout.markerFile),
    agents,
    entries: describeDataLayout(layout).map((entry) => ({ ...entry, exists: existsSync(entry.path) })),
    legacy: { thumbs, logs },
    ...(hint === undefined ? {} : { hint }),
  }
}
