import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const styles = read("styles.css")
const revamp = read("revamp.css")
const focusQuestion = read("focus-question.css")
const noticeCss = read("notice.css")
const focusCard = read("focus-card.js")
const noticeCard = read("notice-card.js")

function keyframeBody(css: string, name: string): string {
  const match = new RegExp(`@keyframes\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`, "u").exec(css)
  assert.ok(match, `${name} keyframes are missing`)
  return match[1] ?? ""
}

test("timeline arrivals keep every card fill solid from the first frame", () => {
  const row = /\.row\s*\{([^}]*)\}/u.exec(revamp)?.[1] ?? ""
  assert.match(row, /animation:\s*rv-rise\b/u, "timeline rows still slide in")
  const rise = keyframeBody(revamp, "rv-rise")
  assert.doesNotMatch(rise, /opacity/u, "a row never fades a focus notice card fill over the page ground")
  assert.match(rise, /translateY\(6px\)/u, "the row still lifts into place")
  for (const name of ["prose-in", "card-in", "row-in"]) {
    const body = keyframeBody(styles, name)
    assert.doesNotMatch(body, /opacity/u, `${name} must not fade a filled card over the page ground`)
  }
  assert.match(keyframeBody(styles, "card-in"), /scale\(0\.975\)/u, "card arrival keeps its scale motion")
})

test("an unread focus card carries its fill before it is inserted", () => {
  const large = /\.focus-item\[data-card="large"\]\s*\{([^}]*)\}/u.exec(focusQuestion)?.[1] ?? ""
  assert.match(large, /background:\s*var\(--card-bg\)/u, "the large card paints its fill from the card token")
  assert.doesNotMatch(large, /animation:/u, "the card shell itself has no entrance fade over the page ground")
  assert.match(noticeCss, /\.notice-card\s*\{/u)
  const delivered = /function deliveredCardEl[\s\S]*?\n\}/u.exec(focusCard)?.[0] ?? ""
  assert.match(delivered, /row\.dataset\.card = "large"/u, "a delivered unread card is marked large before sync inserts it")
  assert.match(delivered, /focus-head/u)
  const notice = /function noticeCard[\s\S]*?\n\}/u.exec(noticeCard)?.[0] ?? ""
  assert.match(notice, /card\.dataset\.card = "large"/u, "a notice card is marked large before it joins the timeline")
  assert.match(notice, /focus-item notice-card/u)
})
