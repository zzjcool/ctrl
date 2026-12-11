import { existsSync } from "node:fs"
import { join } from "node:path"
import { AGENT_FILENAME } from "../server/agents.ts"
import { utcStamp } from "../shared/strings.ts"

export const BACKUPS_DIR = "backups"

export const DURABLE_DIR = "durable"

export const SESSIONS_DIR = "sessions"

export const MEDIA_DIR = "media"

export const EVENTS_FILENAME = "events.jsonl"

export const ARCHIVE_SUFFIX = ".tar.gz"

export const SETTINGS_FILES: readonly string[] = ["config.json"]

export const SQLITE_FILES: readonly string[] = ["memory.db", "store.sqlite"]

export const BACKUP_ENTRIES: readonly string[] = [
  AGENT_FILENAME,
  SESSIONS_DIR,
  MEDIA_DIR,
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
