import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../src/memory/db.ts"
import { ftsTerms } from "../src/memory/index.ts"
import { ACTIVE_MEMORY_STATES, addMemory } from "../src/memory/memories.ts"
import { RECALL_MAX_CONTEXT, recallGrep, renderGrepRow } from "../src/memory/recall.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const judgement = JSON.parse(readFileSync(path.join(here, "recall-judgement.json"), "utf8"))
const baseline = JSON.parse(readFileSync(path.join(here, "recall-baseline.json"), "utf8"))

const RANK_WINDOW = 5
const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z")

const DISTRACTORS = [
  "对比度检查的临时笔记：面板背景 12161d，按钮描边不要写死成十六进制色值，留待设计确认。",
  "worker 硬超时排查草稿：30 分钟一到进程被 kill，退出码 124，与 143 无关。",
  "语义检索的历史草稿：embeddings 表已经删除，向量检索这条路不再维护。",
  "self_edit 的旧流程草稿：改完 README 之后要手工重启服务，再看一眼日志。",
  "测试夹具说明：VACUUM 只在备份时使用，备份文件放在临时目录里。",
  "focus 备忘：blocked 状态需要 why 字段，填清楚等什么，与 blocked_by 无关。",
  "提交纪律：main 上的合并由人工完成，worker 只能读，不能写分支。",
  "日志轮转：events 表会定期清理，SQL 查询记得带上索引条件。",
  "构建缓存：node_modules 删掉之后要重新安装依赖，约两分钟。",
  "样式变量：两个主题各有一份 token，取错主题会让断言恰好通过。",
].join("\n")

const flat = (text) => String(text).replace(/\s+/gu, " ").trim()

const ok = judgement.rows.filter((row) => row.label === "ok")
const failures = []

function check(condition, message) {
  if (!condition) failures.push(message)
}

check(
  baseline.rows.length === ok.length,
  `baseline has ${baseline.rows.length} rows but the judgement set has ${ok.length} ok rows`,
)
for (const [index, row] of baseline.rows.entries()) {
  check(
    row.query === ok[index]?.query,
    `baseline row ${index} is out of step with the judgement set: ${JSON.stringify(row.query).slice(0, 60)}`,
  )
  check(Array.isArray(row.patterns) && row.patterns.length >= 1 && row.patterns.length <= 3, `row ${index}: patterns must hold 1-3 words`)
  check(Array.isArray(row.points) && row.points.length >= 2 && row.points.length <= 4, `row ${index}: points must hold 2-4 fragments`)
  const haystack = flat(ok[index]?.top1 ?? "").toLowerCase()
  for (const point of row.points ?? []) {
    check(haystack.includes(flat(point).toLowerCase()), `row ${index}: point ${JSON.stringify(point)} is not in the source memory`)
  }
}
if (failures.length > 0) {
  for (const failure of failures) console.log(`[FAIL] ${failure}`)
  console.log("eval:recall ok 0/" + baseline.rows.length)
  process.exit(1)
}

const dir = mkdtempSync(path.join(tmpdir(), "ctrl-recall-eval-"))
const dbPath = path.join(dir, "memory.db")
const db = openMemoryDb(dbPath)
const started = Date.now()
let passed = 0

try {
  for (const [index, row] of ok.entries()) {
    addMemory(db, {
      kind: "fact",
      text: String(row.top1 ?? ""),
      now: new Date(BASE_TIME + index * 1000),
      id: `src-${index}`,
    })
  }
  for (const [index, text] of DISTRACTORS.split("\n").entries()) {
    addMemory(db, { kind: "fact", text, now: new Date(BASE_TIME + 100_000 + index * 1000), id: `noise-${index}` })
  }

  for (const [index, row] of baseline.rows.entries()) {
    const pattern = row.patterns.join(" ")
    const result = recallGrep(db, { pattern, states: ACTIVE_MEMORY_STATES, limit: RANK_WINDOW })
    const points = row.points.map((point) => flat(point).toLowerCase())
    const rank = result.rows.findIndex((hit) => {
      const body = flat(hit.text).toLowerCase()
      return points.every((point) => body.includes(point))
    })
    const carrier = rank < 0 ? undefined : result.rows[rank]
    const line = carrier === undefined ? "" : renderGrepRow(carrier, ftsTerms(pattern), RECALL_MAX_CONTEXT)
    const anchored = row.patterns.some((word) => line.toLowerCase().includes(flat(word).toLowerCase()))
    if (rank < 0) {
      console.log(`[FAIL] row ${index} mode ${result.mode} hits ${result.rows.length}: no hit in the top ${RANK_WINDOW} carries every point`)
      console.log(`       points ${JSON.stringify(row.points)}`)
      console.log(`       pattern ${JSON.stringify(pattern)}`)
      continue
    }
    if (!anchored) {
      console.log(`[FAIL] row ${index} is found at rank ${rank + 1} but the rendered line carries no pattern word: ${line}`)
      continue
    }
    passed += 1
    console.log(`[ok] row ${index} mode ${result.mode} rank ${rank + 1} — ${row.points[0]}`)
  }

  for (const row of judgement.rows.filter((entry) => entry.label !== "ok")) {
    const words = String(row.query)
      .split(/\s+/u)
      .filter((word) => Array.from(word).length >= 3)
      .slice(0, 2)
    if (words.length === 0) {
      console.log(`[info ${row.label}] no query word long enough to grep — ${flat(row.query).slice(0, 40)}`)
      continue
    }
    const result = recallGrep(db, { pattern: words.join(" "), states: ACTIVE_MEMORY_STATES, limit: RANK_WINDOW })
    console.log(
      `[info ${row.label}] mode ${result.mode} hits ${result.rows.length} for ${JSON.stringify(flat(words.join(" ")).slice(0, 40))} — not graded, no points required`,
    )
  }
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

const elapsed = Date.now() - started
console.log(`eval:recall ok ${passed}/${baseline.rows.length} in ${elapsed}ms`)
process.exit(passed === baseline.rows.length ? 0 : 1)
