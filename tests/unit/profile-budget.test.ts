import assert from "node:assert/strict"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import {
  PROFILE_MAX_BYTES,
  PROFILE_SHRINK_GUARD_MIN_BYTES,
  profileOnDiskBytes,
  profileShrinkFloor,
  readProfile,
  writeProfile,
} from "../../src/memory/profile.ts"
import { closeFixture, newFixture, opsRows, runTool, seedMemories, toolHarness, type ToolHarness } from "./compaction-fixture.ts"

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

function reasonOf(promotion: Promotion): string {
  const rejected = promotion.json.rejected as Array<{ reason?: string }> | undefined
  return rejected?.[0]?.reason ?? promotion.output
}

function bytesOf(profile: string): number {
  return profileOnDiskBytes(profile)
}

const SECTIONS: ReadonlyArray<readonly [string, number]> = [
  ["用户偏好", 1_589],
  ["长期约定", 4_748],
  ["系统现状", 9_113],
  ["进行中主线", 86_883],
]

function realShaped(): string {
  return SECTIONS.map(([title, bytes]) => `## ${title}\n- ${"a".repeat(bytes - 4)}`).join("\n\n")
}

test("an over-budget profile reaches the budget in two shrinking replaces, however deep the cut", async () => {
  const fixture = newFixture("ctrl-profile-converge-")
  const seeded = seedMemories(fixture, [{ text: "the real profile is 102KB and has to come down" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    writeFileSync(path.join(fixture.home, "profile.md"), `${realShaped()}\n`, "utf8")
    const start = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(start > 100_000 && start < 110_000, `the fixture is ${start} bytes`)

    const first = await promote(harness, {
      target: "profile",
      section: "进行中主线",
      mode: "replace",
      text: "- 只剩一条主线",
      evidence: seeded.ids,
    })
    assert.equal(first.ok, true, first.output)
    const afterFirst = bytesOf(readProfile(fixture.home) ?? "")
    assert.equal((first.json.profile as { bytes: number }).bytes, afterFirst)
    assert.equal((first.json.profile as { overBudget: boolean }).overBudget, true, "the first step is still over budget")
    assert.ok(afterFirst < start / 2, `one replace cut ${start} to ${afterFirst}: the half guard never applied`)

    const second = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: "- 记忆库是 SQLite",
      evidence: seeded.ids,
    })
    assert.equal(second.ok, true, second.output)
    const settled = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(settled <= PROFILE_MAX_BYTES, `settled at ${settled} bytes`)
    assert.equal((second.json.profile as { overBudget: boolean }).overBudget, false)

    const appended = await promote(harness, {
      target: "profile",
      section: "长期约定",
      text: "- 交活前跑全量测试",
      evidence: seeded.ids,
    })
    assert.equal(appended.ok, true, appended.output)
    assert.equal((appended.json.profile as { overBudget: boolean }).overBudget, false)
    assert.match(readProfile(fixture.home) ?? "", /- 交活前跑全量测试/u)

    const steps = opsRows(fixture).filter((row) => row.op === "promote")
    assert.equal(steps.length, 3, "two shrinking replaces and the append that follows them")
    assert.ok(opsRows(fixture).length === 3)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a shrinking replace over budget has to shed a real amount, or it would never get there", async () => {
  const fixture = newFixture("ctrl-profile-progress-")
  const seeded = seedMemories(fixture, [{ text: "one byte at a time never converges" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const wide = [`## 用户偏好\n- abcdef`, `## 系统现状\n${"- 一条很长的现状\n".repeat(400)}`].join("\n\n")
    writeFileSync(path.join(fixture.home, "profile.md"), `${wide}\n`, "utf8")
    const start = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(start > PROFILE_MAX_BYTES)
    const floor = profileShrinkFloor(start)
    assert.ok(floor >= PROFILE_SHRINK_GUARD_MIN_BYTES)

    const oneByte = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      mode: "replace",
      text: "- abcde",
      evidence: seeded.ids,
    })
    assert.equal(oneByte.ok, false, oneByte.output)
    assert.match(reasonOf(oneByte), new RegExp(`${floor} bytes`, "u"))
    assert.match(reasonOf(oneByte), /never gets it under budget/u)
    assert.equal(bytesOf(readProfile(fixture.home) ?? ""), start, "a refused shrink writes nothing")

    const sameBytes = await promote(harness, {
      target: "profile",
      section: "用户偏好",
      mode: "replace",
      text: "- abcdeg",
      evidence: seeded.ids,
    })
    assert.equal(sameBytes.ok, false, sameBytes.output)
    assert.match(reasonOf(sameBytes), /over the 8192 byte budget/u)

    const small = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: "- 一条现状",
      evidence: seeded.ids,
    })
    assert.equal(small.ok, true, small.output)
    const now = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(start - now >= floor, `the accepted step shed ${start - now} bytes`)
    assert.ok(now <= PROFILE_MAX_BYTES)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a shrink that leaves the profile over budget is accepted as long as it makes progress", async () => {
  const fixture = newFixture("ctrl-profile-still-over-")
  const seeded = seedMemories(fixture, [{ text: "one step need not reach the budget" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const wide = [
      `## 系统现状\n${"- 现状一行\n".repeat(1_200)}`,
      `## 进行中主线\n${"- 主线一行\n".repeat(2_000)}`,
    ].join("\n\n")
    writeFileSync(path.join(fixture.home, "profile.md"), `${wide}\n`, "utf8")
    const start = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(start > PROFILE_MAX_BYTES * 2)

    const shrunk = await promote(harness, {
      target: "profile",
      section: "进行中主线",
      mode: "replace",
      text: "- 主线一行",
      evidence: seeded.ids,
    })
    assert.equal(shrunk.ok, true, shrunk.output)
    const now = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(now > PROFILE_MAX_BYTES, `still over budget at ${now} bytes`)
    assert.equal((shrunk.json.profile as { overBudget: boolean }).overBudget, true)
    assert.equal((shrunk.json.profile as { bytes: number }).bytes, now)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("inside the budget one replace may not cut a section in half, whichever section it is", async () => {
  const fixture = newFixture("ctrl-profile-section-guard-")
  const seeded = seedMemories(fixture, [{ text: "a section is not free to lose half its text" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const section = (title: string, body: string): string => `## ${title}\n${body}`
    const wide = [
      section("用户偏好", "- a".repeat(660)),
      section("长期约定", "- b".repeat(660)),
      section("系统现状", "- c".repeat(660)),
      section("进行中主线", "- d".repeat(660)),
    ].join("\n\n")
    writeFileSync(path.join(fixture.home, "profile.md"), `${wide}\n`, "utf8")
    const start = bytesOf(readProfile(fixture.home) ?? "")
    assert.ok(start <= PROFILE_MAX_BYTES, `the fixture fits the budget at ${start} bytes`)

    const halved = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: "- 只剩一行",
      evidence: seeded.ids,
    })
    assert.equal(halved.ok, false, halved.output)
    assert.match(reasonOf(halved), /would cut it in half/u)
    assert.equal(bytesOf(readProfile(fixture.home) ?? ""), start, "the section keeps its text")

    const kept = await promote(harness, {
      target: "profile",
      section: "系统现状",
      mode: "replace",
      text: `- ${"c".repeat(1_198)}`,
      evidence: seeded.ids,
    })
    assert.equal(kept.ok, true, kept.output)
    assert.ok(bytesOf(readProfile(fixture.home) ?? "") < start, "a moderate trim still goes through")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a profile that cannot archive still takes the write and reports no history", async () => {
  const fixture = newFixture("ctrl-profile-history-fail-")
  const seeded = seedMemories(fixture, [{ text: "the write matters more than the archive" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    writeFileSync(path.join(fixture.home, "profile.history"), "not a directory\n", "utf8")
    const written = await promote(harness, { target: "profile", section: "系统现状", text: "- 一条", evidence: seeded.ids })
    assert.equal(written.ok, true, written.output)
    assert.equal(readProfile(fixture.home)?.trim(), "## 系统现状\n- 一条")
    assert.equal(readFileSync(path.join(fixture.home, "profile.history"), "utf8"), "not a directory\n")
    assert.equal(opsRows(fixture).filter((row) => row.op === "promote").length, 1)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("two writes in the same second do not overwrite one history version", () => {
  const fixture = newFixture("ctrl-profile-same-second-")
  const at = new Date("2026-12-07T10:00:00.000Z")
  try {
    writeProfile(fixture.home, "## 系统现状\n- 第一版", at)
    writeProfile(fixture.home, "## 系统现状\n- 第二版", at)
    writeProfile(fixture.home, "## 系统现状\n- 第三版", at)
    const names = readdirSync(path.join(fixture.home, "profile.history")).sort()
    assert.equal(names.length, 2, "the first write has nothing to archive")
    assert.equal(names.some((name) => name.endsWith("_0001.md")), true, "the second version of the same second gets a suffix")
    const kept = names.map((name) => readFileSync(path.join(fixture.home, "profile.history", name), "utf8").trim())
    assert.deepEqual(kept, ["## 系统现状\n- 第一版", "## 系统现状\n- 第二版"])
  } finally {
    rmSync(fixture.home, { recursive: true, force: true })
  }
})

test("a staging path occupied by a directory is left alone and the profile stays as it was", () => {
  const fixture = newFixture("ctrl-profile-discard-")
  const staged = "424242"
  const blocker = path.join(fixture.home, `.profile.md.${process.pid}.${staged}.tmp`)
  try {
    mkdirSync(blocker, { recursive: true })
    writeFileSync(path.join(blocker, "keep.txt"), "keep\n")
    writeProfile(fixture.home, "## 系统现状\n- 第一版")
    assert.throws(
      () => writeProfile(fixture.home, "## 系统现状\n- 第二版", new Date(), { stagingId: () => staged }),
      /EISDIR|EEXIST|ENOTEMPTY/u,
    )
    assert.equal(readProfile(fixture.home)?.trim(), "## 系统现状\n- 第一版", "the profile was never replaced")
    assert.deepEqual(readdirSync(blocker), ["keep.txt"], "the directory tree is not deleted")
    assert.deepEqual(readdirSync(path.join(fixture.home, "profile.history")).length, 0, "the stash the failed write made is gone")
  } finally {
    rmSync(fixture.home, { recursive: true, force: true })
  }
})
