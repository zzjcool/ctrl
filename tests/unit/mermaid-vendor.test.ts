import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const vendorDir = path.join(publicDir, "vendor/mermaid")
const entry = path.join(vendorDir, "mermaid.esm.min.mjs")
const app = await loadApp()

const label = (file: string): string => path.relative(repoRoot, file)

const relative = (source: string): string[] => {
  const out: string[] = []
  for (const match of readFileSync(source, "utf8").matchAll(/"(\.[^"]*\.mjs)"/g)) {
    out.push(path.resolve(path.dirname(source), match[1]))
  }
  return out
}

const walk = (file: string, seen: Set<string>, missing: Set<string>): void => {
  if (seen.has(file)) return
  seen.add(file)
  if (!existsSync(file)) {
    missing.add(file)
    return
  }
  for (const ref of relative(file)) walk(ref, seen, missing)
}

const reachable = (): { seen: Set<string>; missing: string[] } => {
  const seen = new Set<string>()
  const missing = new Set<string>()
  walk(entry, seen, missing)
  return { seen, missing: [...missing].map(label).sort() }
}

const onDisk = (dir: string): string[] => {
  const files: string[] = []
  for (const entryName of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const base = path.join(entryName.parentPath ?? dir, entryName.name)
    if (statSync(base).isFile()) files.push(base)
  }
  return files
}

test("every chunk the vendored mermaid entry imports exists on disk", () => {
  assert.ok(existsSync(entry), `the vendored entry is missing: ${label(entry)}`)
  const { seen, missing } = reachable()
  assert.deepEqual(
    missing,
    [],
    `mermaid is vendored incomplete, ${missing.length} imported file(s) missing: ${missing.join(", ")}`,
  )
  assert.ok(seen.size > 10, `the entry must pull in its chunks, walked only ${seen.size} file(s)`)
})

test("the vendored tree holds nothing the entry cannot reach", () => {
  const { seen } = reachable()
  const stray = onDisk(vendorDir).filter((file) => !seen.has(file)).map(label).sort()
  assert.deepEqual(stray, [], `these files sit in the vendor tree but no import reaches them: ${stray.join(", ")}`)
})

test("no vendored mermaid file is a blank or an error page under a chunk name", () => {
  const { seen } = reachable()
  const bad: string[] = []
  for (const file of seen) {
    if (!existsSync(file)) continue
    const head = readFileSync(file).subarray(0, 128).toString("utf8").trimStart().toLowerCase()
    if (head.length === 0) bad.push(`${label(file)} (empty)`)
    else if (head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("{")) {
      bad.push(`${label(file)} (${head.slice(0, 32)})`)
    }
  }
  assert.deepEqual(bad, [], `a download landed a non script body: ${bad.join(", ")}`)
})

test("app.js loads the vendored entry from a path this server already serves", () => {
  const url = app.MERMAID_CDN
  assert.equal(typeof url, "string", "app.js must keep a MERMAID_CDN constant")
  assert.ok(url.length > 0, "app.js must keep a MERMAID_CDN constant")
  assert.ok(url.startsWith("/vendor/mermaid/"), `the constant must stay under /vendor/mermaid/, saw ${url}`)
  assert.ok(!/^https?:/.test(url), `nothing may point off this machine, saw ${url}`)
  const target = path.join(publicDir, url)
  assert.ok(existsSync(target), `app.js fetches ${url} but ${label(target)} does not exist`)
  assert.equal(target, entry, `the constant must resolve to the vendored entry, saw ${label(target)}`)
})
