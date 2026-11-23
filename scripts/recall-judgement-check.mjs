import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import path from "node:path"
import { searchMemoriesScored } from "../src/memory/memories.ts"

const home = process.env.HOME + "/.ctrl/agents/scout"
const dbPath = process.argv[2] ?? path.join(home, "memory.db")
const judged = JSON.parse(readFileSync(new URL("./recall-judgement.json", import.meta.url), "utf8"))
const db = new DatabaseSync(dbPath, { readOnly: true })

const counts = { keep: 0, move: 0, missing: 0 }
const moved = []
for (const row of judged.rows) {
  const hits = searchMemoriesScored(db, row.query, { limit: 5 })
  if (hits.length === 0) {
    counts.missing += 1
    continue
  }
  const top = String(hits[0].row.text)
  const same = row.top1 === null ? false : top.startsWith(row.top1.slice(0, 60))
  if (same) counts.keep += 1
  else {
    counts.move += 1
    moved.push({ label: row.label, query: row.query.slice(0, 46), was: (row.top1 ?? "(none)").slice(0, 46), now: top.slice(0, 46) })
  }
}

const expected = judged.rows.filter((row) => row.label === "ok").length
console.log(`judged=${judged.rows.length} ok=${expected} keep=${counts.keep} move=${counts.move} missing=${counts.missing}`)
for (const entry of moved) console.log(`  [${entry.label}] ${entry.query}\n      was ${entry.was}\n      now ${entry.now}`)
process.exit(counts.keep < expected ? 1 : 0)
