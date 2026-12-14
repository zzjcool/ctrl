import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const srcDir = path.join(repoRoot, "src")

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s*["']([^"']+)["']/g,
]

const SKIPPED_DIRECTORIES = new Set(["vendor", "node_modules", "dist", "coverage"])

export const BASE_PACKAGES = ["kernel", "ports", "shared", "util"]

export const BUSINESS_PACKAGES = [
  "backup",
  "cli",
  "engine",
  "jobs",
  "media",
  "memory",
  "release",
  "selfedit",
  "server",
  "settings",
  "tools",
  "web",
  "workers",
]

export const ALLOWED_BASE_EDGES = ["ports->shared", "shared->kernel"]

export const GRANDFATHERED_PACKAGE_CYCLES = new Map<string, [number, number]>([
  ["engine<->media", [1, 4]],
  ["engine<->memory", [4, 17]],
  ["engine<->settings", [4, 3]],
  ["jobs<->memory", [9, 6]],
  ["jobs<->selfedit", [3, 6]],
  ["jobs<->server", [1, 36]],
  ["jobs<->settings", [3, 1]],
  ["jobs<->workers", [7, 2]],
  ["memory<->settings", [3, 1]],
  ["selfedit<->server", [2, 14]],
])

export const GRANDFATHERED_PACKAGE_CYCLE_ENTRIES = 10

export const GRANDFATHERED_PACKAGE_CYCLE_EDGES = 127

export function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/")
}

export function packageOf(relative: string): string {
  return relative.split("/")[0]
}

export function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full)
  }
  return out.sort()
}

export function specifiersOf(source: string): string[] {
  const found = new Set<string>()
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) found.add(match[1])
  }
  return [...found].sort()
}

function resolveInside(file: string, spec: string, known: Set<string>): string | undefined {
  const target = path.resolve(path.dirname(file), spec)
  return [target, `${target}.ts`, path.join(target, "index.ts")].find((candidate) => known.has(candidate))
}

export function fileGraph(root: string): Map<string, string[]> {
  const files = sourceFiles(root)
  const known = new Set(files)
  const graph = new Map<string, string[]>()
  for (const file of files) {
    const targets = new Set<string>()
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) continue
      const resolved = resolveInside(file, spec, known)
      if (resolved !== undefined) targets.add(relativePath(root, resolved))
    }
    graph.set(relativePath(root, file), [...targets].sort())
  }
  return graph
}

export function cyclesIn(graph: Map<string, string[]>): string[][] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const found: string[][] = []
  let counter = 0
  const visit = (node: string): void => {
    index.set(node, counter)
    low.set(node, counter)
    counter += 1
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node) ?? 0, low.get(next) ?? 0))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(next) ?? 0))
      }
    }
    if (low.get(node) !== index.get(node)) return
    const members: string[] = []
    for (;;) {
      const popped = stack.pop()
      if (popped === undefined) break
      onStack.delete(popped)
      members.push(popped)
      if (popped === node) break
    }
    const selfLoop = members.length === 1 && (graph.get(node) ?? []).includes(node)
    if (members.length > 1 || selfLoop) found.push(members.sort())
  }
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) visit(node)
  return found.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
}

export function packageEdges(graph: Map<string, string[]>): Map<string, Map<string, number>> {
  const edges = new Map<string, Map<string, number>>()
  for (const [from, targets] of graph) {
    for (const target of targets) {
      const source = packageOf(from)
      const destination = packageOf(target)
      if (source === destination) continue
      const row = edges.get(source) ?? new Map<string, number>()
      row.set(destination, (row.get(destination) ?? 0) + 1)
      edges.set(source, row)
    }
  }
  return edges
}

export function packageCycles(edges: Map<string, Map<string, number>>): Map<string, [number, number]> {
  const measured = new Map<string, [number, number]>()
  for (const from of [...edges.keys()].sort()) {
    for (const to of [...(edges.get(from) ?? new Map()).keys()].sort()) {
      if ((edges.get(to)?.get(from) ?? 0) === 0) continue
      const first = from < to ? from : to
      const second = from < to ? to : from
      measured.set(`${first}<->${second}`, [
        edges.get(first)?.get(second) ?? 0,
        edges.get(second)?.get(first) ?? 0,
      ])
    }
  }
  return measured
}

export function businessReachers(edges: Map<string, Map<string, number>>): string[] {
  const violations: string[] = []
  for (const base of BASE_PACKAGES) {
    for (const target of [...(edges.get(base) ?? new Map()).keys()].sort()) {
      if (BUSINESS_PACKAGES.includes(target)) violations.push(`${base} imports ${target}`)
    }
  }
  return violations
}

export function baseEdgeNames(edges: Map<string, Map<string, number>>): string[] {
  const names: string[] = []
  for (const base of BASE_PACKAGES) {
    for (const target of [...(edges.get(base) ?? new Map()).keys()].sort()) {
      if (BASE_PACKAGES.includes(target)) names.push(`${base}->${target}`)
    }
  }
  return names.sort()
}

export function cycleViolations(
  measured: Map<string, [number, number]>,
  whitelist: Map<string, [number, number]>,
): string[] {
  const report: string[] = []
  for (const [name, [forward, backward]] of measured) {
    const recorded = whitelist.get(name)
    if (recorded === undefined) {
      report.push(`${name}: ${forward}+${backward} edges is a cycle we never recorded — untangle it, do not widen the list`)
      continue
    }
    if (forward > recorded[0] || backward > recorded[1]) {
      report.push(`${name}: recorded ${recorded[0]}+${recorded[1]}, now ${forward}+${backward} — a whitelisted cycle may not grow`)
    }
  }
  return report
}

export function staleCycleViolations(
  measured: Map<string, [number, number]>,
  whitelist: Map<string, [number, number]>,
): string[] {
  const report: string[] = []
  for (const [name, [forward, backward]] of whitelist) {
    const actual = measured.get(name)
    if (actual === undefined) {
      report.push(`${name}: recorded ${forward}+${backward}, but the cycle is gone — drop the entry`)
      continue
    }
    if (actual[0] < forward || actual[1] < backward) {
      report.push(`${name}: recorded ${forward}+${backward}, now ${actual[0]}+${actual[1]} — rewrite the entry`)
    }
  }
  return report
}

export function recordedCycleEdges(whitelist: Map<string, [number, number]>): number {
  let total = 0
  for (const [forward, backward] of whitelist.values()) total += forward + backward
  return total
}

function topLevelPackages(): string[] {
  return readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORIES.has(entry.name))
    .map((entry) => entry.name)
    .sort()
}

test("src has no file level import cycle", () => {
  const graph = fileGraph(srcDir)
  for (const name of ["memory/post-boot-failed.ts", "shared/task-registry.ts", "server/task-registry.ts"]) {
    assert.ok(graph.has(name), `${name} is inside the checked tree`)
  }
  const cycles = cyclesIn(graph)
  const report = cycles.map((cycle) => cycle.join(" -> ")).join("\n")
  assert.deepEqual(cycles, [], ["an import cycle ties two files together forever:", report].join("\n"))
})

test("the memory layer no longer reaches for selfedit", () => {
  const postBoot = path.join(srcDir, "memory", "post-boot-failed.ts")
  const reaching = specifiersOf(readFileSync(postBoot, "utf8")).filter((spec) => spec.includes("selfedit"))
  assert.deepEqual(reaching, [], "errorMessage lives in shared, not behind the selfedit gate")
  const measured = packageCycles(packageEdges(fileGraph(srcDir)))
  assert.deepEqual([...measured.keys()].filter((name) => name === "memory<->selfedit"), [])
  assert.deepEqual([...GRANDFATHERED_PACKAGE_CYCLES.keys()].filter((name) => name === "memory<->selfedit"), [])
})

test("every top level package is classified as base or business", () => {
  const classified = [...BASE_PACKAGES, ...BUSINESS_PACKAGES].sort()
  assert.deepEqual(
    classified.filter((name) => BASE_PACKAGES.includes(name) && BUSINESS_PACKAGES.includes(name)),
    [],
    "a package is either base or business, never both",
  )
  assert.deepEqual(topLevelPackages(), classified, "a new top level package must be classified before it can depend on anything")
})

test("the base layer never reaches for a business package", () => {
  const violations = businessReachers(packageEdges(fileGraph(srcDir)))
  assert.deepEqual(
    violations,
    [],
    ["util, shared, ports and kernel may only lean on each other:", ...violations].join("\n"),
  )
})

test("the base layer keeps exactly the inner edges it had", () => {
  assert.deepEqual(
    baseEdgeNames(packageEdges(fileGraph(srcDir))),
    ALLOWED_BASE_EDGES,
    "a new edge between base packages is a layering decision, not a side effect",
  )
})

test("no package pair is a cycle we did not record, and none of them grew", () => {
  const violations = cycleViolations(packageCycles(packageEdges(fileGraph(srcDir))), GRANDFATHERED_PACKAGE_CYCLES)
  assert.deepEqual(
    violations,
    [],
    ["two packages that import each other cannot be read or changed one at a time:", ...violations].join("\n"),
  )
})

test("a recorded cycle is a ceiling: one that shrank leaves the list in the same commit", () => {
  const report = staleCycleViolations(packageCycles(packageEdges(fileGraph(srcDir))), GRANDFATHERED_PACKAGE_CYCLES)
  assert.deepEqual(report, [], ["the recorded cycles moved:", ...report].join("\n"))
})

test("the cycle whitelist may not grow", () => {
  assert.deepEqual(
    {
      pairs: GRANDFATHERED_PACKAGE_CYCLES.size,
      edges: recordedCycleEdges(GRANDFATHERED_PACKAGE_CYCLES),
    },
    {
      pairs: GRANDFATHERED_PACKAGE_CYCLE_ENTRIES,
      edges: GRANDFATHERED_PACKAGE_CYCLE_EDGES,
    },
    "every recorded pair is a promise: untangle one before you add another",
  )
})

test("a manufactured file level cycle is found", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-package-files-"))
  try {
    mkdirSync(path.join(root, "engine"), { recursive: true })
    writeFileSync(path.join(root, "engine", "one.ts"), 'import { two } from "./two.ts"\nexport const one = two\n')
    writeFileSync(path.join(root, "engine", "two.ts"), "export const two = 2\n")
    assert.deepEqual(cyclesIn(fileGraph(root)), [])
    writeFileSync(
      path.join(root, "engine", "two.ts"),
      'export { one as two } from "./one.ts"\nexport const three = 3\n',
    )
    assert.deepEqual(cyclesIn(fileGraph(root)), [["engine/one.ts", "engine/two.ts"]])
  } finally {
    rmTreeSync(root)
  }
})

test("a manufactured package cycle is reported as new, as growth and as stale", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-package-cycles-"))
  try {
    mkdirSync(path.join(root, "engine"), { recursive: true })
    mkdirSync(path.join(root, "media"), { recursive: true })
    writeFileSync(path.join(root, "engine", "render.ts"), "export const render = 1\n")
    writeFileSync(path.join(root, "media", "frame.ts"), 'export const frame = (await import("../engine/render.ts")).render\n')
    assert.deepEqual([...packageCycles(packageEdges(fileGraph(root))).keys()], [])
    writeFileSync(path.join(root, "engine", "render.ts"), 'export { frame as render } from "../media/frame.ts"\n')
    const measured = packageCycles(packageEdges(fileGraph(root)))
    assert.deepEqual([...measured], [["engine<->media", [1, 1]]])
    assert.deepEqual(cycleViolations(measured, new Map()), [
      "engine<->media: 1+1 edges is a cycle we never recorded — untangle it, do not widen the list",
    ])
    assert.deepEqual(cycleViolations(measured, new Map([["engine<->media", [0, 1]]])), [
      "engine<->media: recorded 0+1, now 1+1 — a whitelisted cycle may not grow",
    ])
    assert.deepEqual(cycleViolations(measured, new Map([["engine<->media", [1, 1]]])), [])
    assert.deepEqual(staleCycleViolations(measured, new Map([["engine<->media", [2, 2]]])), [
      "engine<->media: recorded 2+2, now 1+1 — rewrite the entry",
    ])
    assert.deepEqual(staleCycleViolations(measured, new Map([["media<->server", [1, 1]]])), [
      "media<->server: recorded 1+1, but the cycle is gone — drop the entry",
    ])
    assert.equal(recordedCycleEdges(measured), 2)
    assert.equal(recordedCycleEdges(GRANDFATHERED_PACKAGE_CYCLES), GRANDFATHERED_PACKAGE_CYCLE_EDGES)
    assert.equal(packageOf(relativePath(root, path.join(root, "engine", "render.ts"))), "engine")
  } finally {
    rmTreeSync(root)
  }
})
