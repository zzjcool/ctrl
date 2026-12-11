import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const proposalDrawer = readFileSync(path.join(repoRoot, "src/web/public/proposal-detail.js"), "utf8")
const proposalTimeline = readFileSync(path.join(repoRoot, "src/web/public/proposal-timeline.js"), "utf8")

function tags(className: string): string[] {
  const found: string[] = []
  const pattern = new RegExp(`<p class="${className.replace(/ /g, "\\s+")}"[^>]*>`, "g")
  for (const match of html.matchAll(pattern)) found.push(match[0])
  return found
}

test("every standing error line in the shell is announced assertively", () => {
  const standing = tags("panel-note is-fail")
  assert.ok(standing.length >= 6, "the shell carries the standing error line of every panel")
  for (const tag of standing) {
    assert.match(tag, /role="alert"/, `${tag} must carry role="alert"`)
    assert.match(tag, / hidden>| hidden /, "a standing line starts hidden and is painted only by its region")
  }
})

test("the toast host stays the polite live region", () => {
  const host = /<div class="toast" id="toast"[^>]*>/.exec(html)?.[0]
  assert.ok(host, "index.html carries the toast host")
  assert.match(host, /role="status"/)
  assert.match(host, /aria-live="polite"/)
})

test("the two lines a render builds per frame announce themselves too", () => {
  const detail = proposalDrawer.slice(
    proposalDrawer.indexOf("function renderProposalBody"),
    proposalDrawer.indexOf("function renderProposalBody") + 600,
  )
  assert.match(detail, /state\.proposalDetailError\) line\.setAttribute\("role", "alert"\)/)
  const timeline = proposalTimeline.slice(
    proposalTimeline.indexOf("function renderTimeline"),
    proposalTimeline.indexOf("function renderTimeline") + 900,
  )
  assert.match(timeline, /line\.setAttribute\("role", "alert"\)/)
})
