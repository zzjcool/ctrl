import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const kernelDir = path.join(repoRoot, "src", "kernel")

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s*["']([^"']+)["']/g,
]

export function kernelFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) kernelFiles(full, out)
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full)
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

function staysInside(root: string, file: string, spec: string): boolean {
  const target = path.resolve(path.dirname(file), spec)
  const relative = path.relative(root, target)
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

export function violationsIn(root: string): string[] {
  const violations: string[] = []
  for (const file of kernelFiles(root)) {
    const relative = path.relative(root, file).split(path.sep).join("/")
    for (const spec of specifiersOf(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) {
        if (!staysInside(root, file, spec)) violations.push(`${relative}: ${spec} resolves outside the kernel`)
        continue
      }
      violations.push(`${relative}: ${spec} is not a kernel module`)
    }
  }
  return violations
}

test("the kernel imports only its own files", () => {
  const files = kernelFiles(kernelDir)
  assert.ok(files.length > 0, "the kernel has modules to check")
  const relative = files.map((file) => path.relative(kernelDir, file).split(path.sep).join("/"))
  for (const name of [
    "queue/pending.ts",
    "queue/priority.ts",
    "queue/turns.ts",
    "queue/wake.ts",
    "ask/ask.ts",
    "ask/conditions.ts",
    "ask/prose.ts",
    "ask/questions.ts",
    "focus/state.ts",
    "focus/graph.ts",
    "focus/evidence.ts",
    "focus/ticket.ts",
    "focus/progress.ts",
    "focus/view.ts",
    "events/version.ts",
    "events/lazy.ts",
    "events/schema.ts",
    "events/rows.ts",
    "events/repair.ts",
  ]) {
    assert.ok(relative.includes(name), `${name} is inside the checked tree`)
  }
  const violations = violationsIn(kernelDir)
  assert.deepEqual(
    violations,
    [],
    ["the kernel must stay free of db, log, engine, memory, server and node imports:", ...violations].join("\n"),
  )
})

test("the boundary check reports every import that leaves the kernel", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-kernel-boundary-"))
  try {
    mkdirSync(path.join(root, "schedule"), { recursive: true })
    writeFileSync(
      path.join(root, "clean.ts"),
      [
        'import { helper } from "./schedule/helper.ts"',
        'export { helper } from "./schedule/helper.ts"',
        "export const value = 1",
        "",
      ].join("\n"),
    )
    writeFileSync(path.join(root, "schedule", "helper.ts"), "export const helper = 1\n")
    writeFileSync(
      path.join(root, "dirty.ts"),
      [
        'import { readFileSync } from "node:fs"',
        'import { DatabaseSync } from "node:sqlite"',
        'import { createScheduler } from "../server/scheduler.ts"',
        'import { readAll } from "../memory/focus.ts"',
        'export type { FocusItem } from "../../shared/strings.ts"',
        "export const value = 2",
        "",
      ].join("\n"),
    )
    assert.deepEqual(violationsIn(root), [
      "dirty.ts: ../../shared/strings.ts resolves outside the kernel",
      "dirty.ts: ../memory/focus.ts resolves outside the kernel",
      "dirty.ts: ../server/scheduler.ts resolves outside the kernel",
      "dirty.ts: node:fs is not a kernel module",
      "dirty.ts: node:sqlite is not a kernel module",
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a queue rule that reads a file or reaches for the server turns the check red", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-kernel-queue-"))
  try {
    mkdirSync(path.join(root, "queue"), { recursive: true })
    writeFileSync(
      path.join(root, "queue", "clean.ts"),
      ['import { helper } from "./helper.ts"', "export const value = helper", ""].join("\n"),
    )
    writeFileSync(path.join(root, "queue", "helper.ts"), "export const helper = 1\n")
    writeFileSync(
      path.join(root, "queue", "io.ts"),
      ['import { readFileSync } from "node:fs"', "export const read = readFileSync", ""].join("\n"),
    )
    writeFileSync(
      path.join(root, "queue", "reaches.ts"),
      ['import { TurnQueue } from "../../server/turn-queue.ts"', "export const queue = TurnQueue", ""].join("\n"),
    )
    assert.deepEqual(violationsIn(root), [
      "queue/io.ts: node:fs is not a kernel module",
      "queue/reaches.ts: ../../server/turn-queue.ts resolves outside the kernel",
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a focus rule that reaches for the database or the memory layer turns the check red", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-kernel-focus-"))
  try {
    mkdirSync(path.join(root, "focus"), { recursive: true })
    writeFileSync(path.join(root, "focus", "types.ts"), 'export type FocusState = "open"\n')
    writeFileSync(
      path.join(root, "focus", "state.ts"),
      ['import type { FocusState } from "./types.ts"', 'export const value: FocusState = "open"', ""].join("\n"),
    )
    writeFileSync(
      path.join(root, "focus", "io.ts"),
      [
        'import { DatabaseSync } from "node:sqlite"',
        'import { getFocus } from "../../memory/focus.ts"',
        'import { track } from "../../server/scheduler.ts"',
        "export const db = DatabaseSync",
        "export const read = getFocus",
        "export const traced = track",
        "",
      ].join("\n"),
    )
    assert.deepEqual(violationsIn(root), [
      "focus/io.ts: ../../memory/focus.ts resolves outside the kernel",
      "focus/io.ts: ../../server/scheduler.ts resolves outside the kernel",
      "focus/io.ts: node:sqlite is not a kernel module",
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("specifiers are read from static, re-exported and dynamic imports", () => {
  assert.deepEqual(
    specifiersOf(
      [
        'import a from "./a.ts"',
        'import { b, c } from "./b.ts"',
        'export { d } from "./d.ts"',
        'export * from "./star.ts"',
        'const e = await import("./e.ts")',
        'import "./side.ts"',
      ].join("\n"),
    ),
    ["./a.ts", "./b.ts", "./d.ts", "./e.ts", "./side.ts", "./star.ts"],
  )
})
