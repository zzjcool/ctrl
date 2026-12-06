import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const appJs = appSources()

type Block = { query: string; body: string }
type Rule = { selectors: string[]; declarations: string }

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function normalize(selector: string): string {
  return selector.replace(/\s+/g, " ").trim()
}

function mediaBlocks(source: string): Block[] {
  const blocks: Block[] = []
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    blocks.push({ query: match[1].trim(), body: source.slice(opener.lastIndex, index - 1) })
    opener.lastIndex = index
  }
  return blocks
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

function narrowBlocks(source: string): Block[] {
  return mediaBlocks(stripComments(source)).filter((block) => {
    const width = /max-width\s*:\s*(\d+(?:\.\d+)?)px/.exec(block.query)
    return width !== null && Number(width[1]) <= 640
  })
}

function rules(body: string): Rule[] {
  const parsed: Rule[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const declarations = match[2]
    if (declarations === undefined) continue
    parsed.push({
      selectors: match[1].split(",").map(normalize).filter((selector) => selector.length > 0),
      declarations,
    })
  }
  return parsed
}

function declarationsFor(selector: string, body: string): string[] {
  const found: string[] = []
  for (const rule of rules(body)) {
    if (rule.selectors.includes(selector)) found.push(rule.declarations)
  }
  return found
}

function narrowDeclarationsFor(selector: string): string[] {
  return narrowBlocks(styles).flatMap((block) => declarationsFor(selector, block.body))
}

function baseDeclarationsFor(selector: string): string[] {
  return declarationsFor(selector, withoutMediaBlocks(stripComments(styles)))
}

function hasDeclaration(declarations: string[], property: string, value: string): boolean {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`)
  return declarations.some((declaration) => pattern.test(declaration.replace(/\s+/g, " ").trim()))
}

const designTokens = (() => {
  const found = new Map<string, number>()
  for (const match of stripComments(styles).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const px = /(\d+(?:\.\d+)?)px/.exec(match[2])
    if (px?.[1] !== undefined) found.set(match[1], Number(px[1]))
  }
  return found
})()

function firstPx(declarations: string[], property: string): number | undefined {
  for (const declaration of declarations) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declaration)
    if (match?.[1] === undefined) continue
    const token = /var\((--[a-z0-9-]+)\)/.exec(match[1])
    if (token !== null) {
      const resolved = designTokens.get(token[1])
      if (resolved !== undefined) return resolved
      continue
    }
    const px = /(\d+(?:\.\d+)?)px/.exec(match[1])
    if (px?.[1] !== undefined) return Number(px[1])
  }
  return undefined
}

function firstNumber(declarations: string[], property: string): number | undefined {
  for (const declaration of declarations) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*(-?\\d+)`).exec(declaration)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  return undefined
}

function mediaBlock(query: string): Block {
  const wanted = query.replace(/\s+/g, "")
  const block = mediaBlocks(stripComments(styles)).find(
    (entry) => entry.query.replace(/\s+/g, "") === wanted,
  )
  assert.ok(block !== undefined, `the @media ${query} block is missing`)
  return block
}

function gapPair(declarations: string[]): [number, number] | undefined {
  for (const declaration of declarations) {
    const match = /(?:^|;)\s*gap\s*:\s*([^;]+)/.exec(declaration)
    if (match?.[1] === undefined) continue
    const numbers = [...match[1].matchAll(/(\d+(?:\.\d+)?)px/g)].map((entry) => Number(entry[1]))
    if (numbers.length >= 2) return [numbers[0], numbers[1]]
    if (numbers.length === 1) return [numbers[0], numbers[0]]
  }
  return undefined
}

function placeholderFor(className: string): string | undefined {
  const pattern = new RegExp(`class="${className}"[\\s\\S]*?placeholder="([^"]*)"`)
  return pattern.exec(html)?.[1]
}

test("tool argument lines wrap to a two line clamp on narrow screens", () => {
  const declarations = narrowDeclarationsFor(".tool-args")
  assert.ok(declarations.length > 0, ".tool-args has no narrow-screen override")

  assert.ok(
    hasDeclaration(declarations, "white-space", "pre-wrap"),
    `narrow .tool-args must wrap, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(declarations, "overflow", "hidden"),
    `narrow .tool-args must clip overflow, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(declarations, "-webkit-line-clamp", "2"),
    `narrow .tool-args must cap at two lines, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    !hasDeclaration(declarations, "white-space", "nowrap"),
    `narrow .tool-args must not collapse to one line, got: ${declarations.join(" | ")}`,
  )
  assert.ok(
    !hasDeclaration(declarations, "text-overflow", "ellipsis"),
    `narrow .tool-args must not ellipsize, got: ${declarations.join(" | ")}`,
  )
})

test("desktop tool arguments still wrap because the base rule is untouched", () => {
  const declarations = baseDeclarationsFor(".tool-args")
  assert.ok(declarations.length > 0, ".tool-args has no base rule")
  assert.ok(
    hasDeclaration(declarations, "white-space", "pre-wrap"),
    `desktop .tool-args must keep pre-wrap, got: ${declarations.join(" | ")}`,
  )

  const narrow = narrowDeclarationsFor(".tool-args").join(" ").replace(/\s+/g, " ")
  assert.match(narrow, /-webkit-line-clamp/, "the clamp must live in the narrow override, not in the base rule")
  assert.doesNotMatch(
    declarations.join(" ").replace(/\s+/g, " "),
    /-webkit-line-clamp/,
    "desktop .tool-args must never be clamped",
  )
})

test("narrow screens hide the low value counters so the status bar fits two lines", () => {
  const windowDeclarations = narrowDeclarationsFor("#status-window-item")
  const memoryDeclarations = narrowDeclarationsFor("#status-memory-item")

  assert.ok(
    windowDeclarations.some((declaration) => hasDeclaration([declaration], "display", "none")),
    "narrow screens must hide #status-window-item",
  )
  assert.ok(
    memoryDeclarations.some((declaration) => hasDeclaration([declaration], "display", "none")),
    "narrow screens must hide #status-memory-item",
  )

  const baseGap = gapPair(baseDeclarationsFor(".status"))
  const narrowGap = gapPair(narrowDeclarationsFor(".status"))

  assert.ok(baseGap !== undefined, "base .status gap is missing")
  assert.ok(narrowGap !== undefined, "narrow .status gap is missing")
  assert.ok(
    narrowGap[1] < baseGap[1],
    `narrow .status column gap ${narrowGap[1]}px must be tighter than base ${baseGap[1]}px`,
  )
})

test("narrow tool cards keep their padding tighter than the base layout", () => {
  const basePadding = firstPx(baseDeclarationsFor(".tool-head"), "padding")
  const narrowPadding = firstPx(narrowDeclarationsFor(".tool-head"), "padding")

  assert.ok(basePadding !== undefined, "base .tool-head padding is missing")
  assert.ok(narrowPadding !== undefined, ".tool-head has no narrow-screen padding")
  assert.ok(
    narrowPadding < basePadding,
    `narrow .tool-head padding ${narrowPadding}px must be tighter than base ${basePadding}px`,
  )
})

test("the composer placeholder no longer repeats the keyboard hint", () => {
  const placeholder = placeholderFor("composer-input")

  assert.ok(placeholder !== undefined, "composer textarea placeholder is missing")
  assert.doesNotMatch(placeholder, /Enter/i, `placeholder still repeats the shortcut: ${placeholder}`)
  assert.ok(!placeholder.includes("("), `placeholder still carries a parenthetical hint: ${placeholder}`)

  const hint = /<span class="composer-hint"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1]
  assert.ok(hint !== undefined, ".composer-hint is missing from index.html")
  assert.match(hint, /Enter 发送/, ".composer-hint must keep the full keyboard hint")
})

test("the composer row and hint can shrink so the page never scrolls sideways", () => {
  const boxDeclarations = baseDeclarationsFor(".composer-box")
  assert.ok(boxDeclarations.length > 0, ".composer-box has no base rule")
  assert.ok(
    hasDeclaration(boxDeclarations, "grid-template-columns", "minmax\\(0, 1fr\\)"),
    `base .composer-box must use a shrinkable single column, got: ${boxDeclarations.join(" | ")}`,
  )

  const rowDeclarations = baseDeclarationsFor(".composer-row")
  assert.ok(rowDeclarations.length > 0, ".composer-row has no base rule")
  assert.ok(
    hasDeclaration(rowDeclarations, "min-width", "0"),
    `base .composer-row must be allowed to shrink below its min-content width, got: ${rowDeclarations.join(" | ")}`,
  )

  const hintDeclarations = baseDeclarationsFor(".composer-hint")
  assert.ok(hintDeclarations.length > 0, ".composer-hint has no base rule")
  assert.ok(
    hasDeclaration(hintDeclarations, "overflow", "hidden"),
    `base .composer-hint must clip overflow, got: ${hintDeclarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(hintDeclarations, "text-overflow", "ellipsis"),
    `base .composer-hint must ellipsize, got: ${hintDeclarations.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(hintDeclarations, "white-space", "nowrap"),
    `base .composer-hint must stay on one line, got: ${hintDeclarations.join(" | ")}`,
  )
})

test("tool cards still cannot be clipped at narrow widths", () => {
  const args = narrowDeclarationsFor(".tool-args")
  assert.ok(args.length > 0, ".tool-args has no narrow-screen override")
  assert.ok(
    hasDeclaration(args, "white-space", "pre-wrap"),
    `narrow .tool-args must wrap, got: ${args.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(args, "-webkit-line-clamp", "2"),
    `narrow .tool-args must cap at two lines, got: ${args.join(" | ")}`,
  )

  const rows = narrowDeclarationsFor(".rows")
  assert.ok(rows.length > 0, ".rows has no narrow-screen padding")
  const left = firstPx(rows, "padding-left")
  const right = firstPx(rows, "padding-right")
  assert.ok(left !== undefined && right !== undefined, `narrow .rows must set both paddings, got: ${rows.join(" | ")}`)
  assert.equal(left, right, `narrow .rows padding is asymmetric: left ${left}px vs right ${right}px`)
})

test("the send button never wraps and the long hint is hidden on narrow screens", () => {
  const button = narrowDeclarationsFor(".btn-send")
  assert.ok(button.length > 0, ".btn-send has no narrow-screen override")
  assert.ok(
    hasDeclaration(button, "white-space", "nowrap"),
    `narrow .btn-send must not wrap, got: ${button.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(button, "flex-shrink", "0"),
    `narrow .btn-send must not shrink, got: ${button.join(" | ")}`,
  )

  const hint = narrowDeclarationsFor(".composer-hint")
  assert.ok(hint.length > 0, ".composer-hint has no narrow-screen override")
  assert.ok(
    hint.some((declaration) => hasDeclaration([declaration], "display", "none")),
    `narrow .composer-hint must be hidden, got: ${hint.join(" | ")}`,
  )
})

test("the placeholder stays bare and the keyboard hint lives on the hint line only", () => {
  assert.match(
    appJs,
    /matchMedia\(\s*["']\(max-width:\s*620px\)["']\s*\)/,
    "app.js must branch on a (max-width: 620px) media query",
  )
  assert.match(appJs, /["'`]输入消息…["'`]/, "the placeholder must be the bare 输入消息…")
  assert.doesNotMatch(
    appJs,
    /输入消息…（Enter/,
    "the placeholder must not repeat the keyboard hint that the hint line already shows",
  )
  assert.match(html, /composer-hint[^>]*>[^<]*Enter 发送/, "the hint line keeps the keyboard hint")
  assert.match(appJs, /["']change["']/, "app.js must listen for media query changes")
})

test("an open sidebar hides the menu button that would otherwise sit on top of it", () => {
  const block = mediaBlock("(max-width: 900px)")
  const toggle = declarationsFor("body.panel-open .panel-toggle", block.body)

  assert.ok(
    toggle.length > 0,
    "body.panel-open .panel-toggle is missing from the (max-width: 900px) block",
  )
  assert.ok(
    hasDeclaration(toggle, "visibility", "hidden"),
    `the menu button must not float above the drawer it opens, got: ${toggle.join(" | ")}`,
  )
  assert.equal(
    firstNumber(toggle, "z-index"),
    undefined,
    "the open menu button must not be lifted above the drawer with a z-index",
  )
})

test("the drawer carries its own close button so hiding the menu stays reversible", () => {
  const head = html.slice(html.indexOf('class="side-head"'))
  const close = head.slice(0, head.indexOf("</div>"))

  assert.match(close, /id="side-close"/, "the sidebar head must carry a close button")
  assert.match(close, /aria-label="关闭导航"/, "the close button needs an accessible name")
  assert.match(appJs, /sideClose: document\.getElementById\("side-close"\)/, "app.js must hold the close button")
  assert.match(
    appJs,
    /els\.sideClose\.addEventListener\("click", \(\) => \{\s*setPanelOpen\(false\)/,
    "clicking the close button must close the drawer",
  )
})

test("the drawer stacks above the scrim and the dialogs above the drawer", () => {
  const block = mediaBlock("(max-width: 900px)")
  const toggleZ = firstNumber(declarationsFor("body.panel-open .panel-toggle", block.body), "z-index")
  const asideZ = firstNumber(declarationsFor(".aside", block.body), "z-index")
  const backdropZ = firstNumber(declarationsFor("body.panel-open .panel-backdrop", block.body), "z-index")
  const drawerZ = firstNumber(baseDeclarationsFor(".drawer"), "z-index")

  assert.equal(toggleZ, undefined, "the open menu button must not carry a z-index of its own")
  assert.ok(asideZ !== undefined, "the mobile .aside has no z-index")
  assert.ok(backdropZ !== undefined, "the mobile .panel-backdrop has no z-index")
  assert.ok(
    asideZ > backdropZ,
    `the sidebar z-index ${asideZ} must sit above its scrim ${backdropZ}`,
  )
  if (drawerZ !== undefined) {
    assert.ok(
      drawerZ > asideZ,
      `a dialog z-index ${drawerZ} must sit above the sidebar ${asideZ}`,
    )
  }
})

test("the mobile overlay keeps its own stacking levels", () => {
  const block = mediaBlock("(max-width: 900px)")

  assert.equal(
    firstNumber(declarationsFor(".aside", block.body), "z-index"),
    40,
    "the mobile .aside must stay at z-index 40",
  )
  assert.equal(
    firstNumber(declarationsFor("body.panel-open .panel-backdrop", block.body), "z-index"),
    35,
    "the mobile .panel-backdrop must stay at z-index 35",
  )
})

test("the drawer close button reaches a 44px tap target on a phone without min-width", () => {
  const block = mediaBlock("(max-width: 900px)")
  const close = declarationsFor(".drawer-close", block.body)

  assert.ok(close.length > 0, ".drawer-close is missing from the (max-width: 900px) block")
  assert.equal(
    firstPx(close, "min-width"),
    undefined,
    "min-width makes the button claim flex width and squeezes the drawer title",
  )
  assert.equal(firstPx(close, "min-height"), undefined)

  const width = firstPx(close, "width")
  const height = firstPx(close, "height")
  assert.ok(width !== undefined && width >= 44, `the mobile close target is ${width}px wide; fingers need at least 44px`)
  assert.ok(height !== undefined && height >= 44, `the mobile close target is ${height}px tall; fingers need at least 44px`)
})

test("both drawer close buttons share the enlarged target class", () => {
  for (const id of ["drawer-close", "proposal-close"]) {
    assert.match(
      html,
      new RegExp(`<button class="drawer-close" id="${id}"`),
      `#${id} no longer carries the .drawer-close class, so the mobile target would miss it`,
    )
  }
})

test("desktop drawers keep their compact close button", () => {
  const close = baseDeclarationsFor(".drawer-close")
  assert.ok(close.length > 0, ".drawer-close has no base rule")
  assert.equal(
    firstPx(close, "min-width"),
    undefined,
    `the base .drawer-close must not grow a min-width, got: ${close.join(" | ")}`,
  )
  assert.equal(
    firstPx(close, "min-height"),
    undefined,
    `the base .drawer-close must not grow a min-height, got: ${close.join(" | ")}`,
  )
  assert.equal(firstPx(close, "width"), 32, `the base .drawer-close must stay a 32px target, got: ${close.join(" | ")}`)
  assert.equal(firstPx(close, "height"), 32, `the base .drawer-close must stay a 32px target, got: ${close.join(" | ")}`)
  assert.ok(
    hasDeclaration(close, "padding", "0"),
    `the icon button pads nothing and lets the 24px frame hold the icon, got: ${close.join(" | ")}`,
  )
})

test("the drawer header padding survives the bigger close button", () => {
  const head = baseDeclarationsFor(".drawer-head")
  assert.ok(head.length > 0, ".drawer-head has no base rule")
  const paddingTop = firstPx(head, "padding")
  assert.equal(paddingTop, 16, `the base .drawer-head padding must stay 16px 20px, got: ${head.join(" | ")}`)
})

test("the composer input stays at 16px above the narrow breakpoint too", () => {
  const fontSize = firstPx(baseDeclarationsFor(".composer-input"), "font-size")
  assert.ok(fontSize !== undefined, ".composer-input has no font-size outside the narrow media query")
  assert.ok(
    fontSize >= 16,
    `.composer-input is ${fontSize}px outside the narrow media query; iPhone landscape is wider than the breakpoint, so iOS zooms below 16px`,
  )
})

test("the running placeholder fits one line in the phone's field", () => {
  const fontSize = firstPx(baseDeclarationsFor(".composer-input"), "font-size")
  assert.equal(fontSize, 16, `a full-width character is one em of the field's type, and the field is ${fontSize}px`)
  const pageEdge = firstPx(narrowDeclarationsFor(".composer"), "padding-left")
  const bandEdge = firstPx(narrowDeclarationsFor(".composer-line"), "padding")
  const fieldEdge = firstPx(baseDeclarationsFor(".composer-input"), "padding")
  assert.ok(
    pageEdge !== undefined && bandEdge !== undefined && fieldEdge !== undefined,
    `the phone field's three insets are ${pageEdge}x${bandEdge}x${fieldEdge}px`,
  )
  const attach = firstPx(narrowDeclarationsFor(".icon-btn"), "width")
  const send = firstPx(narrowDeclarationsFor(".btn-send"), "width")
  const band = designTokens.get("--space-2")
  assert.ok(
    attach !== undefined && send !== undefined && band !== undefined,
    `the field shares its band with a ${attach}px attach and a ${send}px send, ${band}px off`,
  )
  const toolbar = attach + send + band
  const fields = [390, 360].map((phone) => {
    const contentWidth = phone - 2 * (pageEdge + bandEdge + fieldEdge) - toolbar - band
    return { phone, contentWidth, room: Math.floor(contentWidth / fontSize) }
  })
  assert.deepEqual(
    fields.map((entry) => entry.contentWidth),
    [230, 200],
    `the phone field's content box is ${fields.map((entry) => entry.contentWidth).join("/")}px wide; the measured field is 230px at 390 and 200px at 360, because the 96px toolbar column sits beside it`,
  )
  assert.deepEqual(
    fields.map((entry) => entry.room),
    [14, 12],
    `a ${fields[0]?.contentWidth}px field holds ${fields[0]?.room} full-width characters and a ${fields[1]?.contentWidth}px one holds ${fields[1]?.room}`,
  )
  const match = /els\.input\.placeholder\s*=\s*running\s*\?\s*"([^"]*)"/.exec(appJs)
  assert.ok(match, "app.js must set the running placeholder")
  const runningText = String(match[1])
  const length = [...runningText].length
  const narrowest = fields[fields.length - 1]
  assert.ok(narrowest !== undefined, "the narrowest phone field is measured")
  assert.ok(
    length <= narrowest.room,
    `the running placeholder is ${length} characters and the narrowest phone's field holds ${narrowest.room}: "${runningText}" wraps, and the second line lands on a field only one line tall`,
  )
})

test("the placeholder never wraps onto a line the field cannot show", () => {
  const compact = readFileSync(path.join(repoRoot, "src/web/public/composer.css"), "utf8")
  const pinned = rules(withoutMediaBlocks(stripComments(compact)))
    .filter((rule) => rule.selectors.includes(".composer-input::placeholder"))
    .map((rule) => rule.declarations)
  assert.ok(pinned.length > 0, "composer.css must pin the placeholder to one line")
  assert.ok(
    hasDeclaration(pinned, "white-space", "nowrap"),
    `the placeholder must refuse to wrap at any copy length, got: ${pinned.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(pinned, "overflow", "hidden"),
    `an overlong placeholder must clip at the field's edge, got: ${pinned.join(" | ")}`,
  )
  const order = [html.indexOf('href="/styles.css"'), html.indexOf('href="/composer.css"')]
  assert.ok(order[1] > order[0] && order[0] >= 0, "the pin loads after the sheet it backstops")
})

test("the phone toolbar sits under the field in the flow, not over it", () => {
  const pinned: string[] = []
  for (const declaration of narrowDeclarationsFor(".composer-row")) {
    for (const match of declaration.matchAll(/(?:^|;)\s*(position|top|left|right|bottom)\s*:\s*([^;]+)/g)) {
      pinned.push(`${match[1]}: ${String(match[2]).trim()}`)
    }
  }
  assert.deepEqual(
    pinned,
    [],
    `the phone toolbar is offset out of the flow (${pinned.join(", ")}); a toolbar lifted over the field paints across its second line`,
  )
})
