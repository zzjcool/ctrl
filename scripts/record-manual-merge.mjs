import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { MERGE_AUDIT_BASE_BRANCH, countMergedWithoutAudit } from "../src/memory/merge-audit.ts"
import { MANUAL_VERIFY_EXAMPLE, recordManualMerge, verifyProblem } from "../src/memory/manual-merge.ts"

const USAGE = [
  "record a hand-made git merge in the self_merge_audit table",
  "",
  "  node --experimental-strip-types scripts/record-manual-merge.mjs --verify \"<gate results>\" [options]",
  "",
  "  --verify <text>  the gate results you actually ran (required), for example",
  `                   --verify "${MANUAL_VERIFY_EXAMPLE}"`,
  "  --sha <ref>      the merge commit to record (default HEAD)",
  "  --branch <name>  the merged branch, when git cannot derive it from the merge commit",
  "  --repo <dir>     the git checkout the merge landed in (default the current directory)",
  "  --base <ref>     the branch the merge landed on (default main)",
  "  --db <file>      memory.db (default <home>/memory.db)",
  "  --home <dir>     agent home (default $CTRL_ROOT/agents/$CTRL_AGENT, else ~/.ctrl/agents/main)",
  "  --help           print this text",
  "",
  "A merge is only recorded when --verify carries real gate output: a bare verdict such as",
  "unverified, unknown or fake is refused, because an audit row without a result is no audit.",
].join("\n")

const VALUE_FLAGS = new Set(["sha", "branch", "repo", "base", "db", "home", "verify"])

function parseArgs(argv) {
  const opts = { help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--help" || arg === "-h") {
      opts.help = true
      continue
    }
    if (!arg.startsWith("--")) throw new Error(`unknown argument: ${arg}`)
    const name = arg.slice(2)
    if (!VALUE_FLAGS.has(name)) throw new Error(`unknown argument: ${arg}`)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
    opts[name] = value
    index += 1
  }
  return opts
}

function rootOf() {
  const explicit = process.env.CTRL_ROOT?.trim() ?? ""
  return explicit === "" ? join(homedir(), ".ctrl") : explicit
}

function defaultHome() {
  const agent = process.env.CTRL_AGENT !== undefined && process.env.CTRL_AGENT !== "" ? process.env.CTRL_AGENT : "main"
  return join(rootOf(), "agents", agent)
}

function shortSha(sha) {
  return sha.slice(0, 12)
}

function storedVerify(record) {
  return record.verifyResult === undefined ? "NULL" : record.verifyResult
}

function recordedLines(result) {
  return [
    `recorded ${shortSha(result.sha)} merged_by=${result.mergedBy} branch=${result.branch}`,
    `  merged_at ${result.mergedAt}`,
    `  proposal  ${result.proposalId}`,
    `  verify    ${result.requested}`,
  ]
}

function conflictLines(result) {
  const lines = [
    `already recorded ${shortSha(result.sha)}: the table keeps its first row, nothing was written`,
    `  stored verify ${storedVerify(result.record)}`,
  ]
  if (result.record.verifyResult !== result.requested) {
    lines.push(`  --verify ${result.requested} was not stored; a merge audit row never gets overwritten`)
  }
  return lines
}

function windowLines(counts) {
  return [
    `self-edit window ${counts.selfEditWindow.n} merges, unaudited ${counts.selfEditWindow.unaudited}`,
    `recent window    ${counts.recentWindow.n} merges, unaudited ${counts.recentWindow.n - counts.recentWindow.audited}`,
    `history          ${counts.totalMerges} merges, unaudited ${counts.unaudited}`,
  ]
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const problem = verifyProblem(opts.verify)
  if (problem !== undefined) throw new Error(problem)
  const repo = opts.repo ?? process.cwd()
  const base = opts.base ?? MERGE_AUDIT_BASE_BRANCH
  const dbPath = opts.db ?? join(opts.home ?? defaultHome(), "memory.db")
  if (!existsSync(dbPath)) throw new Error(`no database at ${dbPath}`)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    const result = await recordManualMerge(db, { repo, sha: opts.sha, verify: opts.verify, branch: opts.branch })
    const counts = await countMergedWithoutAudit(db, { repo, base })
    const lines = result.created ? recordedLines(result) : conflictLines(result)
    process.stdout.write(`${lines.concat(windowLines(counts)).join("\n")}\n`)
  } finally {
    db.close()
  }
}

try {
  await main()
} catch (error) {
  process.stderr.write(`ctrl: record-manual-merge failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
