import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { JobRunner } from "../../src/jobs/runner.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { createMemoryIndex } from "../../src/memory/index.ts"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { readProfile, writeProfile } from "../../src/memory/profile.ts"
import { createMemoryRollbackTool } from "../../src/memory/rollback-tool.ts"
import { createTools } from "../../src/tools/index.ts"
import { parseStringList } from "../../src/memory/values.ts"
import {
  closeFixture,
  newFixture,
  opsRows,
  runTool,
  seedMemories,
  stateOf,
  toolHarness,
  type Fixture,
  type ToolHarness,
} from "./compaction-fixture.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const SHORT = "## 系统现状\n- 只有一行"
const BODY = "- 只有一行"
const LONG = `## 系统现状\n${BODY}\n${"长".repeat(2_000)}`

interface PromoteResult {
  ok: boolean
  output: string
}

async function promote(harness: ToolHarness, args: Record<string, unknown>): Promise<PromoteResult> {
  return runTool(harness, "memory_promote", args)
}

function promoteOpIds(fixture: Fixture): string[] {
  return opsRows(fixture)
    .filter((row) => row.op === "promote" && Number(row.accepted) === 1)
    .map((row) => String(row.id))
}

function rollbackRows(fixture: Fixture): Array<Record<string, unknown>> {
  return opsRows(fixture).filter((row) => row.op === "rollback")
}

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

test("a promote rollback restores the older profile even when it is half the size", async () => {
  const fixture = newFixture("ctrl-profile-rollback-")
  const seeded = seedMemories(fixture, [{ text: "rolling a promotion back restores the old text" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "长".repeat(2_000), evidence: seeded.ids })).ok, true)
    assert.equal(readProfile(fixture.home)?.trim(), LONG)
    assert.throws(() => writeProfile(fixture.home, SHORT), /more than half/u, "the shrink guard still guards plain writes")

    const [, grown] = promoteOpIds(fixture) as [string, string]
    const summary = rollbackCompactionOps(fixture.db, { opId: grown, agentHome: fixture.home })
    assert.equal(summary.ok, true, summary.reason ?? "")
    assert.deepEqual(summary.profiles, [grown], "the rollback names the profile it rewrote")
    assert.equal(readProfile(fixture.home)?.trim(), SHORT, "the shallower text is back, character for character")
    assert.deepEqual(summary.conflicts, [])
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a promote rollback refuses to overwrite a profile that moved on: the CAS conflict is reported", async () => {
  const fixture = newFixture("ctrl-profile-cas-")
  const seeded = seedMemories(fixture, [{ text: "a late rollback must not eat a newer promotion" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    const [first] = promoteOpIds(fixture) as [string]
    const newer = "## 系统现状\n- 只有一行\n- 后来又加了一行"
    writeProfile(fixture.home, newer)

    const summary = rollbackCompactionOps(fixture.db, { opId: first, agentHome: fixture.home })
    assert.equal(summary.ok, false)
    assert.equal(summary.replayed, 0)
    assert.equal(summary.conflicts.length, 1)
    assert.match(summary.conflicts[0]?.reason ?? "", /is not the \d+ byte version promote op/u)
    assert.match(summary.reason ?? "", /nothing was replayed: 1 op\(s\) conflicted/u, "a conflict is never dressed up as an old rollback")
    assert.equal(readProfile(fixture.home)?.trim(), newer, "the newer profile is left alone")
    assert.equal(rollbackRows(fixture).length, 0, "a refused rollback writes no rollback row")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("rolling back the promotion that created profile.md removes the file and records the rollback", async () => {
  const fixture = newFixture("ctrl-profile-create-")
  const seeded = seedMemories(fixture, [{ text: "the first promotion creates the file" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), true)
    const [created] = promoteOpIds(fixture) as [string]

    const summary = rollbackCompactionOps(fixture.db, { opId: created, agentHome: fixture.home })
    assert.equal(summary.ok, true, summary.reason ?? "")
    assert.deepEqual(summary.profilesRemoved, [created])
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false, "there was no profile before, so none is left")
    const rollbacks = rollbackRows(fixture)
    assert.equal(rollbacks.length, 1, "the rollback itself is audited")
    assert.equal(rollbacks[0]?.actor, "agent")
    const after = JSON.parse(String(rollbacks[0]?.after)) as Array<Record<string, unknown>>
    assert.equal(after.some((entry) => entry.created === true && entry.path === path.join(fixture.home, "profile.md")), true)
    assert.equal(after.every((entry) => entry.snapshot === "profile" || entry.snapshot === "memory"), true)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a promote rollback still works after the profile history was trimmed away", async () => {
  const fixture = newFixture("ctrl-profile-trim-")
  const seeded = seedMemories(fixture, [{ text: "the op carries the text, not the history" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    assert.equal(
      (await promote(harness, { target: "profile", section: "系统现状", text: "长".repeat(2_000), evidence: seeded.ids })).ok,
      true,
    )
    const historyDir = path.join(fixture.home, "profile.history")
    assert.equal(readdirSync(historyDir).length, 1)
    for (const name of readdirSync(historyDir)) rmSync(path.join(historyDir, name), { force: true })
    assert.deepEqual(readdirSync(historyDir), [], "the history is gone")

    const [, grown] = promoteOpIds(fixture) as [string, string]
    const summary = rollbackCompactionOps(fixture.db, { opId: grown, agentHome: fixture.home })
    assert.equal(summary.ok, true, summary.reason ?? "")
    assert.equal(readProfile(fixture.home)?.trim(), SHORT, "the op's own snapshot is enough")
    assert.equal(readdirSync(historyDir).length, 1, "the restore archives the version it replaced")
    assert.equal(readFileSync(path.join(historyDir, readdirSync(historyDir)[0] ?? ""), "utf8").trim(), LONG)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("two promotions of one run roll back in reverse, each compare-and-set passing", async () => {
  const fixture = newFixture("ctrl-profile-order-")
  const seeded = seedMemories(fixture, [{ text: "the last promotion is undone first" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    const firstText = "## 系统现状\n- 第一版"
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- 第二版", evidence: seeded.ids })).ok, true)
    const ids = promoteOpIds(fixture)
    assert.equal(ids.length, 2)
    assert.equal(readProfile(fixture.home)?.trim(), "## 系统现状\n- 只有一行\n- 第二版")

    const summary = rollbackCompactionOps(fixture.db, { runId: "run-test", agentHome: fixture.home })
    assert.equal(summary.ok, true, summary.reason ?? "")
    assert.equal(summary.replayed, 2, "both promotions were replayed")
    assert.deepEqual(summary.conflicts, [], "each step found exactly the version its own op wrote")
    assert.deepEqual(summary.profiles, [ids[1]], "the append was undone, then the creation was undone")
    assert.deepEqual(summary.profilesRemoved, [ids[0]])
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false, "the run created profile.md, so the rollback drops it")
    assert.equal(firstText.length > 0, true)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a profile write that fails after the commit leaves the database rolled back and the op replayable", async () => {
  const fixture = newFixture("ctrl-profile-writefail-")
  const seeded = seedMemories(fixture, [
    { text: "the database half of the rollback stands" },
    { text: "the profile half has to be retried" },
  ])
  const harness = toolHarness(fixture, seeded.ids)
  const keepId = seeded.ids[0] as string
  try {
    writeProfile(fixture.home, SHORT)
    assert.equal((await runTool(harness, "memory_keep", { ids: [keepId] })).ok, true)
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- 又一条", evidence: seeded.ids })).ok, true)
    const promoted = readProfile(fixture.home)
    assert.equal(promoted, "## 系统现状\n- 只有一行\n- 又一条\n")
    assert.equal(stateOf(fixture, keepId), "live")

    const staged = path.join(fixture.home, `.profile.md.${process.pid}.424242.tmp`)
    mkdirSync(staged)
    const random = Math.random
    Math.random = () => 0.424242
    let failed
    try {
      failed = rollbackCompactionOps(fixture.db, { runId: "run-test", agentHome: fixture.home })
    } finally {
      Math.random = random
      rmTreeSync(staged)
    }
    assert.equal(failed.ok, false)
    assert.equal(failed.replayed, 1, "the row operations were replayed, the profile write was not")
    assert.equal(failed.conflicts.length, 1)
    assert.match(failed.conflicts[0]?.reason ?? "", /could not be restored/u)
    assert.match(failed.reason ?? "", /1 profile write\(s\) failed/u)
    assert.equal(stateOf(fixture, keepId), "raw", "the database was rolled back before the file write was tried")
    assert.equal(readProfile(fixture.home), promoted, "profile.md still holds what the promotion wrote")
    const rows = rollbackRows(fixture)
    assert.equal(rows.length, 1)
    assert.equal(
      parseStringList(String(rows[0]?.targets)).includes(String(promoteOpIds(fixture)[0])),
      false,
      "the promotion is not marked rolled back, so it stays replayable",
    )

    const retry = rollbackCompactionOps(fixture.db, { runId: "run-test", agentHome: fixture.home })
    assert.equal(retry.ok, true, retry.reason ?? "")
    assert.deepEqual(retry.profiles, promoteOpIds(fixture), "the retry restored the text the promotion replaced")
    assert.equal(readProfile(fixture.home)?.trim(), SHORT)
    assert.equal(rollbackRows(fixture).length, 2)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("memory_rollback reaches profile.md because the tool passes the agent home through", async () => {
  const fixture = newFixture("ctrl-profile-tool-")
  const seeded = seedMemories(fixture, [{ text: "the rollback tool knows where the profile lives" }])
  const harness = toolHarness(fixture, seeded.ids)
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    const [created] = promoteOpIds(fixture) as [string]
    const tool = createMemoryRollbackTool({ db: fixture.db, agentHome: fixture.home })
    const result = await tool.execute({ opId: created }, { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 })
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /profile\.md removed/u)
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("allowShrink is spent by the rollback path and the promote path that puts a file back", () => {
  const allowed = new Set([
    path.join("src/memory/compaction-rollback.ts"),
    path.join("src/memory/profile.ts"),
    path.join("src/memory/profile-promote.ts"),
  ])
  const offenders: string[] = []
  for (const file of sourceFiles(path.join(repoRoot, "src"))) {
    const source = readFileSync(file, "utf8")
    if (!source.includes("allowShrink")) continue
    const relative = path.relative(repoRoot, file)
    if (!allowed.has(relative)) offenders.push(relative)
    if (relative === path.join("src/memory/profile.ts")) {
      assert.equal(source.includes("allowShrink: true"), false, "the profile writer never opts itself out of its own guard")
    }
  }
  assert.deepEqual(offenders, [], "only a rollback or a put-back may restore a shorter profile")
})

test("the memory_rollback that createTools builds is the one that reaches profile.md", async () => {
  const fixture = newFixture("ctrl-profile-createtools-")
  const seeded = seedMemories(fixture, [{ text: "the real tool registry carries the agent home" }])
  const harness = toolHarness(fixture, seeded.ids)
  const index = createMemoryIndex({
    agentHome: fixture.home,
    eventsFile: path.join(fixture.home, "events.jsonl"),
    warn: () => undefined,
  })
  try {
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", text: "- 一条", evidence: seeded.ids })).ok, true)
    const [created] = promoteOpIds(fixture) as [string]
    const runner = new JobRunner({ agentHome: fixture.home, model: "fake-model", thinking: "max" })
    const tools = createTools({
      agentHome: fixture.home,
      runner,
      memory: index,
      sessionId: "main",
      attachments: new ImageAttachments(),
    })
    const tool = tools.find((entry) => entry.name === "memory_rollback")
    assert.ok(tool !== undefined, "createTools registers memory_rollback")
    const result = await tool.execute({ opId: created }, { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 })
    assert.equal(result.ok, true, result.output)
    assert.match(result.output, /profile\.md removed/u, "a missing agent home would have reported a conflict instead")
    assert.doesNotMatch(result.output, /conflict/u)
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false)
  } finally {
    index.close()
    harness.close()
    closeFixture(fixture)
  }
})
