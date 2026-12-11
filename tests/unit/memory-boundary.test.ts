import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const memoryDir = path.join(repoRoot, "src", "memory")

const PURE = ["domain.ts", "state.ts", "memories.ts", "edges.ts", "memory-fts.ts", "rebuild.ts"]

const MIGRATED = [
  "questions.ts",
  "conditions.ts",
  "proposals.ts",
  "proposal-focus.ts",
  "recall.ts",
  "usage.ts",
  "sops.ts",
  "window.ts",
  "events-archive.ts",
  "focus.ts",
  "focus-row.ts",
  "focus-progress.ts",
  "focus-archive.ts",
  "focus-lookup.ts",
]

const STILL_EXEMPT = [
  "agent-memory.ts",
  "ask.ts",
  "checkpoints.ts",
  "compaction-backoff.ts",
  "compaction-claim.ts",
  "compaction-exec.ts",
  "compaction-guards.ts",
  "compaction-metrics.ts",
  "compaction-ops.ts",
  "compaction-proposals.ts",
  "compaction-rollback.ts",
  "compaction-status.ts",
  "compaction-tools.ts",
  "compaction.ts",
  "events-archive-store.ts",
  "index.ts",
  "memory-op-history.ts",
  "pending-edits.ts",
  "post-boot-failed.ts",
  "rollback-tool.ts",
  "self-heal.ts",
  "tools.ts",
]

const STORE = "store-sqlite.ts"

const STORE_FILES = [
  "store-sqlite.ts",
  "store-ask.ts",
  "store-recall.ts",
  "store-usage.ts",
  "store-sops.ts",
  "store-summary.ts",
  "store-focus.ts",
]

const SQL_KEYWORDS = [
  "SELECT ",
  "INSERT INTO",
  "INSERT OR",
  "UPDATE ",
  "DELETE FROM",
  "PRAGMA ",
  "CREATE TABLE",
  "CREATE INDEX",
  "CREATE UNIQUE",
  "CREATE VIRTUAL",
  "ALTER TABLE",
  "DROP TABLE",
  "DROP INDEX",
  "SAVEPOINT ",
]

function source(file: string): string {
  return readFileSync(path.join(memoryDir, file), "utf8")
}

function importsOf(file: string): string[] {
  const found: string[] = []
  for (const pattern of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of source(file).matchAll(pattern)) found.push(match[1] as string)
  }
  return found
}

function memoryFiles(): string[] {
  return readdirSync(memoryDir)
    .filter((name) => name.endsWith(".ts"))
    .sort()
}

test("the memory domain and its callers import no node modules", () => {
  const violations: string[] = []
  for (const name of PURE) {
    for (const spec of importsOf(name)) {
      if (spec.startsWith("node:")) violations.push(`${name}: ${spec}`)
    }
  }
  assert.deepEqual(violations, [], "the domain layer must stay free of io")
})

test("only the sqlite store owns the sqlite driver in the memories layer", () => {
  const owners = memoryFiles()
    .filter((name) => importsOf(name).includes("node:sqlite"))
    .filter((name) => name !== STORE && !STILL_EXEMPT.includes(name))
  assert.deepEqual(owners, [], "node:sqlite belongs behind the store adapter")
})

test("the driver exemption list only shrinks", () => {
  const stale = STILL_EXEMPT.filter((name) => !importsOf(name).includes("node:sqlite"))
  assert.deepEqual(
    stale,
    [],
    "a migrated module must leave the exemption list in the same commit",
  )
  assert.ok(STILL_EXEMPT.length <= 22, "the exemption list may only get shorter")
})

test("every migrated module keeps its sql in the store", () => {
  const offenders: string[] = []
  for (const name of MIGRATED) {
    const text = source(name)
    for (const keyword of SQL_KEYWORDS) {
      if (text.includes(keyword)) offenders.push(`${name}: ${keyword.trim()}`)
    }
    const storeImports = importsOf(name).filter((spec) => /(^|\/)store-[a-z]+\.ts$/u.test(spec))
    if (storeImports.length === 0) offenders.push(`${name}: no store import`)
    if (importsOf(name).includes("node:sqlite")) offenders.push(`${name}: node:sqlite`)
  }
  assert.deepEqual(offenders, [], "a migrated module only holds rules, wording and orchestration")
})

test("the exemption list never names a store file", () => {
  assert.deepEqual(
    STILL_EXEMPT.filter((name) => STORE_FILES.includes(name)),
    [],
    "the store files own the driver, they are not exempt",
  )
})

test("the store exposes the sql the migrated modules used to keep", () => {
  const store = STORE_FILES.map(source).join("\n")
  for (const name of [
    "ensureQuestionsTable",
    "insertQuestionRow",
    "readQuestionRow",
    "listQuestionRows",
    "countQuestionRowsByStatus",
    "answerQuestionRow",
    "withdrawQuestionRow",
    "updateQuestionFocusRow",
    "readQuestionStatus",
    "ensureFocusConditionsTable",
    "readConditionRow",
    "listConditionRows",
    "upsertConditionRow",
    "listPendingFocusBlockedByRows",
    "insertProposalRow",
    "updateProposalRow",
    "readProposalRow",
    "readProposalRowByJob",
    "listProposalRows",
    "listFocusIdsByEvidenceLike",
    "readMemoryProbeRow",
    "countMemoryStatesByName",
    "countMemoryKindsByName",
    "searchMemoryRowsFts",
    "searchMemoryRowsLike",
    "touchRecalledMemoryRows",
    "listMemoryOpRowsFor",
    "listMemoryIdStateRows",
    "insertUsageRow",
    "readUsageJobSeenRow",
    "sumUsageTokens",
    "listUsageRowsBetween",
    "usageHasColumn",
    "listSopRows",
    "readSopRow",
    "insertSopRow",
    "updateSopRow",
    "deleteSopRow",
    "listLiveLessonRows",
    "insertSummaryRow",
    "listMergedWindowSummaryRows",
    "listSummaryRows",
    "readLatestSummaryRow",
    "readActiveSummaryHeadRow",
  ]) {
    assert.ok(store.includes(`export function ${name}(`), `store must export ${name}`)
  }
})
