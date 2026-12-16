import assert from "node:assert/strict"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { git, gitBranchExists } from "../../src/selfedit/git.ts"
import {
  FOCUS_WARM_SLOT_KEEP,
  FOCUS_WORKTREE_SUBDIR,
  focusSlotNumber,
  isWarmFocusSlot,
  unsettledFocusCwds,
} from "../../src/server/worktree-gc-guards.ts"
import { runScheduledWorktreeGc, runningJobWorktrees, sweepWorktrees } from "../../src/server/worktree-gc.ts"
import { rmTree } from "../support/scratch.ts"

const NOW = new Date(2026, 11, 1, 6, 40, 0)

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs) {
    try {
      await rmTree(dir)
    } catch {}
  }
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

async function makeRepo(): Promise<string> {
  const repo = await scratch("ctrl-gfs-repo-")
  await mustGit(repo, ["init", "-q", "-b", "main"])
  await mustGit(repo, ["config", "user.email", "gfs@example.com"])
  await mustGit(repo, ["config", "user.name", "gfs"])
  await mustGit(repo, ["config", "commit.gpgsign", "false"])
  await writeFile(path.join(repo, "README.md"), "# gfs\n", "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", "init"])
  return repo
}

async function makeDb(): Promise<DatabaseSync> {
  const home = await scratch("ctrl-gfs-db-")
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return db
}

function ensureCwdColumn(db: DatabaseSync): void {
  const rows = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  if (!rows.some((row) => row.name === "cwd")) db.exec("ALTER TABLE focus ADD COLUMN cwd TEXT")
}

async function mergedWorktree(repo: string, branch: string, dir: string, label: string): Promise<string> {
  await mustGit(repo, ["checkout", "-q", "-b", branch])
  await writeFile(path.join(repo, label), `${branch}\n`, "utf8")
  await mustGit(repo, ["add", "-A"])
  await mustGit(repo, ["commit", "-q", "-m", `edit ${branch}`])
  await mustGit(repo, ["checkout", "-q", "main"])
  await mustGit(repo, ["merge", "-q", "--no-ff", branch, "-m", `merge ${branch}`])
  await mustGit(repo, ["worktree", "add", "-q", dir, branch])
  return realpathSync(dir)
}

function slotDir(home: string, slot: number): string {
  return path.join(home, "worktrees", FOCUS_WORKTREE_SUBDIR, `slot-${slot}`)
}

async function slotWorktree(repo: string, home: string, slot: number): Promise<string> {
  return await mergedWorktree(repo, `focus/slot-${slot}`, slotDir(home, slot), `slot-${slot}.txt`)
}

function seedFocusCwd(db: DatabaseSync, id: string, state: string | null, cwd: string): void {
  db.prepare("INSERT INTO focus (id, text, state, cwd) VALUES (?, ?, ?, ?)").run(id, `focus ${id}`, state, cwd)
}

function skipReasons(skipped: ReadonlyArray<{ path: string; reason: string }>): Map<string, string> {
  return new Map(skipped.map((entry) => [entry.path, entry.reason]))
}

test("focus slot helpers recognize warm slots, overflow slots and legacy paths", () => {
  const home = "/home/agent"
  const roots = ["/tmp", path.join(home, "worktrees")]
  assert.equal(FOCUS_WARM_SLOT_KEEP, 4)
  assert.equal(FOCUS_WORKTREE_SUBDIR, "focus")
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-1"), roots), 1)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-4"), roots), 4)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-5"), roots), 5)
  assert.equal(focusSlotNumber("/tmp/worktrees/focus/slot-2", roots), 2)
  assert.equal(focusSlotNumber("/tmp/focus/slot-3", roots), 3)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-2"), [home]), 2)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-0"), roots), undefined)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-x"), roots), undefined)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "slot-05"), roots), undefined)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "focus", "nested", "slot-1"), roots), undefined)
  assert.equal(focusSlotNumber(path.join(home, "worktrees", "delegate", "job-1"), roots), undefined)
  assert.equal(focusSlotNumber("/elsewhere/focus/slot-1", roots), undefined)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "focus", "slot-1"), roots), true)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "focus", "slot-4"), roots), true)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "focus", "slot-5"), roots), false)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "focus", "slot-5"), roots, 5), true)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "focus", "slot-1"), roots, 0), false)
  assert.equal(isWarmFocusSlot(path.join(home, "worktrees", "delegate", "job-1"), roots), false)
})

test("sweepWorktrees keeps warm focus slots and reclaims overflow slots and legacy trees", async () => {
  const repo = await makeRepo()
  const home = await scratch("ctrl-gfs-sweep-home-")
  const warm: string[] = []
  for (let slot = 1; slot <= 4; slot += 1) warm.push(await slotWorktree(repo, home, slot))
  const overflow = await slotWorktree(repo, home, 5)
  const legacy = await mergedWorktree(
    repo,
    "delegate/legacy-one",
    path.join(home, "worktrees", "delegate", "legacy-one"),
    "legacy.txt",
  )
  const swept = await sweepWorktrees({
    repoRoot: repo,
    baseBranch: "main",
    roots: [path.join(home, "worktrees")],
    graceMs: 0,
  })
  assert.deepEqual(swept.reclaimed.sort(), [overflow, legacy].sort())
  assert.deepEqual(swept.deleted.sort(), ["focus/slot-5", "delegate/legacy-one"].sort())
  const skipped = skipReasons(swept.skipped)
  for (const dir of warm) {
    assert.equal(skipped.get(dir), "focus-slot")
    assert.equal(existsSync(dir), true)
  }
  assert.equal(existsSync(overflow), false)
  assert.equal(existsSync(legacy), false)
  for (let slot = 1; slot <= 4; slot += 1) {
    assert.equal(await gitBranchExists(repo, `focus/slot-${slot}`), true)
  }
  assert.equal(await gitBranchExists(repo, "focus/slot-5"), false)
  assert.equal(await gitBranchExists(repo, "delegate/legacy-one"), false)
})

test("unsettled focus cwds stay pinned even in an overflow slot", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  ensureCwdColumn(db)
  const home = await scratch("ctrl-gfs-pin-home-")
  const pinned = new Map<number, string>()
  for (const slot of [5, 6, 7, 8]) pinned.set(slot, await slotWorktree(repo, home, slot))
  const spare = await slotWorktree(repo, home, 9)
  const states = ["open", "doing", "review", "blocked"]
  const slots = [5, 6, 7, 8]
  for (let index = 0; index < slots.length; index += 1) {
    seedFocusCwd(db, `foc-${states[index]}`, states[index] ?? "open", pinned.get(slots[index] ?? 0) ?? "")
  }
  const listed = runningJobWorktrees(home, NOW, () => {}, db)
  for (const slot of slots) assert.ok(listed.includes(pinned.get(slot) ?? ""), `slot-${slot} cwd is busy`)
  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    graceMs: 0,
    warn: () => {},
  })
  assert.equal(swept.ran, true)
  assert.deepEqual(swept.reclaimed, [spare])
  const skipped = skipReasons(swept.skipped)
  for (const slot of slots) {
    const dir = pinned.get(slot) ?? ""
    assert.equal(skipped.get(dir), "in-flight")
    assert.equal(existsSync(dir), true)
    assert.equal(await gitBranchExists(repo, `focus/slot-${slot}`), true)
  }
  assert.equal(existsSync(spare), false)
})

test("done and dropped focuses release their overflow slot cwd while a null state stays pinned", async () => {
  const repo = await makeRepo()
  const db = await makeDb()
  ensureCwdColumn(db)
  const home = await scratch("ctrl-gfs-settled-home-")
  const doneDir = await slotWorktree(repo, home, 5)
  const droppedDir = await slotWorktree(repo, home, 6)
  const openDir = await slotWorktree(repo, home, 7)
  seedFocusCwd(db, "foc-done", "done", doneDir)
  seedFocusCwd(db, "foc-dropped", "dropped", droppedDir)
  seedFocusCwd(db, "foc-null", null, openDir)
  const listed = runningJobWorktrees(home, NOW, () => {}, db)
  assert.deepEqual(listed, [openDir])
  const swept = await runScheduledWorktreeGc({
    db,
    agentHome: home,
    repoRoot: repo,
    baseBranch: "main",
    now: NOW,
    graceMs: 0,
    warn: () => {},
  })
  assert.deepEqual(swept.reclaimed.sort(), [doneDir, droppedDir].sort())
  assert.equal(skipReasons(swept.skipped).get(openDir), "in-flight")
  assert.equal(existsSync(openDir), true)
})

test("unsettledFocusCwds returns only non-empty cwds of unsettled focus rows", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, cwd TEXT)")
    seedFocusCwd(db, "foc-open", "open", "/tmp/focus-open")
    seedFocusCwd(db, "foc-doing", "doing", "/tmp/focus-doing")
    seedFocusCwd(db, "foc-null", null, "/tmp/focus-null")
    seedFocusCwd(db, "foc-done", "done", "/tmp/focus-done")
    seedFocusCwd(db, "foc-dropped", "dropped", "/tmp/focus-dropped")
    seedFocusCwd(db, "foc-empty", "open", "")
    db.prepare("INSERT INTO focus (id, text, state, cwd) VALUES (?, ?, ?, NULL)").run("foc-nocwd", "no cwd", "open")
    const warnings: string[] = []
    const cwds = unsettledFocusCwds(db, (message) => warnings.push(message))
    assert.deepEqual(cwds.sort(), ["/tmp/focus-doing", "/tmp/focus-null", "/tmp/focus-open"])
    assert.deepEqual(warnings, [])
  } finally {
    db.close()
  }
})

test("a focus table without a cwd column reads as having no unsettled cwds", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT)")
    db.prepare("INSERT INTO focus (id, text, state) VALUES (?, ?, ?)").run("foc-legacy", "legacy focus", "doing")
    const warnings: string[] = []
    assert.deepEqual(unsettledFocusCwds(db, (message) => warnings.push(message)), [])
    assert.deepEqual(warnings, [])
  } finally {
    db.close()
  }
  const empty = new DatabaseSync(":memory:")
  try {
    const warnings: string[] = []
    assert.deepEqual(unsettledFocusCwds(empty, (message) => warnings.push(message)), [])
    assert.deepEqual(warnings, [])
  } finally {
    empty.close()
  }
})
