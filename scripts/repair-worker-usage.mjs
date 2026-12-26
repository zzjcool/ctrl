import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { jobPaths } from "../src/jobs/store.ts"
import { parseWorkerUsage } from "../src/jobs/usage.ts"

const KIND = "worker"

const ROW_COLUMNS = "id, ts, job_id, prompt_tokens, completion_tokens, cached_tokens"

const USAGE = [
  "repair historical worker usage rows from the job logs they were imported from",
  "",
  "  node --experimental-strip-types scripts/repair-worker-usage.mjs [options]",
  "",
  "  --home <dir>   agent home (default $CTRL_DATA_DIR/agents/$CTRL_AGENT, else ~/.ctrl/agents/scout)",
  "  --db <file>    memory.db (default <home>/memory.db)",
  "  --apply        write the corrections after backing the database up",
  "  --help         print this text",
  "",
  "Without --apply nothing is written: the script prints the plan and the totals.",
].join("\n")

function parseArgs(argv) {
  const opts = { apply: false, help: false, home: undefined, db: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--apply") {
      opts.apply = true
      continue
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true
      continue
    }
    if (arg === "--home" || arg === "--db") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
      opts[arg.slice(2)] = value
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return opts
}

function defaultRoot() {
  for (const key of ["CTRL_DATA_DIR", "CTRL_ROOT", "CTRL_HOME"]) {
    const value = process.env[key]
    if (value !== undefined && value.trim() !== "") return value
  }
  return join(homedir(), ".ctrl")
}

function defaultHome() {
  const root = defaultRoot()
  const agent = process.env.CTRL_AGENT !== undefined && process.env.CTRL_AGENT !== "" ? process.env.CTRL_AGENT : "scout"
  return join(root, "agents", agent)
}

function stampOf(when) {
  const iso = when.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`
}

function sqlPath(file) {
  return `'${file.split("'").join("''")}'`
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0
}

function hitRate(prompt, cached) {
  return prompt === 0 ? 0 : Math.round((cached / prompt) * 10_000) / 10_000
}

function sameUsage(left, right) {
  return (
    left.promptTokens === right.promptTokens &&
    left.completionTokens === right.completionTokens &&
    left.cachedTokens === right.cachedTokens
  )
}

function planRows(db, home) {
  const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM usage WHERE kind = ? ORDER BY ts, id`).all(KIND)
  const duplicated = new Set(
    db
      .prepare("SELECT job_id FROM usage WHERE kind = ? AND job_id IS NOT NULL GROUP BY job_id HAVING COUNT(*) > 1")
      .all(KIND)
      .map((row) => String(row.job_id)),
  )
  const changes = []
  const unchanged = []
  const skipped = []
  for (const row of rows) {
    const id = String(row.id)
    const jobId = typeof row.job_id === "string" ? row.job_id : ""
    const before = {
      promptTokens: number(row.prompt_tokens),
      completionTokens: number(row.completion_tokens),
      cachedTokens: number(row.cached_tokens),
    }
    if (jobId === "") {
      skipped.push({ id, ts: row.ts, why: "no job_id" })
      continue
    }
    if (duplicated.has(jobId)) {
      skipped.push({ id, ts: row.ts, jobId, why: "several usage rows for one job" })
      continue
    }
    let logPath
    try {
      logPath = jobPaths(home, jobId).logPath
    } catch {
      skipped.push({ id, ts: row.ts, jobId, why: "not a job id" })
      continue
    }
    if (!existsSync(logPath)) {
      skipped.push({ id, ts: row.ts, jobId, log: logPath, why: "job log is gone" })
      continue
    }
    const after = parseWorkerUsage(readFileSync(logPath, "utf8"))
    if (after === undefined) {
      skipped.push({ id, ts: row.ts, jobId, log: logPath, why: "no usage in the job log" })
      continue
    }
    const repaired = {
      promptTokens: after.promptTokens,
      completionTokens: after.completionTokens,
      cachedTokens: after.cachedTokens,
    }
    if (repaired.cachedTokens !== before.cachedTokens) {
      skipped.push({
        id,
        ts: row.ts,
        jobId,
        log: logPath,
        why: `cached_tokens would move ${before.cachedTokens} -> ${repaired.cachedTokens}`,
      })
      continue
    }
    if (sameUsage(before, repaired)) {
      unchanged.push({ id, jobId })
      continue
    }
    changes.push({ id, ts: row.ts, jobId, log: logPath, bytes: statSync(logPath).size, before, after: repaired })
  }
  return { rows: rows.length, changes, unchanged, skipped }
}

function totalsOf(db) {
  const row = db
    .prepare("SELECT COUNT(*) AS rows, SUM(prompt_tokens) AS prompt, SUM(cached_tokens) AS cached FROM usage WHERE kind = ?")
    .get(KIND)
  const bad = db.prepare("SELECT COUNT(*) AS rows FROM usage WHERE kind = ? AND cached_tokens > prompt_tokens").get(KIND)
  const prompt = number(row.prompt)
  const cached = number(row.cached)
  return { rows: number(row.rows), promptTokens: prompt, cachedTokens: cached, hitRate: hitRate(prompt, cached), overHundred: number(bad.rows) }
}

function backupDatabase(db, dbPath, when) {
  const backup = `${dbPath}.bak-usage-repair-${stampOf(when)}`
  db.exec(`VACUUM INTO ${sqlPath(backup)}`)
  if (!existsSync(backup)) throw new Error(`backup did not land at ${backup}`)
  return { backup, bytes: statSync(backup).size }
}

function applyChanges(db, dbPath, plan, when) {
  const { backup, bytes } = backupDatabase(db, dbPath, when)
  const auditPath = `${dbPath}.usage-repair-${stampOf(when)}.json`
  const update = db.prepare(
    "UPDATE usage SET prompt_tokens = ?, completion_tokens = ?, cached_tokens = ? WHERE id = ? AND kind = ?",
  )
  db.exec("BEGIN IMMEDIATE")
  try {
    for (const item of plan.changes) {
      update.run(item.after.promptTokens, item.after.completionTokens, item.after.cachedTokens, item.id, KIND)
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  const audit = {
    kind: KIND,
    database: dbPath,
    backup,
    backupBytes: bytes,
    ranAt: when.toISOString(),
    rows: plan.rows,
    changed: plan.changes,
    unchanged: plan.unchanged.length,
    skipped: plan.skipped,
    totalsAfter: totalsOf(db),
  }
  writeFileSync(auditPath, `${JSON.stringify(audit, null, 2)}\n`)
  return { backup, backupBytes: bytes, auditPath }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const home = opts.home ?? defaultHome()
  const dbPath = opts.db ?? join(home, "memory.db")
  if (!existsSync(dbPath)) throw new Error(`no database at ${dbPath}`)
  const when = new Date()
  const db = new DatabaseSync(dbPath, opts.apply ? {} : { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    const before = totalsOf(db)
    const plan = planRows(db, home)
    const written = opts.apply && plan.changes.length > 0 ? applyChanges(db, dbPath, plan, when) : undefined
    const report = {
      database: dbPath,
      home,
      apply: opts.apply,
      rows: plan.rows,
      changed: plan.changes.map((item) => ({
        id: item.id,
        ts: item.ts,
        jobId: item.jobId,
        bytes: item.bytes,
        before: item.before,
        after: item.after,
      })),
      unchanged: plan.unchanged.length,
      skipped: plan.skipped,
      totalsBefore: before,
      totalsAfter: written === undefined ? undefined : totalsOf(db),
      backup: written?.backup,
      backupBytes: written?.backupBytes,
      audit: written?.auditPath,
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!opts.apply) {
      process.stdout.write(`\ndry run: ${plan.changes.length} row(s) would be corrected, re-run with --apply to write them\n`)
    } else if (written === undefined) {
      process.stdout.write("\nnothing to correct: every worker row already matches its job log\n")
    } else {
      process.stdout.write(`\nbackup: ${written.backup}\naudit: ${written.auditPath}\n`)
    }
  } finally {
    db.close()
  }
}

try {
  main()
} catch (error) {
  process.stderr.write(`ctrl: repair-worker-usage failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
