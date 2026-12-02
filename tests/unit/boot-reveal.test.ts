import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ensureElement, loadApp, pendingTimers, flushTimers, resetTimers, resetWrites, watchLog, watchWrites } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const bootBody = (): { body: string; block: string } => {
  const start = appJs.indexOf("async function boot()")
  assert.ok(start >= 0, "app.js must keep a boot function")
  const end = appJs.indexOf("\n}\n", start)
  assert.ok(end > start, "boot must end with a closing brace")
  return { body: appJs.slice(start, end), block: bootSourceBlock() }
}

const bootSourceBlock = (): string => appJs.slice(appJs.indexOf("async function boot()"), appJs.indexOf("void boot()"))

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

test("boot reveals the timeline only after the first pin", async () => {
  const bootSource = bootBody().block
  const pin = bootSource.indexOf("scrollToBottom()")
  const reveal = bootSource.lastIndexOf("revealTimeline()")
  assert.ok(pin >= 0, "boot must pin to the bottom")
  assert.ok(reveal > pin, "the reveal must come after the pin so the first visible frame is already pinned")
  const app = await loadApp()
  resetTimers()
  const timeline = ensureElement("timeline")
  watchWrites("timeline", ["className", "scrollTop"])
  timeline.classList.add("is-booting")
  timeline.scrollHeight = 4096
  timeline.scrollTop = 0
  resetWrites()
  const running = app.boot()
  const armed = pendingTimers().filter((timer) => timer.ms === app.BOOT_REVEAL_FALLBACK_MS)
  assert.equal(armed.length, 1, "boot arms exactly one fallback reveal")
  assert.equal(timeline.classList.contains("is-booting"), true, "nothing is revealed while the load is still in flight")
  flushTimers()
  assert.equal(timeline.classList.contains("is-booting"), false, "the fallback lifts the veil even if the load never answers")
  assert.deepEqual(watchLog().map((entry) => entry.property), ["className"], "the fallback takes the booting class off the timeline")
  assert.equal(watchLog()[0]?.value, "", "and it leaves the class list empty")
  assert.equal(timeline.scrollTop, 0, "the load never answered, so nothing was pinned under the veil")
  void running
})

test("boot arms a fallback reveal so a failed load cannot leave the timeline blank", async () => {
  const app = await loadApp()
  assert.ok(Number.isInteger(app.BOOT_REVEAL_FALLBACK_MS), "app.js must carry a whole millisecond constant")
  assert.ok(app.BOOT_REVEAL_FALLBACK_MS > 0 && app.BOOT_REVEAL_FALLBACK_MS <= 5000, "the fallback must fire quickly")
  const fallback = /window\.setTimeout\(revealTimeline,\s*BOOT_REVEAL_FALLBACK_MS\)/.exec(bootBody().block)
  assert.ok(fallback, "boot must arm the fallback reveal")
})

test("revealTimeline drops the class from the timeline element", async () => {
  const app = await loadApp()
  const timeline = ensureElement("timeline")
  timeline.classList.add("is-booting")
  app.revealTimeline()
  assert.equal(timeline.classList.contains("is-booting"), false, "the serveds timeline is the one the reveal touches")
  assert.equal(timeline.className, "", "nothing else is left on the class list")
})
