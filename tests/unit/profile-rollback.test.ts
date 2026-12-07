import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { rollbackCompactionOps } from "../../src/memory/compaction-rollback.ts"
import { readProfile, writeProfile } from "../../src/memory/profile.ts"
import { createMemoryRollbackTool } from "../../src/memory/rollback-tool.ts"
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
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "rolling a promotion back restores the old text" }])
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
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "a late rollback must not eat a newer promotion" }])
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
    assert.equal(opsRows(fixture).filter((row) => row.op === "rollback").length, 0, "a refused rollback writes no rollback row")
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("rolling back the promotion that created profile.md removes the file and records the rollback", async () => {
  const fixture = newFixture("ctrl-profile-create-")
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "the first promotion creates the file" }])
    assert.equal((await promote(harness, { target: "profile", section: "系统现状", mode: "replace", text: BODY, evidence: seeded.ids })).ok, true)
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), true)
    const [created] = promoteOpIds(fixture) as [string]

    const summary = rollbackCompactionOps(fixture.db, { opId: created, agentHome: fixture.home })
    assert.equal(summary.ok, true, summary.reason ?? "")
    assert.deepEqual(summary.profilesRemoved, [created])
    assert.equal(existsSync(path.join(fixture.home, "profile.md")), false, "there was no profile before, so none is left")
    const rollbacks = opsRows(fixture).filter((row) => row.op === "rollback")
    assert.equal(rollbacks.length, 1, "the rollback itself is audited")
    assert.equal(rollbacks[0]?.actor, "agent")
    const after = JSON.parse(String(rollbacks[0]?.after)) as Array<Record<string, unknown>>
    assert.equal(after.some((entry) => entry.created === true && entry.path === path.join(fixture.home, "profile.md")), true)
  } finally {
    harness.close()
    closeFixture(fixture)
  }
})

test("a promote rollback still works after the profile history was trimmed away", async () => {
  const fixture = newFixture("ctrl-profile-trim-")
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "the op carries the text, not the history" }])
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

test("memory_rollback reaches profile.md because the tool passes the agent home through", async () => {
  const fixture = newFixture("ctrl-profile-tool-")
  const harness = toolHarness(fixture, [])
  try {
    const seeded = seedMemories(fixture, [{ text: "the rollback tool knows where the profile lives" }])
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

test("allowShrink is spent by the rollback path alone", () => {
  const offenders: string[] = []
  for (const file of sourceFiles(path.join(repoRoot, "src"))) {
    const source = readFileSync(file, "utf8")
    if (!source.includes("allowShrink")) continue
    const relative = path.relative(repoRoot, file)
    if (relative !== path.join("src/memory/compaction-rollback.ts") && relative !== path.join("src/memory/profile.ts")) {
      offenders.push(relative)
    }
    if (relative === path.join("src/memory/profile.ts")) {
      assert.equal(source.includes("allowShrink: true"), false, "the profile writer never opts itself out of its own guard")
    }
  }
  assert.deepEqual(offenders, [], "only the rollback may restore a shorter profile")
})
