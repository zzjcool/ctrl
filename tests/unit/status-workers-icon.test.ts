import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const ICON_NAME = "workers"

const HOVER_QUERY = "(hover: hover) and (pointer: fine)"

interface Block {
  query: string
  body: string
  from: number
  to: number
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
    blocks.push({ query: match[1].trim(), body: source.slice(opener.lastIndex, index - 1), from: match.index, to: index })
    opener.lastIndex = index
  }
  return blocks
}

function withoutHover(source: string): string {
  let out = source
  for (const block of mediaBlocks(source).filter((entry) => entry.query === HOVER_QUERY).reverse()) {
    out = out.slice(0, block.from) + out.slice(block.to)
  }
  return out
}

function hoverSource(source: string): string {
  return mediaBlocks(source)
    .filter((block) => block.query === HOVER_QUERY)
    .map((block) => block.body)
    .join("\n")
}

function spanAfter(source: string, start: number): string {
  let depth = 0
  let cursor = start
  while (cursor < source.length) {
    const nextOpen = source.indexOf("<span", cursor)
    const nextClose = source.indexOf("</span>", cursor)
    assert.ok(nextClose > 0, "a span in index.html is never closed")
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      cursor = nextOpen + 5
      continue
    }
    depth -= 1
    cursor = nextClose + 7
    if (depth === 0) return source.slice(start, cursor)
  }
  assert.fail("a span in index.html is never closed")
}

function itemMarkup(): string {
  const start = html.indexOf('<span class="status-item status-workers"')
  assert.ok(start > 0, "index.html has no .status-workers status item")
  return spanAfter(html, start)
}

function childMarkup(item: string, marker: string): string {
  const at = item.indexOf(marker)
  assert.ok(at > 0, `the workers item has no ${marker}`)
  const start = item.lastIndexOf("<span", at)
  assert.ok(start >= 0, `the workers item has no opening span for ${marker}`)
  return spanAfter(item, start)
}

function textOf(markup: string): string {
  return markup
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function declarationsFor(source: string, selector: string): { property: string; value: string }[] {
  const found: { property: string; value: string }[] = []
  for (let index = source.indexOf(selector); index >= 0; index = source.indexOf(selector, index + 1)) {
    const open = source.indexOf("{", index)
    if (open < 0) break
    const close = source.indexOf("}", open)
    if (close < 0) break
    for (const statement of source.slice(open + 1, close).split(";")) {
      const colon = statement.indexOf(":")
      if (colon < 0) continue
      found.push({ property: statement.slice(0, colon).trim(), value: statement.slice(colon + 1).trim() })
    }
  }
  return found
}

test("a touch screen renders the icon and no word: nothing to read, nothing to summon", () => {
  const item = itemMarkup()
  assert.match(item, /data-icon="workers"/, "the workers label is not an icon in the markup")
  assert.equal(textOf(item), "—", "the item still paints text of its own; the word must not come back as a character")
  const key = childMarkup(item, 'class="status-key')
  assert.equal(textOf(key), "", "the status key still holds visible text on a device that cannot hover")
  assert.equal(key.includes("workers</span>"), false, "the word remains as a text node, so a phone draws icon and word together")
})

test("the word survives as the icon's accessible name, never as a text node beside it", () => {
  const key = childMarkup(itemMarkup(), 'class="status-key')
  assert.match(key, new RegExp(`aria-label="${ICON_NAME}"`), "the icon carries no accessible name, so the label was deleted")
  assert.match(key, /role="img"/, "aria-label on a generic span is not an accessible name; the key must be an img role")
  assert.match(key, /aria-hidden="true"/, "the visible icon must stay silent so the name comes from the label")
  const host = /<span class="icon" data-icon="workers"[^>]*>/.exec(html)
  assert.ok(host, "the icon host is missing from index.html")
  assert.equal(
    /aria-label/.test(host[0]),
    false,
    "boot replaces the data-icon host with iconMarkup(), so a name written on the host is thrown away",
  )
})

test("a hoverable pointer summons the word back, and only that pointer pays for it", () => {
  const hover = hoverSource(styles)
  assert.match(
    hover,
    /\.bar-items \.status-workers:hover::after\s*\{[^}]*content:\s*"workers"/,
    `the hover hint is not "${ICON_NAME}" inside ${HOVER_QUERY}`,
  )
  const touch = withoutHover(styles)
  assert.equal(
    /content:\s*"workers"/.test(touch),
    false,
    "the word is written outside the hover block, so a touch screen renders a hint it cannot summon",
  )
})

test("the count keeps its own markup and its own place behind the icon", () => {
  const item = itemMarkup()
  assert.match(
    item,
    /<span class="status-value is-mono" id="status-workers">—<\/span>/,
    "the count changed shape; only the label was allowed to become an icon",
  )
  const value = childMarkup(item, 'id="status-workers"')
  const key = childMarkup(item, 'class="status-key')
  const between = item.slice(item.indexOf(key) + key.length, item.indexOf(value))
  assert.equal(between.includes("<span"), false, "something was wedged between the label and the count")
  assert.ok(item.indexOf('class="status-key') < item.indexOf('id="status-workers"'), "the count no longer follows the label")
  assert.match(
    appJs,
    /els\.workers\.textContent = countText\(state\.workersLoaded,/,
    "the client stopped painting the count into #status-workers",
  )
})

test("the icon is a real entry in icons.js, not a name that renders nothing", async () => {
  const url = new URL("../../src/web/public/icons.js", import.meta.url).href
  const sheet = (await import(url)) as { iconMarkup: (name: string, className?: string) => string }
  const markup = sheet.iconMarkup(ICON_NAME)
  assert.notEqual(markup, "", `icons.js has no "${ICON_NAME}" entry, so the status key renders empty`)
  assert.match(markup, /viewBox="0 0 24 24"/, "the entry is not drawn in the vendored 24 frame")
  assert.match(markup, /fill="none"/, "the entry is not an outline drawn in currentColor")
  assert.equal(sheet.iconMarkup("workers-not-vendored"), "", "the lookup answers for names it does not have, so the check above proves nothing")
})

test("the icon reserves one line and moves neither the item nor its count", () => {
  const key = declarationsFor(styles, ".bar-items .status-key-icon {")
  assert.ok(key.length > 0, "the icon key has no rule of its own, so the row is left to the 24px frame")
  const property = (name: string): string | undefined => key.find((entry) => entry.property === name)?.value
  assert.equal(property("align-self"), "center", "baseline alignment hangs a 24px frame on the text baseline and grows the bar row")
  assert.equal(property("height"), "18px", "the key must reserve the icon body's own 18px so the row height does not move")
  assert.equal(property("display"), "inline-flex", "the key must centre the frame it holds")
  for (const entry of declarationsFor(styles, ".status-workers")) {
    assert.equal(
      /^(?:padding|margin|gap)(?:-|$)/.test(entry.property),
      false,
      `.status-workers declares ${entry.property}, which moves a left edge every other badge keeps`,
    )
  }
  const third = html.indexOf('<span class="status-item status-workers"')
  const before = (html.slice(0, third).match(/class="status-item/g) ?? []).length
  assert.equal(before, 2, "the workers badge is no longer the third status item, which is the one the phone line keeps")
})
