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

const RAIL_ROWS = ["inbox", "focus", "worker", "proposal", "memory"]

const ROW_HAS_COUNT: Record<string, boolean> = { inbox: true, focus: true, worker: true, proposal: true, memory: false }

const DESKTOP = "@media (min-width: 901px)"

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

const HIDING = ["display", "visibility", "opacity"]

const scopedToRow = (rule: Rule): string[] =>
  rule.selectors.filter((selector) => /#[-a-z0-9]+-menu-trigger\b/.test(selector) && /\.icon\b/.test(selector))

test("the focus row no longer hides its chevron with an id rule", () => {
  const hiding = rules.filter((rule) =>
    rule.selectors.some((selector) => selector.includes("#focus-menu-trigger") && selector.includes(".icon")),
  )

  const reported = hiding.map((rule) => {
    const declared = declarations(rule.body)
    const props = HIDING.filter((prop) => declared.has(prop)).map((prop) => `${prop}: ${declared.get(prop)}`)
    return `${rule.media ?? "(root)"} ${rule.selectors.join(", ")} { ${props.join("; ")} }`
  })

  assert.deepEqual(
    reported,
    [],
    "the desktop rail used to switch the focus chevron's display off, so the fifth row lost the mark the other four carry",
  )
})

test("no rail row paints or hides its chevron behind its own id", () => {
  const offenders = rules
    .filter((rule) => scopedToRow(rule).length > 0)
    .flatMap((rule) => {
      const declared = declarations(rule.body)
      const props = HIDING.filter((prop) => declared.has(prop)).map((prop) => `${prop}: ${declared.get(prop)}`)
      return props.length === 0 ? [] : [`${rule.media ?? "(root)"} ${rule.selectors.join(", ")} { ${props.join("; ")} }`]
    })

  assert.deepEqual(
    offenders,
    [],
    "the five rail rows have to be styled by the shared .side-menu-trigger rule; a per-id override is how focus lost its chevron",
  )
})

test("the five rail rows share one chevron rule and one turn", () => {
  const targeting = rules.filter((rule) =>
    rule.selectors.some((selector) => selector.endsWith(".side-menu-trigger .icon")),
  )

  const transitions = targeting.filter((rule) => declarations(rule.body).has("transition"))
  assert.equal(transitions.length, 1, "styles.css must declare the rail chevron's turn exactly once")
  assert.equal(
    declarations((transitions[0] as Rule).body).get("transition"),
    "transform var(--motion-fast) ease",
    "DESIGN.md §8.5: a chevron turning is the fast register",
  )
  assert.equal(
    (transitions[0] as Rule).media,
    null,
    "the turn belongs to every rail row at every width, not to one breakpoint",
  )

  const hiding = targeting.flatMap((rule) => {
    const declared = declarations(rule.body)
    const props = HIDING.filter((prop) => declared.has(prop)).map((prop) => `${prop}: ${declared.get(prop)}`)
    return props.length === 0 ? [] : [`${rule.media ?? "(root)"} { ${props.join("; ")} }`]
  })
  assert.deepEqual(hiding, [], "the shared rule cannot carry a way to hide the chevron")

  const turning = rules.filter((rule) => rule.selectors.includes(".side-menu.is-open .side-menu-trigger .icon"))
  assert.equal(turning.length, 1, "an open rail row turns its chevron through one shared rule")
  assert.equal(declarations((turning[0] as Rule).body).get("transform"), "rotate(180deg)")
})

test("the focus row keeps the roomier line the desktop rail gives it", () => {
  const focusRules = rules.filter(
    (rule) => rule.media === DESKTOP && rule.selectors.includes("#focus-menu-trigger"),
  )

  assert.equal(focusRules.length, 1, "the desktop focus row has exactly one rule of its own left")
  assert.equal(
    declarations((focusRules[0] as Rule).body).get("line-height"),
    "1.6",
    "the focus row's looser line was not part of the hidden chevron and stays",
  )
})

const scroll = html.slice(html.indexOf('<div class="aside-scroll">'), html.indexOf('<div class="aside-foot">'))

const rowButtons = RAIL_ROWS.map((row) => {
  const marker = `data-menu-trigger="${row}"`
  const at = scroll.indexOf(marker)
  assert.ok(at > 0, `index.html is missing the ${row} row`)
  const end = scroll.indexOf("</button>", at)
  return { row, markup: scroll.slice(at, end) }
})

test("every rail row carries the same vendored chevron after its count", () => {
  for (const { row, markup } of rowButtons) {
    assert.ok(markup.includes('class="icon" data-icon="chevron-down"'), `${row} lost the shared chevron-down icon`)
    assert.equal(markup.includes("chevron-up"), false, `${row} must not be swapped to a different glyph`)

    const count = markup.indexOf("side-count")
    const icon = markup.indexOf('class="icon" data-icon="chevron-down"')
    assert.ok(icon > 0, `${row} has no chevron span`)
    if (count > 0) {
      assert.ok(icon > count, `${row} has to place the chevron after its count, like the other rows`)
    }
    assert.equal(ROW_HAS_COUNT[row], count > 0, `${row}'s count moved`)
  }

  assert.equal(rowButtons.length, RAIL_ROWS.length, "the rail carries five rows")
})
