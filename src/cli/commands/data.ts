import path from "node:path"
import { inspectDataLayout, migrateDataLayout } from "../../server/data-layout.ts"
import type { DataLayoutInspection, MigrateLayoutResult } from "../../server/data-layout.ts"
import { LAYOUT_KINDS, describeDataLayout, resolveDataDir, resolveDataLayout } from "../../shared/data-dirs.ts"
import { errorMessage } from "../../shared/strings.ts"
import type { Flags } from "../flags.ts"
import type { CommandIo } from "./dispatch.ts"

interface DataCommandOptions {
  root?: string
  env?: NodeJS.ProcessEnv
  json: boolean
  dryRun?: boolean
  write?: (line: string) => void
  fail?: (line: string) => void
}

interface DataWriters {
  write: (line: string) => void
  fail: (line: string) => void
}

function writers(options: DataCommandOptions): DataWriters {
  return {
    write: options.write ?? ((line: string) => process.stdout.write(`${line}\n`)),
    fail: options.fail ?? ((line: string) => process.stderr.write(`${line}\n`)),
  }
}

function markerLine(marker: DataLayoutInspection["marker"]): string {
  if (!marker.exists) return "absent"
  return marker.version === undefined ? "present (unknown version)" : `version ${marker.version}`
}

function dataAdvice(root: string): string[] {
  return [
    `mount: mount one persistent volume at ${root} (or set CTRL_DATA_DIR to the mount point)`,
    "backup: keep agents/, config.json, providers.json, auth-token, pi-agent/, secrets/, capabilities/, backups/, preview/, trash/ and versions/+current if installed as a release",
    "rebuildable: cache/ can be dropped and regenerated; tmp is ephemeral and may live on a tmpfs",
    "secrets: providers.json, auth-token, pi-agent/, secrets/ and backups/ contain credential material; keep modes 0600/0700 and never commit or print them",
  ]
}

function formatEntry(entry: DataLayoutInspection["entries"][number]): string {
  return `  ${entry.key.padEnd(11)} ${entry.exists ? "present" : "absent "}  ${entry.path}  ${entry.note}`
}

function formatLegacy(inspection: DataLayoutInspection): string[] {
  const lines: string[] = []
  if (inspection.legacy.thumbs.length > 0) {
    lines.push(`legacy: media-thumbs still under agents/<name>/media-thumbs for ${inspection.legacy.thumbs.join(", ")} (run ctrl data migrate)`)
  }
  if (inspection.legacy.logs.length > 0) {
    lines.push(`legacy: focus daemon logs still under agents/<name>/ for ${inspection.legacy.logs.join(", ")} (run ctrl data migrate)`)
  }
  if (inspection.hint !== undefined) lines.push(`hint: ${inspection.hint}`)
  return lines
}

export function formatDataStatus(inspection: DataLayoutInspection): string {
  const layout = inspection.layout
  const lines = [
    `ctrl data root: ${layout.root} (${layout.source})`,
    `layout marker: ${markerLine(inspection.marker)}`,
    `agents: ${inspection.agents.length === 0 ? "(none)" : inspection.agents.join(", ")}`,
  ]
  for (const kind of LAYOUT_KINDS) {
    const entries = inspection.entries.filter((entry) => entry.kind === kind)
    if (entries.length === 0) continue
    lines.push(`${kind}:`)
    for (const entry of entries) lines.push(formatEntry(entry))
  }
  lines.push(...formatLegacy(inspection))
  for (const line of dataAdvice(layout.root)) lines.push(line)
  return lines.join("\n")
}

function statusPayload(inspection: DataLayoutInspection): Record<string, unknown> {
  const layout = inspection.layout
  return {
    root: layout.root,
    source: layout.source,
    marker: inspection.marker,
    agents: inspection.agents,
    paths: {
      agents: layout.agentsDir,
      config: layout.configFile,
      providers: layout.providersFile,
      authToken: layout.authTokenFile,
      piAgent: layout.piAgentDir,
      secrets: layout.secretsDir,
      capabilities: layout.capabilitiesDir,
      backups: layout.backupsDir,
      preview: layout.previewDir,
      trash: layout.trashDir,
      cache: layout.cacheDir,
      logs: layout.logsDir,
      tmp: layout.tmpDir,
    },
    entries: inspectEntries(inspection),
    legacy: inspection.legacy,
    ...(inspection.hint === undefined ? {} : { hint: inspection.hint }),
    advice: dataAdvice(layout.root),
  }
}

function inspectEntries(inspection: DataLayoutInspection): Array<Record<string, unknown>> {
  return inspection.entries.map((entry) => ({
    key: entry.key,
    path: entry.path,
    kind: entry.kind,
    exists: entry.exists,
    note: entry.note,
  }))
}

export function runDataStatusCommand(options: DataCommandOptions): number {
  const { write, fail } = writers(options)
  try {
    const inspection = inspectDataLayout({
      ...(options.root === undefined ? {} : { root: options.root }),
      env: options.env ?? process.env,
    })
    if (options.json) {
      write(JSON.stringify(statusPayload(inspection), null, 2))
    } else {
      write(formatDataStatus(inspection))
    }
    return 0
  } catch (error) {
    fail(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

function statusWord(status: string): string {
  return status === "would-move" ? "would move" : status
}

function formatMigrateResult(result: MigrateLayoutResult): string {
  const lines = [
    `ctrl data migrate ${result.root}${result.dryRun ? " (dry run)" : ""}: moved ${result.moved}, skipped ${result.skipped}, failed ${result.failed}`,
  ]
  for (const action of result.actions) {
    if (action.status === "none") continue
    const label = action.agent === undefined ? action.kind : `${action.kind} (${action.agent})`
    const target = action.kind === "marker" ? action.to : `${action.from ?? ""} -> ${action.to}`
    lines.push(`  ${label}: ${statusWord(action.status)} ${target}${action.detail === undefined ? "" : ` (${action.detail})`}`)
  }
  for (const error of result.errors) lines.push(`  failed: ${error}`)
  return lines.join("\n")
}

export function runDataMigrateCommand(options: DataCommandOptions): number {
  const { write, fail } = writers(options)
  try {
    const result = migrateDataLayout({
      ...(options.root === undefined ? {} : { root: options.root }),
      env: options.env ?? process.env,
      dryRun: options.dryRun === true,
      moveLogs: true,
      requireOffline: true,
    })
    if (options.json) {
      write(JSON.stringify(result, null, 2))
    } else {
      write(formatMigrateResult(result))
    }
    return result.errors.length > 0 ? 1 : 0
  } catch (error) {
    fail(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function runDataCommand(flags: Flags, io: CommandIo = {}): number {
  const common = {
    ...(flags.root === undefined ? {} : { root: flags.root }),
    env: io.env ?? process.env,
    json: flags.json,
    ...(io.out === undefined ? {} : { write: io.out }),
    ...(io.err === undefined ? {} : { fail: io.err }),
  }
  if (flags.mode === "data-migrate") return runDataMigrateCommand({ ...common, dryRun: flags.dryRun === true })
  return runDataStatusCommand(common)
}

export function formatServeDataLines(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const envResolved = resolveDataDir({ env })
  const layout = resolveDataLayout({ root, env })
  const source = envResolved.root === path.resolve(root) ? envResolved.source : "flag"
  const persistent = describeDataLayout(layout)
    .filter((entry) => entry.kind === "persistent" || entry.kind === "secret")
    .map((entry) => entry.key)
    .join(", ")
  return (
    `  data root: ${layout.root} (${source})\n` +
    `  data persistent: ${persistent}\n` +
    `  data cache: ${layout.cacheDir} (rebuildable; override CTRL_CACHE_DIR)\n` +
    `  data logs: ${layout.logsDir} (override CTRL_LOG_DIR)\n` +
    `  data tmp: ${layout.tmpDir} (ephemeral; override CTRL_TMP_DIR)\n` +
    `  data mount: ${path.basename(layout.root)} volume should cover ${layout.root}; see ctrl data status\n`
  )
}
