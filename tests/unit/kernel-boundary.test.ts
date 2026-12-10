import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const kernelDir = path.join(repoRoot, "src", "kernel")

const ALLOWED_MODULES = new Set(["node:fs", "node:path", "node:crypto"])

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
      if (ALLOWED_MODULES.has(spec)) continue
      violations.push(`${relative}: ${spec} is not a kernel module`)
    }
  }
  return violations
}

test("the kernel imports only node fs, node path, node crypto and its own files", () => {
  const files = kernelFiles(kernelDir)
  assert.ok(files.length > 0, "the kernel has modules to check")
  const violations = violationsIn(kernelDir)
  assert.deepEqual(
    violations,
    [],
    ["the kernel must stay free of db, log, engine, memory and server imports:", ...violations].join("\n"),
  )
})

test("the boundary check reports every import that leaves the kernel", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-kernel-boundary-"))
  try {
    mkdirSync(path.join(root, "schedule"), { recursive: true })
    writeFileSync(
      path.join(root, "clean.ts"),
      [
        'import fs from "node:fs"',
        'import path from "node:path"',
        'import { randomUUID } from "node:crypto"',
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
      "dirty.ts: node:sqlite is not a kernel module",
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
