import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { PROFILE_DEFAULT_SECTION, PROFILE_MAX_BYTES, PROFILE_SECTIONS, parseProfileSections, readProfile } from "../../src/memory/profile.ts"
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

const HEAD = "## 用户偏好\n- 只说中文"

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
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "回答先给结论", kind: "preference", importance: 0.8 }])
    const first = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      text: "- 回答先给结论",
      evidence: seeded.ids,
    })
    assert.equal(first.ok, true, first.output)
    assert.equal(readProfile(fixture.home)?.trim(), "## 用户偏好\n- 回答先给结论")
    assert.deepEqual(diffOf(first), { added: ["## 用户偏好", "- 回答先给结论"], removed: [] })
    assert.deepEqual(first.json.profile, {
      path: path.join(fixture.home, "profile.md"),
      bytes: Buffer.byteLength("## 用户偏好\n- 回答先给结论", "utf8"),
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

test("the profile budget is exact: 8192 bytes pass and 8193 bytes are refused with both numbers", async () => {
  const fixture = newFixture("ctrl-profile-budget-")
  const harness = toolHarness(fixture, [])
  const line = "a".repeat(999)
  try {
    const seeded = seedMemories(fixture, [{ text: "the profile is capped at eight kilobytes" }])
    for (let index = 0; index < 8; index += 1) {
      const grown = await promote(harness, { target: "profile", section: "系统现状", text: line, evidence: seeded.ids })
      assert.equal(grown.ok, true, grown.output)
    }
    assert.equal(Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8"), 8_015)

    const over = await promote(harness, {
      target: "profile",
      section: "系统现状",
      text: "b".repeat(177),
      evidence: seeded.ids,
    })
    assert.equal(over.ok, false, over.output)
    const reason = reasonOf(over)
    assert.match(reason, /8193 bytes/u, reason)
    assert.match(reason, /8192 byte budget/u, reason)
    assert.match(reason, /merge sections down/u, reason)
    assert.equal(Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8"), 8_015, "a refusal writes nothing")

    const exact = await promote(harness, {
      target: "profile",
      section: "系统现状",
      text: "c".repeat(176),
      evidence: seeded.ids,
    })
    assert.equal(exact.ok, true, exact.output)
    assert.equal(Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8"), PROFILE_MAX_BYTES)

    const rejected = promoteOps(fixture).filter((row) => Number(row.accepted) === 0)
    assert.equal(rejected.length, 1, "the refusal is audited like every other op")
    assert.match(String(rejected[0]?.reject_reason), /8193 bytes/u)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a failed staged write leaves profile.md and its history exactly as they were", async () => {
  const fixture = newFixture("ctrl-profile-stage-")
  const harness = toolHarness(fixture, [])
  const random = Math.random
  const blocker = path.join(fixture.home, `.profile.md.${process.pid}.500000.tmp`)
  try {
    const seeded = seedMemories(fixture, [{ text: "a staged write either lands whole or not at all" }])
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- first", evidence: seeded.ids })).ok, true)
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- second", evidence: seeded.ids })).ok, true)
    const before = readProfile(fixture.home)
    const history = historyNames(fixture.home)
    assert.equal(history.length, 1)

    mkdirSync(blocker, { recursive: true })
    Math.random = () => 0.5
    const failed = await promote(harness, { target: "profile", section: "系统现状", text: "- third", evidence: seeded.ids })
    Math.random = random
    assert.equal(failed.ok, false, failed.output)
    assert.match(reasonOf(failed), /profile write failed/u)

    assert.equal(readProfile(fixture.home), before, "profile.md keeps the text it had")
    assert.deepEqual(historyNames(fixture.home), history, "the stash the failed write made is gone again")
    assert.deepEqual(
      readdirSync(fixture.home).filter((name) => name.endsWith(".tmp")),
      [],
      "the blocked staging path is cleaned up too",
    )
  } finally {
    Math.random = random
    harness.close()
    closeFixture(fixture)
  }
})

test("a failed rename leaves profile.md exactly as it was and no staging file behind", async () => {
  const fixture = newFixture("ctrl-profile-rename-")
  const harness = toolHarness(fixture, [])
  const target = path.join(fixture.home, "profile.md")
  try {
    const seeded = seedMemories(fixture, [{ text: "renaming onto a directory cannot work" }])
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
  const harness = toolHarness(fixture, [], now)
  try {
    const seeded = seedMemories(fixture, [{ text: "history is capped" }])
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
  const harness = toolHarness(fixture, [])
  const home = fixture.home
  try {
    const seeded = seedMemories(fixture, [{ text: "a restart must not move the profile" }])
    const written = await promote(harness, { target: "profile", section: "进行中主线", text: "- P4 分层", evidence: seeded.ids })
    assert.equal(written.ok, true, written.output)
    const audited = entryOf(promoteOps(fixture)[0] ?? {}, "after")
    harness.close()
    fixture.db.close()

    const reopened = openMemoryDb(memoryDbPath(home))
    try {
      assert.equal(readProfile(home)?.trim(), audited.text)
      assert.equal(Buffer.byteLength((readProfile(home) ?? "").trim(), "utf8"), audited.bytes)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a promotion is refused without evidence, a known section or a known mode", async () => {
  const fixture = newFixture("ctrl-profile-refusals-")
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "the guard rails are real" }])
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
    assert.equal(promoteOps(fixture).length, 5, "every refusal is audited")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("an over-budget profile takes a merge that shrinks it and refuses the append that would grow it", async () => {
  const fixture = newFixture("ctrl-profile-merge-")
  const harness = toolHarness(fixture, [])
  const filler = "很久以前的一次排查结论：交付前先跑完四道门禁再提交，不要靠重跑抹红；"
  const big = [
    `## 用户偏好\n${"- 默认宽度值不合理就直接改默认值".padEnd(300, "偏")}`,
    `## 长期约定\n${"- 交活前跑全量测试".padEnd(900, "约")}`,
    `## 系统现状\n${"- 记忆库是 SQLite".padEnd(1_800, "现")}`,
    `## 进行中主线\n${Array.from({ length: 490 }, () => filler).join("")}`,
  ].join("\n\n")
  try {
    const seeded = seedMemories(fixture, [{ text: "an over-budget profile merges before it appends" }])
    writeFileSync(path.join(fixture.home, "profile.md"), `${big}\n`, "utf8")
    const grown = await promote(harness, { target: "profile", section: "用户偏好", text: "- 新的一条", evidence: seeded.ids })
    assert.equal(grown.ok, false, "an append never grows a profile past the budget")
    assert.match(reasonOf(grown), /over the 8192 byte budget/u)
    assert.match(reasonOf(grown), /merge sections down with mode replace first, then append/u)

    const merged = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      mode: "replace",
      text: "- 默认宽度值不合理就直接改默认值",
      evidence: seeded.ids,
    })
    assert.equal(merged.ok, true, merged.output)
    assert.deepEqual((merged.json.profile as { overBudget: boolean }).overBudget, true, "a merge step may still be over budget")
    assert.ok(Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8") > PROFILE_MAX_BYTES)

    const tooBigToMerge = await promote(harness, {
      target: "profile",
      section: "进行中主线",
      mode: "replace",
      text: "- 只留一句",
      evidence: seeded.ids,
    })
    assert.equal(tooBigToMerge.ok, false, "one replace cannot cut more than half the profile")
    assert.match(reasonOf(tooBigToMerge), /would shrink to/u)
    const hint = /takes a replacement of at least (\d+) characters, more than the 4000 one promote carries/u.exec(reasonOf(tooBigToMerge))
    assert.ok(hint !== null, reasonOf(tooBigToMerge))
    const total = Array.from((readProfile(fixture.home) ?? "").trim()).length
    const largest = parseProfileSections((readProfile(fixture.home) ?? "").trim())
      .sections.map((entry) => Array.from(entry.body).length)
      .reduce((left, right) => Math.max(left, right), 0)
    assert.equal(Number(hint[1]), largest - Math.floor(total / 2), "the hint is the shrink guard's own arithmetic")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a profile whose sections are small enough merges down under the budget and then takes an append", async () => {
  const fixture = newFixture("ctrl-profile-steps-")
  const harness = toolHarness(fixture, [])
  const section = (title: string, fill: string): string => `## ${title}\n${fill.repeat(3_000)}`
  const wide = [
    section("用户偏好", "a"),
    section("长期约定", "b"),
    section("系统现状", "c"),
    section("进行中主线", "d"),
  ].join("\n\n")
  try {
    const seeded = seedMemories(fixture, [{ text: "merge, merge, then append" }])
    writeFileSync(path.join(fixture.home, "profile.md"), `${wide}\n`, "utf8")
    const start = Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8")
    assert.ok(start > PROFILE_MAX_BYTES && start <= 12_200, `the fixture is ${start} bytes`)

    const steps: string[] = []
    for (let index = 0; index < 8; index += 1) {
      const current = (readProfile(fixture.home) ?? "").trim()
      if (Buffer.byteLength(current, "utf8") <= PROFILE_MAX_BYTES) break
      const titles = parseProfileSections(current).sections.map((entry) => entry.title)
      const title = titles[index % titles.length] ?? "用户偏好"
      const merged = await promote(harness, {
        target: "profile",
        section: title,
        mode: "replace",
        text: `${title}：只剩一行`,
        evidence: seeded.ids,
      })
      assert.equal(merged.ok, true, merged.output)
      steps.push(title)
    }
    const settled = Buffer.byteLength((readProfile(fixture.home) ?? "").trim(), "utf8")
    assert.ok(settled <= PROFILE_MAX_BYTES, `settled at ${settled} bytes`)
    assert.deepEqual(steps, ["用户偏好", "长期约定"], "each merge keeps more than half the profile")

    const appended = await promote(harness, { target: "profile", section: "系统现状", text: "- 现在可以追加了", evidence: seeded.ids })
    assert.equal(appended.ok, true, appended.output)
    assert.deepEqual((appended.json.profile as { overBudget: boolean }).overBudget, false)
    assert.ok((readProfile(fixture.home) ?? "").includes("- 现在可以追加了"))
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a missing section falls back to the default one and an unheaded profile is migrated whole", async () => {
  const fixture = newFixture("ctrl-profile-legacy-")
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "an old profile has no headings" }])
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
