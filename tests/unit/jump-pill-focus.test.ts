import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { appSources, webDir } from "./app-source.ts"

const appJs = appSources()
const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")

test("jumping to latest clears the pill and restores keyboard focus to the timeline", () => {
  assert.match(html, /<main[^>]*id="timeline"[^>]*tabindex="-1"/, "the timeline is programmatically focusable")
  assert.match(
    appJs,
    /els\.jumpPill\.addEventListener\("click", \(\) => \{\s*jumpToLatest\(\);\s*if \(els\.timeline && typeof els\.timeline\.focus === "function"\) els\.timeline\.focus\(\{ preventScroll: true \}\) \}\)/,
    "the pill jump clears unread through jumpToLatest and focuses the timeline without scrolling back",
  )
  assert.match(styles, /\.timeline:focus\s*\{[^}]*outline:\s*none/, "focusing the timeline must not flash a focus ring")
})
