import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const railCss = read("rail.css")
const stylesCss = read("styles.css")
const countsJs = read("counts.js")
const railMarksJs = read("rail-marks.js")

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function railRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`(?:^|[}{])\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(railCss)
  assert.ok(match !== null, `${selector} has no rule`)
  return match[1] ?? ""
}

function styleRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`(?:^|[}{])\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(stylesCss)
  assert.ok(match !== null, `${selector} has no rule`)
  return match[1] ?? ""
}

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
  }
  return found
}

test("the rail focus row carries one marks cluster with the unread capsule before the wait dot", () => {
  const focus = between(html, 'data-work-open="focus"', "</button>")
  assert.equal(focus.includes("worker-count"), false)
  assert.equal(focus.includes("side-workers"), false)
  assert.equal(focus.includes("side-count"), false, "the active-focus counter left the row")
  assert.equal(focus.includes('title="focus"'), false, "the native focus title is gone")
  assert.match(focus, /data-label="focus"/, "the row keeps its accessible base label")
  const nameAt = focus.indexOf('<span class="side-name">focus</span>')
  const marksAt = focus.indexOf('<span class="side-marks">')
  const unreadAt = focus.indexOf('<span class="side-unread is-mono" id="focus-unread-pill" hidden></span>')
  const dotAt = focus.indexOf('<span class="side-dot" id="focus-dot" aria-hidden="true" hidden></span>')
  assert.ok(nameAt > 0 && marksAt > nameAt && unreadAt > marksAt && dotAt > unreadAt, "the unread capsule and wait dot sit in one cluster after the visible name, capsule first")
})

test("the rail's wait dot is danger red, 8px and ringed, and the unread badge is a separate ink capsule", () => {
  const dot = declarations(styleRule(".side-dot"))
  assert.equal(dot.get("width"), "8px")
  assert.equal(dot.get("height"), "8px")
  assert.equal(dot.get("background"), "var(--danger)")
  assert.equal(dot.get("box-shadow"), "0 0 0 2px var(--surface-soft)", "the dot keeps a surface ring")
  const cluster = declarations(railRule(".side-entry > .side-marks"))
  assert.equal(cluster.get("gap"), "var(--space-1)")
  const unread = declarations(railRule(".side-unread"))
  assert.equal(unread.get("display"), "inline-flex")
  assert.equal(unread.get("min-width"), "16px")
  assert.equal(unread.get("height"), "16px")
  assert.equal(unread.get("padding"), "0 var(--space-1)")
  assert.equal(unread.get("border-radius"), "var(--radius-sm)", "the number is a capsule")
  assert.equal(unread.get("background"), "var(--fg)")
  assert.equal(unread.get("color"), "var(--bg)")
  assert.equal(unread.get("font-size"), "var(--text-micro)")
  assert.equal(unread.get("font-weight"), "var(--weight-semibold)")
  assert.equal(unread.get("font-family"), undefined, "the is-mono class supplies the tabular mono face")
  assert.equal(railCss.includes('content: " 新"'), false, "the old 新 suffix is gone")
  assert.equal(railCss.includes(".side-unread::after"), false)
})

test("the collapsed rail pins both marks above the icon's upper-right corner without a focus count corner", () => {
  const marks = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-entry > .side-marks'))
  assert.equal(marks.get("position"), "absolute")
  assert.equal(marks.get("top"), "-8px")
  assert.equal(marks.get("right"), "0")
  assert.equal(marks.get("align-items"), "flex-end")
  const dot = declarations(railRule(".side-marks .side-dot"))
  assert.equal(dot.get("position"), "static")
  assert.equal(dot.get("transform"), "none")
  assert.match(railCss, /\.page \.side-entry \{\s*overflow: visible;/, "the row lets the marks sit above the icon box")
  assert.equal(railCss.includes(".side-count"), false, "no collapsed focus count rule survives")
  assert.equal(railCss.includes(":has(.side-unread"), false, "the old one-corner replacement rule is gone")
})

test("the count helpers cap unread at 99+, hide zero, keep unknown as a dash and build the status summary", () => {
  assert.match(countsJs, /paintUnreadBadge\(els\.focusUnreadPill, view\.unread\)/)
  assert.doesNotMatch(countsJs, /focusCount|focus-count/)
  assert.match(railMarksJs, /const UNREAD_CAP = 99/)
  assert.match(railMarksJs, /return number > UNREAD_CAP \? `\$\{UNREAD_CAP\}\+` : String\(number\)/)
  assert.match(railMarksJs, /if \(number === null\) return "—"/)
  assert.match(railMarksJs, /if \(number === 0\) return ""/)
  assert.match(railMarksJs, /count === "—" \? "未读 —" : `\$\{count\} 条未读`/)
  assert.match(railMarksJs, /parts\.push\(pending !== "" && pending !== "0" \? `\$\{pending\} 项待处理` : "待处理"\)/)
  assert.match(html, /<span class="side-unread is-mono" id="focus-unread-pill" hidden><\/span>/)
  assert.equal(html.includes('id="focus-count"'), false, "the removed active-focus counter is not kept as a dead node")
})

test("the memory row carries no informational badge while the unread and wait marks stay on focus", () => {
  const memory = between(html, 'data-work-open="memory"', "</button>")
  assert.equal(memory.includes("side-count"), false, "记忆 carries no numeric badge in collapsed, expanded or phone drawer")
  assert.equal(html.includes("memory-btn-count"), false, "the old badge node is gone, not an empty placeholder")
  const focus = between(html, 'data-work-open="focus"', "</button>")
  assert.match(focus, /id="focus-unread-pill"/, "the unread delivery badge stays")
  assert.match(focus, /id="focus-dot"/, "the wait dot stays")
})

test("danger is declared for both themes and clears contrast on its surfaces", () => {
  const values = [...stylesCss.matchAll(/--danger:\s*(#[0-9A-Fa-f]{6})/g)].map((match) => match[1] as string)
  assert.equal(values.length, 3, "candy light, system dark and pinned dark each declare --danger")
  assert.equal(values.filter((value) => value === "#C92A2A").length, 1)
  assert.equal(values.filter((value) => value === "#FF7A70").length, 2)
  const luminance = (hex: string): number => {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    const linear = channels.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
  }
  const contrast = (a: string, b: string): number => {
    const left = luminance(a)
    const right = luminance(b)
    return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05)
  }
  assert.ok(contrast("#C92A2A", "#FFFCF7") >= 4.5, "light dot clears 4.5:1 on the page ground")
  assert.ok(contrast("#C92A2A", "#F6F1E8") >= 4.5, "light dot clears 4.5:1 on the rail ground")
  assert.ok(contrast("#FF7A70", "#0D0A0A") >= 4.5, "dark dot clears 4.5:1 on the page ground")
  assert.ok(contrast("#FF7A70", "#2C2529") >= 4.5, "dark dot clears 4.5:1 on the rail ground")
})

test("the wait dot stays the one danger dot, native nav titles are gone and the connection lamp attaches to the logo", () => {
  const conn = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-conn'))
  assert.equal(conn.get("position"), "absolute")
  assert.equal(conn.get("top"), "var(--space-5)")
  assert.equal(conn.get("right"), "var(--space-1)")
  assert.equal(conn.get("width"), "8px")
  assert.equal(conn.get("height"), "8px")
  const ring = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-conn .dot'))
  assert.equal(ring.get("box-shadow"), "0 0 0 2px var(--surface-soft)")
  const scroll = between(html, '<div class="aside-scroll">', "</aside>")
  assert.equal(/\stitle="/.test(scroll), false, "no navigation row keeps a native title bubble")
  assert.match(html, /<div class="rail-tip" id="rail-tip" role="tooltip" hidden><\/div>/)
})
