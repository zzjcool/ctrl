import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal, getProposal, updateProposal } from "../../src/memory/proposals.ts"
import type { ProposalTests } from "../../src/memory/proposals.ts"
import {
  POST_BOOT_MARKER,
  REJECTED_MARKER,
  consumePostBootFailure,
  parsePostBootMarker,
} from "../../src/memory/post-boot-failed.ts"
import type { PostBootFailure } from "../../src/memory/post-boot-failed.ts"
import { rmTree } from "../support/scratch.ts"

const SHA = "af44a938e7c3b6588687051f985d49852d550a65"

const OTHER_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f001122334"

const NOW = "2026-11-21T15:58:59.000Z"

const GREEN: ProposalTests = {
  typecheck: { ok: true },
  unit: { ok: true },
  e2e: { ok: true },
  contract: { ok: true },
}

const dirs: string[] = []
const dbs: DatabaseSync[] = []

after(async () => {
  for (const db of dbs) {
    try {
      db.close()
    } catch {

    }
  }
  for (const dir of dirs) await rmTree(dir)
})

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

interface Rig {
  home: string
  db: DatabaseSync
  warns: string[]
}

async function rig(prefix = "ctrl-post-boot-"): Promise<Rig> {
  const home = await scratch(prefix)
  const db = openMemoryDb(memoryDbPath(home))
  dbs.push(db)
  return { home, db, warns: [] }
}

function consume(target: Rig, root?: string): PostBootFailure[] {
  return consumePostBootFailure({
    db: target.db,
    agentHome: target.home,
    ...(root !== undefined ? { root } : {}),
    warn: (message) => target.warns.push(message),
  })
}

async function writeMarker(home: string, text: string): Promise<string> {
  const file = path.join(home, POST_BOOT_MARKER)
  await writeFile(file, text, "utf8")
  return file
}

function appliedProposal(db: DatabaseSync, id = "20261121-155859", sha = SHA): string {
  createProposal(db, {
    id,
    branch: `self/${id}`,
    base: "main",
    task: "add the answer file",
    status: "applied",
    tests: GREEN,
    createdAt: NOW,
  })
  updateProposal(db, id, { status: "applied", mergedCommit: sha, appliedAt: NOW })
  return id
}

test("a missing marker does nothing and says nothing", async () => {
  const target = await rig()
  assert.deepEqual(consume(target), [])
  assert.deepEqual(target.warns, [])
})

test("a marker that names an applied proposal fails it and deletes the marker", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = await writeMarker(target.home, `${SHA} quickcheck: verify-boot FAIL at step 3 (memories.lesson)\n`)

  const consumed = consume(target)

  assert.equal(consumed.length, 1)
  assert.equal(consumed[0]?.proposalId, id)
  assert.equal(consumed[0]?.sha, SHA)
  assert.equal(consumed[0]?.reason, "post_boot_failed")
  assert.equal(consumed[0]?.note, "quickcheck: verify-boot FAIL at step 3 (memories.lesson)")
  const proposal = getProposal(target.db, id)
  assert.equal(proposal?.status, "failed")
  assert.equal(proposal?.reason, "post_boot_failed")
  assert.match(proposal?.error ?? "", /quickcheck: verify-boot FAIL at step 3 \(memories\.lesson\)/)
  assert.match(proposal?.error ?? "", new RegExp(`reverted ${SHA}`), "the error names the reverted commit")
  assert.equal(proposal?.mergedCommit, undefined, "a reverted commit must not stay on the row")
  assert.equal(proposal?.appliedAt, undefined, "a reverted apply time must not stay on the row")
  assert.equal(typeof proposal?.revertedAt, "string", "the revert is dated")
  assert.equal(existsSync(file), false)
})

test("a marker with no matching applied proposal keeps its evidence for the next boot", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = await writeMarker(target.home, `${OTHER_SHA} quickcheck: verify-boot FAIL at step 2\n`)

  assert.deepEqual(consume(target), [])

  assert.equal(existsSync(file), true, "an unlanded marker is the only evidence left, so it stays")
  assert.equal(target.warns.length, 1)
  assert.match(target.warns[0] ?? "", /no applied proposal has that merged commit \(exact or prefix\) — keeping the marker/)
  const proposal = getProposal(target.db, id)
  assert.equal(proposal?.status, "applied")
  assert.equal(proposal?.reason, undefined)
})

test("an unparseable marker line is archived, warned about, and then cleared", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = await writeMarker(target.home, "everything is on fire\n")

  assert.deepEqual(consume(target), [])

  assert.equal(existsSync(file), false)
  assert.equal(target.warns.length, 1)
  assert.match(target.warns[0] ?? "", /archiving the unparseable post-boot marker line "everything is on fire"/)
  const rejected = path.join(target.home, REJECTED_MARKER)
  assert.equal(existsSync(rejected), true, "the rejected line must survive the marker")
  assert.equal(readFileSync(rejected, "utf8"), "everything is on fire\n")
  assert.equal(getProposal(target.db, id)?.status, "applied")
})

test("consuming the same marker twice leaves no second effect", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  await writeMarker(target.home, `${SHA} quickcheck: verify-boot FAIL at step 3\n`)

  assert.equal(consume(target).length, 1)
  const warns = target.warns.length
  assert.deepEqual(consume(target), [])

  assert.equal(target.warns.length, warns)
  const proposal = getProposal(target.db, id)
  assert.equal(proposal?.status, "failed")
  assert.equal(proposal?.reason, "post_boot_failed")
})

test("an experience_failed marker marks the proposal with that reason", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = await writeMarker(target.home, `experience_failed ${SHA} experience: composer overlaps the timeline at 390px\n`)

  const consumed = consume(target)

  assert.equal(consumed[0]?.reason, "experience_failed")
  const proposal = getProposal(target.db, id)
  assert.equal(proposal?.status, "failed")
  assert.equal(proposal?.reason, "experience_failed")
  assert.match(proposal?.error ?? "", /composer overlaps the timeline at 390px/)
  assert.equal(existsSync(file), false)
})

test("a proposal that is not applied keeps its own state even when the commit matches", async () => {
  const target = await rig()
  createProposal(target.db, {
    id: "20261121-160000",
    branch: "self/20261121-160000",
    base: "main",
    task: "add the answer file",
    status: "failed",
    tests: GREEN,
    createdAt: NOW,
    reason: "worker_failed",
  })
  updateProposal(target.db, "20261121-160000", { mergedCommit: SHA })
  const file = await writeMarker(target.home, `${SHA} quickcheck: verify-boot FAIL at step 3\n`)

  const consumed = consume(target)
  assert.deepEqual(consumed, [])

  assert.equal(existsSync(file), true, "nothing was landed, so the marker stays as evidence")
  assert.match(target.warns[0] ?? "", /no applied proposal has that merged commit/)
  const proposal = getProposal(target.db, "20261121-160000")
  assert.equal(proposal?.status, "failed")
  assert.equal(proposal?.reason, "worker_failed")
})

test("the marker is also read from the ctrl root when the agent home has none", async () => {
  const root = await scratch("ctrl-post-boot-root-")
  const home = path.join(root, "agents", "main")
  const db = openMemoryDb(path.join(home, "memory.db"))
  dbs.push(db)
  const id = appliedProposal(db)
  const file = await writeMarker(root, `${SHA} quickcheck: verify-boot FAIL at step 1\n`)
  const warns: string[] = []

  const consumed = consumePostBootFailure({ db, agentHome: home, root, warn: (message) => warns.push(message) })

  assert.equal(consumed[0]?.proposalId, id)
  assert.equal(getProposal(db, id)?.reason, "post_boot_failed")
  assert.equal(existsSync(file), false)
})

test("the markers parser takes a bare sha and an optional reason prefix", () => {
  assert.deepEqual(parsePostBootMarker(`${SHA} quickcheck: verify-boot FAIL at step 3`), {
    sha: SHA,
    reason: "post_boot_failed",
    note: "quickcheck: verify-boot FAIL at step 3",
  })
  assert.deepEqual(parsePostBootMarker(`experience_failed ${SHA.toUpperCase()} experience: composer overlaps`), {
    sha: SHA,
    reason: "experience_failed",
    note: "experience: composer overlaps",
  })
  assert.deepEqual(parsePostBootMarker(`post_boot_experience_failed ${SHA} experience: boot regression`), {
    sha: SHA,
    reason: "post_boot_experience_failed",
    note: "experience: boot regression",
  })
  assert.deepEqual(parsePostBootMarker(`  ${SHA}  \n`), { sha: SHA, reason: "post_boot_failed", note: "" })
  assert.deepEqual(parsePostBootMarker(`post_boot_failed ${SHA} quickcheck\n`), {
    sha: SHA,
    reason: "post_boot_failed",
    note: "quickcheck",
  })
  assert.deepEqual(parsePostBootMarker("af44a93 quickcheck"), {
    sha: "af44a93",
    reason: "post_boot_failed",
    note: "quickcheck",
  })
  assert.deepEqual(parsePostBootMarker(`${SHA.slice(0, 39)} short-by-one`), {
    sha: SHA.slice(0, 39),
    reason: "post_boot_failed",
    note: "short-by-one",
  })
  for (const bad of [
    "",
    "   ",
    "af44a9 quickcheck",
    "experience_failed",
    "experience_failed not-a-sha",
    "zz44a938e7c3b6588687051f985d49852d550a65 quickcheck",
    `${SHA}a quickcheck`,
  ]) {
    assert.equal(parsePostBootMarker(bad), undefined, `expected no marker for ${JSON.stringify(bad)}`)
  }
})

test("a marker that cannot be read is kept instead of being dropped", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = path.join(target.home, POST_BOOT_MARKER)
  await mkdir(file)

  assert.deepEqual(consume(target), [])

  assert.equal(existsSync(file), true, "an unreadable marker is still evidence")
  assert.match(target.warns[0] ?? "", /could not read the post-boot failure marker/)
  assert.equal(getProposal(target.db, id)?.status, "applied")
})

test("a database that is not ready keeps the marker for the next boot", async () => {
  const target = await rig()
  const id = appliedProposal(target.db)
  const file = await writeMarker(target.home, `${SHA} quickcheck: verify-boot FAIL at step 3\n`)

  const consumed = consumePostBootFailure({ agentHome: target.home, warn: (message) => target.warns.push(message) })

  assert.deepEqual(consumed, [])
  assert.equal(existsSync(file), true, "no database means the evidence must wait for the next boot")
  assert.match(target.warns[0] ?? "", /no memory database — keeping the post-boot failure marker/)
  assert.equal(getProposal(target.db, id)?.status, "applied")

  const next = consume(target)
  assert.equal(next.length, 1, "the kept marker lands once a database is available")
  assert.equal(existsSync(file), false)
  assert.equal(getProposal(target.db, id)?.status, "failed")
})

test("every line of a multi-line marker is consumed and the bad ones are archived", async () => {
  const target = await rig()
  const first = appliedProposal(target.db, "20261121-155859", SHA)
  const second = appliedProposal(target.db, "20261121-160001", OTHER_SHA)
  const file = await writeMarker(
    target.home,
    `${SHA} quickcheck: first failure\nnot a marker at all\n${OTHER_SHA} quickcheck: second failure\n`,
  )

  const consumed = consume(target)

  assert.deepEqual(
    consumed.map((failure) => failure.proposalId),
    [first, second],
    "two restarts in a row must both land",
  )
  assert.equal(getProposal(target.db, first)?.status, "failed")
  assert.equal(getProposal(target.db, second)?.status, "failed")
  assert.equal(existsSync(file), false, "every line landed or was archived, so the marker is done")
  const rejected = path.join(target.home, REJECTED_MARKER)
  assert.equal(readFileSync(rejected, "utf8"), "not a marker at all\n")
  assert.equal(target.warns.filter((line) => line.includes("archiving the unparseable")).length, 1)
})

test("a short marker finds the full merged commit and a full marker finds the short one", async () => {
  const target = await rig()
  const full = appliedProposal(target.db, "20261121-155859", SHA)
  const short = appliedProposal(target.db, "20261121-160001", OTHER_SHA.slice(0, 7))
  const file = await writeMarker(
    target.home,
    `${SHA.slice(0, 7)} quickcheck: stored as forty\n${OTHER_SHA} quickcheck: stored as seven\n`,
  )

  const consumed = consume(target)

  assert.deepEqual(consumed.map((failure) => failure.proposalId).sort(), [full, short].sort())
  assert.equal(getProposal(target.db, full)?.status, "failed")
  assert.equal(getProposal(target.db, short)?.status, "failed")
  assert.equal(existsSync(file), false)
})

test("an ambiguous prefix touches nothing and keeps the marker", async () => {
  const target = await rig()
  const prefix = SHA.slice(0, 7)
  const exact = appliedProposal(target.db, "20261121-155859", prefix)
  const longer = appliedProposal(target.db, "20261121-160001", `${prefix}${SHA.slice(7)}`)
  const file = await writeMarker(target.home, `${prefix} quickcheck: ambiguous\n`)

  assert.deepEqual(consume(target), [])

  assert.equal(existsSync(file), true)
  assert.equal(getProposal(target.db, exact)?.status, "applied")
  assert.equal(getProposal(target.db, longer)?.status, "applied")
  assert.equal(target.warns.length, 1)
  assert.match(target.warns[0] ?? "", /2 applied .* match that merged commit — ambiguous, keeping the marker/)
})

test("a database that throws while updating keeps the marker", async () => {
  const target = await rig()
  appliedProposal(target.db)
  const file = await writeMarker(target.home, `${SHA} quickcheck: verify-boot FAIL at step 3\n`)
  target.db.close()

  assert.deepEqual(consume(target), [])

  assert.equal(existsSync(file), true)
  assert.match(target.warns[0] ?? "", /could not look up the applied proposal for/)
})

test("unparseable lines stay in the marker when archiving to .rejected fails", async () => {
  const target = await rig()
  const id = appliedProposal(target.db, "20261121-155859", SHA)
  await mkdir(path.join(target.home, REJECTED_MARKER))
  const file = await writeMarker(target.home, `${SHA} quickcheck: boot failed\ngarbled line\n`)

  const consumed = consume(target)

  assert.equal(consumed.length, 1)
  assert.equal(consumed[0]?.proposalId, id)
  assert.equal(getProposal(target.db, id)?.status, "failed")
  assert.equal(existsSync(file), true, "marker must not be deleted when .rejected archive fails")
  assert.equal(readFileSync(file, "utf8"), "garbled line\n")
  assert.ok(target.warns.some((line) => line.includes("could not archive 1 unparseable")))
})
