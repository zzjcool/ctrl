import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

export type FileKind = "source" | "test" | "style"

export const FILE_BUDGETS: Record<FileKind, number> = {
  source: 800,
  test: 1200,
  style: 2000,
}

export const FUNCTION_BUDGET = 80

export const STALE_FILE_SLACK = 200

export const STALE_FUNCTION_SLACK = 40

export const GRANDFATHERED_FILES = new Map<string, number>([
  ["src/web/public/app.js", 2874],
  ["src/web/public/styles.css", 5006],
  ["src/selfedit/gate.ts", 2679],
  ["src/engine/log.ts", 2009],
  ["src/memory/focus.ts", 1912],
  ["tests/contract/api.test.ts", 1596],
  ["src/server/server.ts", 1560],
  ["src/memory/dream.ts", 1471],
  ["tests/e2e/agent.test.ts", 1409],
  ["src/server/scheduler.ts", 1396],
  ["src/engine/sdk-agent.ts", 1369],
  ["tests/unit/scheduler-pump.test.ts", 1352],
  ["tests/unit/design-guard.test.ts", 1337],
  ["tests/unit/jump-pill.test.ts", 1325],
  ["tests/unit/jobs.test.ts", 1286],
  ["src/jobs/repo-ledger.ts", 1039],
  ["src/memory/memories.ts", 973],
  ["src/memory/index.ts", 894],
  ["src/engine/llm.ts", 882],
  ["src/memory/dream-consolidate.ts", 700],
])

export const GRANDFATHERED_FUNCTIONS = new Map<string, number>([
  ["src/server/scheduler.ts::createScheduler", 811],
  ["src/server/server.ts::buildContext", 701],
  ["src/jobs/tools.ts::createJobTools", 359],
  ["src/web/public/app.js::bind", 293],
  ["src/engine/sdk-agent.ts::runAgent", 269],
  ["tests/unit/jump-pill.test.ts::timelineHarness", 251],
  ["src/memory/dream.ts::runDream", 215],
  ["src/memory/tools.ts::createFocusSetTool", 209],
  ["tests/e2e/agent.test.ts::test(focus, memories and dreams are the panel's three surfaces...)", 201],
  ["tests/unit/thinking-block.test.ts::harness", 182],
  ["tests/unit/partial-bubble.test.ts::harness", 176],
  ["src/tools/no-comments.ts::scanJavaScript", 175],
  ["src/memory/focus.ts::upsertFocus", 3],
  ["src/server/heartbeat.ts::createHeartbeat", 160],
  ["src/jobs/attach.ts::attachLiveJobs", 159],
  ["src/cli/index.ts::parseArgs", 154],
  ["src/engine/llm.ts::createChatCompletionsClient", 153],
  ["src/memory/tools.ts::createSearchContextTool", 149],
  ["tests/unit/optimistic-user-row.test.ts::ui", 149],
  ["src/memory/index.ts::importEvents", 141],
  ["tests/unit/pending-phase.test.ts::harness", 136],
  ["tests/contract/api.test.ts::startFakeLlm", 133],
  ["src/selfedit/gate.ts::startOnce", 126],
  ["src/engine/memory.ts::createMemoryStore", 125],
  ["src/server/wake.ts::createWaker", 125],
  ["src/server/server.ts::createSchedulerDispatch", 121],
  ["tests/unit/app-module.ts::fakeElement", 119],
  ["src/web/public/app.js::buildRow", 117],
  ["tests/unit/wake-quiet-window.test.ts::harness", 113],
  ["tests/unit/wake-settle-order.test.ts::harness", 110],
  ["tests/e2e/agent.test.ts::startFakeLlm", 108],
  ["tests/contract/api.test.ts::startFakeLlm/createServer", 106],
  ["src/selfedit/gate.ts::merge", 105],
  ["tests/unit/mobile-input-zoom.test.ts::parseStyles", 104],
  ["src/memory/agent-memory.ts::createSqliteAgentMemory", 101],
  ["src/memory/tools.ts::execute", 101],
  ["src/selfedit/gate.ts::autoApply", 101],
  ["src/server/proposal-routes.ts::handleProposalRoutes", 100],
  ["tests/unit/focus-blocked-by.test.ts::test(the focus view keeps every old key and adds ready and blo...)", 46],
  ["tests/unit/app-module.ts::installFakeDom", 99],
  ["src/web/public/focus.js::focusItemEl", 98],
  ["tests/contract/api.test.ts::on(end)", 98],
  ["src/selfedit/gate.ts::settle", 97],
  ["src/server/routes.ts::handleApiRequest", 97],
  ["src/server/server.ts::startServer", 97],
  ["src/server/worktree-gc.ts::sweepWorktrees", 97],
  ["tests/contract/api.test.ts::test(GET /api/agent reports the scheduler budget and says why ...)", 97],
  ["src/jobs/git-inspect.ts::jobDiffReport", 94],
  ["src/server/memory-routes.ts::handleFocusRoot", 94],
  ["tests/unit/timeline-scroll.test.ts::fakes", 92],
  ["src/jobs/tools.ts::execute", 91],
  ["src/memory/dream.ts::parseDreamPayload", 90],
  ["src/jobs/tools.ts::execute/guard", 89],
  ["src/tools/no-comments.ts::scanCode", 88],
  ["tests/unit/partial-bubble.test.ts::fakeNode", 88],
  ["src/memory/sops.ts::distillSopsFromLessons", 86],
  ["src/memory/ask.ts::createAskTool", 83],
  ["tests/unit/dream-merge.test.ts::test(one model call returns memories, lessons, edges and profi...)", 81],
  ["tests/unit/timeline-stick-gap.test.ts::harness", 81],
  ["src/memory/dream-consolidate.ts::runConsolidate", 50],
])

export const GRANDFATHERED_FILE_ENTRIES = 20

export const GRANDFATHERED_FILE_TOTAL = 33069

export const GRANDFATHERED_FUNCTION_ENTRIES = 60

export const GRANDFATHERED_FUNCTION_TOTAL = 8894

const SKIPPED_DIRECTORIES = new Set(["vendor", "node_modules", "node_modules", "dist", "coverage"])

const SCANNED_ROOTS = ["src", "tests"]

export function kindOf(fileName: string): FileKind | undefined {
  if (fileName.endsWith(".d.ts")) return undefined
  if (fileName.endsWith(".test.ts")) return "test"
  if (fileName.endsWith(".ts") || fileName.endsWith(".js")) return "source"
  if (fileName.endsWith(".css")) return "style"
  return undefined
}

export function filesInScope(root: string): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(".")) continue
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (kindOf(entry.name) !== undefined) found.push(full)
    }
  }
  for (const name of SCANNED_ROOTS) {
    const directory = path.join(root, name)
    if (existsSync(directory)) walk(directory)
  }
  return found.sort()
}

export function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/")
}

export function lineCount(source: string): number {
  if (source.length === 0) return 0
  const breaks = source.split("\n").length
  return source.endsWith("\n") ? breaks - 1 : breaks
}

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1)
  }
  return starts
}

function lineOf(starts: number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (starts[middle] <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

const FUNCTION_NODES = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.Constructor,
])

export interface FunctionSpan {
  key: string
  line: number
  lines: number
}

function oneLine(node: ts.Node, parsed: ts.SourceFile): string {
  return node.getText(parsed).replace(/\s+/g, " ").trim()
}

function capped(value: string): string {
  return value.length <= 60 ? value : `${value.slice(0, 57)}...`
}

function enclosingLabel(node: ts.Node, parsed: ts.SourceFile): string | undefined {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (!FUNCTION_NODES.has(current.kind)) continue
    if (ts.isConstructorDeclaration(current)) return "constructor"
    const name = (current as { name?: ts.Node }).name
    if (name !== undefined) return oneLine(name, parsed)
  }
  return undefined
}

function callLabel(call: ts.CallExpression, node: ts.Node, parsed: ts.SourceFile): string {
  const callee = ts.isPropertyAccessExpression(call.expression)
    ? call.expression.name.getText(parsed)
    : ts.isIdentifier(call.expression)
      ? call.expression.getText(parsed)
      : "call"
  const first = call.arguments[0]
  const name = first !== undefined && ts.isStringLiteralLike(first) ? first.text.replace(/\s+/g, " ").trim() : undefined
  if (name !== undefined) return `${callee}(${capped(name)})`
  const owner = enclosingLabel(node, parsed)
  return owner === undefined ? callee : `${owner}/${callee}`
}

function labelOf(node: ts.Node, parsed: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor"
  const declared = (node as { name?: ts.Node }).name
  if (declared !== undefined) return oneLine(declared, parsed)
  const parent = node.parent
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isParameter(parent)
  ) {
    return oneLine(parent.name, parsed)
  }
  if (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node)) return callLabel(parent, node, parsed)
  return enclosingLabel(node, parsed) ?? "<anonymous>"
}

export function functionsInSource(file: string, source: string): FunctionSpan[] {
  const scriptKind = file.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind)
  const starts = lineStarts(source)
  const spans: FunctionSpan[] = []
  const seen = new Map<string, number>()
  const visit = (node: ts.Node): void => {
    if (FUNCTION_NODES.has(node.kind)) {
      const start = node.getStart(parsed)
      const end = node.getEnd()
      const label = labelOf(node, parsed)
      const repeats = (seen.get(label) ?? 0) + 1
      seen.set(label, repeats)
      spans.push({
        key: repeats === 1 ? label : `${label}#${repeats}`,
        line: lineOf(starts, start),
        lines: lineOf(starts, Math.max(start, end - 1)) - lineOf(starts, start) + 1,
      })
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  return spans
}

export function fileViolations(root: string, whitelist: Map<string, number>): string[] {
  const violations: string[] = []
  for (const file of filesInScope(root)) {
    const rel = relativePath(root, file)
    const lines = lineCount(readFileSync(file, "utf8"))
    const kind = kindOf(path.basename(file)) ?? "source"
    const budget = whitelist.get(rel) ?? FILE_BUDGETS[kind]
    if (lines > budget) violations.push(`${rel} is ${lines} lines, budget ${budget}`)
  }
  return violations
}

export function functionViolations(root: string, whitelist: Map<string, number>): string[] {
  const violations: string[] = []
  for (const file of filesInScope(root)) {
    if (kindOf(path.basename(file)) === "style") continue
    const rel = relativePath(root, file)
    for (const span of functionsInSource(rel, readFileSync(file, "utf8"))) {
      const key = `${rel}::${span.key}`
      const budget = whitelist.get(key) ?? FUNCTION_BUDGET
      if (span.lines > budget) violations.push(`${key} at line ${span.line} is ${span.lines} lines, budget ${budget}`)
    }
  }
  return violations
}

export function shrinkReport(measured: Map<string, number>, whitelist: Map<string, number>, slack: number): string[] {
  const report: string[] = []
  for (const [key, recorded] of whitelist) {
    const actual = measured.get(key)
    if (actual === undefined) {
      report.push(`${key}: recorded ${recorded} but not measured any more — drop the entry`)
      continue
    }
    if (actual > recorded) report.push(`${key}: recorded ${recorded}, now ${actual} — a whitelisted entry may not grow`)
    else if (recorded - actual >= slack) report.push(`${key}: recorded ${recorded}, now ${actual} — rewrite the entry to ${actual}`)
  }
  return report
}

function fileLines(root: string): Map<string, number> {
  const measured = new Map<string, number>()
  for (const file of filesInScope(root)) {
    const rel = relativePath(root, file)
    measured.set(rel, lineCount(readFileSync(file, "utf8")))
  }
  return measured
}

function functionLines(root: string): Map<string, number> {
  const measured = new Map<string, number>()
  for (const file of filesInScope(root)) {
    if (kindOf(path.basename(file)) === "style") continue
    const rel = relativePath(root, file)
    for (const span of functionsInSource(rel, readFileSync(file, "utf8"))) measured.set(`${rel}::${span.key}`, span.lines)
  }
  return measured
}

test("no file runs past its budget", () => {
  const violations = fileViolations(repoRoot, GRANDFATHERED_FILES)
  assert.deepEqual(violations, [], ["files over their line budget:", ...violations].join("\n"))
})

test("every whitelisted file keeps its recorded ceiling and is re-listed once it shrinks", () => {
  const report = shrinkReport(fileLines(repoRoot), GRANDFATHERED_FILES, STALE_FILE_SLACK)
  assert.deepEqual(report, [], ["the whitelisted files moved:", ...report].join("\n"))
})

test("no function runs past its budget", () => {
  const violations = functionViolations(repoRoot, GRANDFATHERED_FUNCTIONS)
  assert.deepEqual(violations, [], ["functions over their line budget:", ...violations].join("\n"))
})

test("every whitelisted function keeps its recorded ceiling and is re-listed once it shrinks", () => {
  const report = shrinkReport(functionLines(repoRoot), GRANDFATHERED_FUNCTIONS, STALE_FUNCTION_SLACK)
  assert.deepEqual(report, [], ["the whitelisted functions moved:", ...report].join("\n"))
})

test("the whitelist may not grow", () => {
  const fileTotal = [...GRANDFATHERED_FILES.values()].reduce((sum, lines) => sum + lines, 0)
  const functionTotal = [...GRANDFATHERED_FUNCTIONS.values()].reduce((sum, lines) => sum + lines, 0)
  assert.deepEqual(
    {
      files: [GRANDFATHERED_FILES.size, fileTotal],
      functions: [GRANDFATHERED_FUNCTIONS.size, functionTotal],
    },
    {
      files: [GRANDFATHERED_FILE_ENTRIES, GRANDFATHERED_FILE_TOTAL],
      functions: [GRANDFATHERED_FUNCTION_ENTRIES, GRANDFATHERED_FUNCTION_TOTAL],
    },
    "every whitelist line is a promise: split the code, or lower the entries, before raising these numbers",
  )
})

test("a whitelist entry is only satisfied by a number that still matches the code", () => {
  const measured = new Map<string, number>([
    ["src/grew.ts", 900],
    ["src/shrunk.ts", 1200],
  ])
  const whitelist = new Map<string, number>([
    ["src/grew.ts", 800],
    ["src/shrunk.ts", 1400],
    ["src/deleted.ts", 900],
  ])
  assert.deepEqual(shrinkReport(measured, whitelist, STALE_FILE_SLACK), [
    "src/grew.ts: recorded 800, now 900 — a whitelisted entry may not grow",
    "src/shrunk.ts: recorded 1400, now 1200 — rewrite the entry to 1200",
    "src/deleted.ts: recorded 900 but not measured any more — drop the entry",
  ])
})

test("a function is measured from its signature to its closing brace, and nesting is measured twice", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-size-budget-"))
  try {
    mkdirSync(path.join(root, "src"), { recursive: true })
    const source = [
      "export function outer() {",
      "  const inner = () => {",
      "    return 1",
      "  }",
      "  return inner()",
      "}",
      "const short = 1",
      "",
    ].join("\n")
    writeFileSync(path.join(root, "src", "sample.ts"), source)
    writeFileSync(path.join(root, "src", "sample.d.ts"), "declare const declared: string\n")
    mkdirSync(path.join(root, "src", "vendor"), { recursive: true })
    writeFileSync(path.join(root, "src", "vendor", "shipped.js"), "function long() {}\n")
    assert.deepEqual(
      filesInScope(root).map((file) => relativePath(root, file)),
      ["src/sample.ts"],
      "declaration files and vendored code are outside the budget",
    )
    assert.deepEqual(
      functionsInSource("src/sample.ts", source).map((span) => [span.key, span.line, span.lines]),
      [
        ["outer", 1, 6],
        ["inner", 2, 3],
      ],
      "the outer body spans six lines even though its inner arrow is counted on its own",
    )
    assert.equal(lineCount(source), 7)
    assert.equal(lineCount("a\nb"), 2)
    assert.deepEqual(functionsInSource("src/sample.js", "const pick = (a) => a\n"), [
      { key: "pick", line: 1, lines: 1 },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
