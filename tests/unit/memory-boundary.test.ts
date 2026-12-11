import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const memoryDir = path.join(repoRoot, "src", "memory")

const PURE = ["domain.ts", "state.ts", "memories.ts", "edges.ts", "memory-fts.ts", "rebuild.ts"]

function importsOf(file: string): string[] {
  const source = readFileSync(file, "utf8")
  const found: string[] = []
  for (const pattern of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of source.matchAll(pattern)) found.push(match[1] as string)
  }
  return found
}

test("the memory domain and its callers import no node modules", () => {
  const violations: string[] = []
  for (const name of PURE) {
    for (const spec of importsOf(path.join(memoryDir, name))) {
      if (spec.startsWith("node:")) violations.push(`${name}: ${spec}`)
    }
  }
  assert.deepEqual(violations, [], "the domain layer must stay free of io")
})

test("only the sqlite store owns the sqlite driver in the memories layer", () => {
  const owners = ["store-sqlite.ts", ...PURE].filter((name) =>
    importsOf(path.join(memoryDir, name)).includes("node:sqlite"),
  )
  assert.deepEqual(owners, ["store-sqlite.ts"], "node:sqlite belongs behind the store adapter")
})
