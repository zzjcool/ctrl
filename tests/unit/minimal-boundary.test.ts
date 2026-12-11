import assert from "node:assert/strict"
import { cpSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const MINIMAL = path.join(repoRoot, "src", "engine", "minimal.ts")

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/gu,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
  /\bimport\s*["']([^"']+)["']/gu,
]

export function stripTypeImports(source: string): string {
  return source.replace(/import\s+type\s+[\s\S]*?from\s*["'][^"']+["']/gu, "")
}

export function specifiers(source: string): string[] {
  const found = new Set<string>()
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of stripTypeImports(source).matchAll(pattern)) found.add(match[1])
  }
  return [...found].sort()
}

export function everySpecifier(source: string): string[] {
  const found = new Set<string>()
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) found.add(match[1])
  }
  return [...found].sort()
}

function resolveLocal(fromFile: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(fromFile), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.js`, path.join(base, "index.ts")]) {
    try {
      if (readFileSync(candidate).length >= 0) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

interface Graph {
  files: string[]
  bare: string[]
  missing: string[]
}

export function runtimeGraph(entry: string): Graph {
  const seen = new Set<string>()
  const bare = new Set<string>()
  const missing = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.shift()
    if (file === undefined || seen.has(file)) continue
    seen.add(file)
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec.startsWith("node:")) continue
      if (!spec.startsWith(".")) {
        bare.add(spec)
        continue
      }
      const target = resolveLocal(file, spec)
      if (target === undefined) missing.add(`${path.relative(repoRoot, file)} -> ${spec}`)
      else queue.push(target)
    }
  }
  return { files: [...seen].sort(), bare: [...bare].sort(), missing: [...missing].sort() }
}

test("the minimal engine imports nothing but node builtins and this repository", () => {
  const source = readFileSync(MINIMAL, "utf8")
  assert.deepEqual(
    everySpecifier(source).filter((spec) => spec.startsWith("node:") || !spec.startsWith(".")),
    [],
    "no package specifier of any kind, type imports included",
  )
  assert.doesNotMatch(source, /@earendil-works/u, "the escape hatch never names the sdk packages")
  assert.deepEqual(specifiers(source), [
    "../memory/prompt-tail.ts",
    "../shared/strings.ts",
    "./remember-write.ts",
    "./tool-slots.ts",
    "./tools.ts",
    "./turn-usage.ts",
    "./types.ts",
  ])
})

test("the whole runtime closure of the minimal engine stays inside node and this repository", () => {
  const graph = runtimeGraph(MINIMAL)
  assert.deepEqual(graph.bare, [], "no third-party package is loaded at runtime")
  assert.deepEqual(graph.missing, [], "every relative import resolves")
  assert.ok(graph.files.length >= 6, `the walk actually followed imports, found ${graph.files.length}`)
  assert.ok(graph.files.includes(path.join(repoRoot, "src", "engine", "tools.ts")))
  assert.ok(graph.files.includes(path.join(repoRoot, "src", "engine", "remember-write.ts")))
})

test("the minimal engine loads in a tree that has no node_modules at all", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-minimal-boundary-"))
  try {
    cpSync(path.join(repoRoot, "src"), path.join(dir, "src"), {
      recursive: true,
      filter: (source) => !source.includes(`${path.sep}public`) && !source.includes(`${path.sep}vendor`),
    })
    cpSync(path.join(repoRoot, "package.json"), path.join(dir, "package.json"))
    const entry = path.join(dir, "src", "engine", "minimal.ts")
    const script = `const m = await import(${JSON.stringify(`file://${entry}`)}); console.log(Object.keys(m).sort().join(","))`
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: dir,
      encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /runMinimalAgent/u)
    assert.doesNotMatch(`${run.stdout}${run.stderr}`, /ERR_MODULE_NOT_FOUND/u)
  } finally {
    rmTreeSync(dir)
  }
})
