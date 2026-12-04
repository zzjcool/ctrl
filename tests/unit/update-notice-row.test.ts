import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workStyles = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")

function mediaBody(query: string, source: string = styles): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of source.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(start, index - 1)
  }
  return out
}

function declarations(source: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim())
    if (!selectors.includes(selector)) continue
    for (const chunk of match[2].split(";")) {
      const colon = chunk.indexOf(":")
      if (colon <= 0) continue
      found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
    }
  }
  return found
}

test("the update notice is a block above the footer, never a fifth footer row", () => {
  const notice = html.indexOf('<div class="side-update" id="update-row"')
  const foot = html.indexOf('<div class="aside-foot">')
  const noticeEnd = html.indexOf("</div>", notice)
  assert.ok(notice >= 0, "index.html ships the update notice")
  assert.ok(foot > notice, "the notice sits above the footer")
  assert.ok(
    noticeEnd > notice && noticeEnd < foot,
    "the notice closes before the footer opens; a notice inside .aside-foot is a fifth row and the four footer rows are the menu's fixed shape",
  )
  assert.equal(
    (html.slice(foot, html.indexOf("</aside>")).match(/class="side-row/g) ?? []).length,
    4,
    "记忆 · 设置 · dev · 自治 are the footer's only rows",
  )
})

test("the phone's settings view takes the notice off the sheet with the footer", () => {
  const phone = mediaBody("(max-width: 919px)", workStyles)
  const hidden = declarations(phone, '.aside[data-view="work"] .side-update')
  assert.equal(
    hidden.get("display"),
    "none",
    "设置 already hides the four sections and the footer; a notice left on the sheet would sit above rows it does not belong to",
  )
  const notice = declarations(mediaBody("(max-width: 900px)"), ".aside .side-update")
  assert.equal(
    notice.get("padding"),
    "var(--space-1) var(--space-4) var(--space-2)",
    "on a phone the notice starts on the 16px inset the footer rows use, so the notice and the menu share one left edge",
  )
})
