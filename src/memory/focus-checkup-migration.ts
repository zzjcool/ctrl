import type { MemoryDb } from "./store-sqlite.ts"

const SYSTEM_CHECKUP_PREFIX = "体检异常: "
const SYSTEM_CHECKUP_SINCE_KEY = "diagnostics_checkup_since"
const SYSTEM_CHECKUP_EVIDENCE_DAY = /self-check (\d{4}-\d{2}-\d{2})/u
const SYSTEM_CHECKUP_KEY_DAY = /(\d{4}-\d{2}-\d{2})$/u
const SYSTEM_CHECKUP_STAMP_DAY = /^(\d{4}-\d{2}-\d{2})/u

function tableColumnsOf(db: MemoryDb, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String((row as Record<string, unknown>).name ?? ""))
    .filter((name) => name !== "")
}

function readMetaValue(db: MemoryDb, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
  if (row === undefined) return undefined
  const value = row.value
  return typeof value === "string" ? value : value === null ? undefined : String(value)
}

function writeMetaValue(db: MemoryDb, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(key, value)
}

function systemCheckupMetricOf(text: string): string | undefined {
  if (!text.startsWith(SYSTEM_CHECKUP_PREFIX)) return undefined
  const metric = text.slice(SYSTEM_CHECKUP_PREFIX.length).trim().split(/\s+/u)[0] ?? ""
  return metric === "" ? undefined : metric
}

function systemCheckupDayOf(row: Record<string, unknown>): string | null {
  const evidence = typeof row.evidence === "string" ? row.evidence : ""
  const fromEvidence = SYSTEM_CHECKUP_EVIDENCE_DAY.exec(evidence)
  if (fromEvidence !== null) return fromEvidence[1] ?? null
  const key = typeof row.key === "string" ? row.key : ""
  const fromKey = SYSTEM_CHECKUP_KEY_DAY.exec(key)
  if (fromKey !== null) return fromKey[1] ?? null
  const updated = typeof row.updated_at === "string" ? row.updated_at : ""
  const fromUpdated = SYSTEM_CHECKUP_STAMP_DAY.exec(updated)
  return fromUpdated === null ? null : (fromUpdated[1] ?? null)
}

function readSystemCheckupSince(db: MemoryDb): Record<string, string> {
  try {
    const raw = readMetaValue(db, SYSTEM_CHECKUP_SINCE_KEY)
    if (raw === undefined) return {}
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const map: Record<string, string> = {}
    for (const [metric, day] of Object.entries(parsed)) {
      if (metric !== "" && typeof day === "string" && day !== "") map[metric] = day
    }
    return map
  } catch {
    return {}
  }
}

export function migrateDropSystemCheckupFocuses(db: MemoryDb): void {
  const metaColumns = tableColumnsOf(db, "meta")
  const writableMeta = metaColumns.includes("key") && metaColumns.includes("value")
  const since = writableMeta ? readSystemCheckupSince(db) : {}
  let sinceChanged = false
  const deletedIds = new Set<string>()
  for (const table of ["focus", "focus_archive"]) {
    const columns = tableColumnsOf(db, table)
    if (columns.length === 0 || !columns.includes("text") || !columns.includes("source")) continue
    const selected = ["text", "source", "evidence", "key", "updated_at"].filter((name) => columns.includes(name))
    const hasId = columns.includes("id")
    if (hasId) selected.push("id")
    const rows = db
      .prepare(`SELECT rowid AS __rowid, ${selected.join(", ")} FROM ${table} WHERE source = 'heartbeat'`)
      .all() as Array<Record<string, unknown>>
    const rowids: Array<number | bigint> = []
    for (const row of rows) {
      if (row.source !== "heartbeat") continue
      const text = typeof row.text === "string" ? row.text : ""
      const metric = systemCheckupMetricOf(text)
      if (metric === undefined) continue
      const day = systemCheckupDayOf(row)
      if (day !== null && writableMeta) {
        const current = since[metric]
        if (current === undefined || day < current) {
          since[metric] = day
          sinceChanged = true
        }
      }
      const rowid = row.__rowid
      if (typeof rowid === "number" || typeof rowid === "bigint") rowids.push(rowid)
      if (hasId && typeof row.id === "string" && row.id !== "") deletedIds.add(row.id)
    }
    const remove = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
    for (const rowid of rowids) remove.run(rowid)
  }
  if (writableMeta && sinceChanged) writeMetaValue(db, SYSTEM_CHECKUP_SINCE_KEY, JSON.stringify(since))
  const questionColumns = tableColumnsOf(db, "questions")
  if (deletedIds.size > 0 && questionColumns.includes("focus_id")) {
    const removeQuestions = db.prepare("DELETE FROM questions WHERE focus_id = ?")
    for (const id of deletedIds) removeQuestions.run(id)
  }
}
function isSystemCheckupShape(row: Record<string, unknown>): boolean {
  const text = typeof row.text === "string" ? row.text.trim() : ""
  const metric = systemCheckupMetricOf(text)
  if (metric === undefined) return false
  if (text !== `${SYSTEM_CHECKUP_PREFIX}${metric} 超出阈值`) return false
  const title = typeof row.title === "string" ? row.title.trim() : ""
  return title === "" || title === `${SYSTEM_CHECKUP_PREFIX}${metric}`
}

export function migrateLegacyCheckupFocuses(db: MemoryDb): void {
  const metaColumns = tableColumnsOf(db, "meta")
  const writableMeta = metaColumns.includes("key") && metaColumns.includes("value")
  const since = writableMeta ? readSystemCheckupSince(db) : {}
  let sinceChanged = false
  const deletedIds = new Set<string>()
  for (const table of ["focus", "focus_archive"]) {
    const columns = tableColumnsOf(db, table)
    if (columns.length === 0 || !columns.includes("text")) continue
    const selected = ["text", "title", "evidence", "key", "updated_at"].filter((name) => columns.includes(name))
    const hasId = columns.includes("id")
    if (hasId) selected.push("id")
    const rows = db.prepare(`SELECT rowid AS __rowid, ${selected.join(", ")} FROM ${table}`).all() as Array<
      Record<string, unknown>
    >
    const rowids: Array<number | bigint> = []
    for (const row of rows) {
      if (!isSystemCheckupShape(row)) continue
      const text = typeof row.text === "string" ? row.text : ""
      const metric = systemCheckupMetricOf(text)
      const day = systemCheckupDayOf(row)
      if (metric !== undefined && day !== null && writableMeta) {
        const current = since[metric]
        if (current === undefined || day < current) {
          since[metric] = day
          sinceChanged = true
        }
      }
      const rowid = row.__rowid
      if (typeof rowid === "number" || typeof rowid === "bigint") rowids.push(rowid)
      if (hasId && typeof row.id === "string" && row.id !== "") deletedIds.add(row.id)
    }
    const remove = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`)
    for (const rowid of rowids) remove.run(rowid)
  }
  if (writableMeta && sinceChanged) writeMetaValue(db, SYSTEM_CHECKUP_SINCE_KEY, JSON.stringify(since))
  const questionColumns = tableColumnsOf(db, "questions")
  if (deletedIds.size > 0 && questionColumns.includes("focus_id")) {
    const removeQuestions = db.prepare("DELETE FROM questions WHERE focus_id = ?")
    for (const id of deletedIds) removeQuestions.run(id)
  }
}
