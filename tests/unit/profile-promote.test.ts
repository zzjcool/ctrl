import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import {
  PROFILE_DEFAULT_SECTION,
  PROFILE_MAX_BYTES,
  PROFILE_SECTIONS,
  profileOnDiskBytes,
  readProfile,
} from "../../src/memory/profile.ts"
import { promoteToProfile } from "../../src/memory/profile-promote.ts"
import {
  closeFixture,
  newFixture,
  opsRows,
  runTool,
  seedMemories,
  toolHarness,
  type Fixture,
  type ToolHarness,
} from "./compaction-fixture.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Promotion {
  ok: boolean
  output: string
  json: Record<string, unknown>
}

async function promote(harness: ToolHarness, args: Record<string, unknown>): Promise<Promotion> {
  const result = await runTool(harness, "memory_promote", args)
  const json = result.output.startsWith("{") ? (JSON.parse(result.output) as Record<string, unknown>) : {}
  return { ok: result.ok, output: result.output, json }
}

function diffOf(promotion: Promotion): { added: string[]; removed: string[] } {
  const diff = promotion.json.diff as { added?: string[]; removed?: string[] } | undefined
  assert.ok(diff !== undefined, promotion.output)
  return { added: diff.added ?? [], removed: diff.removed ?? [] }
}

function reasonOf(promotion: Promotion): string {
  const rejected = promotion.json.rejected as Array<{ reason?: string }> | undefined
  return rejected?.[0]?.reason ?? promotion.output
}

function historyNames(home: string): string[] {
  try {
    return readdirSync(path.join(home, "profile.history")).sort()
  } catch {
    return []
  }
}

function promoteOps(fixture: Fixture): Array<Record<string, unknown>> {
  return opsRows(fixture).filter((row) => row.op === "promote")
}

function entryOf(row: Record<string, unknown>, key: "before" | "after"): Record<string, unknown> {
  const parsed = JSON.parse(String(row[key])) as Array<Record<string, unknown>>
  const first = parsed[0]
  assert.ok(first !== undefined, `${key} must carry the profile snapshot`)
  return first
}

test("a profile promotion writes profile.md, archives the old text and reports a line diff", async () => {
  const fixture = newFixture("ctrl-profile-promote-")
  const seeded = seedMemories(fixture, [{ text: "回答先给结论", kind: "preference", importance: 0.8 }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const first = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      text: "- 回答先给结论",
      evidence: seeded.ids,
    })
    assert.equal(first.ok, true, first.output)
    assert.deepEqual(Object.keys(first.json).sort(), ["applied", "diff", "ok", "profile", "rejected"], "the profile branch has one shape")
    assert.deepEqual(Object.keys(first.json.profile as object).sort(), ["budget", "bytes", "overBudget", "path"])
    assert.equal(readProfile(fixture.home)?.trim(), "## 用户偏好\n- 回答先给结论")
    assert.deepEqual(diffOf(first), { added: ["## 用户偏好", "- 回答先给结论"], removed: [] })
    assert.deepEqual(first.json.profile, {
      path: path.join(fixture.home, "profile.md"),
      bytes: Buffer.byteLength("## 用户偏好\n- 回答先给结论\n", "utf8"),
      budget: PROFILE_MAX_BYTES,
      overBudget: false,
    })

    const second = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      mode: "replace",
      text: "- 先给结论再给理由",
      evidence: seeded.ids,
    })
    assert.equal(second.ok, true, second.output)
    assert.deepEqual(diffOf(second), { added: ["- 先给结论再给理由"], removed: ["- 回答先给结论"] })
    assert.doesNotMatch(readProfile(fixture.home) ?? "", /回答先给结论/u)

    const names = historyNames(fixture.home)
    assert.equal(names.length, 1, "the replaced version is archived")
    assert.equal(readFileSync(path.join(fixture.home, "profile.history", names[0] ?? ""), "utf8").trim(), "## 用户偏好\n- 回答先给结论")

    const ops = promoteOps(fixture)
    assert.equal(ops.length, 2)
    assert.equal(ops[0]?.actor, "compactor")
    assert.equal(ops[0]?.run_id, "run-test")
    assert.deepEqual(JSON.parse(String(ops[0]?.targets)), [], "a promotion touches no memory row")
    const before = entryOf(ops[0] ?? {}, "before")
    const after = entryOf(ops[0] ?? {}, "after")
    assert.equal(before.created, true, "the first promotion created profile.md")
    assert.equal(before.text, "")
    assert.equal(before.snapshot, "profile", "the snapshot carries its own tag")
    assert.equal(after.section, "用户偏好")
    assert.equal(after.mode, "append")
    assert.equal(after.text, "## 用户偏好\n- 回答先给结论")
    assert.deepEqual((after.diff as { added: string[] }).added, ["## 用户偏好", "- 回答先给结论"])
    assert.equal(entryOf(ops[1] ?? {}, "before").text, "## 用户偏好\n- 回答先给结论")
    assert.equal(entryOf(ops[1] ?? {}, "after").text, "## 用户偏好\n- 先给结论再给理由")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the profile budget counts the bytes the file really holds: 8192 pass and 8193 is refused", async () => {
  const fixture = newFixture("ctrl-profile-budget-")
  const seeded = seedMemories(fixture, [{ text: "the profile is capped at eight kilobytes" }])
  const harness = toolHarness(fixture, seeded.ids)
  const line = "a".repeat(999)
  try {
    for (let index = 0; index < 8; index += 1) {
      const grown = await promote(harness, { target: "profile", section: "系统现状", text: line, evidence: seeded.ids })
      assert.equal(grown.ok, true, grown.output)
    }
    const onDisk = (): number => Buffer.byteLength(`${(readProfile(fixture.home) ?? "").trim()}\n`, "utf8")
    assert.equal(onDisk(), 8_016)
    assert.equal(
      Buffer.byteLength(readFileSync(path.join(fixture.home, "profile.md"), "utf8"), "utf8"),
      8_016,
      "the file is the body plus one newline",
    )

    const over = await promote(harness, {
      target: "profile",
      section: "系统现状",
      text: "b".repeat(177),
      evidence: seeded.ids,
    })
    assert.equal(over.ok, false, over.output)
    const reason = reasonOf(over)
    assert.match(reason, /8194 bytes/u, reason)
    assert.match(reason, /8192 byte budget/u, reason)
    assert.match(reason, /merge sections down/u, reason)
    assert.equal(onDisk(), 8_016, "a refusal writes nothing")

    const exact = await promote(harness, {
      target: "profile",
      section: "系统现状",
      text: "c".repeat(175),
      evidence: seeded.ids,
    })
    assert.equal(exact.ok, true, exact.output)
    assert.equal(onDisk(), PROFILE_MAX_BYTES)
    assert.equal(Buffer.byteLength(readFileSync(path.join(fixture.home, "profile.md"), "utf8"), "utf8"), PROFILE_MAX_BYTES)

    const rejected = promoteOps(fixture).filter((row) => Number(row.accepted) === 0)
    assert.equal(rejected.length, 1, "the refusal is audited like every other op")
    assert.match(String(rejected[0]?.reject_reason), /8194 bytes/u)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a failed staged write leaves profile.md and its history exactly as they were", async () => {
  const fixture = newFixture("ctrl-profile-stage-")
  const seeded = seedMemories(fixture, [{ text: "a staged write either lands whole or not at all" }])
  const staged = "500000"
  const harness = toolHarness(fixture, seeded.ids, undefined, () => staged)
  const blocker = path.join(fixture.home, `.profile.md.${process.pid}.${staged}.tmp`)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- first", evidence: seeded.ids })).ok, true)
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- second", evidence: seeded.ids })).ok, true)
    const before = readProfile(fixture.home)
    const history = historyNames(fixture.home)
    assert.equal(history.length, 1)

    mkdirSync(blocker, { recursive: true })
    writeFileSync(path.join(blocker, "keep.txt"), "keep\n")
    const failed = await promote(harness, { target: "profile", section: "系统现状", text: "- third", evidence: seeded.ids })
    assert.equal(failed.ok, false, failed.output)
    assert.match(reasonOf(failed), /profile write failed/u)

    assert.equal(readProfile(fixture.home), before, "profile.md keeps the text it had")
    assert.deepEqual(historyNames(fixture.home), history, "the stash the failed write made is gone again")
    assert.deepEqual(
      readdirSync(blocker),
      ["keep.txt"],
      "a staging path that turns out to be a directory is never deleted as a tree",
    )
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a failed rename leaves profile.md exactly as it was and no staging file behind", async () => {
  const fixture = newFixture("ctrl-profile-rename-")
  const seeded = seedMemories(fixture, [{ text: "renaming onto a directory cannot work" }])
  const harness = toolHarness(fixture, seeded.ids)
  const target = path.join(fixture.home, "profile.md")
  try {
    mkdirSync(target, { recursive: true })
    writeFileSync(path.join(target, "keep.txt"), "keep\n")
    const failed = await promote(harness, { target: "profile", section: "系统现状", text: "- no way", evidence: seeded.ids })
    assert.equal(failed.ok, false, failed.output)
    assert.match(reasonOf(failed), /profile write failed/u)
    assert.deepEqual(readdirSync(target), ["keep.txt"], "the path is untouched")
    assert.deepEqual(
      readdirSync(fixture.home).filter((name) => name.endsWith(".tmp")),
      [],
      "the staging file is cleaned up",
    )
    assert.deepEqual(historyNames(fixture.home), [], "an unreadable profile stashes no history")
    assert.equal(readProfile(fixture.home), undefined)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the profile history keeps thirty versions and drops the oldest", async () => {
  const fixture = newFixture("ctrl-profile-history-")
  let tick = Date.parse("2026-12-07T00:00:00.000Z")
  const now = (): Date => {
    tick += 1_000
    return new Date(tick)
  }
  const seeded = seedMemories(fixture, [{ text: "history is capped" }])
  const harness = toolHarness(fixture, seeded.ids, now)
  try {
    const versions: string[] = []
    for (let index = 0; index < 32; index += 1) {
      const text = `- 第 ${index} 条约定`
      versions.push(text)
      const written = await promote(harness, { target: "profile", section: "长期约定", text, evidence: seeded.ids })
      assert.equal(written.ok, true, written.output)
    }
    const names = historyNames(fixture.home)
    assert.equal(names.length, 30, "the history is capped, not unbounded")
    const archived = names.map((name) => readFileSync(path.join(fixture.home, "profile.history", name), "utf8").trim())
    assert.equal(
      archived.includes("## 长期约定\n- 第 0 条约定"),
      false,
      "the oldest version is the one dropped",
    )
    assert.equal(
      archived.includes("## 长期约定\n- 第 0 条约定\n- 第 1 条约定"),
      true,
      "the second oldest is still there",
    )
    assert.match(readProfile(fixture.home) ?? "", /第 31 条约定/u)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the profile and its promotion audit row agree after the database is closed and reopened", async () => {
  const fixture = newFixture("ctrl-profile-restart-")
  const seeded = seedMemories(fixture, [{ text: "a restart must not move the profile" }])
  const harness = toolHarness(fixture, seeded.ids)
  const home = fixture.home
  try {
    const written = await promote(harness, { target: "profile", section: "进行中主线", text: "- P4 分层", evidence: seeded.ids })
    assert.equal(written.ok, true, written.output)
    const audited = entryOf(promoteOps(fixture)[0] ?? {}, "after")
    harness.close()
    fixture.db.close()

    const reopened = openMemoryDb(memoryDbPath(home))
    try {
      assert.equal(readProfile(home)?.trim(), audited.text)
      assert.equal(Buffer.byteLength(`${(readProfile(home) ?? "").trim()}\n`, "utf8"), audited.bytes)
    } finally {
      reopened.close()
    }
  } finally {
    rmTreeSync(home)
  }
})

test("a promotion is refused without evidence, a known section or a known mode", async () => {
  const fixture = newFixture("ctrl-profile-refusals-")
  const seeded = seedMemories(fixture, [{ text: "the guard rails are real" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const noEvidence = await promote(harness, { target: "profile", section: "用户偏好", text: "- x" })
    assert.equal(noEvidence.ok, false)
    assert.match(reasonOf(noEvidence), /needs evidence ids/u)

    const badSection = await promote(harness, {
      target: "profile",
      section: "别的章节",
      text: "- x",
      evidence: seeded.ids,
    })
    assert.equal(badSection.ok, false)
    assert.match(reasonOf(badSection), new RegExp(`must be one of ${PROFILE_SECTIONS.join(", ")}`, "u"))

    const badMode = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      mode: "prepend",
      text: "- x",
      evidence: seeded.ids,
    })
    assert.equal(badMode.ok, false)
    assert.match(reasonOf(badMode), /mode must be append or replace/u)

    const modeOnAgentsMd = await promote(harness, {
      target: "agents_md",
      section: "Testing",
      mode: "bogus",
      text: "- x",
      evidence: seeded.ids,
    })
    assert.equal(modeOnAgentsMd.ok, false)
    assert.match(reasonOf(modeOnAgentsMd), /mode must be append or replace/u)

    const tooLong = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      text: "长".repeat(4_001),
      evidence: seeded.ids,
    })
    assert.equal(tooLong.ok, false)
    assert.match(reasonOf(tooLong), /over 4000 characters/u)

    const ghost = await promote(harness, { target: "profile", section: "用户偏好", text: "- x", evidence: ["m-ghost"] })
    assert.equal(ghost.ok, false)
    assert.match(reasonOf(ghost), /evidence does not exist: m-ghost/u)

    assert.equal(readProfile(fixture.home), undefined, "no refusal writes a profile")
    assert.equal(promoteOps(fixture).filter((row) => Number(row.accepted) === 1).length, 0)
    assert.equal(promoteOps(fixture).length, 6, "every refusal is audited")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("promote evidence has to be visible: a memory that is no longer raw or live is refused", async () => {
  const fixture = newFixture("ctrl-profile-visibility-")
  const seeded = seedMemories(fixture, [
    { text: "a retired memory cannot justify a promotion" },
    { text: "a memory outside the batch cannot either" },
  ])
  const harness = toolHarness(fixture, [seeded.ids[0] as string])
  try {
    const retired = seeded.ids[0] as string
    fixture.db.prepare("UPDATE memories SET state = 'retired', into_id = ? WHERE id = ?").run(seeded.ids[1], retired)
    const gone = await promote(harness, { target: "profile", section: "系统现状", text: "- x", evidence: [retired] })
    assert.equal(gone.ok, false, gone.output)
    assert.match(reasonOf(gone), /is retired, not raw or live/u)

    const outside = await promote(harness, { target: "profile", section: "系统现状", text: "- x", evidence: [seeded.ids[1]] })
    assert.equal(outside.ok, false, outside.output)
    assert.match(reasonOf(outside), /neither in this batch nor recalled this round/u)
    assert.equal(readProfile(fixture.home), undefined)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a missing section falls back to the default one and an unheaded profile is migrated whole", async () => {
  const fixture = newFixture("ctrl-profile-legacy-")
  const seeded = seedMemories(fixture, [{ text: "an old profile has no headings" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const legacy = `- 旧档案：${"答".repeat(300)}`
    writeFileSync(path.join(fixture.home, "profile.md"), `${legacy}\n`, "utf8")
    const written = await promote(harness, { target: "profile", text: "- 新的约定", evidence: seeded.ids })
    assert.equal(written.ok, true, written.output)
    const body = readProfile(fixture.home) ?? ""
    assert.match(body, new RegExp(`^## ${PROFILE_DEFAULT_SECTION}\\n`, "u"), "the text lands in the default section")
    assert.ok(body.includes(legacy), "the legacy body survives character for character")
    assert.match(body, /- 新的约定/u)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a promotion that would not change a line reports unchanged and writes no accepted audit row", async () => {
  const fixture = newFixture("ctrl-profile-unchanged-")
  const seeded = seedMemories(fixture, [{ text: "the same text twice is not a promotion" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- 一条", evidence: seeded.ids })).ok, true)
    const accepted = promoteOps(fixture).filter((row) => Number(row.accepted) === 1).length
    const same = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: "- 一条",
      evidence: seeded.ids,
    })
    assert.equal(same.ok, true, same.output)
    assert.deepEqual(Object.keys(same.json).sort(), ["applied", "ok", "profile", "rejected", "unchanged"], "an unchanged promotion is its own shape")
    assert.equal(same.json.unchanged, true)
    assert.equal(same.json.diff, undefined, "an unchanged promotion carries no diff")
    assert.equal(
      promoteOps(fixture).filter((row) => Number(row.accepted) === 1).length,
      accepted,
      "nothing was written, so no accepted op was recorded",
    )
    assert.deepEqual(historyNames(fixture.home), [], "and no history version was stashed")

    const reordered = ["> a", "> b"].join("\n")
    writeFileSync(path.join(fixture.home, "profile.md"), `## 系统现状\n${reordered}\n`, "utf8")
    const swapped = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: ["> b", "> a"].join("\n"),
      evidence: seeded.ids,
    })
    assert.equal(swapped.ok, true, swapped.output)
    assert.equal(swapped.json.unchanged, true, "a pure line reorder is not a change worth writing")
    assert.equal(readProfile(fixture.home)?.trim(), `## 系统现状\n${reordered}`, "the file keeps its order")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a profile that changed underneath the promotion is refused instead of overwritten", async () => {
  const fixture = newFixture("ctrl-profile-underneath-")
  const original = "## 系统现状\n- 原来的"
  const raced = "## 系统现状\n- 另一个 run 写的"
  writeFileSync(path.join(fixture.home, "profile.md"), `${original}\n`, "utf8")
  let reads = 0
  try {
    const outcome = promoteToProfile({
      agentHome: fixture.home,
      section: "系统现状",
      mode: "append",
      text: "- 我写的",
      now: new Date("2026-12-07T00:00:00.000Z"),
      read: () => {
        reads += 1
        return reads === 1 ? original : raced
      },
    })
    assert.equal(outcome.ok, false)
    const reason = outcome.ok ? "" : outcome.reason
    assert.match(reason, /profile\.md changed underneath this promotion/u)
    assert.match(reason, new RegExp(`${profileOnDiskBytes(original)} bytes`, "u"))
    assert.match(reason, new RegExp(`${profileOnDiskBytes(raced)} bytes`, "u"))
    assert.equal(reads, 2, "the promotion reads the profile twice: once to compute, once before it writes")
    assert.equal(readProfile(fixture.home)?.trim(), original, "the other run's text was never overwritten by this one")
  } finally {
    closeFixture(fixture)
  }
})

test("a promotion whose audit row cannot be written puts profile.md back", async () => {
  const fixture = newFixture("ctrl-profile-audit-")
  const seeded = seedMemories(fixture, [{ text: "no file change without an op row" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- 第一条", evidence: seeded.ids })).ok, true)
    const before = readProfile(fixture.home)
    fixture.db.exec("ALTER TABLE memory_ops RENAME TO memory_ops_off")
    const failed = await promote(harness, { target: "profile", section: "系统现状", text: "- 第二条", evidence: seeded.ids })
    fixture.db.exec("ALTER TABLE memory_ops_off RENAME TO memory_ops")
    assert.equal(failed.ok, false, failed.output)
    assert.match(reasonOf(failed), /profile\.md was put back as it was/u)
    assert.equal(readProfile(fixture.home), before, "profile.md holds exactly what it held before the failed promotion")
    assert.equal(
      promoteOps(fixture).filter((row) => Number(row.accepted) === 1).length,
      1,
      "the only accepted op is the promotion that was audited",
    )
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("the promote tool is reachable from the compaction run alone: no route and no cli command", () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..")
  const offenders: string[] = []
  for (const dir of ["src/server", "src/cli"]) {
    for (const file of sourceFiles(path.join(repoRoot, dir))) {
      const source = readFileSync(file, "utf8")
      if (/memory_promote|promoteToProfile|COMPACTION_PROMOTE_TOOL/u.test(source)) {
        offenders.push(path.relative(repoRoot, file))
      }
    }
  }
  assert.deepEqual(offenders, [], "a promotion is written by the compaction run and by nothing else")
  const wiring = sourceFiles(path.join(repoRoot, "src"))
    .filter((file) => !file.endsWith(path.join("memory", "compaction-tools.ts")))
    .filter((file) => readFileSync(file, "utf8").includes("createCompactionTools("))
    .map((file) => path.relative(repoRoot, file))
  assert.deepEqual(wiring, [path.join("src/memory/compaction.ts")], "only the run builds the six proposal tools")
})

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "vendor") sourceFiles(full, out)
      continue
    }
    if (full.endsWith(".ts")) out.push(full)
  }
  return out
}
