import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import {
  MEMORY_TABLES,
  PRESERVED_TABLES,
  memoryDbFilePath,
  readResetPlan,
  resetMemoryTables,
  run,
  type TableCount,
} from "../../scripts/memory-reset.ts"

interface Snapshot {
  present: boolean
  rows: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  ts TEXT,
  type TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 0.5,
  state TEXT NOT NULL DEFAULT 'raw',
  normalized_hash TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  access_count INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(body, tokenize='trigram', content='');
CREATE TABLE IF NOT EXISTS memory_edges (from_id TEXT, to_id TEXT, kind TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS memory_ops (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  at TEXT,
  op TEXT,
  actor TEXT,
  accepted INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS compaction_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  rounds INTEGER,
  ops_accepted INTEGER
);
CREATE TABLE IF NOT EXISTS focus (
  id TEXT PRIMARY KEY,
  text TEXT,
  title TEXT,
  state TEXT,
  source TEXT,
  seq INTEGER
);
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  options TEXT,
  focus_id TEXT,
  asked_at TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  branch TEXT NOT NULL,
  base TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  task TEXT NOT NULL DEFAULT '',
  focus_id TEXT,
  started_at TEXT
);
CREATE TABLE IF NOT EXISTS sops (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  path_globs TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  importance REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS summaries (
  id TEXT PRIMARY KEY,
  level TEXT,
  from_seq INTEGER,
  to_seq INTEGER,
  text TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
INSERT INTO events(seq, ts, type, data) VALUES
  (1, '2026-01-01T00:00:00.000Z', 'user', '{"a":1}'),
  (2, '2026-01-01T00:00:01.000Z', 'assistant', '{"a":2}'),
  (3, '2026-01-01T00:00:02.000Z', 'tool', '{"a":3}');
INSERT INTO memories(id, kind, text, normalized_hash, created_at) VALUES
  ('m1', 'note', 'alpha memory', 'h1', '2026-01-01T00:00:00.000Z'),
  ('m2', 'note', 'beta memory', 'h2', '2026-01-01T00:00:01.000Z');
INSERT INTO memories_fts(rowid, body) VALUES (1, 'alpha memory'), (2, 'beta memory');
INSERT INTO memory_edges VALUES
  ('m1', 'm2', 'relates', '2026-01-01T00:00:00.000Z'),
  ('m2', 'm1', 'relates', '2026-01-01T00:00:01.000Z');
INSERT INTO memory_ops(id, run_id, at, op) VALUES
  ('op1', 'run1', '2026-01-01T00:00:00.000Z', 'add'),
  ('op2', 'run1', '2026-01-01T00:00:01.000Z', 'merge');
INSERT INTO compaction_runs(id, started_at, rounds) VALUES ('c1', '2026-01-01T00:00:00.000Z', 2);
INSERT INTO focus(id, text, title, state) VALUES
  ('f1', 'fix the leak', 'leak', 'open'),
  ('f2', 'ship the fix', 'ship', 'open');
INSERT INTO questions(id, text, asked_at, status) VALUES
  ('q1', 'which branch?', '2026-01-01T00:00:00.000Z', 'open');
INSERT INTO proposals(id, branch, base, task, status, created_at) VALUES
  ('p1', 'feat/x', 'main', 'do the thing', 'merged', '2026-01-01T00:00:00.000Z');
INSERT INTO usage(id, ts, kind) VALUES
  ('u1', '2026-01-01T00:00:00.000Z', 'turn'),
  ('u2', '2026-01-01T00:00:01.000Z', 'turn'),
  ('u3', '2026-01-01T00:00:02.000Z', 'turn');
INSERT INTO jobs(id, state, task) VALUES ('j1', 'done', 'one'), ('j2', 'running', 'two');
INSERT INTO sops(id, scope, path_globs, title, body, importance) VALUES
  ('s1', 'repo', 'src/**', 'title', 'body', 0.5);
INSERT INTO summaries(id, level, from_seq, to_seq, text) VALUES ('sum1', 'batch', 1, 2, 'summary');
INSERT INTO meta(key, value) VALUES ('schema_version', '11'), ('autonomy_paused', '0');
`

const LEGACY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, text TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(body, tokenize='trigram', content='');
CREATE TABLE IF NOT EXISTS memory_edges (from_id TEXT, to_id TEXT, kind TEXT);
CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY, started_at TEXT, rounds INTEGER);
CREATE TABLE IF NOT EXISTS memory_embeddings (memory_id TEXT PRIMARY KEY, model TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO memories VALUES ('m1', 'alpha'), ('m2', 'beta');
INSERT INTO memories_fts(rowid, body) VALUES (1, 'alpha'), (2, 'beta');
INSERT INTO memory_edges VALUES ('m1', 'm2', 'relates');
INSERT INTO dream_runs VALUES
  ('d1', '2026-01-01T00:00:00.000Z', 2),
  ('d2', '2026-01-02T00:00:00.000Z', 3);
INSERT INTO memory_embeddings VALUES ('m1', 'model-a'), ('m2', 'model-a');
INSERT INTO meta VALUES ('schema_version', '8');
`

const EXPECTED_MEMORY: Record<string, number> = {
  memories: 2,
  memories_fts: 2,
  memory_edges: 2,
  memory_ops: 2,
  compaction_runs: 1,
}

const EXPECTED_PRESERVED: Record<string, number> = {
  events: 3,
  focus: 2,
  questions: 1,
  proposals: 1,
  usage: 3,
  jobs: 2,
  sops: 1,
  summaries: 1,
  meta: 2,
}

const STAMP = "2026-01-02T03-04-05-678Z"
const NOW = new Date("2026-01-02T03:04:05.678Z")
const STAMP_LATER = "2026-01-03T04-05-06-789Z"
const NOW_LATER = new Date("2026-01-03T04:05:06.789Z")

function tempHome(): string {
  return mkdtempSync(path.join(tmpdir(), "ctrl-memory-reset-"))
}

function seed(file: string, sql: string): string {
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(sql)
  } finally {
    db.close()
  }
  return file
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name) !== undefined
}

function countOf(db: DatabaseSync, name: string): number {
  const row = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get()
  const value = row?.n
  return typeof value === "number" ? value : -1
}

function snapshot(file: string, tables: readonly string[]): Map<string, Snapshot> {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const snap = new Map<string, Snapshot>()
    for (const name of tables) {
      const present = tableExists(db, name)
      snap.set(name, { present, rows: present ? countOf(db, name) : 0 })
    }
    return snap
  } finally {
    db.close()
  }
}

function rowsOf(snap: Map<string, Snapshot>, name: string): number {
  return snap.get(name)?.rows ?? -1
}

function backupsIn(home: string): string[] {
  return readdirSync(home).filter((name) => name.startsWith("memory.db.bak-"))
}

function captureRun(argv: string[], env: Record<string, string | undefined>): { code: number; out: string; err: string } {
  const out: string[] = []
  const err: string[] = []
  const log = console.log
  const error = console.error
  const saved = { agent: process.env.CTRL_AGENT, home: process.env.PI_DURABLE_HOME }
  console.log = (...args: unknown[]) => {
    out.push(args.map((arg) => String(arg)).join(" "))
  }
  console.error = (...args: unknown[]) => {
    err.push(args.map((arg) => String(arg)).join(" "))
  }
  if (env.CTRL_AGENT === undefined) delete process.env.CTRL_AGENT
  else process.env.CTRL_AGENT = env.CTRL_AGENT
  if (env.PI_DURABLE_HOME === undefined) delete process.env.PI_DURABLE_HOME
  else process.env.PI_DURABLE_HOME = env.PI_DURABLE_HOME
  try {
    return { code: run(argv), out: out.join("\n"), err: err.join("\n") }
  } finally {
    console.log = log
    console.error = error
    if (saved.agent === undefined) delete process.env.CTRL_AGENT
    else process.env.CTRL_AGENT = saved.agent
    if (saved.home === undefined) delete process.env.PI_DURABLE_HOME
    else process.env.PI_DURABLE_HOME = saved.home
  }
}

function agentRoot(): { root: string; home: string; file: string } {
  const root = tempHome()
  const home = path.join(root, "agents", "scout")
  mkdirSync(home, { recursive: true })
  return { root, home, file: seed(memoryDbFilePath(home), SCHEMA) }
}

function assertPlanCounts(counts: TableCount[], expected: Record<string, number>): void {
  const seen = new Set<string>()
  for (const count of counts) {
    seen.add(count.name)
    const rows = expected[count.name]
    if (rows === undefined) {
      assert.equal(count.present, false, `${count.name} should be absent`)
      assert.equal(count.rows, 0, `${count.name} should have no rows`)
    } else {
      assert.equal(count.present, true, `${count.name} should be present`)
      assert.equal(count.rows, rows, `${count.name} row count`)
    }
  }
  for (const name of Object.keys(expected)) assert.ok(seen.has(name), `${name} missing from plan`)
}

test("readResetPlan counts every table without touching the file", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const before = statSync(file).mtimeMs
    const listing = readdirSync(home).sort()
    const plan = readResetPlan(file)
    assert.equal(plan.path, file)
    assert.equal(plan.exists, true)
    assert.deepEqual(plan.memory.map((count) => count.name), [...MEMORY_TABLES])
    assert.deepEqual(plan.preserved.map((count) => count.name), [...PRESERVED_TABLES])
    assertPlanCounts(plan.memory, EXPECTED_MEMORY)
    assertPlanCounts(plan.preserved, EXPECTED_PRESERVED)
    assert.equal(statSync(file).mtimeMs, before)
    assert.deepEqual(readdirSync(home).sort(), listing)
    assert.deepEqual(backupsIn(home), [])
    assert.ok(readdirSync(home).every((name) => !name.endsWith("-wal") && !name.endsWith("-shm")))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a dry run reports the plan and writes nothing", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const before = statSync(file).mtimeMs
    const report = resetMemoryTables({ agentHome: home, dryRun: true })
    assert.equal(report.dryRun, true)
    assert.equal(report.path, file)
    assert.equal(report.backup, null)
    assertPlanCounts(report.cleared, EXPECTED_MEMORY)
    assertPlanCounts(report.preserved, EXPECTED_PRESERVED)
    assert.equal(statSync(file).mtimeMs, before)
    assert.deepEqual(backupsIn(home), [])
    assert.deepEqual(readdirSync(home), ["memory.db"], "a WAL db is read without leaving -wal or -shm behind")
    const after = snapshot(file, MEMORY_TABLES)
    for (const name of Object.keys(EXPECTED_MEMORY)) {
      assert.equal(rowsOf(after, name), EXPECTED_MEMORY[name], `${name} must keep its rows`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a real run backs up once, clears memory tables and preserves the rest", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const preservedBefore = snapshot(file, PRESERVED_TABLES)
    const report = resetMemoryTables({ agentHome: home, now: NOW })
    assert.equal(report.dryRun, false)
    assert.equal(report.path, file)
    assert.equal(report.backup, path.join(home, `memory.db.bak-${STAMP}`))
    assert.deepEqual(backupsIn(home), [`memory.db.bak-${STAMP}`])
    assert.equal(existsSync(path.join(home, `memory.db.bak-${STAMP}`)), true)
    const backup = snapshot(path.join(home, `memory.db.bak-${STAMP}`), [...MEMORY_TABLES, "focus"])
    assert.equal(rowsOf(backup, "memories"), 2)
    assert.equal(rowsOf(backup, "memories_fts"), 2)
    assert.equal(rowsOf(backup, "focus"), 2)
    const cleared = snapshot(file, MEMORY_TABLES)
    for (const name of ["memories", "memories_fts", "memory_edges", "memory_ops", "compaction_runs"]) {
      assert.equal(rowsOf(cleared, name), 0, `${name} must be empty`)
    }
    for (const count of report.cleared) {
      assert.equal(count.rows, 0, `${count.name} reported cleared`)
    }
    assert.deepEqual(snapshot(file, PRESERVED_TABLES), preservedBefore)
    for (const name of ["focus", "questions", "proposals", "usage", "jobs", "sops", "summaries", "events", "meta"]) {
      assert.equal(rowsOf(preservedBefore, name), EXPECTED_PRESERVED[name], `${name} seeded rows`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a second run clears nothing more, writes a fresh backup and keeps the preserved rows", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const first = resetMemoryTables({ agentHome: home, now: NOW })
    assert.equal(first.backup, path.join(home, `memory.db.bak-${STAMP}`))
    const preserved = snapshot(file, PRESERVED_TABLES)
    const second = resetMemoryTables({ agentHome: home, now: NOW_LATER })
    assert.equal(second.dryRun, false)
    assert.equal(second.backup, path.join(home, `memory.db.bak-${STAMP_LATER}`), "every run gets its own backup")
    assert.deepEqual(backupsIn(home).sort(), [`memory.db.bak-${STAMP}`, `memory.db.bak-${STAMP_LATER}`].sort())
    for (const count of second.cleared) assert.equal(count.rows, 0, `${count.name} was already empty`)
    assert.deepEqual(snapshot(file, PRESERVED_TABLES), preserved, "a second reset does not touch the preserved tables")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a backup that fails leaves every memory row in place", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    mkdirSync(path.join(home, `memory.db.bak-${STAMP}`))
    const before = snapshot(file, MEMORY_TABLES)
    assert.throws(() => resetMemoryTables({ agentHome: home, now: NOW }), /memory\.db\.bak/u)
    assert.deepEqual(snapshot(file, MEMORY_TABLES), before, "no backup means no delete")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a legacy db with dream and embedding tables is cleared without throwing", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), LEGACY_SCHEMA)
    const plan = readResetPlan(file)
    assert.equal(plan.memory.find((count) => count.name === "dream_runs")?.present, true)
    assert.equal(plan.memory.find((count) => count.name === "memory_embeddings")?.present, true)
    assert.deepEqual(plan.memory.find((count) => count.name === "memory_ops"), {
      name: "memory_ops",
      present: false,
      rows: 0,
    })
    assert.deepEqual(plan.memory.find((count) => count.name === "compaction_runs"), {
      name: "compaction_runs",
      present: false,
      rows: 0,
    })
    const report = resetMemoryTables({ agentHome: home })
    assert.equal(report.dryRun, false)
    assert.ok(report.backup !== null)
    assert.equal(existsSync(report.backup), true)
    const after = snapshot(file, [...MEMORY_TABLES, "meta"])
    assert.equal(rowsOf(after, "dream_runs"), 0)
    assert.equal(rowsOf(after, "memory_embeddings"), 0)
    assert.equal(rowsOf(after, "memories"), 0)
    assert.equal(rowsOf(after, "memories_fts"), 0)
    assert.equal(rowsOf(after, "memory_edges"), 0)
    assert.equal(rowsOf(after, "meta"), 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a missing db file reports nothing to clear and creates nothing", () => {
  const home = tempHome()
  try {
    const file = memoryDbFilePath(home)
    const plan = readResetPlan(file)
    assert.equal(plan.path, file)
    assert.equal(plan.exists, false)
    assert.equal(plan.memory.length, MEMORY_TABLES.length)
    assert.ok(plan.memory.every((count) => count.present === false && count.rows === 0))
    assert.equal(plan.preserved.length, PRESERVED_TABLES.length)
    assert.ok(plan.preserved.every((count) => count.present === false && count.rows === 0))
    const report = resetMemoryTables({ agentHome: home })
    assert.equal(report.backup, null)
    assert.equal(report.path, file)
    assert.ok(report.cleared.every((count) => count.present === false && count.rows === 0))
    assert.ok(report.preserved.every((count) => count.present === false && count.rows === 0))
    assert.equal(existsSync(file), false)
    assert.deepEqual(readdirSync(home), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the cli refuses to guess a target when nothing names one", () => {
  const result = captureRun(["--dry-run"], {})
  assert.equal(result.code, 1)
  assert.match(result.err, /needs a target/)
  assert.equal(result.out, "")
})

test("the cli takes --agent under the durable home and dry-runs that agent", () => {
  const { root, home, file } = agentRoot()
  try {
    const result = captureRun(["--dry-run", "--agent", "scout"], { PI_DURABLE_HOME: root })
    assert.equal(result.code, 0)
    assert.ok(result.out.includes(file), result.out)
    assert.match(result.out, /nothing was written/)
    assert.deepEqual(backupsIn(home), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("CTRL_AGENT names the target when no flag does", () => {
  const { root, home, file } = agentRoot()
  try {
    const result = captureRun(["--dry-run"], { PI_DURABLE_HOME: root, CTRL_AGENT: "scout" })
    assert.equal(result.code, 0)
    assert.ok(result.out.includes(file), result.out)
    assert.deepEqual(backupsIn(home), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the cli fails when the target holds no memory database", () => {
  const home = tempHome()
  try {
    const result = captureRun(["--dry-run", "--home", home], {})
    assert.equal(result.code, 1)
    assert.match(result.err, /no memory database at/)
    assert.equal(existsSync(memoryDbFilePath(home)), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a table that only exists in the write-ahead log is still cleared", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const writer = new DatabaseSync(file)
    try {
      writer.exec("CREATE TABLE memory_proposals(id TEXT PRIMARY KEY)")
      writer.exec("INSERT INTO memory_proposals VALUES ('p1')")
      assert.equal(countOf(writer, "memory_proposals"), 1)
      const report = resetMemoryTables({ agentHome: home, now: NOW })
      const proposals = report.cleared.find((count) => count.name === "memory_proposals")
      assert.equal(proposals?.present, true)
      assert.equal(proposals?.rows, 0)
      assert.equal(countOf(writer, "memory_proposals"), 0)
    } finally {
      writer.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a dry run reads what the write-ahead log holds and leaves the agent home untouched", () => {
  const home = tempHome()
  try {
    const file = seed(memoryDbFilePath(home), SCHEMA)
    const writer = new DatabaseSync(file)
    try {
      writer.exec("CREATE TABLE memory_proposals(id TEXT PRIMARY KEY)")
      writer.exec("INSERT INTO memory_proposals VALUES ('p1')")
      const before = readdirSync(home).sort()
      const plan = readResetPlan(file)
      const proposals = plan.memory.find((count) => count.name === "memory_proposals")
      assert.equal(proposals?.present, true)
      assert.equal(proposals?.rows, 1)
      assert.deepEqual(readdirSync(home).sort(), before)
    } finally {
      writer.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
