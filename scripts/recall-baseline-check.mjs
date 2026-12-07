import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../src/memory/db.ts"
import { ftsTerms } from "../src/memory/index.ts"
import { ACTIVE_MEMORY_STATES, addMemory } from "../src/memory/memories.ts"
import { RECALL_MAX_CONTEXT, recallGrep, renderGrepRow } from "../src/memory/recall.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const baseline = JSON.parse(readFileSync(path.join(here, "recall-baseline.json"), "utf8"))

export const RANK_WINDOW = Number(baseline.rankWindow)

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z")

const MIN_DISTRACTORS = 150

const DISTRACTOR_SUBJECTS = [
  "面板背景",
  "按钮描边",
  "抽屉圆角",
  "日志轮转",
  "构建缓存",
  "队列退避",
  "列表空态",
  "提案抽屉",
  "心跳间隔",
  "事件归档",
  "用量统计",
  "预览面板",
  "聚焦环",
  "滚动位置",
  "侧栏折叠",
]

const DISTRACTOR_PREDICATES = [
  "的临时笔记先留在草稿里，等设计确认再动。",
  "只在本地跑过一次，没有进回归。",
  "的颜色取错主题会让断言恰好通过。",
  "需要先重装依赖，大约两分钟。",
  "的旧流程是手改样式表。",
  "的说明文字写长了一点，留待下次。",
  "在移动端会挤成两行。",
  "的图标语义重复了，等统一。",
  "的数字口径还没跟设计对齐。",
  "的文档还没人读，先挂着。",
]

const flat = (text) => String(text).replace(/\s+/gu, " ").trim()

const lowered = (text) => flat(text).toLowerCase()

function gradedRows() {
  return baseline.rows.filter((row) => row.label === "ok")
}

function distractorLines() {
  const lines = []
  for (const subject of DISTRACTOR_SUBJECTS) {
    for (const predicate of DISTRACTOR_PREDICATES) lines.push(`${subject}${predicate}`)
  }
  return lines
}

function preflight() {
  const failures = []
  const rows = gradedRows()
  const check = (condition, message) => {
    if (!condition) failures.push(message)
  }
  check(rows.length >= 1, "the baseline carries no graded row")
  check(Number.isInteger(RANK_WINDOW) && RANK_WINDOW >= 1, `rankWindow must be a positive integer, got ${baseline.rankWindow}`)
  for (const [index, row] of rows.entries()) {
    const source = lowered(row.top1)
    const words = Array.isArray(row.patterns) ? row.patterns : []
    check(words.length >= 1 && words.length <= 3, `row ${index}: patterns must hold 1-3 words`)
    check(Array.isArray(row.points) && row.points.length >= 2 && row.points.length <= 4, `row ${index}: points must hold 2-4 fragments`)
    for (const point of row.points ?? []) {
      check(source.includes(lowered(point)), `row ${index}: point ${JSON.stringify(point)} is not in the source memory`)
    }
    for (const word of words) {
      check(source.includes(lowered(word)), `row ${index}: pattern ${JSON.stringify(word)} is not in the source memory`)
    }
    check(
      words.some((word) => lowered(row.query).includes(lowered(word))),
      `row ${index}: no pattern word appears in the query it was sampled from — the baseline would grade words picked out of the answer`,
    )
  }
  const distractors = distractorLines()
  check(distractors.length >= MIN_DISTRACTORS, `the corpus needs ${MIN_DISTRACTORS}+ synthetic distractors, got ${distractors.length}`)
  const words = rows.flatMap((row) => row.patterns ?? []).map(lowered)
  for (const [index, line] of distractors.entries()) {
    const body = lowered(line)
    const clash = words.find((word) => body.includes(word))
    check(clash === undefined, `distractor ${index} holds the pattern word ${JSON.stringify(clash)}: ${line}`)
  }
  return failures
}

function run() {
  const failures = preflight()
  const rows = gradedRows()
  if (failures.length > 0) {
    for (const failure of failures) console.log(`[FAIL] ${failure}`)
    console.log(`eval:recall mechanics baseline ok 0/${rows.length}`)
    process.exit(1)
  }
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-recall-eval-"))
  const db = openMemoryDb(path.join(dir, "memory.db"))
  const started = Date.now()
  let passed = 0
  try {
    for (const [index, row] of rows.entries()) {
      addMemory(db, {
        kind: "fact",
        text: String(row.top1 ?? ""),
        now: new Date(BASE_TIME + index * 1000),
        id: `src-${index}`,
      })
    }
    for (const [index, text] of distractorLines().entries()) {
      addMemory(db, { kind: "fact", text, now: new Date(BASE_TIME + 100_000 + index * 1000), id: `noise-${index}` })
    }
    for (const [index, row] of rows.entries()) {
      const pattern = row.patterns.join(" ")
      const result = recallGrep(db, { pattern, states: ACTIVE_MEMORY_STATES, limit: RANK_WINDOW })
      const points = row.points.map(lowered)
      const rank = result.rows.findIndex((hit) => {
        const body = lowered(hit.text)
        return points.every((point) => body.includes(point))
      })
      if (rank !== 0) {
        const where = rank < 0 ? `no hit in the top ${RANK_WINDOW}` : `rank ${rank + 1}`
        console.log(`[FAIL] row ${index} mode ${result.mode} rows ${result.rows.length}: ${where} carries every point`)
        console.log(`       points ${JSON.stringify(row.points)}`)
        console.log(`       pattern ${JSON.stringify(pattern)}`)
        continue
      }
      const carrier = result.rows[0]
      const line = carrier === undefined ? "" : renderGrepRow(carrier, ftsTerms(pattern), RECALL_MAX_CONTEXT)
      const anchored = row.patterns.some((word) => lowered(line).includes(lowered(word)))
      if (!anchored) {
        console.log(`[FAIL] row ${index} is found at rank 1 but the rendered line carries no pattern word: ${line}`)
        continue
      }
      passed += 1
      console.log(`[ok] row ${index} mode ${result.mode} rank 1 — ${row.points[0]}`)
    }
    for (const row of baseline.rows.filter((entry) => entry.label !== "ok")) {
      console.log(`[info ${row.label}] not graded — ${flat(row.query).slice(0, 60)}`)
    }
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  const elapsed = Date.now() - started
  console.log(`eval:recall mechanics baseline ok ${passed}/${rows.length} in ${elapsed}ms`)
  console.log(
    "note: this grades the read path (grep -> rank -> rendered fragment) on a synthetic corpus of " +
      `${distractorLines().length} distractors; it is not evidence that recall answers a real question.`,
  )
  process.exit(passed === rows.length ? 0 : 1)
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) run()
