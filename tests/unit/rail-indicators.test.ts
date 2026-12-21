import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const railCss = read("rail.css")
const countsJs = read("counts.js")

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

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
  }
  return found
}

test("the rail focus row carries no worker badge and no lower-left unread dot", () => {
  const focus = between(html, 'data-work-open="focus"', "</button>")
  assert.equal(focus.includes("worker-count"), false)
  assert.equal(focus.includes("side-workers"), false)
  const unread = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-unread'))
  assert.equal(unread.get("top"), "0")
  assert.equal(unread.get("right"), "0")
  assert.equal(unread.get("left"), undefined)
  assert.equal(unread.get("bottom"), undefined)
  assert.equal(unread.get("min-width"), "16px")
  assert.equal(unread.get("height"), "16px")
  assert.equal(railRule(':root:not([data-rail-open="true"]) .page .side-unread::after').includes("content: none"), true)
  assert.match(railCss, /\.side-unread::after \{\s*content: " 新";/)
  assert.match(
    railCss,
    /:root:not\(\[data-rail-open="true"\]\) \.page \.side-entry:has\(\.side-unread:not\(\[hidden\]\)\) \.side-count \{\s*display: none;/,
  )
})

test("zero focus paints no badge and unread stays one numeric value", () => {
  assert.match(countsJs, /els\.focusCount\.textContent = view\.focus === 0 \? "" : countLabel\(view\.focus\)/)
  assert.match(countsJs, /return unread === null \|\| unread === 0 \? "" : String\(unread\)/)
  assert.doesNotMatch(countsJs, /workerCount|memoryBtnCount|view\.memories/)
  assert.match(html, /<span class="side-count is-mono" id="focus-count">—<\/span>/)
  assert.match(html, /<span class="side-unread is-mono" id="focus-unread-pill" hidden><\/span>/)
})

test("the memory row carries no informational badge while actionable focus signals stay", () => {
  const memory = between(html, 'data-work-open="memory"', "</button>")
  assert.equal(memory.includes("side-count"), false, "记忆 carries no numeric badge in collapsed, expanded or phone drawer")
  assert.equal(html.includes("memory-btn-count"), false, "the old badge node is gone, not an empty placeholder")
  const focus = between(html, 'data-work-open="focus"', "</button>")
  assert.match(focus, /id="focus-unread-pill"/, "the actionable unread delivery badge stays")
  assert.match(focus, /id="focus-count"/, "the focus queue count stays")
})

test("the wait dot stays the one failure dot and the connection lamp attaches to the logo", () => {
  const dot = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-dot'))
  assert.equal(dot.get("position"), "absolute")
  assert.equal(dot.get("top"), "4px")
  assert.equal(dot.get("left"), "4px")
  const conn = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-conn'))
  assert.equal(conn.get("position"), "absolute")
  assert.equal(conn.get("top"), "var(--space-5)")
  assert.equal(conn.get("right"), "var(--space-1)")
  assert.equal(conn.get("width"), "8px")
  assert.equal(conn.get("height"), "8px")
  const ring = declarations(railRule(':root:not([data-rail-open="true"]) .page .side-conn .dot'))
  assert.equal(ring.get("box-shadow"), "0 0 0 2px var(--surface-soft)")
})
