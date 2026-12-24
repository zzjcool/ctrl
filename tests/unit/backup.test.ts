import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createBackup } from "../../src/backup/create.ts"
import { RestoreRefused, restoreBackup } from "../../src/backup/restore.ts"
import { runBackupCommand, runRestoreCommand } from "../../src/cli/commands/backup.ts"
import { USAGE, UsageError, parseArgs } from "../../src/cli/index.ts"
import { closeStore, type Session } from "../../src/engine/durable.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { readReadingPosition, writeReadingPosition } from "../../src/memory/store-read-position.ts"
import { getFocus, upsertFocus } from "../../src/memory/focus.ts"
import { integrityIssues } from "../../src/memory/store-sqlite.ts"
import { acquireAgentLock, readAgentLock, releaseAgentLock } from "../../src/server/agent-lock.ts"
import { agentHome, ensureAgent } from "../../src/server/agents.ts"
import { rmTreeSync } from "../support/scratch.ts"

const dirs: string[] = []

const homes: string[] = []

after(() => {
  for (const home of homes.splice(0)) closeStore({ home, sessions: path.join(home, "sessions") })
  for (const dir of dirs.splice(0)) rmTreeSync(dir)
})

function tempRoot(prefix = "ctrl-backup-"): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(root)
  return root
}

function seed(root: string, name: string, events = 4): { home: string; session: Session } {
  const agent = ensureAgent({ root, name, cwd: root, model: "fake/model" })
  homes.push(agent.home)
  for (let index = 0; index < events; index += 1) agent.session.appendUserMessage(`hello ${index}`)
  mkdirSync(path.join(agent.home, "durable"), { recursive: true })
  writeFileSync(path.join(agent.home, "durable", "engine.sqlite"), "rebuilt from the log")
  mkdirSync(path.join(agent.home, "media"), { recursive: true })
  writeFileSync(path.join(agent.home, "media", "note.png"), "png bytes")
  writeFileSync(path.join(agent.home, "config.json"), `${JSON.stringify({ autoApply: true })}\n`)
  const db = openMemoryDb(memoryDbPath(agent.home))
  try {
    addMemory(db, { text: "the cache TTL is 300 seconds in src/cache/ttl.ts" })
  } finally {
    db.close()
  }
  return { home: agent.home, session: agent.session }
}

function writePersona(home: string): void {
  writeFileSync(path.join(home, "profile.md"), "# 用户偏好\n\n- 回答简洁\n")
  mkdirSync(path.join(home, "profile.history"), { recursive: true })
  writeFileSync(path.join(home, "profile.history", "2026-01-01T00-00-00-000Z.md"), "# 旧的长相\n")
  writeFileSync(path.join(home, "AGENTS.md"), "## 规则\n\n- 不加注释\n")
  mkdirSync(path.join(home, "agents-md.history", "older"), { recursive: true })
  writeFileSync(path.join(home, "agents-md.history", "2026-01-02T00-00-00-000Z.md"), "## 旧规则\n")
  writeFileSync(path.join(home, "agents-md.history", "older", "2025-12-31T00-00-00-000Z.md"), "## 更旧的规则\n")
}

function personaFiles(home: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of ["profile.md", "AGENTS.md"]) files[name] = readFileSync(path.join(home, name), "utf8")
  for (const dir of ["profile.history", "agents-md.history"]) {
    for (const member of directoryFiles(path.join(home, dir))) {
      files[`${dir}/${member}`] = readFileSync(path.join(home, dir, member), "utf8")
    }
  }
  return files
}

function directoryFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...directoryFiles(path.join(dir, entry.name), name))
    else found.push(name)
  }
  return found.sort()
}

function listing(archive: string): string[] {
  return execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
}

function eventLines(file: string): string[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
}

test("a running home backs up without durable/, lock or a torn tail and restores a consistent copy", async () => {
  const root = tempRoot()
  const { home, session } = seed(root, "main")
  appendFileSync(path.join(home, "sessions", "main", "events.jsonl"), '{"id":"torn"')
  acquireAgentLock(home, "server")
  try {
    const running = createBackup({ root, agent: "main", now: new Date("2026-01-02T03:04:05Z") })
    session.appendUserMessage("written while the backup runs")
    const result = await running
    assert.equal(result.archive, path.join(root, "backups", "main-20260102T030405Z.tar.gz"))
    assert.equal(result.bytes, statSync(result.archive).size)
    assert.ok(result.files > 0)
    assert.deepEqual(result.snapshots, ["memory.db", "store.sqlite"])
    const members = listing(result.archive)
    assert.ok(members.includes("agent.json"))
    assert.ok(members.includes("sessions/main/events.jsonl"))
    assert.ok(members.includes("memory.db"))
    assert.ok(members.includes("store.sqlite"))
    assert.ok(members.includes("media/note.png"))
    assert.ok(members.includes("config.json"))
    assert.deepEqual(
      members.filter((member) => member === "lock" || member.startsWith("durable")),
      [],
    )

    const copy = agentHome(root, "copy")
    const restored = await restoreBackup({ root, agent: "copy", archive: result.archive })
    assert.equal(restored.replaced, false)
    assert.equal(restored.events, result.events)
    assert.ok(restored.events >= 5)
    assert.ok(!existsSync(path.join(copy, "durable")))
    assert.equal(eventLines(path.join(copy, "sessions", "main", "events.jsonl")).length, restored.events)
    assert.deepEqual(integrityIssues(path.join(copy, "memory.db")), ["ok"])
    assert.deepEqual(integrityIssues(path.join(copy, "store.sqlite")), ["ok"])
  } finally {
    releaseAgentLock(home)
  }
})

test("focus session files survive a round trip while runtime socket and pid files stay out", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  const sessionBytes = Buffer.from('{"type":"session","id":"foc-session"}\n{"type":"message","text":"focus"}\n', "utf8")
  const focusPi = path.join(home, "focus", "foc-backup", "pi")
  mkdirSync(focusPi, { recursive: true })
  writeFileSync(path.join(focusPi, "session.jsonl"), sessionBytes)
  for (const name of ["focus-runtime.sock", "focus-runtime.pid"]) {
    writeFileSync(path.join(home, name), "runtime")
    writeFileSync(path.join(focusPi, name), "nested runtime")
  }
  const backup = await createBackup({ root, agent: "main" })
  const members = listing(backup.archive)
  assert.ok(members.includes("focus/foc-backup/pi/session.jsonl"))
  assert.deepEqual(
    members.filter((member) => /\.(?:sock|pid)$/u.test(member) || /focus-runtime/u.test(member)),
    [],
    "runtime socket and pid files are never archived",
  )
  await restoreBackup({ root, agent: "copy", archive: backup.archive })
  const copy = agentHome(root, "copy")
  assert.deepEqual(readFileSync(path.join(copy, "focus", "foc-backup", "pi", "session.jsonl")), sessionBytes)
  for (const name of ["focus-runtime.sock", "focus-runtime.pid"]) {
    assert.equal(existsSync(path.join(copy, name)), false)
    assert.equal(existsSync(path.join(copy, "focus", "foc-backup", "pi", name)), false)
  }
  for (const member of ["focus-runtime.sock", "focus-runtime.pid", "focus/foc-backup/pi/focus-runtime.pid"]) {
    const tampered = path.join(root, `tampered-${member.replace(/\//gu, "-")}.tar.gz`)
    const stage = path.join(root, `tampered-stage-${member.replace(/\//gu, "-")}`)
    mkdirSync(path.dirname(path.join(stage, member)), { recursive: true })
    cpSync(path.join(home, "agent.json"), path.join(stage, "agent.json"))
    writeFileSync(path.join(stage, member), "runtime")
    execFileSync("tar", ["-czf", tampered, "-C", stage, "agent.json", member])
    await assert.rejects(
      () => restoreBackup({ root, agent: "copy", archive: tampered, force: true }),
      (error: unknown) =>
        error instanceof RestoreRefused && error.kind === "invalid-archive" && /focus-runtime|runtime file/u.test(error.message),
    )
  }
})

test("a backup keeps the focus rows through a restore", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  const seeded = openMemoryDb(memoryDbPath(home))
  const focusId = "foc-backup"
  try {
    upsertFocus(seeded, { id: focusId, text: "备份前的焦点", seq: 12 })
  } finally {
    seeded.close()
  }

  const backup = await createBackup({ root, agent: "main" })
  const restored = await restoreBackup({ root, agent: "copy", archive: backup.archive })
  const db = openMemoryDb(memoryDbPath(restored.home))
  try {
    const item = getFocus(db, focusId)
    assert.equal(item?.text, "备份前的焦点")
    assert.equal(item?.seq, 12)
  } finally {
    db.close()
  }
})

test("a backup keeps the reading position row through a restore", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  const seeded = openMemoryDb(memoryDbPath(home))
  const stamp = new Date("2026-01-03T00:00:00.000Z")
  try {
    writeReadingPosition(seeded, {
      sessionId: "main",
      anchor: { seq: 2, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.25,
      origin: { deviceId: "dev-a", tabId: "tab-a" },
      now: stamp,
    })
  } finally {
    seeded.close()
  }

  const backup = await createBackup({ root, agent: "main" })
  const restored = await restoreBackup({ root, agent: "copy", archive: backup.archive })
  const db = openMemoryDb(memoryDbPath(restored.home))
  try {
    const position = readReadingPosition(db, "main")
    assert.equal(position?.revision, 1)
    assert.deepEqual(position?.anchor, { seq: 2, offsetRatio: 0.5 })
    assert.equal(position?.atBottom, false)
    assert.equal(position?.scrollRatio, 0.25)
    assert.deepEqual(position?.origin, { deviceId: "dev-a", tabId: "tab-a" })
    assert.equal(position?.updatedAt, stamp.toISOString())
  } finally {
    db.close()
  }
})

test("a restore is refused while a live writer holds the target home", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  const archive = (await createBackup({ root, agent: "main" })).archive
  acquireAgentLock(home, "server")
  const before = eventLines(path.join(home, "sessions", "main", "events.jsonl")).length
  try {
    await assert.rejects(
      () => restoreBackup({ root, agent: "main", archive, force: true }),
      (error: unknown) => {
        assert.ok(error instanceof RestoreRefused)
        assert.equal(error.kind, "busy")
        assert.match(error.message, new RegExp(`pid ${process.pid}`, "u"))
        return true
      },
    )
    assert.equal(readAgentLock(home)?.pid, process.pid)
    assert.equal(eventLines(path.join(home, "sessions", "main", "events.jsonl")).length, before)
  } finally {
    releaseAgentLock(home)
  }
})

test("a home that is not empty is replaced only with --force", async () => {
  const root = tempRoot()
  seed(root, "source")
  const archive = (await createBackup({ root, agent: "source" })).archive
  const target = agentHome(root, "target")
  mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, "keep.txt"), "old")
  await assert.rejects(
    () => restoreBackup({ root, agent: "target", archive }),
    (error: unknown) => error instanceof RestoreRefused && error.kind === "not-empty" && /--force/u.test(error.message),
  )
  assert.equal(readFileSync(path.join(target, "keep.txt"), "utf8"), "old")
  const restored = await restoreBackup({ root, agent: "target", archive, force: true })
  assert.equal(restored.replaced, true)
  assert.ok(!existsSync(path.join(target, "keep.txt")))
  assert.ok(existsSync(path.join(target, "agent.json")))
  assert.ok(existsSync(path.join(target, "sessions", "main", "events.jsonl")))
  assert.deepEqual(integrityIssues(path.join(target, "memory.db")), ["ok"])
})

test("an archive whose members are dot-prefixed restores like any other", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  const stage = path.join(root, "dotted")
  mkdirSync(stage, { recursive: true })
  cpSync(path.join(home, "agent.json"), path.join(stage, "agent.json"))
  cpSync(path.join(home, "sessions"), path.join(stage, "sessions"), { recursive: true })
  const archive = path.join(root, "dotted.tar.gz")
  execFileSync("tar", ["-czf", archive, "-C", stage, "."])
  assert.ok(listing(archive).every((member) => member === "./" || member.startsWith("./")))
  const restored = await restoreBackup({ root, agent: "dotted-copy", archive })
  assert.ok(restored.events >= 5)
  assert.ok(!existsSync(path.join(agentHome(root, "dotted-copy"), "durable")))
  assert.ok(existsSync(path.join(agentHome(root, "dotted-copy"), "agent.json")))
})

test("a bad archive is refused and the target home is left alone", async () => {
  const root = tempRoot()
  seed(root, "main")
  const target = agentHome(root, "target")
  mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, "agent.json"), `${JSON.stringify({ v: 1, name: "target", model: "m", createdAt: "2026-01-01T00:00:00.000Z" })}\n`)
  const before = readdirSync(target).sort()

  const garbage = path.join(root, "garbage.tar.gz")
  writeFileSync(garbage, "not a tarball at all")
  await assert.rejects(
    () => restoreBackup({ root, agent: "target", archive: garbage, force: true }),
    (error: unknown) => error instanceof RestoreRefused && error.kind === "invalid-archive" && /tar -tzf failed/u.test(error.message),
  )
  assert.deepEqual(readdirSync(target).sort(), before)

  const tampered = path.join(root, "tampered.tar.gz")
  const tamperedStage = path.join(root, "tampered")
  mkdirSync(path.join(tamperedStage, "durable"), { recursive: true })
  writeFileSync(path.join(tamperedStage, "agent.json"), readFileSync(path.join(target, "agent.json")))
  writeFileSync(path.join(tamperedStage, "durable", "engine.sqlite"), "rebuild me")
  execFileSync("tar", ["-czf", tampered, "-C", tamperedStage, "agent.json", "durable"])
  await assert.rejects(
    () => restoreBackup({ root, agent: "target", archive: tampered, force: true }),
    (error: unknown) => error instanceof RestoreRefused && /durable\//u.test(error.message),
  )
  assert.deepEqual(readdirSync(target).sort(), before)

  const corrupt = path.join(root, "corrupt.tar.gz")
  const corruptStage = path.join(root, "corrupt")
  mkdirSync(path.join(corruptStage, "sessions", "main"), { recursive: true })
  writeFileSync(path.join(corruptStage, "agent.json"), readFileSync(path.join(target, "agent.json")))
  writeFileSync(path.join(corruptStage, "sessions", "main", "events.jsonl"), '{"id":"broken"\n')
  execFileSync("tar", ["-czf", corrupt, "-C", corruptStage, "agent.json", "sessions"])
  await assert.rejects(
    () => restoreBackup({ root, agent: "target", archive: corrupt, force: true }),
    (error: unknown) => error instanceof RestoreRefused && /not json|not a session event/u.test(error.message),
  )
  assert.deepEqual(readdirSync(target).sort(), before)
})

test("the persona files and their histories survive a full round trip", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  writePersona(home)
  const before = personaFiles(home)
  assert.deepEqual(Object.keys(before).sort(), [
    "AGENTS.md",
    "agents-md.history/2026-01-02T00-00-00-000Z.md",
    "agents-md.history/older/2025-12-31T00-00-00-000Z.md",
    "profile.history/2026-01-01T00-00-00-000Z.md",
    "profile.md",
  ])
  const backup = await createBackup({ root, agent: "main" })
  const members = listing(backup.archive)
  for (const name of Object.keys(before)) assert.ok(members.includes(name), `${name} is archived`)
  assert.deepEqual(
    members.filter((member) => member === "lock" || member.startsWith("durable")),
    [],
    "durable/ and lock stay out of the archive",
  )

  const restored = await restoreBackup({ root, agent: "copy", archive: backup.archive })
  assert.equal(restored.replaced, false)
  assert.ok(!existsSync(path.join(restored.home, "durable")))
  assert.deepEqual(personaFiles(restored.home), before)
})

test("a home without persona files still backs up and restores", async () => {
  const root = tempRoot()
  const { home } = seed(root, "main")
  for (const name of ["profile.md", "profile.history", "AGENTS.md", "agents-md.history"]) {
    assert.ok(!existsSync(path.join(home, name)), `${name} is absent before the backup`)
  }
  const backup = await createBackup({ root, agent: "main" })
  const members = listing(backup.archive)
  assert.deepEqual(
    members.filter((member) => /^(profile|AGENTS|agents-md)/u.test(member)),
    [],
    "absent persona files are not invented",
  )
  assert.ok(members.includes("agent.json"))

  const restored = await restoreBackup({ root, agent: "copy", archive: backup.archive })
  assert.equal(restored.replaced, false)
  for (const name of ["profile.md", "profile.history", "AGENTS.md", "agents-md.history"]) {
    assert.ok(!existsSync(path.join(restored.home, name)), `${name} is not created by the restore`)
  }
  assert.ok(existsSync(path.join(restored.home, "agent.json")))
  assert.equal(restored.events, backup.events)
})

test("ctrl backup and ctrl restore parse as their own commands", () => {
  assert.equal(parseArgs(["backup"]).mode, "backup")
  assert.equal(parseArgs(["backup"]).json, false)
  assert.equal(parseArgs(["backup", "--json"]).json, true)
  assert.equal(parseArgs(["backup", "--out", "/tmp/x.tar.gz"]).output, "/tmp/x.tar.gz")
  assert.equal(parseArgs(["restore", "/tmp/x.tar.gz"]).mode, "restore")
  assert.equal(parseArgs(["restore", "/tmp/x.tar.gz"]).archive, "/tmp/x.tar.gz")
  assert.equal(parseArgs(["restore", "/tmp/x.tar.gz", "--force"]).force, true)
  assert.match(USAGE, /ctrl backup \[--out <file>\]/u)
  assert.match(USAGE, /ctrl restore <archive> \[--force\]/u)
  assert.throws(
    () => parseArgs(["restore"]),
    (error: unknown) => error instanceof UsageError && /ctrl restore needs an archive/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["backup", "--force"]),
    (error: unknown) => error instanceof UsageError && /--force is only for/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["restore", "a.tar.gz", "--out", "b.tar.gz"]),
    (error: unknown) => error instanceof UsageError && /--out is only for ctrl backup/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["status", "--out", "b.tar.gz"]),
    (error: unknown) => error instanceof UsageError && /--out is only for ctrl backup/u.test(error.message),
  )
  assert.throws(
    () => parseArgs(["backup", "extra"]),
    (error: unknown) => error instanceof UsageError && /unexpected argument: extra/u.test(error.message),
  )
})

test("the commands print the archive, its bytes and its file count in json", async () => {
  const root = tempRoot()
  seed(root, "main")
  const out: string[] = []
  const err: string[] = []
  const write = (line: string) => out.push(line)
  const fail = (line: string) => err.push(line)
  const backed = await runBackupCommand({ root, agent: "main", json: true, write, fail })
  assert.equal(backed, 0, err.join("\n"))
  const payload = JSON.parse(out.join("\n")) as { archive: string; bytes: number; files: number; events: number }
  assert.equal(payload.bytes, statSync(payload.archive).size)
  assert.ok(payload.files > 0)
  assert.ok(payload.events >= 5)
  assert.ok(existsSync(payload.archive))

  out.length = 0
  const copy = await runRestoreCommand({ root, agent: "copy", archive: payload.archive, force: false, json: true, write, fail })
  assert.equal(copy, 0, err.join("\n"))
  const restored = JSON.parse(out.join("\n")) as { home: string; events: number; replaced: boolean }
  assert.equal(restored.replaced, false)
  assert.equal(restored.events, payload.events)
  assert.ok(existsSync(path.join(restored.home, "agent.json")))

  out.length = 0
  const missing = await runRestoreCommand({ root, agent: "copy", archive: path.join(root, "nope.tar.gz"), force: true, json: true, write, fail })
  assert.equal(missing, 1)
  assert.match(err.join("\n"), /no archive at/u)
})
