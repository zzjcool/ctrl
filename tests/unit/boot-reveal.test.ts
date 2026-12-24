import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, ensureElement, loadApp, pendingTimers, reply, resetTimers, respondWith, tick } from "./app-module.ts"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const appJs = appSources()

const app = await loadApp()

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

test("boot reveals the timeline only after the first pin", () => {
  const bootSource = bootSourceBlock()
  const pin = bootSource.indexOf("scrollToBottom()")
  const reveal = bootSource.lastIndexOf("revealTimeline()")
  assert.ok(pin >= 0, "boot must pin to the bottom")
  assert.ok(reveal > pin, "the reveal must come after the pin so the first visible frame is already pinned")
})

test("a slow boot keeps the skeleton and names the wait instead of lifting the veil to a raw error", async () => {
  resetTimers()
  const timeline = ensureElement("timeline")
  timeline.className = "timeline is-booting"
  timeline.classList.add("is-booting")
  respondWith((call: { path: string }) => {
    if (call.path.includes("/auth/status")) return Promise.resolve(reply({ required: false, authenticated: true }))
    return new Promise(() => undefined)
  })
  const running = app.boot()
  await new Promise((resolve) => setImmediate(resolve))
  const armed = pendingTimers().filter((timer) => timer.kind === "timeout" && timer.ms === app.BOOT_REVEAL_FALLBACK_MS)
  assert.ok(armed.length >= 1, "boot arms the slow-load fallback")
  tick(app.BOOT_REVEAL_FALLBACK_MS)
  assert.equal(timeline.classList.contains("is-booting"), true, "the fallback leaves the timeline under its skeleton while the request is still in flight")
  const box = ensureElement("load-state")
  assert.equal(box.hidden, false)
  assert.equal(ensureElement("load-state-text").textContent, "正在连接会话，请稍候…")
  assert.equal(ensureElement("load-state-retry").hidden, true)
  assert.equal(timeline.querySelectorAll(".boot-note").length, 0)
  assert.notEqual(element("bar-conn")?.textContent, "已断开")
  void running
})

test("boot arms the slow fallback instead of clearing the skeleton at three seconds", () => {
  assert.ok(appJs.includes("const BOOT_REVEAL_FALLBACK_MS = 3000"), "app.js keeps the three-second slow threshold")
  const fallback = /window\.setTimeout\(noteSlowBoot,\s*BOOT_REVEAL_FALLBACK_MS\)/.exec(bootSourceBlock())
  assert.ok(fallback, "boot must arm the slow-load notice")
  assert.equal(/window\.setTimeout\(revealTimeline,\s*BOOT_REVEAL_FALLBACK_MS\)/.test(bootSourceBlock()), false, "the old fallback lifted the veil to an error while the load was still pending")
})

test("revealTimeline drops the class from the timeline element", async () => {
  const boot = await import(new URL("../../src/web/public/boot-skeleton.js", import.meta.url).href)
  boot.clearTimelineProblem()
  const timeline = ensureElement("timeline")
  timeline.classList.add("is-booting")
  app.revealTimeline()
  assert.equal(timeline.classList.contains("is-booting"), false, "the served timeline is the one the reveal touches")
})
