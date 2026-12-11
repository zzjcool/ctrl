import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const memoryDir = path.join(repoRoot, "src", "memory")

const PURE = [
  "domain.ts",
  "domain-dream.ts",
  "domain-profile.ts",
  "domain-rollback.ts",
  "domain-sop.ts",
  "state.ts",
  "memories.ts",
  "edges.ts",
  "memory-fts.ts",
  "rebuild.ts",
]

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
  "compaction.ts",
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
  "agent-memory.ts",
  "ask.ts",
  "tools.ts",
  "memory-op-history.ts",
  "post-boot-failed.ts",
  "rollback-tool.ts",
  "self-heal.ts",
  "checkpoints.ts",
  "pending-edits.ts",
  "events-archive-store.ts",
  "index.ts",
]

const STILL_EXEMPT: string[] = []

const STORE = "store-sqlite.ts"

const STORE_FILES = [
  "store-sqlite.ts",
  "store-events.ts",
  "store-ask.ts",
  "store-recall.ts",
  "store-usage.ts",
  "store-sops.ts",
  "store-summary.ts",
  "store-focus.ts",
  "store-compaction.ts",
  "store-selfedit.ts",
]

const DRIVER_CALL = /\bdb\s*\.\s*(prepare|exec)\s*\(/gu

const SQL_STRING = /["'`]\s*(SELECT|INSERT|UPDATE|DELETE|PRAGMA|CREATE|ALTER|DROP|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK)\s/u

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
    .filter((name) => !STORE_FILES.includes(name) && !STILL_EXEMPT.includes(name))
  assert.deepEqual(owners, [], "node:sqlite belongs behind the store adapter")
})

test("the driver exemption list only shrinks", () => {
  const stale = STILL_EXEMPT.filter((name) => !importsOf(name).includes("node:sqlite"))
  assert.deepEqual(
    stale,
    [],
    "a migrated module must leave the exemption list in the same commit",
  )
  assert.equal(STILL_EXEMPT.length, 0, "no memory module may still open the driver")
})

test("every migrated module keeps its sql in the store", () => {
  const offenders: string[] = []
  for (const name of MIGRATED) {
    const text = source(name)
    if (DRIVER_CALL.test(text)) offenders.push(`${name}: driver call`)
    DRIVER_CALL.lastIndex = 0
    if (SQL_STRING.test(text)) offenders.push(`${name}: sql in a string`)
    const storeImports = importsOf(name).filter((spec) => /(^|\/)store-[a-z]+\.ts$/u.test(spec))
    if (storeImports.length === 0) offenders.push(`${name}: no store import`)
    if (importsOf(name).includes("node:sqlite")) offenders.push(`${name}: node:sqlite`)
  }
  assert.deepEqual(offenders, [], "a migrated module only holds rules, wording and orchestration")
})

test("the driver exemption list never names a store file", () => {
  assert.deepEqual(
    STILL_EXEMPT.filter((name) => STORE_FILES.includes(name)),
    [],
    "the store files own the driver, they are not exempt",
  )
})

test("the store files are the only memory modules that hold the driver", () => {
  const owners = memoryFiles().filter((name) => importsOf(name).includes("node:sqlite"))
  assert.deepEqual(
    owners.filter((name) => !STORE_FILES.includes(name)),
    [],
    "the store files own the driver for every caller",
  )
})

const MEMORY_STORE_EXPORTS = [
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
  "listFocusRows",
  "readFocusRow",
  "insertFocusRow",
  "updateFocusRow",
  "ensureFocusEventsTable",
  "ensureFocusArchiveShape",
  "insertCompactionRunRow",
  "updateCompactionRunRow",
  "listMemoryOpHistoryRows",
  "restoreMemorySnapshotRow",
  "transitionMemoryRow",
  "insertMemoryProposalRow",
  "listMemoryProposalRows",
  "upsertCheckpointRow",
  "listCheckpointRows",
  "insertPendingEditRow",
  "listPendingEditRows",
]

const EVENTS_STORE_EXPORTS = [
  "openEventsStore",
  "openArchiveMemoryStore",
  "readEventsFtsColumns",
  "countEventsFtsRows",
  "countEventChunkRows",
  "countIndexableEventRows",
  "countEventRows",
  "listEventRows",
  "listIndexedEventRowsAfter",
  "readIndexedEventRow",
  "upsertIndexedEventRow",
  "deleteIndexedEventRow",
  "insertEventChunkRow",
  "insertEventFtsRow",
  "deleteEventFtsRow",
  "deleteEventChunkRows",
  "listEventChunkRows",
  "listEventChunkRowsForSeqs",
  "listEventRowsForSeqs",
  "listLatestEventRows",
  "searchEventFtsRows",
  "readEventSessionRows",
  "readEventPointRows",
  "readArchivedEventRows",
  "countIndexRowsUpTo",
  "deleteStoreEventRowsUpTo",
  "insertStoreEventRow",
  "insertIndexEventRow",
  "listEventFtsRowsBetween",
  "beginImmediateTransaction",
  "beginEventsTransaction",
  "commitEventsTransaction",
  "rollbackEventsTransaction",
]

function assertStoreExports(names: readonly string[]): void {
  const store = STORE_FILES.map(source).join("\n")
  for (const name of names) {
    assert.ok(store.includes(`export function ${name}(`), `store must export ${name}`)
  }
}

test("the store exposes the sql the migrated memory modules used to keep", () => {
  assertStoreExports(MEMORY_STORE_EXPORTS)
})

test("the events store exposes the sql the index and the archiver used to keep", () => {
  assertStoreExports(EVENTS_STORE_EXPORTS)
})
