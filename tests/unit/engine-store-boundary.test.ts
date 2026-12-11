import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const engineDir = path.join(repoRoot, "src", "engine")

const STORE = "log-store.ts"

const DRIVER_IMPORT = /(?:^|\n)\s*(?:import|const\s+\w+\s*=\s*createRequire)[^\n]*node:sqlite|createRequire\([^)]*\)\s*\n?\s*(?:let\s+)?\w+\s*=|require\(\s*["']node:sqlite["']\s*\)/u

const DRIVER_CALL = /\bdb\s*\.\s*(prepare|exec)\s*\(/gu

const SQL_STRING = /["'`]\s*(SELECT|INSERT|UPDATE|DELETE|PRAGMA|CREATE|ALTER|DROP|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK)\s/u

function engineFiles(dir: string = engineDir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...engineFiles(full))
      continue
    }
    if (entry.name.endsWith(".ts")) out.push(full)
  }
  return out.sort()
}

function source(file: string): string {
  return readFileSync(file, "utf8")
}

test("only the log store owns the sqlite driver in the engine tree", () => {
  const owners = engineFiles()
    .filter((file) => source(file).includes("node:sqlite"))
    .map((file) => path.relative(engineDir, file))
  assert.deepEqual(owners, [STORE], "the event index opens sqlite behind one store module")
})

test("the log keeps no driver call and no sql of its own", () => {
  const text = source(path.join(engineDir, "log.ts"))
  assert.equal(DRIVER_IMPORT.test(text), false, "the log must not load the driver")
  const calls = text.match(DRIVER_CALL) ?? []
  assert.deepEqual(calls, [], "the log must not prepare or exec")
  assert.equal(SQL_STRING.test(text), false, "the log must not hold sql text")
})

test("the log store keeps every statement and every cache", () => {
  const text = source(path.join(engineDir, STORE))
  assert.match(text, /require\("node:sqlite"\)/u)
  assert.match(text, /new DatabaseSync\(file\)/u)
  for (const name of [
    "openStore",
    "closeStore",
    "storeFile",
    "storeIdentity",
    "storeDataVersion",
    "readStateValue",
    "writeStateValue",
    "readContextEventRows",
    "readEventWindow",
    "readSessionSummaryRows",
    "readSessionIndexRow",
    "listSessionIndexRows",
    "readPrefixCheck",
    "readLastEventOfType",
    "readStoreEventMetaRows",
    "eventBodies",
    "syncStoreEvent",
  ]) {
    assert.ok(text.includes(`export function ${name}(`), `the store must export ${name}`)
  }
  for (const cache of ["const handles = new Map<string, StoreHandle>()", "const manifestCache = new Map<string, ManifestCacheEntry>()"]) {
    assert.ok(text.includes(cache), `the store owns its cache: ${cache}`)
  }
})

test("the log still exports the store entry points its callers use", () => {
  const text = source(path.join(engineDir, "log.ts"))
  for (const name of ["closeStore", "openStore", "storeFile", "storeIdentity"]) {
    assert.match(text, new RegExp(`export \\{[^}]*\\b${name}\\b`, "u"), `the log must still export ${name}`)
  }
})
