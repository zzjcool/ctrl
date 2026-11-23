import { DatabaseSync } from "node:sqlite"
import { DEFAULT_EVENT_LIMIT, MIN_COPIED_QUERIES, scanRecallCorpus } from "../src/memory/recall-corpus.ts"

const args = new Map()
const flags = new Set()
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index]
  if (arg.startsWith("--")) {
    const next = process.argv[index + 1]
    if (next !== undefined && !next.startsWith("--")) {
      args.set(arg, next)
      index += 1
    } else {
      flags.add(arg)
    }
  }
}

const dbPath = args.get("--db") ?? `${process.env.HOME ?? ""}/.ctrl/agents/scout/memory.db`
const limit = Number(args.get("--limit") ?? DEFAULT_EVENT_LIMIT)
const minMatches = Number(args.get("--min-matches") ?? MIN_COPIED_QUERIES)
const asJson = flags.has("--json")
const includeSuperseded = flags.has("--include-superseded")

const db = new DatabaseSync(dbPath, { readOnly: true })
const result = scanRecallCorpus(db, { limit, minMatches, includeSuperseded })
db.close()

if (asJson) {
  process.stdout.write(
    `${JSON.stringify({ db: dbPath, limit, minMatches, includeSuperseded, messages: result.messages, sentences: result.sentences, findings: result.findings }, null, 2)}\n`,
  )
} else {
  console.log(`db=${dbPath} limit=${limit} minMatches=${minMatches} includeSuperseded=${includeSuperseded}`)
  console.log(`user_messages=${result.messages} query_sentences=${result.sentences} findings=${result.findings.length}`)
  for (const finding of result.findings) {
    console.log(`\n${finding.id} [${finding.kind}] matched=${finding.matchedQueries.length}`)
    for (const query of finding.matchedQueries) console.log(`  - ${query}`)
    console.log(`  snippet: ${finding.snippet}`)
  }
}
