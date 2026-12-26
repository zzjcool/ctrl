import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workStyles = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function withoutMediaBlocks(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const start = match.index
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(cursor, start)
    cursor = index
    opener.lastIndex = index
  }
  return out + source.slice(cursor)
}

interface Rule {
  selectors: string[]
  declarations: string
}

function rules(body: string): Rule[] {
  const parsed: Rule[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const declarations = match[2]
    if (declarations === undefined) continue
    parsed.push({
      selectors: match[1]
        .split(",")
        .map((selector) => selector.replace(/\s+/g, " ").trim())
        .filter((selector) => selector.length > 0),
      declarations,
    })
  }
  return parsed
}

function declarationsFor(source: string, selector: string): string[] {
  return rules(withoutMediaBlocks(stripComments(source)))
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.declarations.replace(/\s+/g, " ").trim())
}

function baseDeclarationsFor(selector: string): string[] {
  return declarationsFor(styles, selector)
}

function hasDeclaration(declarations: string[], property: string, value: string): boolean {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`)
  return declarations.some((declaration) => pattern.test(declaration))
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

class FakeEl {
  readonly tagName: string
  className = ""
  title = ""
  hidden = false
  tabIndex = -1
  textContent = ""
  readonly style: Record<string, string> = {}
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  append(...nodes: FakeEl[]): void {
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

function sandbox() {
  const source = [
    'const FOCUS_RANK = { doing: 0, open: 1, blocked: 2, review: 3, done: 4, dropped: 5 }',
    'const FOCUS_NEXT = { open: "doing", doing: "done", blocked: "doing", review: "done", done: "open", dropped: "open" }',
    'const FOCUS_FINISHED = { done: "已完成", dropped: "已放弃" }',
    'const FOCUS_STATE_LABEL = { open: "待做", queued: "排队中", waiting: "等待中", doing: "在跑", blocked: "等你", review: "待复核", done: "已完成", dropped: "已放弃", failed: "已失败" }',
    "const WORKER_TASK_CHARS = 40",
    "const expandedFocusJobs = new Set()",
    "let focusWorkerNotes = () => null",
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("numberOf"),
    functionSource("toDate"),
    functionSource("isFocusFinished"),
    functionSource("normalizeFocusState"),
    functionSource("readFocusJobs"),
    functionSource("readFocusParent"),
    functionSource("readFocusIds"),
    functionSource("readFocusLedger"),
    functionSource("readFocusRevisions"),
    functionSource("readFocusBlocked"),
    functionSource("readFocusQuestions"),
  functionSource("readFocusWaitingOn"), functionSource("readFocus"),
    functionSource("readFocusTexts"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    functionSource("focusJobsEl"),
    functionSource("focusStageEl"),
    functionSource("readStageNames"),
    functionSource("focusStageBarsEl"), functionSource("focusStageSegState"),
    functionSource("focusCardStageInfo"), functionSource("focusStageInfo"),
    functionSource("focusCardDecorate"),
    functionSource("focusCardBandEl"),
    functionSource("focusCardJumpEl"),
    functionSource("focusCardAckEl"),
    functionSource("focusCardActionsEl"),
    functionSource("focusCardText"),
    functionSource("focusCardChipEl"),
    functionSource("readPreviousFocusCards"),
    functionSource("readStages"),
    'const pad2 = (n) => String(n).padStart(2, "0")',
    functionSource("dayKey"),
    functionSource("timeLabel"),
    functionSource("absoluteTime"),
    functionSource("focusItemEl"),
    functionSource("focusGoalEl"),
    functionSource("focusBlockedEl"),
    functionSource("focusNotesEl"),
    functionSource("focusCardNotes"),
    functionSource("focusCardEl"),
    "return { readFocus, focusItemEl }",
  ].join("\n\n")
  const build = new Function("document", "createChip", "createDisclosure", "paintMarkdownInline", source) as (
    document: unknown,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => {
    readFocus: (data: unknown) => Array<Record<string, unknown>> | null
    focusItemEl: (item: unknown) => FakeEl
  }
  return build(fakeDocument, createChip, createDisclosure, paintMarkdownInline)
}

function textOf(node: FakeEl): string {
  return [node.textContent, ...node.children.map(textOf)].join(" ")
}

function collectedTextAndAttrs(node: FakeEl): string[] {
  return [
    textOf(node),
    node.title,
    node.className,
    ...Object.values(node.attributes),
    ...Object.values(node.dataset),
    ...node.children.flatMap(collectedTextAndAttrs),
  ]
}

const LONG_TEXT = `${"很长的 focus 正文，".repeat(40)}结尾`
const EVIDENCE_LINE = "job d4607c：零安全头，grep 零命中；点击劫持今天就可利用"

function focusItem(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-long",
    text: LONG_TEXT,
    state: "open",
    updatedAt: "2026-11-24T10:00:00.000Z",
    seq: 4,
    parent: null,
    children: [],
    evidence: [EVIDENCE_LINE, EVIDENCE_LINE],
    ready: true,
    blockedBy: [],
    jobs: [{ id: "20261124T100000Z-aaaaaa", state: "running", task: "still going" }],
    ...fields,
  }
}

test("the focus card keeps the whole text and hands it to the browser, not to a js slice", () => {
  const built = sandbox()
  const items = built.readFocus({ items: [focusItem()] })
  assert.ok(items !== null)
  const item = items[0]
  assert.ok(item !== undefined)
  assert.equal(item.text, LONG_TEXT, "readFocus must not shorten the text it reads")
  const card = built.focusItemEl(item)
  const title = card.find((node) => node.className === "focus-title")
  assert.ok(title !== undefined, "the card needs its title element")
  assert.equal(title.textContent, LONG_TEXT, "the full text stays in the dom so it can be found, read and copied")
  assert.equal(title.title, "", "a clamped line leaves the whole text to the merged tooltip")
  assert.equal(card.dataset.card, "large", "an open focus paints the large card shell")
})

test("evidence stays out of the focus card and only the drawer reads it", () => {
  const built = sandbox()
  for (const state of ["open", "done"]) {
    const items = built.readFocus({ items: [focusItem({ state, accept: "验收标准在", why: "等前置" })] })
    assert.ok(items !== null)
    const item = items[0]
    assert.ok(item !== undefined)
    assert.deepEqual(item.evidence, [EVIDENCE_LINE, EVIDENCE_LINE], `readFocus hands the raw evidence list to the drawer (${state})`)
    assert.equal(item.accept, "验收标准在")
    assert.equal(item.why, "等前置")
    const card = built.focusItemEl(item)
    assert.deepEqual(
      collectedTextAndAttrs(card).filter((value) => [EVIDENCE_LINE, "验收标准在", "等前置"].some((text) => value.includes(text))),
      [],
      `a ${state} focus card carries neither evidence nor accept nor why, in text or in an attribute`,
    )
  }
})

test("the focus text clamps to two lines in css", () => {
  const declarations = baseDeclarationsFor(".focus-text")
  assert.ok(declarations.length > 0, ".focus-text has no rule")
  assert.ok(
    hasDeclaration(declarations, "-webkit-line-clamp", "2"),
    `the focus text must clamp to two lines, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(declarations, "-webkit-box-orient", "vertical"),
    `the clamp needs the vertical box orientation, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    declarations.some((declaration) => hasDeclaration([declaration], "display", "-webkit-box")),
    `the clamp needs display: -webkit-box, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(declarations, "overflow", "hidden"),
    `the clamp must clip the overflow it creates, got: ${declarations.join(" | ")}`,
  )
})

test("the focus page scrolls once, so the list carries no cap of its own", () => {
  const declarations = baseDeclarationsFor(".focus-list")
  assert.ok(declarations.length > 0, ".focus-list has no rule")
  const caps = declarations.flatMap((declaration) =>
    [...declaration.matchAll(/(?:^|;)\s*(?:max-height|max-block-size)\s*:\s*([^;]+)/g)].map((match) => match[1]?.trim()),
  )
  assert.ok(
    caps.every((value) => value === "none"),
    `the list must carry no cap of its own, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    declarations.every((declaration) => !/(?:^|;)\s*overflow(?:-y)?\s*:/.test(declaration)),
    `the list must not scroll inside a box, got: ${declarations.join(" | ")}`,
  )
  const page = declarationsFor(workStyles, ".work-body")
  assert.ok(page.length > 0, ".work-body has no rule")
  assert.ok(
    page.some((declaration) => hasDeclaration([declaration], "overflow-y", "auto")),
    `the page body must own the one scroll, got: ${page.join(" | ")}`,
  )
})

test("the focus list stays a grid so its rows keep the 4px rhythm", () => {
  const declarations = baseDeclarationsFor(".focus-list")
  assert.ok(
    declarations.some((declaration) => hasDeclaration([declaration], "display", "grid")),
    `the list must stay a grid, got: ${declarations.join(" | ")}`,
  )
})

test("the waiting question is never capped and never scrolls inside itself", () => {
  const declarations = baseDeclarationsFor(".focus-wait")
  assert.ok(declarations.length > 0, ".focus-wait has no rule")
  assert.ok(
    declarations.every((declaration) => !/max-height|max-block-size/.test(declaration)),
    `the question must show whole, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    declarations.every((declaration) => !/(?:^|;)\s*overflow(?:-y)?\s*:/.test(declaration)),
    `the question must not scroll inside a box, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    declarations.some((declaration) => hasDeclaration([declaration], "display", "grid")),
    `the questions must stay a grid, got: ${declarations.join(" | ")}`,
  )
})

test("a walked plan carries the stage fraction, a thin bar and the plan behind the fold", () => {
  const built = sandbox()
  const items = built.readFocus({
    items: [
      focusItem({
        state: "doing",
        relayCount: 2,
        plan: [
          { id: "read", title: "读现状" },
          { id: "collect", title: "收集证据" },
          { id: "fix", title: "改代码" },
        ],
        stage: "collect",
      }),
    ],
  })
  assert.ok(items !== null)
  const item = items[0]
  assert.ok(item !== undefined)
  const card = built.focusItemEl(item)
  const chip = card.find((node) => node.className === "focus-stage-chip")
  assert.ok(chip !== undefined, "the card names the stage it is on")
  assert.equal(chip.textContent, "2/3 收集证据")
  const fill = card.find((node) => node.className === "focus-stage-fill")
  assert.ok(fill !== undefined, "the card draws a bar instead of a stepper")
  assert.equal(fill.style.width, "67%")
  const rows = card.find((node) => node.className === "focus-stage-list")
  assert.ok(rows !== undefined, "the plan is listed behind the fold")
  assert.deepEqual(
    rows.children.map((row) => row.textContent),
    ["读现状", "收集证据", "改代码"],
  )
  assert.deepEqual(
    rows.children.map((row) => row.className),
    ["focus-stage-row", "focus-stage-row is-now", "focus-stage-row"],
  )
  const plain = built.focusItemEl(built.readFocus({ items: [focusItem()] })?.[0])
  assert.equal(
    plain.find((node) => node.className === "focus-stage-chip"),
    undefined,
    "a card with no plan draws no chip",
  )
})

test("a plan one dispatch carries names the step without claiming a fraction", () => {
  const built = sandbox()
  const items = built.readFocus({
    items: [
      focusItem({
        state: "doing",
        plan: [
          { id: "reach", title: "确认两台机器可达与基础信息" },
          { id: "magpie", title: "清点 sg2 上 magpie 的部署与数据" },
          { id: "tunnel", title: "清点两边 cloudflared 与 DNS" },
          { id: "plan", title: "出无感迁移方案与回滚步骤" },
        ],
        stage: "reach",
      }),
    ],
  })
  assert.ok(items !== null)
  const card = built.focusItemEl(items[0])
  const chip = card.find((node) => node.className === "focus-stage-chip")
  assert.ok(chip !== undefined, "the card still names the step it was dispatched on")
  assert.equal(chip.textContent, "确认两台机器可达与基础信息", "no 1/4 while nothing has measured the plan")
  assert.equal(
    card.find((node) => node.className === "focus-stage-fill"),
    undefined,
    "no bar: one dispatch carries the whole plan, so no position was measured",
  )
  const count = card.find((node) => node.className === "focus-stage-count")
  assert.ok(count !== undefined, "the step count still says how many stages there are")
  assert.equal(count.textContent, "计划 4 步")
  const rows = card.find((node) => node.className === "focus-stage-list")
  assert.ok(rows !== undefined)
  assert.deepEqual(
    rows.children.map((row) => row.className),
    ["focus-stage-row is-now", "focus-stage-row", "focus-stage-row", "focus-stage-row"],
  )
})
