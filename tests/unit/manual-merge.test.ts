import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { MERGE_AUDIT_TABLE, countMergedWithoutAudit, mergeAuditFor } from "../../src/memory/merge-audit.ts"
import {
  MANUAL_MERGED_BY,
  MANUAL_VERIFY_EXAMPLE,
  manualProposalId,
  recordManualMerge,
  verifyProblem,
} from "../../src/memory/manual-merge.ts"
import { git } from "../../src/selfedit/git.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SCRIPT = path.join(repoRoot, "scripts", "record-manual-merge.mjs")

const GREEN = "typecheck=ok unit=3762/0 contract=107/0 e2e=47/0"

const dirs: string[] = []

const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function mustGit(repo: string, args: string[]): Promise<string> {
  const result = await git(repo, args)
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

interface TempDb {
  db: DatabaseSync
  file: string
}

async function makeDb(): Promise<TempDb> {
  const home = await scratch("ctrl-manual-merge-home-")
  const file = memoryDbPath(home)
  const db = openMemoryDb(file)
  dbs.push(db)
  return { db, file }
}

interface ManualMergeRepo {
  repo: string
  mergeSha: string
  branch: string
}

async function makeManualMergeRepo(): Promise<ManualMergeRepo> {
  const repo = await scratch("ctrl-manual-merge-repo-")
  const branch = "self/manual-demo"
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "manual@example.com"])
  await mustGit(repo, ["config", "user.name", "manual"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, "feature.txt"), "feature\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "feature"])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "--no-ff", branch, "-m", `self-edit: merge ${branch}`])
  const mergeSha = (await mustGit(repo, ["rev-parse", "HEAD"])).trim()
  return { repo, mergeSha, branch }
}

function rowCount(db: DatabaseSync): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${MERGE_AUDIT_TABLE}`).get() as { n?: unknown }
  return Number(row.n)
}

function runScript(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", SCRIPT, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test("verifyProblem refuses a missing verdict and every stand-in for one", () => {
  assert.match(verifyProblem(undefined) ?? "", /needs --verify/u)
  assert.match(verifyProblem("   ") ?? "", /needs --verify/u)
  assert.match(verifyProblem("unverified") ?? "", /is not gate=result/u)
  assert.match(verifyProblem("fake") ?? "", /is not gate=result/u)
  assert.match(verifyProblem("unit=unknown") ?? "", /carries no result/u)
  assert.equal(verifyProblem(GREEN), undefined)
  assert.equal(verifyProblem(MANUAL_VERIFY_EXAMPLE), undefined)
  assert.equal(verifyProblem("typecheck=ok"), undefined)
  assert.equal(verifyProblem("unit=3762/0 contract=107/0"), undefined)
})

test("a manual merge is recorded with the real verify summary, not NULL", async () => {
  const { db } = await makeDb()
  const fixture = await makeManualMergeRepo()
  const before = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(before.selfEditWindow.n, 1)
  assert.equal(before.selfEditWindow.unaudited, 1)

  const result = await recordManualMerge(db, { repo: fixture.repo, verify: GREEN })
  assert.equal(result.created, true)
  assert.equal(result.sha, fixture.mergeSha)
  assert.equal(result.sha.length, 40)
  assert.equal(result.branch, fixture.branch)
  assert.equal(result.mergedBy, MANUAL_MERGED_BY)
  assert.equal(result.proposalId, manualProposalId(fixture.mergeSha))
  assert.equal(result.proposalId, `manual-${fixture.mergeSha.slice(0, 12)}`)

  const stored = mergeAuditFor(db, fixture.mergeSha)
  assert.equal(stored?.verifyResult, GREEN)
  assert.notEqual(stored?.verifyResult, undefined)
  assert.equal(stored?.mergedBy, "manual_merge")
  assert.equal(stored?.revertedAt, undefined)
  assert.equal(Number.isNaN(Date.parse(stored?.mergedAt ?? "")), false)
  assert.equal(stored?.mergedAt.endsWith("Z"), true)

  const after = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(after.selfEditWindow.unaudited, 0)
  assert.equal(after.selfEditWindow.audited, 1)
  assert.equal(after.selfEditAudited, 1)
  assert.equal(after.recentWindow.audited, 1)
})

test("a short sha is resolved to the full one the window matches on", async () => {
  const { db } = await makeDb()
  const fixture = await makeManualMergeRepo()
  const result = await recordManualMerge(db, { repo: fixture.repo, sha: fixture.mergeSha.slice(0, 8), verify: GREEN })
  assert.equal(result.sha, fixture.mergeSha)
  const stored = mergeAuditFor(db, fixture.mergeSha)
  assert.equal(stored?.mergedSha, fixture.mergeSha)
  assert.equal(mergeAuditFor(db, fixture.mergeSha.slice(0, 8)), undefined)
  assert.equal((await countMergedWithoutAudit(db, { repo: fixture.repo })).selfEditWindow.unaudited, 0)
})

test("recording the same merge twice keeps one row and never rewrites it", async () => {
  const { db } = await makeDb()
  const fixture = await makeManualMergeRepo()
  const first = await recordManualMerge(db, { repo: fixture.repo, verify: GREEN })
  assert.equal(first.created, true)
  const second = await recordManualMerge(db, { repo: fixture.repo, verify: "typecheck=ok" })
  assert.equal(second.created, false)
  assert.equal(second.record.verifyResult, GREEN)
  assert.equal(second.record.proposalId, first.proposalId)
  assert.equal(rowCount(db), 1)
})

test("a merge with no self-edit subject is recorded under an honest branch name", async () => {
  const { db } = await makeDb()
  const repo = await scratch("ctrl-manual-merge-plain-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "manual@example.com"])
  await mustGit(repo, ["config", "user.name", "manual"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  const result = await recordManualMerge(db, { repo, verify: GREEN })
  assert.equal(result.branch, "unknown")
  assert.equal(mergeAuditFor(db, result.sha)?.verifyResult, GREEN)
  const named = await recordManualMerge(db, { repo, sha: "HEAD", verify: GREEN, branch: "main" })
  assert.equal(named.created, false)
  assert.equal(named.record.branch, "unknown")
})

test("the script refuses to record without --verify, and refuses a stand-in value", async () => {
  const { db, file } = await makeDb()
  const fixture = await makeManualMergeRepo()
  const missing = runScript(["--repo", fixture.repo, "--db", file])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /needs --verify/u)
  assert.match(missing.stderr, new RegExp(MANUAL_VERIFY_EXAMPLE.replace(/[/]/gu, "\\/"), "u"))
  assert.equal(rowCount(db), 0)

  const standIn = runScript(["--repo", fixture.repo, "--db", file, "--verify", "unverified"])
  assert.notEqual(standIn.status, 0)
  assert.match(standIn.stderr, /is not gate=result/u)

  const judged = runScript(["--repo", fixture.repo, "--db", file, "--verify", "unit=unknown"])
  assert.notEqual(judged.status, 0)
  assert.match(judged.stderr, /carries no result/u)
  assert.equal(rowCount(db), 0)
})

test("the script records a real gate summary and the unaudited window drops", async () => {
  const { db, file } = await makeDb()
  const fixture = await makeManualMergeRepo()
  const wrote = runScript(["--repo", fixture.repo, "--db", file, "--verify", GREEN])
  assert.equal(wrote.status, 0, wrote.stderr)
  assert.match(wrote.stdout, /recorded [0-9a-f]{12} merged_by=manual_merge/u)
  assert.match(wrote.stdout, /verify\s+typecheck=ok/u)
  assert.match(wrote.stdout, /self-edit window 1 merges, unaudited 0/u)
  assert.equal(mergeAuditFor(db, fixture.mergeSha)?.verifyResult, GREEN)

  const again = runScript(["--repo", fixture.repo, "--db", file, "--verify", "typecheck=ok", "--sha", "HEAD"])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /already recorded/u)
  assert.match(again.stdout, new RegExp(`stored verify ${GREEN}`, "u"))
  assert.equal(rowCount(db), 1)
})
