import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { logPromptSelfCheck } from "../../src/server/agent-routes.ts"
import { collectDiagnostics } from "../../src/server/diagnostics.ts"
import {
  PROMPT_SELF_CHECK_KEY,
  promptDigest,
  readPromptInjection,
  segmentManifest,
} from "../../src/server/prompt-injection.ts"
import { buildSystemPrompt } from "../../src/server/system-prompt.ts"
import { rmTreeSync } from "../support/scratch.ts"

test("promptDigest and segmentManifest are stable and cover the identifiable prompt sections", () => {
  const prompt = buildSystemPrompt({ name: "scout", cwd: "/srv/work" })
  const digest = promptDigest(prompt)
  assert.match(digest, /^[0-9a-f]{64}$/u)
  assert.equal(promptDigest(prompt), digest)
  const first = segmentManifest(prompt)
  const second = segmentManifest(prompt)
  assert.deepEqual(second, first)
  assert.deepEqual(
    first.map((segment) => segment.name),
    ["identity", "tools", "focus-flow", "search-context", "limits", "ui"],
  )
  assert.equal(
    first.reduce((sum, segment) => sum + segment.length, 0),
    prompt.length,
    "the segments cover the whole prompt",
  )
  let offset = 0
  for (const segment of first) {
    assert.match(segment.hash, /^[0-9a-f]{64}$/u)
    assert.equal(segment.hash, promptDigest(prompt.slice(offset, offset + segment.length)))
    offset += segment.length
  }
  const byName = new Map(first.map((segment) => [segment.name, segment]))
  for (const name of ["identity", "tools", "search-context", "ui"]) {
    assert.ok((byName.get(name)?.length ?? 0) > 0, `${name} carries prompt text`)
  }
  const rewritten = buildSystemPrompt({ name: "other", cwd: "/srv/work" })
  const changed = segmentManifest(rewritten)
  assert.notEqual(promptDigest(rewritten), digest)
  assert.notEqual(changed.find((segment) => segment.name === "identity")?.hash, byName.get("identity")?.hash)
  assert.equal(changed.find((segment) => segment.name === "tools")?.hash, byName.get("tools")?.hash)
})

test("readPromptInjection snapshots carry expected and effective hashes plus segments", () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-prompt-snapshot-"))
  try {
    const expected = buildSystemPrompt({ name: "scout", cwd: "/srv/work" })
    const snapshot = readPromptInjection(home, "scout", "/srv/work")
    assert.equal(snapshot.available, false)
    assert.equal(snapshot.expectedInstructionsLength, expected.length)
    assert.equal(snapshot.expectedInstructionsHash, promptDigest(expected))
    assert.equal(snapshot.effectiveInstructionsHash, promptDigest(""))
    assert.deepEqual(snapshot.segments, segmentManifest(expected))
  } finally {
    rmTreeSync(home)
  }
})

test("logPromptSelfCheck writes the latest result into memory db meta and diagnostics exposes it", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-prompt-self-check-"))
  const db = openMemoryDb(":memory:")
  try {
    const session = createSession({ sessionId: "main", home, cwd: "/srv/work", model: "fake-model" })
    const prompt = buildSystemPrompt({ name: "scout", cwd: "/srv/work" })
    logPromptSelfCheck(session, prompt, db)
    const raw = readMeta(db, PROMPT_SELF_CHECK_KEY)
    assert.ok(raw !== undefined)
    const record = JSON.parse(raw) as Record<string, unknown>
    assert.equal(record.ok, true)
    assert.deepEqual(record.problems, [])
    assert.equal(record.length, prompt.length)
    assert.equal(record.hash, promptDigest(prompt))
    assert.deepEqual(record.segments, segmentManifest(prompt))
    assert.equal(typeof record.at, "string")
    assert.ok(Number.isFinite(Date.parse(String(record.at))))
    const snapshot = await collectDiagnostics({
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: new Date("2026-05-04T12:00:00.000Z"),
      prompt: { agentName: "scout", cwd: "/srv/work" },
    })
    assert.deepEqual(snapshot.promptInjection?.lastSelfCheck, record)

    const failing = `${prompt} openui`
    logPromptSelfCheck(session, failing, db)
    const failed = JSON.parse(readMeta(db, PROMPT_SELF_CHECK_KEY) ?? "{}") as {
      ok?: boolean
      problems?: string[]
      hash?: string
    }
    assert.equal(failed.ok, false)
    assert.ok((failed.problems?.length ?? 0) > 0)
    assert.equal(failed.hash, promptDigest(failing))
    assert.doesNotThrow(() => logPromptSelfCheck(session, prompt, undefined))
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("diagnostics tolerate a missing or corrupt prompt_self_check meta", async () => {
  const home = mkdtempSync(join(tmpdir(), "ctrl-prompt-self-check-meta-"))
  const db = openMemoryDb(":memory:")
  try {
    const input = {
      db,
      agentHome: home,
      repoRoot: home,
      baseBranch: "main",
      now: new Date("2026-05-04T12:00:00.000Z"),
      prompt: { agentName: "scout", cwd: "/srv/work" },
    }
    const missing = await collectDiagnostics(input)
    assert.equal(missing.promptInjection?.lastSelfCheck, null)
    writeMeta(db, PROMPT_SELF_CHECK_KEY, "{not json")
    const corrupt = await collectDiagnostics(input)
    assert.equal(corrupt.promptInjection?.lastSelfCheck, null)
    writeMeta(db, PROMPT_SELF_CHECK_KEY, JSON.stringify({ ok: true }))
    const malformed = await collectDiagnostics(input)
    assert.equal(malformed.promptInjection?.lastSelfCheck, null)
  } finally {
    db.close()
    rmTreeSync(home)
  }
  const legacy = new DatabaseSync(":memory:")
  const legacyHome = mkdtempSync(join(tmpdir(), "ctrl-prompt-self-check-legacy-"))
  try {
    const snapshot = await collectDiagnostics({
      db: legacy,
      agentHome: legacyHome,
      repoRoot: legacyHome,
      baseBranch: "main",
      now: new Date("2026-05-04T12:00:00.000Z"),
      prompt: { agentName: "scout", cwd: "/srv/work" },
    })
    assert.equal(snapshot.promptInjection?.lastSelfCheck, null)
  } finally {
    legacy.close()
    rmTreeSync(legacyHome)
  }
})
