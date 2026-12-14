import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const srcDir = path.join(repoRoot, "src")

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s*["']([^"']+)["']/g,
]

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "vendor") continue
      listSourceFiles(full, out)
    } else if (entry.isFile() && (full.endsWith(".ts") || full.endsWith(".js"))) {
      out.push(full)
    }
  }
  return out
}

function importSpecifiers(source: string): string[] {
  const specs: string[] = []
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) specs.push(match[1])
  }
  return specs
}

function localSpecifiers(source: string): string[] {
  return importSpecifiers(source).filter((spec) => spec.startsWith("."))
}

function resolveLocal(fromFile: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(fromFile), spec)
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.js`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return undefined
}

function buildGraph(files: string[]): Map<string, string[]> {
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const deps: string[] = []
    for (const spec of localSpecifiers(fs.readFileSync(file, "utf8"))) {
      const target = resolveLocal(file, spec)
      if (target !== undefined && !deps.includes(target)) deps.push(target)
    }
    graph.set(file, deps)
  }
  return graph
}

interface CycleComponent {
  members: string[]
  cycle: string[]
}

function cycleWithin(graph: Map<string, string[]>, members: string[]): string[] {
  const inside = new Set(members)
  const start = members[0]
  const previous = new Map<string, string>()
  const seen = new Set<string>([start])
  const queue: string[] = [start]
  while (queue.length > 0) {
    const node = queue.shift() as string
    for (const next of graph.get(node) ?? []) {
      if (!inside.has(next)) continue
      if (next === start) {
        const backward: string[] = [node]
        let cursor = node
        while (cursor !== start) {
          const parent = previous.get(cursor)
          if (parent === undefined) break
          cursor = parent
          backward.unshift(cursor)
        }
        backward.push(start)
        return backward
      }
      if (seen.has(next)) continue
      seen.add(next)
      previous.set(next, node)
      queue.push(next)
    }
  }
  return [start, start]
}

function findCycles(graph: Map<string, string[]>): CycleComponent[] {
  const nodes = [...graph.keys()]
  const index = new Map<string, number>()
  const lowLink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const components: string[][] = []
  let counter = 0

  const connect = (node: string): void => {
    index.set(node, counter)
    lowLink.set(node, counter)
    counter += 1
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        connect(next)
        lowLink.set(node, Math.min(lowLink.get(node) as number, lowLink.get(next) as number))
      } else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node) as number, index.get(next) as number))
      }
    }
    if (lowLink.get(node) === index.get(node)) {
      const component: string[] = []
      for (;;) {
        const popped = stack.pop() as string
        onStack.delete(popped)
        component.push(popped)
        if (popped === node) break
      }
      components.push(component)
    }
  }

  for (const node of nodes) {
    if (!index.has(node)) connect(node)
  }

  const cycles: CycleComponent[] = []
  for (const component of components) {
    const selfLoop = component.length === 1 && (graph.get(component[0]) ?? []).includes(component[0])
    if (component.length === 1 && !selfLoop) continue
    const members = [...component].sort()
    cycles.push({ members, cycle: cycleWithin(graph, members) })
  }
  return cycles
}

function rel(file: string): string {
  return path.relative(repoRoot, file).split(path.sep).join("/")
}

function describeCycles(cycles: CycleComponent[]): string {
  return cycles
    .map((entry) => {
      const trail = entry.cycle.map(rel).join(" → ")
      const members = entry.members.map((member) => `    ${rel(member)}`).join("\n")
      return `${trail}\n  ${entry.members.length} modules in this cycle:\n${members}`
    })
    .join("\n\n")
}

test("the detector reports a cycle as a path and leaves a dag alone", () => {
  const cyclic = new Map<string, string[]>([
    ["a.ts", ["b.ts"]],
    ["b.ts", ["c.ts"]],
    ["c.ts", ["a.ts"]],
    ["d.ts", ["a.ts"]],
    ["e.ts", []],
  ])
  const cycles = findCycles(cyclic)
  assert.equal(cycles.length, 1)
  assert.deepEqual(cycles[0].members, ["a.ts", "b.ts", "c.ts"])
  assert.equal(cycles[0].cycle[0], cycles[0].cycle[cycles[0].cycle.length - 1])
  assert.deepEqual([...cycles[0].cycle].sort(), ["a.ts", "a.ts", "b.ts", "c.ts"])
  assert.match(describeCycles(cycles), /a\.ts → b\.ts → c\.ts → a\.ts/u)

  const acyclic = new Map<string, string[]>([
    ["a.ts", ["b.ts", "c.ts"]],
    ["b.ts", ["c.ts"]],
    ["c.ts", []],
  ])
  assert.deepEqual(findCycles(acyclic), [])

  const selfLoop = new Map<string, string[]>([["a.ts", ["a.ts"]]])
  assert.deepEqual(findCycles(selfLoop)[0].cycle, ["a.ts", "a.ts"])
})

test("only relative specifiers become edges and they resolve to source files", () => {
  const source = [
    'import { a } from "./a.ts"',
    'import type { B } from "../b.ts"',
    'export { c } from "./c.ts"',
    'import "node:fs"',
    'import { z } from "some-package"',
    'const lazy = await import("./a.ts")',
  ].join("\n")
  assert.deepEqual(localSpecifiers(source), ["./a.ts", "../b.ts", "./c.ts", "./a.ts"])

  const file = path.join(srcDir, "jobs", "limits.ts")
  assert.equal(resolveLocal(file, "./store.ts"), path.join(srcDir, "jobs", "store.ts"))
  assert.equal(resolveLocal(file, "./store"), path.join(srcDir, "jobs", "store.ts"))
  assert.equal(
    resolveLocal(path.join(srcDir, "server", "routes.ts"), "../tools"),
    path.join(srcDir, "tools", "index.ts"),
  )
  assert.equal(resolveLocal(file, "./missing.ts"), undefined)
  assert.equal(resolveLocal(file, "node:fs"), undefined)
})

interface CycleBaselineEntry {
  name: string
  modules: string[]
}

const baselineFile = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "import-cycles.baseline.json",
)

function baselineEntries(): CycleBaselineEntry[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(baselineFile, "utf8"))
  assert.ok(Array.isArray(parsed), "the baseline file must hold an array of entries")
  return parsed as CycleBaselineEntry[]
}

function cycleKey(members: string[]): string {
  return [...members].sort().join("\n")
}

function describeEntry(entry: CycleBaselineEntry): string {
  return `${entry.name}\n${entry.modules.map((module) => `    ${module}`).join("\n")}`
}

function describeDrift(before: CycleBaselineEntry, after: CycleComponent): string {
  const wasThere = new Set(before.modules)
  const isThere = new Set(after.members.map(rel))
  const left = before.modules.filter((module) => !isThere.has(module))
  const joined = [...isThere].filter((module) => !wasThere.has(module)).sort()
  const lines = [
    `a pinned cycle changed shape (${before.modules.length} modules before, ${after.members.length} now):\n`,
    describeCycles([after]),
    `  it used to be pinned as:\n    ${before.name}`,
  ]
  if (left.length > 0) lines.push(`  modules that left:\n${left.map((m) => `    ${m}`).join("\n")}`)
  if (joined.length > 0) lines.push(`  modules that joined:\n${joined.map((m) => `    ${m}`).join("\n")}`)
  return lines.join("\n")
}

test("src import cycles across ts and js match the pinned baseline, which may only shrink", () => {
  const files = listSourceFiles(srcDir).sort()
  assert.ok(files.length > 0)
  const graph = buildGraph(files)
  const cycles = findCycles(graph)

  const pinned = new Map<string, CycleBaselineEntry>()
  for (const entry of baselineEntries()) {
    const key = cycleKey(entry.modules.map((module) => path.join(repoRoot, module)))
    assert.ok(!pinned.has(key), `the baseline pins the same cycle twice: ${entry.name}`)
    pinned.set(key, entry)
  }

  const seen = new Set<string>()
  const added: CycleComponent[] = []
  for (const component of cycles) {
    const key = cycleKey(component.members)
    if (pinned.has(key)) seen.add(key)
    else added.push(component)
  }
  const gone = [...pinned.entries()]
    .filter(([key]) => !seen.has(key))
    .map(([, entry]) => entry)

  const reports: string[] = []
  const unpaired = [...gone]
  for (const component of added) {
    const members = new Set(component.members.map(rel))
    const index = unpaired.findIndex((entry) => entry.modules.some((module) => members.has(module)))
    const before = index === -1 ? undefined : unpaired.splice(index, 1)[0]
    reports.push(
      before === undefined
        ? `a new import cycle that the baseline does not allow:\n\n${describeCycles([component])}`
        : describeDrift(before, component),
    )
  }
  for (const entry of unpaired) {
    reports.push(
      `a pinned cycle no longer exists, so the baseline can shrink and this entry must be deleted:\n\n${describeEntry(entry)}`,
    )
  }

  assert.deepEqual({ added: added.length, gone: gone.length }, { added: 0, gone: 0 }, reports.join("\n\n"))
})

test("settings registry no longer reaches into jobs and job defaults stay a leaf", () => {
  const defaultsFile = path.join(srcDir, "settings", "job-defaults.ts")
  assert.deepEqual(localSpecifiers(fs.readFileSync(defaultsFile, "utf8")), [])

  const limitsFile = path.join(srcDir, "jobs", "limits.ts")
  assert.deepEqual(localSpecifiers(fs.readFileSync(limitsFile, "utf8")), ["../settings/job-defaults.ts"])

  const registry = path.join(srcDir, "settings", "registry.ts")
  const fromJobs = localSpecifiers(fs.readFileSync(registry, "utf8")).filter((spec) =>
    spec.startsWith("../jobs/"),
  )
  assert.deepEqual(fromJobs, [])

  const defaultsDeps = buildGraph([...listSourceFiles(srcDir).sort()]).get(defaultsFile) ?? []
  assert.deepEqual(defaultsDeps, [])
})
