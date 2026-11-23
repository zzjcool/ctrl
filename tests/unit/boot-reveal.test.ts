import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const bootSource = sliceFrom(appJs, "async function boot()", "void boot()")

test("the timeline is hidden in the served markup so nothing paints before the first pin", () => {
  const main = /<main class="([^"]*)" id="timeline"/.exec(html)
  assert.ok(main, "index.html is missing the timeline element")
  assert.match(main[1], /(^|\s)is-booting(\s|$)/, "the timeline must ship with is-booting so the first paint stays blank")
})

test("the booting class hides the timeline with visibility rather than display", () => {
  const rule = /\.timeline\.is-booting\s*\{([^}]*)\}/.exec(css)
  assert.ok(rule, "styles.css is missing the .timeline.is-booting rule")
  assert.match(rule[1], /visibility:\s*hidden/, "visibility keeps layout so scrollHeight stays measurable")
  assert.doesNotMatch(rule[1], /display:\s*none/, "display none would break the pin measurement")
})

test("boot reveals the timeline only after the first pin", () => {
  const pin = bootSource.indexOf("scrollToBottom()")
  const reveal = bootSource.indexOf("revealTimeline()")
  assert.ok(pin >= 0, "boot must pin to the bottom")
  assert.ok(reveal > pin, "the reveal must come after the pin so the first visible frame is already pinned")
})

test("boot arms a fallback reveal so a failed load cannot leave the timeline blank", () => {
  const fallback = /window\.setTimeout\(revealTimeline,\s*BOOT_REVEAL_FALLBACK_MS\)/.exec(bootSource)
  assert.ok(fallback, "boot must arm the fallback reveal")
  const constant = /const BOOT_REVEAL_FALLBACK_MS = (\d+)/.exec(appJs)
  assert.ok(constant, "app.js is missing BOOT_REVEAL_FALLBACK_MS")
  assert.ok(Number(constant[1]) > 0 && Number(constant[1]) <= 5000, "the fallback must fire quickly")
})

test("revealTimeline drops the class from the timeline element", () => {
  const fn = sliceFrom(appJs, "function revealTimeline()", "\n}")
  assert.match(fn, /classList\.remove\("is-booting"\)/)
  assert.match(fn, /els\.timeline/)
})
