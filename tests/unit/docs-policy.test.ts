import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const policy = "文档会过时，用测试和代码表达。"

const allowed = new Set(["README.md", "DESIGN.md", "mock/README.md"])

const decisionDocs = "docs/decisions/"

const skippedDirs = new Set(["node_modules", ".git", ".pi", ".pi-subagents", "dist", ".previews"])

const skippedSegments = new Set(["fixtures"])

export function collectMarkdown(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const relative = path.relative(root, full)
      const segments = relative.split(path.sep)
      if (segments.some((segment) => skippedSegments.has(segment))) continue
      if (entry.isDirectory()) {
        if (skippedDirs.has(entry.name)) continue
        walk(full)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue
      found.push(segments.join("/"))
    }
  }
  walk(root)
  return found.sort()
}

function report(violations: string[]): string {
  return [policy, ...violations].join("\n")
}

export function isAllowedDoc(file: string): boolean {
  return allowed.has(file) || (file.startsWith(decisionDocs) && file.endsWith(".md") && !file.slice(decisionDocs.length).includes("/"))
}

test("only the readme, the enforced design contract and one flat decisions directory are allowed as markdown", () => {
  const violations = collectMarkdown(repoRoot).filter((file) => !isAllowedDoc(file))
  assert.deepEqual(violations, [], report(violations))
})

test("design and interface docs are not allowed because they go stale", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctrl-docs-policy-"))
  try {
    fs.mkdirSync(path.join(tmp, "docs"))
    fs.writeFileSync(path.join(tmp, "docs", "architecture.md"), "# 架构\n")
    fs.writeFileSync(path.join(tmp, "NOTES.md"), "# 笔记\n")
    fs.mkdirSync(path.join(tmp, "tests", "fixtures"), { recursive: true })
    fs.writeFileSync(path.join(tmp, "tests", "fixtures", "decoy.md"), "# 假文档\n")
    const found = collectMarkdown(tmp)
    assert.deepEqual(found, ["NOTES.md", "docs/architecture.md"])
    const violations = found.filter((file) => !isAllowedDoc(file))
    assert.deepEqual(violations, ["NOTES.md", "docs/architecture.md"], report(violations))
    assert.equal(isAllowedDoc("docs/decisions/001-ink-rename.md"), true, "a decision file is the one place a reason may be written down")
    assert.equal(isAllowedDoc("docs/decisions/nested/001.md"), false, "the decisions directory stays flat, one file per decision")
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
