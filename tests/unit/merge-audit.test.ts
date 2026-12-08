import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import {
  META_MERGE_AUDIT_EPOCH,
  memoryDbPath,
  openMemoryDb,
  readMergeAuditEpoch,
  schemaVersion,
  stampMergeAuditEpoch,
} from "../../src/memory/db.ts"
import {
  MERGE_AUDIT_RECENT_WINDOW,
  MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX,
  MERGE_AUDIT_TABLE,
  countMergedWithoutAudit,
  markBranchDeleted,
  mergeAuditFor,
  recordMerge,
} from "../../src/memory/merge-audit.ts"
import { git, hardenedGitArgs, runCommand } from "../../src/selfedit/git.ts"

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

async function mustGitAt(repo: string, args: string[], date: string): Promise<string> {
  const result = await runCommand("git", hardenedGitArgs(args), {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  })
  assert.equal(result.ok, true, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-merge-audit-home-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

interface ThreeStateRepo {
  repo: string
  mergedSha: string
  mergedBranchTip: string
}

async function makeThreeStateRepo(): Promise<ThreeStateRepo> {
  const repo = await scratch("ctrl-merge-audit-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "audit@example.com"])
  await mustGit(repo, ["config", "user.name", "audit"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])

  await mustGit(repo, ["checkout", "-q", "-b", "self/merged"])
  await writeFile(path.join(repo, "merged.txt"), "merged\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "merged work"])
  const mergedBranchTip = (await mustGit(repo, ["rev-parse", "HEAD"])).trim()

  await mustGit(repo, ["checkout", "-q", "-b", "self/empty", "main"])

  await mustGit(repo, ["checkout", "-q", "-b", "self/unmerged", "main"])
  await writeFile(path.join(repo, "pending.txt"), "pending\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "pending work"])

  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "--no-ff", "self/merged", "-q", "-m", MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + "self/merged"])
  const mergedSha = (await mustGit(repo, ["rev-parse", "HEAD"])).trim()

  await mustGit(repo, ["checkout", "-q", "-b", "other/landed", "main"])
  await writeFile(path.join(repo, "other.txt"), "other\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "other work"])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "--no-ff", "other/landed", "-q", "-m", "merge other/landed"])

  return { repo, mergedSha, mergedBranchTip }
}

interface MergeHistoryRepo {
  repo: string
  mergeShas: string[]
  branches: string[]
}

async function makeMergeHistoryRepo(count: number): Promise<MergeHistoryRepo> {
  const repo = await scratch("ctrl-merge-audit-history-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "audit@example.com"])
  await mustGit(repo, ["config", "user.name", "audit"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  const mergeShas: string[] = []
  const branches: string[] = []
  for (let index = 1; index <= count; index += 1) {
    const branch = `self/h${index}`
    await mustGit(repo, ["checkout", "-q", "-b", branch, "main"])
    await writeFile(path.join(repo, `h${index}.txt`), `${index}\n`, "utf8")
    await mustGit(repo, ["add", "-A"])
    await mustGit(repo, ["commit", "-q", "-m", `work ${index}`])
    await mustGit(repo, ["checkout", "-q", "main"])
    await mustGit(repo, ["merge", "--no-ff", branch, "-q", "-m", MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + branch])
    mergeShas.push((await mustGit(repo, ["rev-parse", "HEAD"])).trim())
    branches.push(branch)
  }
  return { repo, mergeShas, branches }
}

async function makeBackdatedMergeRepo(count: number, date: string): Promise<MergeHistoryRepo> {
  const repo = await scratch("ctrl-merge-audit-backdated-")
  await mustGitAt(repo, ["init", "-q", "-b", "main"], date)
  await mustGitAt(repo, ["config", "user.email", "audit@example.com"], date)
  await mustGitAt(repo, ["config", "user.name", "audit"], date)
  await mustGitAt(repo, ["config", "commit.gpgsign", "false"], date)
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGitAt(repo, ["add", "-A"], date)
  await mustGitAt(repo, ["commit", "-q", "-m", "init"], date)
  const mergeShas: string[] = []
  const branches: string[] = []
  for (let index = 1; index <= count; index += 1) {
    const branch = `self/h${index}`
    await mustGitAt(repo, ["checkout", "-q", "-b", branch, "main"], date)
    await writeFile(path.join(repo, `h${index}.txt`), `${index}\n`, "utf8")
    await mustGitAt(repo, ["add", "-A"], date)
    await mustGitAt(repo, ["commit", "-q", "-m", `work ${index}`], date)
    await mustGitAt(repo, ["checkout", "-q", "main"], date)
    await mustGitAt(
      repo,
      ["merge", "--no-ff", branch, "-q", "-m", MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + branch],
      date,
    )
    mergeShas.push((await mustGitAt(repo, ["rev-parse", "HEAD"], date)).trim())
    branches.push(branch)
  }
  return { repo, mergeShas, branches }
}

function auditMerge(db: DatabaseSync, mergedSha: string, branch: string): void {
  recordMerge(db, {
    mergedSha,
    proposalId: `20260101T000000Z-${mergedSha.slice(0, 8)}`,
    branch,
    mergedBy: "manual",
    mergedAt: NOW,
    reason: "manual",
    verifyResult: "green",
  })
}

const ZERO_COUNTS = {
  totalMerges: 0,
  audited: 0,
  unaudited: 0,
  coverageRatio: 0,
  recentWindow: { n: 0, audited: 0, coverageRatio: 0 },
  selfEditMerges: 0,
  selfEditAudited: 0,
  selfEditUnaudited: 0,
  selfEditWindow: { n: 0, audited: 0, unaudited: 0, coverageRatio: 0 },
  liveBranches: { merged_no_audit: 0, empty: 0, unmerged: 0 },
}

const SHA = "a".repeat(40)

const NOW = "2026-01-01T00:00:00.000Z"

test("opening a database stamps the merge audit ledger epoch exactly once", async () => {
  const db = await makeDb()
  const stamped = readMergeAuditEpoch(db)
  assert.equal(typeof stamped, "number")
  assert.ok(Math.abs((stamped ?? 0) - Math.floor(Date.now() / 1000)) <= 60)
  assert.equal(stampMergeAuditEpoch(db, new Date(Date.parse(NOW))), stamped)
  assert.equal(readMergeAuditEpoch(db), stamped)
})

test("a ledger that already holds rows stamps its epoch from the earliest audit", async () => {
  const db = await makeDb()
  db.prepare("DELETE FROM meta WHERE key = ?").run(META_MERGE_AUDIT_EPOCH)
  recordMerge(db, {
    mergedSha: "b".repeat(40),
    proposalId: "legacy-early",
    branch: "self/early",
    mergedBy: "manual",
    mergedAt: "2026-01-02T03:04:05.000Z",
  })
  recordMerge(db, {
    mergedSha: "c".repeat(40),
    proposalId: "legacy-late",
    branch: "self/late",
    mergedBy: "manual",
    mergedAt: "2026-02-03T04:05:06.000Z",
  })
  assert.equal(readMergeAuditEpoch(db), undefined)
  const epoch = stampMergeAuditEpoch(db)
  assert.equal(epoch, Math.floor(Date.parse("2026-01-02T03:04:05.000Z") / 1000))
  assert.equal(readMergeAuditEpoch(db), epoch)
})

test("opening a database creates an empty self_merge_audit table", async () => {
  const db = await makeDb()
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MERGE_AUDIT_TABLE) as
    | { name?: unknown }
    | undefined
  assert.equal(table?.name, "self_merge_audit")
  const columns = (db.prepare("PRAGMA table_info(self_merge_audit)").all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
  assert.deepEqual(columns, [
    "merged_sha",
    "proposal_id",
    "branch",
    "merged_at",
    "merged_by",
    "reason",
    "branch_deleted_at",
    "verify_result",
    "reverted_at",
  ])
  const indexes = db.prepare("PRAGMA index_list(self_merge_audit)").all() as Array<Record<string, unknown>>
  const unique = indexes.filter((index) => index.unique === 1).map((index) => String(index.name ?? ""))
  const uniqueColumns = unique.flatMap((name) =>
    (db.prepare(`PRAGMA index_info(${name})`).all() as Array<Record<string, unknown>>).map((row) => String(row.name ?? "")),
  )
  assert.deepEqual(uniqueColumns, ["merged_sha"])
  const rows = db.prepare("SELECT COUNT(*) AS n FROM self_merge_audit").get() as { n?: unknown }
  assert.equal(Number(rows.n), 0)
})

test("a version seven database gains the merge audit table on open", async () => {
  const home = await scratch("ctrl-merge-audit-legacy-")
  const file = memoryDbPath(home)
  const legacy = new DatabaseSync(file)
  legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
  legacy.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '7')").run()
  legacy.close()

  const db = openMemoryDb(file)
  dbs.push(db)
  assert.equal(schemaVersion(db), 11)
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MERGE_AUDIT_TABLE) as
    | { name?: unknown }
    | undefined
  assert.equal(table?.name, MERGE_AUDIT_TABLE)
  const rows = db.prepare("SELECT COUNT(*) AS n FROM self_merge_audit").get() as { n?: unknown }
  assert.equal(Number(rows.n), 0)
})

test("recordMerge writes one row per merged sha and stays idempotent", async () => {
  const db = await makeDb()
  const first = recordMerge(db, {
    mergedSha: SHA,
    proposalId: "20260101T000000Z",
    branch: "self/20260101T000000Z",
    mergedBy: "gate",
    mergedAt: NOW,
    reason: "green",
    verifyResult: "green",
  })
  assert.equal(first.mergedSha, SHA)
  assert.equal(first.reason, "green")
  assert.equal(first.verifyResult, "green")
  assert.equal(first.branchDeletedAt, undefined)

  const second = recordMerge(db, {
    mergedSha: SHA,
    proposalId: "20260101T000001Z",
    branch: "self/20260101T000001Z",
    mergedBy: "manual",
    mergedAt: "2026-01-02T00:00:00.000Z",
    reason: "manual",
  })
  assert.deepEqual(second, first)

  const upper = recordMerge(db, {
    mergedSha: SHA.toUpperCase(),
    proposalId: "20260101T000002Z",
    branch: "self/20260101T000002Z",
    mergedBy: "manual",
    mergedAt: "2026-01-03T00:00:00.000Z",
    reason: "manual",
  })
  assert.equal(upper.mergedSha, SHA)
  assert.equal(upper.proposalId, "20260101T000000Z")

  const rows = db.prepare("SELECT COUNT(*) AS n FROM self_merge_audit").get() as { n?: unknown }
  assert.equal(Number(rows.n), 1)
  assert.throws(
    () =>
      recordMerge(db, {
        mergedSha: "  ",
        proposalId: "20260101T000003Z",
        branch: "self/20260101T000003Z",
        mergedBy: "manual",
      }),
    /non-empty merged sha/,
  )
  assert.throws(
    () =>
      recordMerge(db, {
        mergedSha: "b".repeat(40),
        proposalId: "20260101T000003Z",
        branch: "",
        mergedBy: "manual",
      }),
    /non-empty branch/,
  )
  assert.throws(
    () =>
      recordMerge(db, {
        mergedSha: "b".repeat(40),
        proposalId: "20260101T000003Z",
        branch: "self/20260101T000003Z",
        mergedBy: "manual",
        mergedAt: "  ",
      }),
    /non-empty merged at/,
  )
  const after = db.prepare("SELECT COUNT(*) AS n FROM self_merge_audit").get() as { n?: unknown }
  assert.equal(Number(after.n), 1)
})

test("mergeAuditFor answers the stored record and nothing for an unknown sha", async () => {
  const db = await makeDb()
  recordMerge(db, {
    mergedSha: SHA,
    proposalId: "20260101T000000Z",
    branch: "self/20260101T000000Z",
    mergedBy: "manual",
    mergedAt: NOW,
    reason: "manual",
    verifyResult: "green",
  })
  assert.deepEqual(mergeAuditFor(db, SHA), {
    mergedSha: SHA,
    proposalId: "20260101T000000Z",
    branch: "self/20260101T000000Z",
    mergedAt: NOW,
    mergedBy: "manual",
    reason: "manual",
    verifyResult: "green",
  })
  assert.equal(mergeAuditFor(db, "b".repeat(40)), undefined)
  assert.equal(mergeAuditFor(db, "   "), undefined)
})

test("markBranchDeleted stamps the deletion time on the merge record", async () => {
  const db = await makeDb()
  const at = "2026-02-01T00:00:00.000Z"
  recordMerge(db, {
    mergedSha: SHA,
    proposalId: "20260101T000000Z",
    branch: "self/20260101T000000Z",
    mergedBy: "manual",
    mergedAt: NOW,
    reason: "manual",
  })
  const stamped = markBranchDeleted(db, SHA, at)
  assert.equal(stamped?.branchDeletedAt, at)
  assert.equal(mergeAuditFor(db, SHA)?.branchDeletedAt, at)

  const defaulted = markBranchDeleted(db, SHA)
  assert.ok(defaulted?.branchDeletedAt !== undefined)
  assert.ok(!Number.isNaN(Date.parse(defaulted?.branchDeletedAt ?? "")))
  assert.equal(markBranchDeleted(db, "b".repeat(40)), undefined)
})

test("countMergedWithoutAudit separates merged, empty and unmerged branches", async () => {
  const db = await makeDb()
  const fixture = await makeThreeStateRepo()
  const parents = (await mustGit(fixture.repo, ["rev-list", "--parents", "-n", "1", fixture.mergedSha])).trim().split(" ")
  assert.equal(parents[2], fixture.mergedBranchTip)

  assert.deepEqual(await countMergedWithoutAudit(db, { repo: fixture.repo }), {
    totalMerges: 2,
    audited: 0,
    unaudited: 2,
    coverageRatio: 0,
    recentWindow: { n: 2, audited: 0, coverageRatio: 0 },
    selfEditMerges: 1,
    selfEditAudited: 0,
    selfEditUnaudited: 1,
    selfEditWindow: { n: 1, audited: 0, unaudited: 1, coverageRatio: 0 },
    liveBranches: { merged_no_audit: 1, empty: 1, unmerged: 1 },
  })
  recordMerge(db, {
    mergedSha: fixture.mergedSha,
    proposalId: "20260101T000000Z",
    branch: "self/merged",
    mergedBy: "manual",
    mergedAt: NOW,
    reason: "manual",
    verifyResult: "green",
  })

  assert.deepEqual(await countMergedWithoutAudit(db, { repo: fixture.repo }), {
    totalMerges: 2,
    audited: 1,
    unaudited: 1,
    coverageRatio: 0.5,
    recentWindow: { n: 2, audited: 1, coverageRatio: 0.5 },
    selfEditMerges: 1,
    selfEditAudited: 1,
    selfEditUnaudited: 0,
    selfEditWindow: { n: 1, audited: 1, unaudited: 0, coverageRatio: 1 },
    liveBranches: { merged_no_audit: 0, empty: 1, unmerged: 1 },
  })
})

test("an audit row for another sha of the same branch does not hide the gap", async () => {
  const db = await makeDb()
  const fixture = await makeThreeStateRepo()
  recordMerge(db, {
    mergedSha: "b".repeat(40),
    proposalId: "20260101T000000Z",
    branch: "self/merged",
    mergedBy: "gate",
    mergedAt: NOW,
    reason: "green",
  })
  assert.deepEqual(await countMergedWithoutAudit(db, { repo: fixture.repo }), {
    totalMerges: 2,
    audited: 0,
    unaudited: 2,
    coverageRatio: 0,
    recentWindow: { n: 2, audited: 0, coverageRatio: 0 },
    selfEditMerges: 1,
    selfEditAudited: 0,
    selfEditUnaudited: 1,
    selfEditWindow: { n: 1, audited: 0, unaudited: 1, coverageRatio: 0 },
    liveBranches: { merged_no_audit: 1, empty: 1, unmerged: 1 },
  })
})

test("deleting merged branches does not change the merge history denominator", async () => {
  const db = await makeDb()
  const fixture = await makeMergeHistoryRepo(6)
  const before = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(before.totalMerges, 6)
  assert.equal(before.unaudited, 6)
  assert.equal(before.selfEditMerges, 6)
  assert.deepEqual(before.selfEditWindow, { n: 6, audited: 0, unaudited: 6, coverageRatio: 0 })
  assert.equal(before.liveBranches.merged_no_audit, 6)

  for (const branch of fixture.branches.slice(0, 4)) {
    await mustGit(fixture.repo, ["branch", "-D", branch])
  }

  const afterPartialDelete = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(afterPartialDelete.totalMerges, before.totalMerges)
  assert.equal(afterPartialDelete.unaudited, before.unaudited)
  assert.equal(afterPartialDelete.liveBranches.merged_no_audit, 2)

  for (const branch of fixture.branches.slice(4)) {
    await mustGit(fixture.repo, ["branch", "-D", branch])
  }

  const afterFullDelete = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(afterFullDelete.totalMerges, 6)
  assert.equal(afterFullDelete.audited, 0)
  assert.equal(afterFullDelete.unaudited, 6)
  assert.equal(afterFullDelete.coverageRatio, 0)
  assert.deepEqual(afterFullDelete.selfEditWindow, { n: 6, audited: 0, unaudited: 6, coverageRatio: 0 })
  assert.deepEqual(afterFullDelete.liveBranches, { merged_no_audit: 0, empty: 0, unmerged: 0 })
})

test("coverage counts audited merges against the whole merge history", async () => {
  const db = await makeDb()
  const fixture = await makeMergeHistoryRepo(6)
  auditMerge(db, fixture.mergeShas[0], fixture.branches[0])
  auditMerge(db, fixture.mergeShas[1], fixture.branches[1])

  const counts = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(counts.totalMerges, 6)
  assert.equal(counts.audited, 2)
  assert.equal(counts.unaudited, 4)
  assert.ok(Math.abs(counts.coverageRatio - 2 / 6) < 1e-9)
  assert.ok(counts.coverageRatio > 0.32 && counts.coverageRatio < 0.34)
  assert.equal(counts.recentWindow.n, 6)
  assert.equal(counts.recentWindow.audited, 2)
  assert.equal(counts.selfEditMerges, 6)
  assert.equal(counts.selfEditAudited, 2)
  assert.equal(counts.selfEditUnaudited, 4)
  assert.ok(Math.abs(counts.selfEditWindow.coverageRatio - 2 / 6) < 1e-9)
})

test("recentWindow falls when the newest merges are unaudited", async () => {
  const db = await makeDb()
  const fixture = await makeMergeHistoryRepo(30)
  for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    auditMerge(db, fixture.mergeShas[index], fixture.branches[index])
  }

  const counts = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(counts.totalMerges, 30)
  assert.equal(counts.audited, 10)
  assert.ok(Math.abs(counts.coverageRatio - 10 / 30) < 1e-9)
  assert.deepEqual(counts.recentWindow, { n: 20, audited: 0, coverageRatio: 0 })
  assert.ok(counts.recentWindow.coverageRatio < counts.coverageRatio)

  auditMerge(db, fixture.mergeShas[29], fixture.branches[29])
  const recovered = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(recovered.audited, 11)
  assert.deepEqual(recovered.recentWindow, { n: 20, audited: 1, coverageRatio: 0.05 })
  assert.deepEqual(recovered.selfEditWindow, { n: 20, audited: 1, unaudited: 19, coverageRatio: 0.05 })

  const narrow = await countMergedWithoutAudit(db, { repo: fixture.repo, recentWindow: 5 })
  assert.deepEqual(narrow.recentWindow, { n: 5, audited: 1, coverageRatio: 0.2 })
  assert.deepEqual(narrow.selfEditWindow, { n: 5, audited: 1, unaudited: 4, coverageRatio: 0.2 })
})

test("a merge the user made by hand is not counted as a self-edit leak", async () => {
  const db = await makeDb()
  const repo = await scratch("ctrl-merge-audit-user-merge-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "audit@example.com"])
  await mustGit(repo, ["config", "user.name", "audit"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  await mustGit(repo, ["checkout", "-q", "-b", "feature/manual", "main"])
  await writeFile(path.join(repo, "manual.txt"), "manual\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "manual work"])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "--no-ff", "feature/manual", "-q", "-m", "merge feature/manual: by hand"])

  const counts = await countMergedWithoutAudit(db, { repo })
  assert.equal(counts.totalMerges, 1)
  assert.equal(counts.unaudited, 1)
  assert.equal(counts.selfEditMerges, 0)
  assert.equal(counts.selfEditUnaudited, 0)
  assert.deepEqual(counts.selfEditWindow, { n: 0, audited: 0, unaudited: 0, coverageRatio: 0 })
})

test("the self-edit window only judges the newest merges so legacy gaps stop alarming", async () => {
  const db = await makeDb()
  const fixture = await makeMergeHistoryRepo(MERGE_AUDIT_RECENT_WINDOW + 5)
  for (let index = 5; index < fixture.branches.length; index += 1) {
    auditMerge(db, fixture.mergeShas[index], fixture.branches[index])
  }

  const legacy = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(legacy.selfEditMerges, MERGE_AUDIT_RECENT_WINDOW + 5)
  assert.equal(legacy.selfEditAudited, MERGE_AUDIT_RECENT_WINDOW)
  assert.equal(legacy.selfEditUnaudited, 5)
  assert.deepEqual(legacy.selfEditWindow, {
    n: MERGE_AUDIT_RECENT_WINDOW,
    audited: MERGE_AUDIT_RECENT_WINDOW,
    unaudited: 0,
    coverageRatio: 1,
  })

  await mustGit(fixture.repo, ["checkout", "-q", "-b", "self/leak", "main"])
  await writeFile(path.join(fixture.repo, "leak.txt"), "leak\n", "utf8")
  await mustGit(fixture.repo, ["add", "-A"])
  await mustGit(fixture.repo, ["commit", "-q", "-m", "leak work"])
  await mustGit(fixture.repo, ["checkout", "-q", "main"])
  await mustGit(fixture.repo, ["merge", "--no-ff", "self/leak", "-q", "-m", MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + "self/leak"])

  const leak = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(leak.selfEditUnaudited, 6)
  assert.deepEqual(leak.selfEditWindow, {
    n: MERGE_AUDIT_RECENT_WINDOW,
    audited: MERGE_AUDIT_RECENT_WINDOW - 1,
    unaudited: 1,
    coverageRatio: (MERGE_AUDIT_RECENT_WINDOW - 1) / MERGE_AUDIT_RECENT_WINDOW,
  })
})

test("merges that predate the audit ledger never count as unaudited", async () => {
  const fixture = await makeBackdatedMergeRepo(3, "2026-01-01T00:00:00.000Z")
  const db = await makeDb()
  const inherited = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(inherited.selfEditMerges, 3)
  assert.equal(inherited.selfEditUnaudited, 3)
  assert.equal(inherited.unaudited, 3)
  assert.deepEqual(inherited.selfEditWindow, { n: 0, audited: 0, unaudited: 0, coverageRatio: 0 })
  assert.deepEqual(inherited.recentWindow, { n: 0, audited: 0, coverageRatio: 0 })

  for (let index = 0; index < fixture.mergeShas.length; index += 1) {
    auditMerge(db, fixture.mergeShas[index], fixture.branches[index])
  }
  const audited = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(audited.selfEditAudited, 3)
  assert.equal(audited.selfEditUnaudited, 0)
  assert.deepEqual(audited.selfEditWindow, { n: 0, audited: 0, unaudited: 0, coverageRatio: 0 })

  await mustGit(fixture.repo, ["checkout", "-q", "-b", "self/live", "main"])
  await writeFile(path.join(fixture.repo, "live.txt"), "live\n", "utf8")
  await mustGit(fixture.repo, ["add", "-A"])
  await mustGit(fixture.repo, ["commit", "-q", "-m", "live work"])
  await mustGit(fixture.repo, ["checkout", "-q", "main"])
  await mustGit(fixture.repo, [
    "merge",
    "--no-ff",
    "self/live",
    "-q",
    "-m",
    MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + "self/live",
  ])
  const leak = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.deepEqual(leak.selfEditWindow, { n: 1, audited: 0, unaudited: 1, coverageRatio: 0 })

  const liveSha = (await mustGit(fixture.repo, ["rev-parse", "HEAD"])).trim()
  auditMerge(db, liveSha, "self/live")
  const cleared = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.deepEqual(cleared.selfEditWindow, { n: 1, audited: 1, unaudited: 0, coverageRatio: 1 })
})

test("a new unaudited merge drops recentWindow coverage immediately", async () => {
  assert.equal(MERGE_AUDIT_RECENT_WINDOW, 20)
  const db = await makeDb()
  const fixture = await makeMergeHistoryRepo(MERGE_AUDIT_RECENT_WINDOW)
  for (let index = 0; index < fixture.mergeShas.length; index += 1) {
    auditMerge(db, fixture.mergeShas[index], fixture.branches[index])
  }

  const full = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(full.totalMerges, MERGE_AUDIT_RECENT_WINDOW)
  assert.equal(full.audited, MERGE_AUDIT_RECENT_WINDOW)
  assert.equal(full.coverageRatio, 1)
  assert.deepEqual(full.recentWindow, {
    n: MERGE_AUDIT_RECENT_WINDOW,
    audited: MERGE_AUDIT_RECENT_WINDOW,
    coverageRatio: 1,
  })

  await mustGit(fixture.repo, ["checkout", "-q", "-b", "self/regression", "main"])
  await writeFile(path.join(fixture.repo, "regression.txt"), "regression\n", "utf8")
  await mustGit(fixture.repo, ["add", "-A"])
  await mustGit(fixture.repo, ["commit", "-q", "-m", "regression work"])
  await mustGit(fixture.repo, ["checkout", "-q", "main"])
  await mustGit(fixture.repo, ["merge", "--no-ff", "self/regression", "-q", "-m", MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX + "self/regression"])

  const regressed = await countMergedWithoutAudit(db, { repo: fixture.repo })
  assert.equal(regressed.totalMerges, MERGE_AUDIT_RECENT_WINDOW + 1)
  assert.equal(regressed.audited, MERGE_AUDIT_RECENT_WINDOW)
  assert.equal(regressed.unaudited, 1)
  assert.deepEqual(regressed.recentWindow, {
    n: MERGE_AUDIT_RECENT_WINDOW,
    audited: MERGE_AUDIT_RECENT_WINDOW - 1,
    coverageRatio: (MERGE_AUDIT_RECENT_WINDOW - 1) / MERGE_AUDIT_RECENT_WINDOW,
  })
  assert.ok(regressed.recentWindow.coverageRatio < regressed.coverageRatio)
})

test("a repository without commits reports zero coverage instead of NaN", async () => {
  const db = await makeDb()
  const repo = await scratch("ctrl-merge-audit-empty-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  const counts = await countMergedWithoutAudit(db, { repo })
  assert.deepEqual(counts, ZERO_COUNTS)
  assert.ok(!Number.isNaN(counts.coverageRatio))
  assert.ok(!Number.isNaN(counts.recentWindow.coverageRatio))
})

test("a linear history without merges reports zero coverage instead of NaN", async () => {
  const db = await makeDb()
  const repo = await scratch("ctrl-merge-audit-linear-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "audit@example.com"])
  await mustGit(repo, ["config", "user.name", "audit"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# repo\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  const counts = await countMergedWithoutAudit(db, { repo })
  assert.deepEqual(counts, ZERO_COUNTS)
  assert.ok(!Number.isNaN(counts.coverageRatio))
})

test("a directory that is not a git repository reports zeros without throwing", async () => {
  const db = await makeDb()
  const repo = await scratch("ctrl-merge-audit-notgit-")
  await writeFile(path.join(repo, "notes.txt"), "plain\n", "utf8")
  assert.deepEqual(await countMergedWithoutAudit(db, { repo }), ZERO_COUNTS)
})

test("a missing repository path reports zeros without throwing", async () => {
  const db = await makeDb()
  const repo = path.join(tmpdir(), `ctrl-merge-audit-missing-${process.pid}-${Date.now()}`)
  assert.deepEqual(await countMergedWithoutAudit(db, { repo }), ZERO_COUNTS)
})
