import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const STORE_MODULE = /(?:^store-[a-z0-9-]+\.ts$)|(?:^[a-z0-9-]+-store\.ts$)/u

const ALLOWED = ["src/engine/log-store.ts", "src/jobs/ledger-store.ts", "src/memory/store-events.ts", "src/memory/store-sqlite.ts"]

const FORMER_OWNERS = ["jobs/repo-ledger.ts", "jobs/orphan-ledger.ts", "server/agent-snapshot.ts"]

const SQL_STRING = /["'`]\s*(SELECT|INSERT|UPDATE|DELETE|PRAGMA|CREATE|ALTER|DROP|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK)\s/u

const DRIVER_CALL = /\bdb\s*\.\s*(prepare|exec)\s*\(/gu

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === "vendor") continue
        walk(full)
        continue
      }
      if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) found.push(full)
    }
  }
  walk(dir)
  return found.sort()
}

function text(file: string): string {
  return readFileSync(file, "utf8")
}

function opensDriver(source: string, fileName: string): boolean {
  const parsed = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let found = false
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text !== "node:sqlite") {
        ts.forEachChild(node, visit)
        return
      }
      const clause = node.importClause
      if (clause === undefined) {
        found = true
        return
      }
      if (clause.isTypeOnly) return
      const bindings = clause.namedBindings
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        if (!bindings.elements.every((element) => element.isTypeOnly)) found = true
        return
      }
      found = true
      return
    }
    if (ts.isCallExpression(node)) {
      const first = node.arguments[0]
      if (first !== undefined && ts.isStringLiteral(first) && first.text === "node:sqlite") {
        found = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return found
}

function driverOwners(root: string): string[] {
  return sourceFiles(path.join(root, "src"))
    .filter((file) => opensDriver(text(file), file))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort()
}

test("only a store module opens the sqlite driver anywhere in the source tree", () => {
  const offenders = driverOwners(repoRoot).filter((file) => !STORE_MODULE.test(path.basename(file)))
  assert.deepEqual(offenders, [], "node:sqlite belongs behind a store adapter for the whole repository")
})

test("the modules that hold the driver are exactly the store files", () => {
  assert.deepEqual(driverOwners(repoRoot), ALLOWED, "the driver owners are a closed, known set")
})

test("a plain module that opens the driver is flagged and a type-only import is not", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-sqlite-boundary-"))
  try {
    mkdirSync(path.join(root, "src", "nested"), { recursive: true })
    writeFileSync(
      path.join(root, "src", "plain.ts"),
      ['import { DatabaseSync } from "node:sqlite"', 'export const memory = new DatabaseSync(":memory:")', ""].join("\n"),
    )
    writeFileSync(
      path.join(root, "src", "nested", "require.ts"),
      ['import { createRequire } from "node:module"', 'const require = createRequire(import.meta.url)', 'export const sqlite = require("node:sqlite")', ""].join("\n"),
    )
    writeFileSync(
      path.join(root, "src", "nested", "typed.ts"),
      ['import type { DatabaseSync } from "node:sqlite"', "export let handle: DatabaseSync | undefined", ""].join("\n"),
    )
    writeFileSync(
      path.join(root, "src", "store-sample.ts"),
      ['import { DatabaseSync } from "node:sqlite"', 'export const memory = new DatabaseSync(":memory:")', ""].join("\n"),
    )
    assert.deepEqual(
      driverOwners(root),
      ["src/nested/require.ts", "src/plain.ts", "src/store-sample.ts"],
      "a plain module and a require call are both driver use, a type import is not",
    )
  } finally {
    rmTreeSync(root)
  }
})

test("the ledgers and the snapshot keep no sql and no driver call of their own", () => {
  const offenders: string[] = []
  for (const relative of FORMER_OWNERS) {
    const source = text(path.join(repoRoot, "src", relative))
    if (opensDriver(source, relative)) offenders.push(`${relative}: opens the driver`)
    if (SQL_STRING.test(source)) offenders.push(`${relative}: sql in a string`)
    const calls = source.match(DRIVER_CALL) ?? []
    if (calls.length > 0) offenders.push(`${relative}: ${calls.join(", ")}`)
    if (!/\bfrom\s*["'](?:\.\/|\.\.\/(?:jobs|engine)\/)(?:[\w-]*store[\w-]*)\.ts["']/u.test(source)) {
      offenders.push(`${relative}: no store import`)
    }
  }
  assert.deepEqual(offenders, [], "the rules stay with the callers, the statements stay in the store")
})

test("the ledger store owns the queries the ledgers used to keep", () => {
  const store = text(path.join(repoRoot, "src", "jobs", "ledger-store.ts"))
  for (const name of [
    "readProposalMergeRows",
    "readPendingProposalBranchRows",
    "readJobLedgerRows",
    "LEDGER_APPLIED_MERGE_QUERY",
    "LEDGER_PENDING_BRANCH_QUERY",
  ]) {
    assert.match(store, new RegExp(`export (?:function|const) ${name}\\b`, "u"), `the ledger store must export ${name}`)
  }
  const ledger = text(path.join(repoRoot, "src", "jobs", "repo-ledger.ts"))
  for (const name of ["readAppliedMerges", "readPendingProposalBranches", "REPO_LEDGER_APPLIED_QUERY", "REPO_LEDGER_PENDING_BRANCH_QUERY"]) {
    assert.match(ledger, new RegExp(`\\b${name}\\b`, "u"), `the repo ledger must keep ${name}`)
  }
})

test("the snapshot reads its rows through the log store", () => {
  const snapshot = text(path.join(repoRoot, "src", "server", "agent-snapshot.ts"))
  for (const name of [
    "openReadOnlyStore",
    "ReadOnlyStorePool",
    "readSnapshotSessionRow",
    "readSnapshotCompactionRow",
    "readSnapshotWindowRows",
    "readSnapshotResumeRows",
  ]) {
    assert.ok(snapshot.includes(name), `the snapshot goes through ${name}`)
  }
  const store = text(path.join(repoRoot, "src", "engine", "log-store.ts"))
  for (const name of ["openReadOnlyStore", "ReadOnlyStorePool", "readSnapshotSessionRow", "readSnapshotResumeRows"]) {
    assert.match(store, new RegExp(`export (?:function|class) ${name}\\b`, "u"), `the log store must export ${name}`)
  }
})
