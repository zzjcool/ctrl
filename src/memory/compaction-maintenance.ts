import { readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

export const COMPACTION_RUN_KEEP = 200

export const COMPACTION_RUN_KEEP_MS = 30 * 24 * 60 * 60_000

export const MAX_PROFILE_HISTORY = 30

export const PROFILE_HISTORY_DIRNAME = "profile.history"

export const PROFILE_HISTORY_SUFFIX = ".md"

export function pruneCompactionRuns(db: DatabaseSync, now: Date = new Date()): number {
  let rows: Array<{ id: string; started_at: unknown }> = []
  try {
    rows = db
      .prepare("SELECT id, started_at FROM compaction_runs ORDER BY started_at DESC, id DESC")
      .all() as Array<{ id: string; started_at: unknown }>
  } catch {
    return 0
  }
  const stale = staleRunIds(rows, now)
  if (stale.length === 0) return 0
  const remove = db.prepare("DELETE FROM compaction_runs WHERE id = ?")
  let pruned = 0
  try {
    db.exec("SAVEPOINT compaction_prune_runs")
    for (const id of stale) pruned += Number(remove.run(id).changes ?? 0)
    db.exec("RELEASE compaction_prune_runs")
  } catch (error) {
    try {
      db.exec("ROLLBACK TO compaction_prune_runs")
      db.exec("RELEASE compaction_prune_runs")
    } catch {

    }
    throw error
  }
  return pruned
}

function staleRunIds(rows: Array<{ id: string; started_at: unknown }>, now: Date): string[] {
  if (rows.length <= 1) return []
  const newest = rows[0]?.id
  const cutoff = now.getTime() - COMPACTION_RUN_KEEP_MS
  const keep = new Set<string>()
  for (let index = 0; index < Math.min(rows.length, COMPACTION_RUN_KEEP); index += 1) {
    const id = rows[index]?.id
    if (typeof id === "string") keep.add(id)
  }
  for (const row of rows) {
    if (typeof row.id !== "string" || typeof row.started_at !== "string") continue
    const at = Date.parse(row.started_at)
    if (Number.isFinite(at) && at >= cutoff) keep.add(row.id)
  }
  return rows
    .map((row) => (typeof row.id === "string" ? row.id : ""))
    .filter((id) => id !== "" && id !== newest && !keep.has(id))
}

export function trimProfileHistory(agentHome: string, keep: number = MAX_PROFILE_HISTORY): string[] {
  const dir = join(agentHome, PROFILE_HISTORY_DIRNAME)
  let names: string[]
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(PROFILE_HISTORY_SUFFIX))
      .sort()
  } catch {
    return []
  }
  const limit = Math.max(1, Math.floor(keep))
  if (names.length <= limit) return []
  const newest = names[names.length - 1]
  const removed: string[] = []
  for (const name of names.slice(0, names.length - limit)) {
    if (name === newest) continue
    try {
      rmSync(join(dir, name), { force: true })
      removed.push(name)
    } catch {

    }
  }
  return removed
}
