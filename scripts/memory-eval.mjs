import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../src/memory/db.ts"
import { addMemory, ACTIVE_MEMORY_STATES } from "../src/memory/memories.ts"
import { createMemoryIndex, ftsTerms } from "../src/memory/index.ts"
import { memoryCatalogueLine, recallGrep, RECALL_MAX_CONTEXT, renderGrepRow } from "../src/memory/recall.ts"
import { MAX_SEARCH_CHARS } from "../src/settings/defaults.ts"
import { oneLine } from "../src/shared/strings.ts"

const here = path.dirname(fileURLToPath(import.meta.url))

function defaultDataRoot() {
  for (const key of ["CTRL_DATA_DIR", "CTRL_ROOT", "CTRL_HOME"]) {
    const value = process.env[key]
    if (value !== undefined && value.trim() !== "") return value
  }
  return path.join(homedir(), ".ctrl")
}

const LIVE_HOME = path.join(defaultDataRoot(), "agents", "main")
const LIVE_DB = path.join(LIVE_HOME, "memory.db")
const LIVE_EVENTS = path.join(LIVE_HOME, "sessions", "main", "events.jsonl")
const DEFAULT_DATASET = path.join(here, "memory-eval.json")
const DEFAULT_RESULT = path.join(here, "memory-eval-result.json")
const SEARCH_LIMIT = 5
const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z")

function usage() {
  return [
    "usage: node --experimental-strip-types scripts/memory-eval.mjs [options]",
    "  --dataset <file>   dataset path (default scripts/memory-eval.json)",
    "  --result <file>    result path (default scripts/memory-eval-result.json)",
    "  --db <file>        memory.db source (default $CTRL_DATA_DIR/agents/main/memory.db if present)",
    "  --events <file>    events.jsonl source (default live main events if present)",
    "  --offline          ignore live files and reproduce from dataset sourceText",
    "  --help             show this help",
  ].join("\n")
}

function parseArgs(argv) {
  const opts = { dataset: DEFAULT_DATASET, result: DEFAULT_RESULT, db: undefined, events: undefined, offline: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const take = (name) => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`)
      index += 1
      return value
    }
    if (arg === "--help" || arg === "-h") {
      console.log(usage())
      process.exit(0)
    } else if (arg === "--offline") opts.offline = true
    else if (arg === "--dataset") opts.dataset = take(arg)
    else if (arg === "--result") opts.result = take(arg)
    else if (arg === "--db") opts.db = take(arg)
    else if (arg === "--events") opts.events = take(arg)
    else if (arg.startsWith("--dataset=")) opts.dataset = arg.slice("--dataset=".length)
    else if (arg.startsWith("--result=")) opts.result = arg.slice("--result=".length)
    else if (arg.startsWith("--db=")) opts.db = arg.slice("--db=".length)
    else if (arg.startsWith("--events=")) opts.events = arg.slice("--events=".length)
    else throw new Error(`unknown argument ${JSON.stringify(arg)}\n${usage()}`)
  }
  return opts
}

function charCount(text) {
  return Array.from(String(text)).length
}

function estimateTokens(chars) {
  return Math.ceil(chars / 4)
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function avg(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function normalized(text) {
  return String(text).replace(/\s+/gu, " ").trim().toLowerCase()
}

function missingFragments(text, expected) {
  const hay = normalized(text)
  return expected.filter((fragment) => !hay.includes(normalized(fragment)))
}

function readTextIfExists(file) {
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}

function loadDataset(file) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (error) {
    throw new Error(`cannot read dataset ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.rows)
        ? parsed.rows
        : []
  if (items.length === 0) throw new Error(`dataset ${file} has no items/rows`)
  const problems = []
  const seen = new Set()
  const checked = []
  items.forEach((raw, index) => {
    const item = raw !== null && typeof raw === "object" ? raw : {}
    const query = item.query
    const sourceSeq = item.sourceSeq
    const expected = item.expected
    const sourceText = item.sourceText
    if (typeof query !== "string" || query.trim() === "") problems.push(`item ${index}: query must be a non-empty string`)
    if (!Number.isInteger(sourceSeq) || sourceSeq < 0) problems.push(`item ${index}: sourceSeq must be a non-negative integer`)
    else if (seen.has(sourceSeq)) problems.push(`item ${index}: duplicate sourceSeq ${sourceSeq}`)
    else seen.add(sourceSeq)
    if (!Array.isArray(expected) || expected.length < 2 || expected.length > 4) {
      problems.push(`item ${index}: expected must hold 2-4 fragments`)
    } else {
      for (const fragment of expected) {
        if (typeof fragment !== "string" || fragment.trim() === "") problems.push(`item ${index}: expected fragments must be non-empty strings`)
      }
    }
    if (sourceText !== undefined) {
      if (typeof sourceText !== "string" || sourceText.trim() === "") problems.push(`item ${index}: sourceText must be a non-empty string when present`)
      else {
        if (charCount(sourceText) > 500) problems.push(`item ${index}: sourceText has ${charCount(sourceText)} chars (max 500)`)
        if (Array.isArray(expected)) {
          const missing = missingFragments(sourceText, expected.filter((fragment) => typeof fragment === "string" && fragment !== ""))
          if (missing.length > 0) problems.push(`item ${index}: sourceText misses expected fragments ${JSON.stringify(missing)}`)
        }
      }
    }
    if (item.baselineAnswerable !== undefined && typeof item.baselineAnswerable !== "boolean") {
      problems.push(`item ${index}: baselineAnswerable must be a boolean when present`)
    }
    checked.push({
      index,
      category: typeof item.category === "string" ? item.category : "未分类",
      kind: typeof item.kind === "string" ? item.kind : "fact",
      query: typeof query === "string" ? query : "",
      sourceSeq: Number.isInteger(sourceSeq) ? sourceSeq : -1,
      expected: Array.isArray(expected) ? expected.filter((fragment) => typeof fragment === "string" && fragment !== "") : [],
      sourceText: typeof sourceText === "string" ? sourceText : undefined,
      baselineAnswerable: typeof item.baselineAnswerable === "boolean" ? item.baselineAnswerable : undefined,
    })
  })
  if (problems.length > 0) throw new Error(`dataset validation failed:\n- ${problems.join("\n- ")}`)
  return checked
}

function snapshotDatabaseReadOnly(source, target) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 4000")
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function latestCompactionSummary(eventsFile) {
  let text = ""
  try {
    text = readFileSync(eventsFile, "utf8")
  } catch {
    return ""
  }
  const lines = text.split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === "") continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event?.type !== "compaction") continue
    const summary = event?.data?.summary
    if (typeof summary === "string" && summary.trim() !== "") return summary
  }
  return ""
}

function latestSummaryFromDb(db) {
  try {
    const row = db.prepare("SELECT text FROM summaries ORDER BY created_at DESC, rowid DESC LIMIT 1").get()
    return row !== undefined && typeof row.text === "string" ? row.text : ""
  } catch {
    return ""
  }
}

function formatEventTime(ts) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(String(ts ?? ""))
  return match === null ? String(ts ?? "") : `${match[1]} ${match[2]}`
}

function searchContextLine(hit) {
  const kind = hit.type === "user_message" ? "user" : hit.type === "assistant_message" ? "assistant" : hit.type
  return `[${formatEventTime(hit.ts)} seq ${hit.seq} ${kind}] ${oneLine(hit.body)}`
}

function capSearchContextLines(hits) {
  const lines = []
  let used = 0
  for (const hit of hits) {
    const line = searchContextLine(hit)
    if (lines.length >= 40) break
    if (used + line.length > MAX_SEARCH_CHARS && lines.length > 0) break
    lines.push(line.slice(0, MAX_SEARCH_CHARS))
    used += line.length + 1
  }
  return lines.join("\n")
}

function createSyntheticFixture(tempDir, items) {
  const tempDb = path.join(tempDir, "memory.db")
  const tempEvents = path.join(tempDir, "events.jsonl")
  const lines = items
    .slice()
    .sort((left, right) => left.sourceSeq - right.sourceSeq)
    .map((item, order) =>
      JSON.stringify({
        id: `eval-event-${item.sourceSeq}`,
        ts: new Date(BASE_TIME + order * 1000).toISOString(),
        v: 1,
        type: "memory_write",
        data: { memoryId: `eval-${item.sourceSeq}`, kind: item.kind, text: item.sourceText },
        seq: item.sourceSeq,
      }),
    )
  writeFileSync(tempEvents, `${lines.join("\n")}\n`)
  const db = openMemoryDb(tempDb)
  try {
    items
      .slice()
      .sort((left, right) => left.sourceSeq - right.sourceSeq)
      .forEach((item, order) => {
        addMemory(db, {
          id: `eval-${item.sourceSeq}`,
          kind: item.kind,
          text: item.sourceText,
          sourceSeqs: [item.sourceSeq],
          now: new Date(BASE_TIME + order * 1000),
        })
      })
  } finally {
    db.close()
  }
  return { tempDb, tempEvents }
}

function writeResult(file, result) {
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`)
}

function printFailures(failures) {
  for (const failure of failures) {
    const target = `#${failure.index} seq=${failure.sourceSeq}`
    if (failure.arm === "baseline.fixedContext") {
      console.log(`[FAIL baseline.fixedContext ${target}] missing in fixed prompt: ${failure.missing.join(" | ")}`)
    } else if (failure.arm === "baseline.memoryRecall") {
      const ids = (failure.returned ?? []).map((row) => row.id).join(", ") || "(none)"
      console.log(`[FAIL baseline.memoryRecall ${target}] top5 missed sourceSeq/expected; returned: ${ids}`)
    } else if (failure.arm === "new.search") {
      const seqs = (failure.returned ?? []).map((row) => row.seq).join(", ") || "(none)"
      console.log(`[FAIL new.search ${target}] top5 missed sourceSeq/expected; returned seqs: ${seqs}`)
    } else {
      console.log(`[FAIL ${failure.arm} ${target}] ${failure.detail ?? "missed"}`)
    }
    console.log(`       query: ${failure.query}`)
    console.log(`       expected: ${failure.expected.join(" | ")}`)
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const items = loadDataset(opts.dataset)
  let mode = "synthetic"
  let dbSource = undefined
  let eventsSource = undefined
  if (!opts.offline) {
    if (opts.db !== undefined || opts.events !== undefined) {
      dbSource = opts.db ?? LIVE_DB
      eventsSource = opts.events ?? LIVE_EVENTS
      if (!existsSync(dbSource)) throw new Error(`--db file does not exist: ${dbSource}`)
      if (!existsSync(eventsSource)) throw new Error(`--events file does not exist: ${eventsSource}`)
      mode = "live-copy"
    } else if (existsSync(LIVE_DB) && existsSync(LIVE_EVENTS)) {
      dbSource = LIVE_DB
      eventsSource = LIVE_EVENTS
      mode = "live-copy"
    }
  }
  if (mode === "synthetic") {
    const missingSource = items.filter((item) => typeof item.sourceText !== "string" || item.sourceText.trim() === "")
    if (missingSource.length > 0) {
      throw new Error(`synthetic fallback needs sourceText for every dataset item; missing at index ${missingSource.map((item) => item.index).join(", ")}`)
    }
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), "ctrl-memory-eval-"))
  let baselineDb
  let index
  try {
    let tempDb = path.join(tempDir, "memory.db")
    let tempEvents = path.join(tempDir, "events.jsonl")
    let profileText = ""
    let agentsMdText = ""
    if (mode === "live-copy") {
      snapshotDatabaseReadOnly(dbSource, tempDb)
      copyFileSync(eventsSource, tempEvents)
      const agentHome = dbSource === LIVE_DB ? LIVE_HOME : path.dirname(dbSource)
      profileText = readTextIfExists(path.join(agentHome, "profile.md"))
      agentsMdText = readTextIfExists(path.join(agentHome, "AGENTS.md"))
    } else {
      const fixture = createSyntheticFixture(tempDir, items)
      tempDb = fixture.tempDb
      tempEvents = fixture.tempEvents
    }

    baselineDb = new DatabaseSync(tempDb, { readOnly: true })
    const catalogue = memoryCatalogueLine(baselineDb) || ""
    const summaryFromEvents = latestCompactionSummary(tempEvents)
    const latestSummary = summaryFromEvents.trim() !== "" ? summaryFromEvents : latestSummaryFromDb(baselineDb)
    const fixedBlocks = [profileText, agentsMdText, latestSummary, catalogue].filter((block) => block.trim() !== "")
    const fixedContextText = fixedBlocks.join("\n\n")
    const fixedContextChars = charCount(fixedContextText)
    const fixedContextTokens = estimateTokens(fixedContextChars)

    const warnings = []
    index = createMemoryIndex({
      agentHome: tempDir,
      eventsFile: tempEvents,
      dbPath: tempDb,
      warn: (message) => warnings.push(message),
    })
    const importStarted = performance.now()
    const importResult = index.importEvents()
    const importMs = round3(performance.now() - importStarted)
    const indexStats = index.stats()

    if (mode === "live-copy" && index.available) {
      const liveMismatches = []
      for (const item of items) {
        if (item.sourceText === undefined) continue
        const event = index.eventAt(item.sourceSeq)
        if (event === undefined) liveMismatches.push(`item ${item.index}: seq ${item.sourceSeq} is not an indexable event in the copied log`)
        else if (!event.body.includes(item.sourceText)) liveMismatches.push(`item ${item.index}: sourceText is not an excerpt of event seq ${item.sourceSeq}`)
      }
      if (liveMismatches.length > 0) throw new Error(`dataset source verification failed:\n- ${liveMismatches.join("\n- ")}`)
    }

    const failures = []
    const fixedPerQuery = []
    let fixedHitCount = 0
    let fragmentHitCount = 0
    let fragmentTotal = 0
    for (const item of items) {
      const missing = missingFragments(fixedContextText, item.expected)
      const hit = missing.length === 0
      if (hit) fixedHitCount += 1
      fragmentTotal += item.expected.length
      fragmentHitCount += item.expected.length - missing.length
      fixedPerQuery.push({ index: item.index, sourceSeq: item.sourceSeq, hit, missing })
      if (!hit) {
        failures.push({
          arm: "baseline.fixedContext",
          index: item.index,
          sourceSeq: item.sourceSeq,
          query: item.query,
          expected: item.expected,
          missing,
        })
      }
    }

    const recallPerQuery = []
    const recallLatencies = []
    const recallResultChars = []
    let recallHitCount = 0
    let recallTop1HitCount = 0
    let recallModeFts = 0
    let recallModeLike = 0
    for (const item of items) {
      const started = performance.now()
      const recall = recallGrep(baselineDb, {
        pattern: item.query,
        states: ACTIVE_MEMORY_STATES,
        limit: SEARCH_LIMIT,
      })
      const latencyMs = performance.now() - started
      const rows = Array.isArray(recall.rows) ? recall.rows : []
      if (recall.mode === "fts") recallModeFts += 1
      else recallModeLike += 1
      const matches = rows.map((row) => {
        const inSourceRange =
          Number.isInteger(row.sourceFrom) &&
          Number.isInteger(row.sourceTo) &&
          row.sourceFrom <= item.sourceSeq &&
          item.sourceSeq <= row.sourceTo
        const carriesExpected = missingFragments(row.text, item.expected).length === 0
        return inSourceRange || carriesExpected
      })
      const top1Hit = matches.length > 0 && matches[0] === true
      const top5Hit = matches.some(Boolean)
      if (top1Hit) recallTop1HitCount += 1
      if (top5Hit) recallHitCount += 1
      const terms = ftsTerms(item.query)
      const rendered = rows
        .slice(0, SEARCH_LIMIT)
        .map((row) => renderGrepRow(row, terms, RECALL_MAX_CONTEXT))
        .join("\n")
      const resultChars = charCount(rendered)
      recallLatencies.push(latencyMs)
      recallResultChars.push(resultChars)
      recallPerQuery.push({
        index: item.index,
        sourceSeq: item.sourceSeq,
        top1Hit,
        top5Hit,
        latencyMs: round3(latencyMs),
        resultChars,
        resultTokens: estimateTokens(resultChars),
        mode: recall.mode,
        returnedIds: rows.slice(0, SEARCH_LIMIT).map((row) => row.id),
      })
      if (!top5Hit) {
        failures.push({
          arm: "baseline.memoryRecall",
          index: item.index,
          sourceSeq: item.sourceSeq,
          query: item.query,
          expected: item.expected,
          returned: rows.slice(0, SEARCH_LIMIT).map((row) => ({
            id: row.id,
            sourceFrom: row.sourceFrom ?? null,
            sourceTo: row.sourceTo ?? null,
          })),
        })
      }
    }

    const newPerQuery = []
    const newLatencies = []
    const newResultChars = []
    const newExpectedTotalChars = []
    let newHitCount = 0
    let newTop1HitCount = 0
    for (const item of items) {
      const started = performance.now()
      const hits = index.search(item.query, { limit: SEARCH_LIMIT })
      const latencyMs = performance.now() - started
      const matches = hits.map((hit) => hit.seq === item.sourceSeq || missingFragments(hit.body, item.expected).length === 0)
      const top1Hit = matches.length > 0 && matches[0] === true
      const top5Hit = matches.some(Boolean)
      if (top1Hit) newTop1HitCount += 1
      if (top5Hit) newHitCount += 1
      const contextText = capSearchContextLines(hits)
      const resultChars = charCount(contextText)
      newLatencies.push(latencyMs)
      newResultChars.push(resultChars)
      newExpectedTotalChars.push(fixedContextChars + resultChars)
      newPerQuery.push({
        index: item.index,
        sourceSeq: item.sourceSeq,
        top1Hit,
        top5Hit,
        latencyMs: round3(latencyMs),
        resultChars,
        resultTokens: estimateTokens(resultChars),
        returnedSeqs: hits.slice(0, SEARCH_LIMIT).map((hit) => hit.seq),
        sourceSeqReturned: hits.some((hit) => hit.seq === item.sourceSeq),
      })
      if (!top5Hit) {
        failures.push({
          arm: "new.search",
          index: item.index,
          sourceSeq: item.sourceSeq,
          query: item.query,
          expected: item.expected,
          returned: hits.slice(0, SEARCH_LIMIT).map((hit) => ({
            seq: hit.seq,
            type: hit.type,
            score: hit.score,
          })),
        })
      }
    }

    const newAvgChars = round3(avg(newResultChars))
    const newAvgTokens = estimateTokens(Math.round(newAvgChars))
    const newAvgTotalChars = round3(avg(newExpectedTotalChars))
    const recallAvgLatency = round3(avg(recallLatencies))
    const recallAvgChars = round3(avg(recallResultChars))
    const recallAvgTokens = estimateTokens(Math.round(recallAvgChars))
    const newAvgLatency = round3(avg(newLatencies))
    const result = {
      generatedAt: new Date().toISOString(),
      datasetSize: items.length,
      mode,
      datasetPath: opts.dataset,
      tokenEstimate: { method: "ceil(chars / 4)", note: "chars counted as Unicode code points" },
      arms: {
        baseline: {
          fixedContext: {
            sources: {
              profileMdChars: charCount(profileText),
              agentsMdChars: charCount(agentsMdText),
              compactionSummaryChars: charCount(latestSummary),
              memoryCatalogueChars: charCount(catalogue),
            },
            injectedChars: fixedContextChars,
            injectedTokens: fixedContextTokens,
            hitCount: fixedHitCount,
            hitRate: items.length === 0 ? 0 : round3(fixedHitCount / items.length),
            fragmentHitCount,
            fragmentTotal,
            fragmentHitRate: fragmentTotal === 0 ? 0 : round3(fragmentHitCount / fragmentTotal),
            perQuery: fixedPerQuery,
          },
          memoryRecall: {
            mechanism: "recallGrep(baselineDb, { pattern: query, states: raw+live, limit: 5 })",
            hitCount: recallHitCount,
            hitRate: items.length === 0 ? 0 : round3(recallHitCount / items.length),
            top1HitCount: recallTop1HitCount,
            top1HitRate: items.length === 0 ? 0 : round3(recallTop1HitCount / items.length),
            top5HitCount: recallHitCount,
            top5HitRate: items.length === 0 ? 0 : round3(recallHitCount / items.length),
            avgLatencyMs: recallAvgLatency,
            totalLatencyMs: round3(recallLatencies.reduce((sum, value) => sum + value, 0)),
            avgResultChars: recallAvgChars,
            avgResultTokens: recallAvgTokens,
            totalResultChars: recallResultChars.reduce((sum, value) => sum + value, 0),
            modes: { fts: recallModeFts, like: recallModeLike },
            perQuery: recallPerQuery,
          },
          hitAt1: recallTop1HitCount,
          hitAt5: recallHitCount,
        },
        new: {
          mechanism: "createMemoryIndex(...).search(query, { limit: 5 }) formatted like search_context",
          available: index.available,
          error: index.error ?? null,
          importMs,
          importResult: importResult ?? null,
          indexStats,
          warnings,
          hitCount: newHitCount,
          hitRate: items.length === 0 ? 0 : round3(newHitCount / items.length),
          top1HitCount: newTop1HitCount,
          top1HitRate: items.length === 0 ? 0 : round3(newTop1HitCount / items.length),
          top5HitCount: newHitCount,
          top5HitRate: items.length === 0 ? 0 : round3(newHitCount / items.length),
          avgLatencyMs: newAvgLatency,
          totalLatencyMs: round3(newLatencies.reduce((sum, value) => sum + value, 0)),
          avgResultChars: newAvgChars,
          avgResultTokens: newAvgTokens,
          totalResultChars: newResultChars.reduce((sum, value) => sum + value, 0),
          expectedCost: {
            currentPromptChars: fixedContextChars,
            currentPromptTokens: fixedContextTokens,
            avgSearchResultChars: newAvgChars,
            avgSearchResultTokens: newAvgTokens,
            avgTotalChars: newAvgTotalChars,
            avgTotalTokens: estimateTokens(Math.round(newAvgTotalChars)),
            note: "current prompt = profile.md + AGENTS.md + latest compaction summary + memory catalogue (no per-query focus block)",
          },
          hitAt1: newTop1HitCount,
          hitAt5: newHitCount,
          perQuery: newPerQuery,
        },
      },
      failures,
    }

    const failureCounts = failures.reduce((counts, failure) => {
      counts[failure.arm] = (counts[failure.arm] ?? 0) + 1
      return counts
    }, {})
    console.log(`memory-eval: dataset ${items.length} items (mode ${mode})`)
    console.log(
      `baseline.fixedContext: all-expected hit ${fixedHitCount}/${items.length} (${(result.arms.baseline.fixedContext.hitRate * 100).toFixed(1)}%), ` +
        `fragments ${fragmentHitCount}/${fragmentTotal} (${(result.arms.baseline.fixedContext.fragmentHitRate * 100).toFixed(1)}%), ` +
        `injected ${fixedContextChars} chars / ${fixedContextTokens} tokens`,
    )
    console.log(
      `baseline.memoryRecall: top1 ${recallTop1HitCount}/${items.length}, top5 ${recallHitCount}/${items.length}, ` +
        `avg latency ${recallAvgLatency.toFixed(3)} ms, avg result ${recallAvgChars.toFixed(3)} chars / ${recallAvgTokens} tokens, ` +
        `mode fts=${recallModeFts} like=${recallModeLike}`,
    )
    console.log(
      `new.search: top1 ${newTop1HitCount}/${items.length}, top5 ${newHitCount}/${items.length}, ` +
        `avg latency ${newAvgLatency.toFixed(3)} ms, avg result ${newAvgChars.toFixed(3)} chars / ${newAvgTokens} tokens`,
    )
    console.log(
      `new.expectedCost: current prompt ${fixedContextChars} chars / ${fixedContextTokens} tokens + ` +
        `avg search_context result ${newAvgChars.toFixed(3)} chars / ${newAvgTokens} tokens = ` +
        `${newAvgTotalChars.toFixed(3)} chars / ${result.arms.new.expectedCost.avgTotalTokens} tokens per query`,
    )
    console.log(
      `failures: ${failures.length} (${Object.entries(failureCounts)
        .map(([arm, count]) => `${arm} ${count}`)
        .join(", ") || "none"})`,
    )
    printFailures(failures)
    console.log(
      `memory-eval: hit@5 baseline ${recallHitCount}/${items.length} new ${newHitCount}/${items.length}; ` +
        `avg latency ms baseline ${recallAvgLatency.toFixed(3)} new ${newAvgLatency.toFixed(3)}; ` +
        `avg result chars baseline ${recallAvgChars.toFixed(3)} new ${newAvgChars.toFixed(3)}`,
    )
    writeResult(opts.result, result)
  } finally {
    try {
      index?.close()
    } catch {}
    try {
      baselineDb?.close()
    } catch {}
    rmSync(tempDir, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  console.error(`memory-eval: ERROR ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
