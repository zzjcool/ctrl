import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

interface Rule {
  selectors: string[]
  body: string
  media: string | null
}

const RAIL_ROWS = ["focus", "roles", "machines", "capabilities", "memory", "observe", "triggers", "settings"]

const RAIL_ICON: Record<string, string> = {
  focus: "clock",
  roles: "roles",
  machines: "machine",
  capabilities: "capabilities",
  triggers: "clock",
  memory: "book",
  observe: "pulse",
  settings: "settings",
}

function closingBrace(source: string, open: number): number {
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  assert.fail("a block never closes")
}

function parseBlock(source: string, media: string | null, out: Rule[]): void {
  let prelude = ""
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === "{") {
      const end = closingBrace(source, index)
      const head = prelude.trim().replace(/\s+/g, " ")
      const inner = source.slice(index + 1, end)
      if (head.startsWith("@media")) {
        parseBlock(inner, head, out)
      } else if (!head.startsWith("@") && head.length > 0) {
        out.push({
          selectors: head
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0),
          body: inner,
          media,
        })
      }
      prelude = ""
      index = end + 1
      continue
    }
    if (char === ";") {
      prelude = ""
      index += 1
      continue
    }
    prelude += char
    index += 1
  }
}

function parseRules(source: string): Rule[] {
  const rules: Rule[] = []
  parseBlock(source, null, rules)
  return rules
}

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon < 0) continue
    const name = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).replace(/\s+/g, " ").trim()
    if (name.length === 0) continue
    found.set(name, value)
  }
  return found
}

const rules = parseRules(styles)

const scroll = html.slice(html.indexOf('<div class="aside-scroll">'), html.indexOf("</aside>"))

function rowMarkup(row: string): string {
  const marker = `data-work-open="${row}"`
  const at = scroll.indexOf(marker)
  assert.ok(at > 0, `index.html is missing the ${row} row`)
  const end = scroll.indexOf("</button>", at)
  return scroll.slice(at, end)
}

test("no rail row carries a disclosure mark any more", () => {
  assert.equal(scroll.includes('data-icon="chevron-down"'), false, "the rail is navigation now, so no row turns a chevron")
  assert.equal(scroll.includes("chevron-up"), false, "no row swaps in a second glyph")
  assert.equal(scroll.includes("aria-expanded"), false, "a navigation row has no panel to expand")
  assert.equal(scroll.includes("aria-controls"), false, "a navigation row points at no panel")
  assert.equal(scroll.includes("data-menu-trigger"), false, "the disclosure trigger is gone with the chevron")
  assert.equal(scroll.includes("data-menu-panel"), false, "the row owns no panel, so it names none")
})

test("the five rail rows share one entry rule and one current mark", () => {
  const entry = rules.filter((rule) => rule.selectors.includes(".side-entry"))
  assert.equal(entry.length, 1, "the rail rows are styled by one shared .side-entry rule")
  assert.equal((entry[0] as Rule).media, null, "the row style belongs to every width, not to one breakpoint")
  assert.equal(declarations((entry[0] as Rule).body).get("cursor"), "pointer", "a navigation row is clickable")

  const current = rules.filter((rule) => rule.selectors.includes('.side-entry[aria-current="page"]'))
  assert.equal(current.length, 1, "the open row is marked by one shared rule")

  const hiding = rules
    .filter((rule) => rule.selectors.some((selector) => /#[-a-z0-9]+-menu-trigger\b/.test(selector)))
    .map((rule) => rule.selectors.join(", "))
  assert.deepEqual(hiding, [], "no rail row may be styled behind its own id")

  assert.equal(styles.includes(".side-menu-trigger"), false, "the disclosure trigger rule left with the chevron")
  assert.equal(styles.includes(".side-menu.is-open"), false, "the open-panel rule left with the panels")
})

test("every rail row carries a leading icon, a name and a data label with no count or title", () => {
  for (const row of RAIL_ROWS) {
    const markup = rowMarkup(row)
    assert.match(
      markup,
      new RegExp(`<span class="icon" data-icon="${RAIL_ICON[row]}" aria-hidden="true"></span>\\s*<span class="side-name">`),
      `${row} has no leading icon`,
    )
    assert.equal(markup.includes("side-count"), false, `${row} carries no active-focus counter`)
    assert.match(markup, /aria-current="false"/, `${row} declares itself not current until its page opens`)
    assert.match(markup, /data-label="/, `${row} carries its own accessible label`)
    assert.equal(markup.includes("title="), false, `${row} carries no native title bubble`)
    assert.equal(markup.includes("chevron"), false, `${row} carries no disclosure mark`)
  }
  assert.equal(RAIL_ROWS.length, 8)
  assert.equal((scroll.match(/data-work-open="/g) ?? []).length, 8, "the rail carries exactly eight navigation rows")
  assert.equal(rowMarkup("memory").includes("side-count"), false, "the memory row carries no informational badge")
  assert.equal(scroll.includes("memory-btn-count"), false, "the memory badge node is gone, not an empty placeholder")
  assert.equal(rowMarkup("focus").includes("worker-count"), false, "the focus row carries no worker badge")
  assert.equal(rowMarkup("focus").includes("side-workers"), false)
})

test("the focus row groups the unread capsule and wait dot after its name", () => {
  const focus = rowMarkup("focus")
  const name = focus.indexOf('<span class="side-name">focus</span>')
  const marks = focus.indexOf('<span class="side-marks">')
  const unread = focus.indexOf('<span class="side-unread is-mono" id="focus-unread-pill" hidden></span>')
  const dot = focus.indexOf('<span class="side-dot" id="focus-dot" aria-hidden="true" hidden></span>')
  assert.ok(name > 0 && marks > name && unread > marks && dot > unread, "the capsule and dot sit in one cluster after the name, capsule first")
  assert.equal(focus.includes("focus-count"), false, "the focus row no longer shows a third number")
  assert.equal(
    (scroll.match(/class="side-dot"/g) ?? []).length,
    1,
    "focus is the only rail row that can wait on the reader, so it is the only row that carries the badge",
  )

  const toggle = html.slice(html.indexOf('id="panel-toggle"'), html.indexOf("</button>", html.indexOf('id="panel-toggle"')))
  assert.match(
    toggle,
    /<span class="side-dot" id="panel-dot" aria-hidden="true" hidden><\/span>/,
    "the collapsed rail hides .aside, so the toggle carries the same badge or the signal leaves the screen",
  )
  assert.match(toggle, /aria-label="导航"/, "the resting toggle names itself before any badge is measured")
})
