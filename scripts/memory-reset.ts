import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolvePaths } from "../src/engine/log.ts"

export const MEMORY_TABLES: readonly string[] = [
  "memories",
  "memories_fts",
  "memory_edges",
  "memory_embeddings",
  "dream_runs",
  "compaction_runs",
  "memory_ops",
  "memory_proposals",
]

export const PRESERVED_TABLES: readonly string[] = [
  "focus",
  "focus_archive",
  "focus_conditions",
  "focus_events",
  "focus_state_events",
  "questions",
  "proposals",
  "usage",
  "jobs",
  "sops",
  "summaries",
  "events",
  "event_chunks",
  "events_fts",
  "meta",
  "self_edit_pending",
  "known_good_checkpoints",
]

export interface TableCount {
  name: string
  present: boolean
  rows: number
}

export interface ResetPlan {
  path: string
  exists: boolean
  memory: TableCount[]
  preserved: TableCount[]
}

export interface ResetReport {
  dryRun: boolean
  path: string
  backup: string | null
  cleared: TableCount[]
  preserved: TableCount[]
}

const DB_FILENAME = "memory.db"
const BACKUP_PREFIX = "memory.db.bak-"
const SERVER_WARNING = "before running this, stop the ctrl server (it keeps the db open)"

export function memoryDbFilePath(agentHome: string): string {
  return join(agentHome, DB_FILENAME)
}

function immutableUri(file: string): string {
  return `${pathToFileURL(file).href}?immutable=1`
}

function asCount(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0
  if (typeof value === "bigint") return Number(value)
  return 0
}

function tablePresent(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)
  return row !== undefined
}

function tableSql(db: DatabaseSync, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)
  const sql = row?.sql
  return typeof sql === "string" ? sql : ""
}

function countRows(db: DatabaseSync, name: string): number {
  try {
    return asCount(db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()?.n)
  } catch {
    return 0
  }
}

function describeTables(db: DatabaseSync, names: readonly string[]): TableCount[] {
  return names.map((name) => {
    const present = tablePresent(db, name)
    return { name, present, rows: present ? countRows(db, name) : 0 }
  })
}

function absentTables(names: readonly string[]): TableCount[] {
  return names.map((name) => ({ name, present: false, rows: 0 }))
}

export function readResetPlan(file: string): ResetPlan {
  if (!existsSync(file)) {
    return {
      path: file,
      exists: false,
      memory: absentTables(MEMORY_TABLES),
      preserved: absentTables(PRESERVED_TABLES),
    }
  }
  const copy = walAwareCopy(file)
  const db = new DatabaseSync(copy === undefined ? immutableUri(file) : copy.path, { readOnly: true })
  try {
    return {
      path: file,
      exists: true,
      memory: describeTables(db, MEMORY_TABLES),
      preserved: describeTables(db, PRESERVED_TABLES),
    }
  } finally {
    db.close()
    if (copy !== undefined) rmSync(copy.dir, { recursive: true, force: true })
  }
}

function walAwareCopy(file: string): { path: string; dir: string } | undefined {
  if (!existsSync(`${file}-wal`)) return undefined
  const dir = mkdtempSync(join(tmpdir(), "ctrl-memory-reset-read-"))
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${file}${suffix}`)) copyFileSync(`${file}${suffix}`, join(dir, `memory.db${suffix}`))
    }
    return { path: join(dir, "memory.db"), dir }
  } catch {
    rmSync(dir, { recursive: true, force: true })
    return undefined
  }
}

function planFrom(db: DatabaseSync, file: string): ResetPlan {
  return {
    path: file,
    exists: true,
    memory: describeTables(db, MEMORY_TABLES),
    preserved: describeTables(db, PRESERVED_TABLES),
  }
}

function sqlLiteral(value: string): string {
  return `'${value.split("'").join("''")}'`
}

function writeBackup(file: string, backup: string): void {
  const db = new DatabaseSync(file)
  try {
    db.exec(`VACUUM INTO ${sqlLiteral(backup)}`)
  } finally {
    db.close()
  }
}

function contentlessFts(db: DatabaseSync, name: string): boolean {
  const sql = tableSql(db, name)
  return /using\s+fts5/i.test(sql) && /content\s*=\s*(''|"")/.test(sql)
}

function clearTable(db: DatabaseSync, name: string): void {
  if (contentlessFts(db, name)) {
    db.exec(`INSERT INTO "${name}"("${name}") VALUES('delete-all')`)
    return
  }
  db.exec(`DELETE FROM "${name}"`)
}

function rollback(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK")
  } catch {
    return
  }
}

export function resetMemoryTables(options: { agentHome: string; now?: Date; dryRun?: boolean }): ResetReport {
  const file = memoryDbFilePath(options.agentHome)
  const now = options.now ?? new Date()
  const stamp = now.toISOString().replace(/[:.]/g, "-")
  const dryRun = options.dryRun === true
  const plan = readResetPlan(file)
  if (!plan.exists) {
    return {
      dryRun,
      path: file,
      backup: null,
      cleared: absentTables(MEMORY_TABLES),
      preserved: absentTables(PRESERVED_TABLES),
    }
  }
  if (dryRun) {
    return { dryRun: true, path: file, backup: null, cleared: plan.memory, preserved: plan.preserved }
  }
  const backup = join(dirname(file), `${BACKUP_PREFIX}${stamp}`)
  writeBackup(file, backup)
  const db = new DatabaseSync(file)
  let after: ResetPlan
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    db.exec("BEGIN IMMEDIATE")
    try {
      for (const table of describeTables(db, MEMORY_TABLES)) {
        if (!table.present) continue
        clearTable(db, table.name)
      }
      db.exec("COMMIT")
    } catch (error) {
      rollback(db)
      throw error
    }
    after = planFrom(db, file)
  } finally {
    db.close()
  }
  return { dryRun: false, path: file, backup, cleared: after.memory, preserved: after.preserved }
}

interface CliOptions {
  home: string | null
  agent: string | null
  dryRun: boolean
  json: boolean
  help: boolean
}

function usage(): string {
  return [
    "memory-reset: clear the memory tables of a ctrl agent home",
    "",
    "usage: node --experimental-strip-types scripts/memory-reset.ts [options]",
    "",
    "options:",
    "  --dry-run       report what would be cleared and write nothing",
    "  --home <dir>    agent home to reset (wins over --agent)",
    "  --agent <name>  agent whose home to reset (default: $CTRL_AGENT)",
    "  --json          print the reset report as json",
    "  --help          show this help",
    "",
    "one of --home, --agent or $CTRL_AGENT is required: without a target this used to",
    "report a clean run against the state root, which holds no memory database.",
  ].join("\n")
}

function resolveTargetHome(options: CliOptions): string {
  if (options.home !== null) return options.home
  const agent = options.agent ?? process.env.CTRL_AGENT
  if (agent === undefined || agent.trim() === "") {
    throw new Error("memory-reset needs a target: pass --home <agent home> or --agent <name>, or set CTRL_AGENT")
  }
  return join(resolvePaths().home, "agents", agent.trim())
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { home: null, agent: null, dryRun: false, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--dry-run") {
      options.dryRun = true
    } else if (arg === "--json") {
      options.json = true
    } else if (arg === "--help" || arg === "-h") {
      options.help = true
    } else if (arg === "--home") {
      const value = argv[index + 1]
      if (value === undefined) throw new Error("--home needs a directory")
      options.home = value
      index += 1
    } else if (arg.startsWith("--home=")) {
      options.home = arg.slice("--home=".length)
    } else if (arg === "--agent") {
      const value = argv[index + 1]
      if (value === undefined) throw new Error("--agent needs a name")
      options.agent = value
      index += 1
    } else if (arg.startsWith("--agent=")) {
      options.agent = arg.slice("--agent=".length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function formatTable(label: string, counts: TableCount[]): string[] {
  const lines = [`${label}:`]
  for (const count of counts) lines.push(`  ${count.name} ${count.present ? String(count.rows) : "absent"}`)
  return lines
}

function formatReport(report: ResetReport): string {
  const lines = [
    report.dryRun ? `dry run ${report.path}` : `reset ${report.path}`,
    `backup ${report.backup ?? "none"}`,
  ]
  lines.push(...formatTable(report.dryRun ? "memory tables (untouched)" : "memory tables (now empty)", report.cleared))
  lines.push(...formatTable("preserved tables (untouched)", report.preserved))
  if (report.dryRun) lines.push("nothing was written")
  return lines.join("\n")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function run(argv: string[]): number {
  try {
    const options = parseArgs(argv)
    if (options.help) {
      console.log(usage())
      return 0
    }
    const agentHome = resolveTargetHome(options)
    const file = memoryDbFilePath(agentHome)
    if (!existsSync(file)) {
      throw new Error(`no memory database at ${file}: check the target before clearing anything`)
    }
    if (!options.dryRun) {
      const warning = `warning: ${SERVER_WARNING}`
      if (options.json) console.error(warning)
      else console.log(warning)
    }
    const report = resetMemoryTables({ agentHome, dryRun: options.dryRun })
    console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
    return 0
  } catch (error) {
    console.error(`memory-reset failed: ${errorMessage(error)}`)
    return 1
  }
}

const entry = process.argv[1]
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  process.exitCode = run(process.argv.slice(2))
}
