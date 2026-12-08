import { existsSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readMergeAuditEpoch } from "../src/memory/db.ts"
import {
  MERGE_AUDIT_BASE_BRANCH,
  MERGE_AUDIT_RECENT_WINDOW,
  MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX,
  countMergedWithoutAudit,
  recordMerge,
} from "../src/memory/merge-audit.ts"
import { git } from "../src/selfedit/git.ts"

const MERGED_BY = "manual_merge"

const UNKNOWN_BRANCH = "unknown"

const USAGE = [
  "backfill self-edit merge audit rows for merges that never went through the gate",
  "",
  "  node --experimental-strip-types scripts/backfill-merge-audit.mjs [options]",
  "",
  "  --home <dir>   agent home (default $CTRL_HOME/agents/$CTRL_AGENT, else ~/.ctrl/agents/scout)",
  "  --db <file>    memory.db (default <home>/memory.db)",
  "  --repo <dir>   git checkout to read merges from (default the current directory)",
  "  --base <ref>   branch the merges landed on (default main)",
  "  --dry-run      print the plan and write nothing (default)",
  "  --apply        back the database up, then write the missing rows",
  "  --help         print this text",
  "",
  "Rows are recorded as merged_by=manual_merge with verify_result left NULL: they were merged by hand and never verified by the gate.",
].join("\n")

function parseArgs(argv) {
  const opts = { apply: false, help: false, home: undefined, db: undefined, repo: undefined, base: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--apply") {
      opts.apply = true
      continue
    }
    if (arg === "--dry-run") {
      opts.apply = false
      continue
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true
      continue
    }
    if (arg === "--home" || arg === "--db" || arg === "--repo" || arg === "--base") {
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

function defaultHome() {
  const root = process.env.CTRL_HOME !== undefined && process.env.CTRL_HOME !== "" ? process.env.CTRL_HOME : join(homedir(), ".ctrl")
  const agent = process.env.CTRL_AGENT !== undefined && process.env.CTRL_AGENT !== "" ? process.env.CTRL_AGENT : "scout"
  return join(root, "agents", agent)
}

function stampOf(when) {
  const iso = when.toISOString()
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`
}

function dayOf(when) {
  return when.toISOString().slice(0, 10)
}

function sqlPath(file) {
  return `'${file.split("'").join("''")}'`
}

async function mergeEntries(repo, base) {
  const result = await git(repo, ["log", "--merges", "--format=%H %ct %s", base])
  if (!result.ok) throw new Error(`git log ${base} failed: ${result.stderr.trim()}`)
  const entries = []
  for (const line of result.stdout.split("\n")) {
    const row = line.trim()
    if (row === "") continue
    const parsed = row.match(/^([0-9a-f]{40,64}) (\d+) (.*)$/)
    if (parsed === null) continue
    entries.push({ sha: parsed[1].toLowerCase(), committedAt: Number.parseInt(parsed[2], 10), subject: parsed[3] })
  }
  return entries
}

function reasonOf(when) {
  return `backfilled on ${dayOf(when)}: merged by hand before the gate was enforced`
}

function inputOf(entry, when) {
  return {
    mergedSha: entry.sha,
    proposalId: `backfill-${entry.sha.slice(0, 12)}`,
    branch: UNKNOWN_BRANCH,
    mergedAt: new Date(entry.committedAt * 1000).toISOString(),
    mergedBy: MERGED_BY,
    reason: reasonOf(when),
    verifyResult: null,
  }
}

async function planBackfill(db, repo, base, when) {
  const epoch = readMergeAuditEpoch(db)
  const entries = await mergeEntries(repo, base)
  const covered = entries.filter((entry) => epoch === undefined || !Number.isFinite(entry.committedAt) || entry.committedAt >= epoch)
  const selfEdit = covered.filter((entry) => entry.subject.startsWith(MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX))
  const frame = selfEdit.slice(0, MERGE_AUDIT_RECENT_WINDOW)
  const audited = new Set(db.prepare("SELECT merged_sha FROM self_merge_audit").all().map((row) => String(row.merged_sha).toLowerCase()))
  const missing = selfEdit.filter((entry) => !audited.has(entry.sha))
  const frameMissing = frame.filter((entry) => !audited.has(entry.sha))
  return {
    epoch: epoch ?? null,
    merges: entries.length,
    covered: covered.length,
    selfEdit: selfEdit.length,
    frame: frame.length,
    frameUnaudited: frameMissing.length,
    missing: missing.map((entry) => ({ ...inputOf(entry, when), subject: entry.subject })),
  }
}

function backupDatabase(db, dbPath, when) {
  const backup = `${dbPath}.bak-merge-audit-backfill-${stampOf(when)}`
  db.exec(`VACUUM INTO ${sqlPath(backup)}`)
  if (!existsSync(backup)) throw new Error(`backup did not land at ${backup}`)
  return { backup, bytes: statSync(backup).size }
}

function applyPlan(db, dbPath, plan, when) {
  const { backup, bytes } = backupDatabase(db, dbPath, when)
  const auditPath = `${dbPath}.merge-audit-backfill-${stampOf(when)}.json`
  const before = db.prepare("SELECT COUNT(*) AS rows FROM self_merge_audit").get()
  db.exec("BEGIN IMMEDIATE")
  try {
    for (const item of plan.missing) {
      recordMerge(db, {
        mergedSha: item.mergedSha,
        proposalId: item.proposalId,
        branch: item.branch,
        mergedAt: item.mergedAt,
        mergedBy: item.mergedBy,
        reason: item.reason,
        verifyResult: item.verifyResult,
      })
    }
    db.exec("COMMIT")
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
  const after = db.prepare("SELECT COUNT(*) AS rows FROM self_merge_audit").get()
  const written = Number(after.rows) - Number(before.rows)
  const audit = {
    database: dbPath,
    backup,
    backupBytes: bytes,
    ranAt: when.toISOString(),
    epoch: plan.epoch,
    merges: plan.merges,
    covered: plan.covered,
    selfEdit: plan.selfEdit,
    frame: plan.frame,
    rowsBefore: Number(before.rows),
    rowsAfter: Number(after.rows),
    written,
    recorded: plan.missing,
  }
  writeFileSync(auditPath, `${JSON.stringify(audit, null, 2)}\n`)
  return { backup, backupBytes: bytes, auditPath, written, rowsBefore: Number(before.rows), rowsAfter: Number(after.rows) }
}

function byKindOf(db) {
  return db.prepare("SELECT merged_by, COUNT(*) AS rows FROM self_merge_audit GROUP BY merged_by ORDER BY merged_by").all()
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const home = opts.home ?? defaultHome()
  const dbPath = opts.db ?? join(home, "memory.db")
  const repo = opts.repo ?? process.cwd()
  const base = opts.base ?? MERGE_AUDIT_BASE_BRANCH
  if (!existsSync(dbPath)) throw new Error(`no database at ${dbPath}`)
  const when = new Date()
  const db = new DatabaseSync(dbPath, opts.apply ? {} : { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    const plan = await planBackfill(db, repo, base, when)
    const countsBefore = await countMergedWithoutAudit(db, { repo, base })
    const written = opts.apply && plan.missing.length > 0 ? applyPlan(db, dbPath, plan, when) : undefined
    const countsAfter = written === undefined ? countsBefore : await countMergedWithoutAudit(db, { repo, base })
    const report = {
      database: dbPath,
      repo,
      base,
      apply: opts.apply,
      epoch: plan.epoch,
      epochAt: plan.epoch === null ? null : new Date(plan.epoch * 1000).toISOString(),
      merges: plan.merges,
      covered: plan.covered,
      selfEdit: plan.selfEdit,
      frame: plan.frame,
      frameUnaudited: written === undefined ? plan.frameUnaudited : countsAfter.selfEditWindow.unaudited,
      missing: plan.missing,
      missingCount: plan.missing.length,
      written: written?.written ?? 0,
      rowsBefore: written?.rowsBefore,
      rowsAfter: written?.rowsAfter,
      countsBefore,
      countsAfter,
      byKind: byKindOf(db),
      backup: written?.backup,
      backupBytes: written?.backupBytes,
      audit: written?.auditPath,
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!opts.apply) {
      process.stdout.write(`\ndry run: ${plan.missing.length} audit row(s) would be written, re-run with --apply to write them\n`)
    } else if (written === undefined) {
      process.stdout.write("\nnothing to write: every self-edit merge after the epoch is already audited\n")
    } else {
      process.stdout.write(`\nwrote ${written.written} row(s)\nbackup: ${written.backup}\naudit: ${written.auditPath}\n`)
    }
  } finally {
    db.close()
  }
}

try {
  await main()
} catch (error) {
  process.stderr.write(`ctrl: backfill-merge-audit failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
