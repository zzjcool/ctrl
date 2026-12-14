import { existsSync } from "node:fs"
import { join } from "node:path"
import { AGENTS_MD_FILE } from "../memory/agents-md.ts"
import { AGENTS_MD_HISTORY_DIR } from "../memory/agents-md-promote.ts"
import { PROFILE_FILENAME, PROFILE_HISTORY_DIR } from "../memory/profile.ts"
import { AGENT_FILENAME } from "../server/agents.ts"
import { utcStamp } from "../shared/strings.ts"

export const BACKUPS_DIR = "backups"

export const DURABLE_DIR = "durable"

export const SESSIONS_DIR = "sessions"

export const MEDIA_DIR = "media"

export const FOCUS_SESSIONS_DIR = "focus"

export const FOCUS_RUNTIME_FILES: readonly string[] = ["focus-runtime.sock", "focus-runtime.pid"]

export const EVENTS_FILENAME = "events.jsonl"

export const ARCHIVE_SUFFIX = ".tar.gz"

export const SETTINGS_FILES: readonly string[] = ["config.json"]

export const SQLITE_FILES: readonly string[] = ["memory.db", "store.sqlite"]

export const PROFILE_ENTRIES: readonly string[] = [PROFILE_FILENAME, PROFILE_HISTORY_DIR]

export const AGENTS_MD_ENTRIES: readonly string[] = [AGENTS_MD_FILE, AGENTS_MD_HISTORY_DIR]

export const BACKUP_ENTRIES: readonly string[] = [
  AGENT_FILENAME,
  ...PROFILE_ENTRIES,
  ...AGENTS_MD_ENTRIES,
  SESSIONS_DIR,
  MEDIA_DIR,
  FOCUS_SESSIONS_DIR,
  ...SETTINGS_FILES,
  ...SQLITE_FILES,
]

export function backupDir(root: string): string {
  return join(root, BACKUPS_DIR)
}

export function defaultArchivePath(root: string, agent: string, now: Date): string {
  const base = join(backupDir(root), `${agent}-${utcStamp(now)}`)
  let candidate = `${base}${ARCHIVE_SUFFIX}`
  for (let n = 2; existsSync(candidate); n += 1) candidate = `${base}-${n}${ARCHIVE_SUFFIX}`
  return candidate
}

export function presentEntries(home: string): string[] {
  return BACKUP_ENTRIES.filter((name) => existsSync(join(home, name)))
}

export function isBackupEntry(top: string): boolean {
  return BACKUP_ENTRIES.includes(top)
}

export function isRuntimeTempName(name: string): boolean {
  const base = name.split("/").pop() ?? name
  return base === "lock" || FOCUS_RUNTIME_FILES.includes(base)
}
