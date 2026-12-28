import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ensureElement, fakeElement, loadApp, resetWrites, watchLog, watchWrites, type FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const skeletonCss = readFileSync(path.join(repoRoot, "src/web/public/skeleton.css"), "utf8")

const bootCss = `${css}\n${skeletonCss}`

const RULE = /([^{}]*)\{([^{}]*)\}/g

const RAW_PIXEL = /(?<![\w-])\d+(?:\.\d+)?px/i

interface CssRule {
  selector: string
  body: string
}

function cssRules(sheet: string): CssRule[] {
  const rules: CssRule[] = []
  for (const match of sheet.matchAll(RULE)) {
    rules.push({ selector: (match[1] ?? "").trim(), body: match[2] ?? "" })
  }
  return rules
}

function ruleBody(sheet: string, selector: string): string {
  const found = cssRules(sheet).filter((rule) => rule.selector === selector)
  assert.ok(found.length >= 1, `styles.css must declare ${selector}`)
  return found[0].body
}

function declarations(body: string): { property: string; value: string }[] {
  const found: { property: string; value: string }[] = []
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon <= 0) continue
    const property = part.slice(0, colon).trim()
    const value = part.slice(colon + 1).trim()
    if (property === "" || value === "") continue
    found.push({ property, value })
  }
  return found
}

function declared(body: string, property: string): string {
  const hit = declarations(body).filter((declaration) => declaration.property === property)
  assert.equal(hit.length, 1, `expected exactly one ${property} declaration, found ${hit.length}`)
  return hit[0].value
}

function tokenPixels(name: string): number {
  const match = new RegExp(`--${name}:\\s*(\\d+)px`).exec(css)
  assert.ok(match, `styles.css must declare --${name} in whole pixels`)
  return Number(match[1])
}

function firstPixels(value: string): number {
  const match = RAW_PIXEL.exec(value)
  assert.ok(match, `${value} carries no pixel length`)
  return Number.parseFloat(match[0])
}

function bootRules(sheet: string): CssRule[] {
  const found = cssRules(sheet).filter((rule) => rule.selector.includes("boot-"))
  assert.ok(found.length >= 3, `styles.css must declare the boot skeleton rules, found ${found.length}`)
  return found
}

const stage = () => {
  const host = ensureElement("stage", "section")
  const timeline = ensureElement("timeline")
  host.children = []
  host.appendChild(timeline)
  return { timeline, host }
}

test("the boot skeleton hangs over the timeline from outside the scroller", async () => {
  const body = ruleBody(css, ".boot-skeleton")
  assert.match(declared(body, "position"), /^absolute$/, "an in-flow placeholder would inflate scrollHeight and move the pin")
  assert.equal(declared(body, "grid-row"), "2 / 3", "an open end line spans to the bottom of the stage and paints over the composer")
  assert.equal(declared(body, "grid-column"), "1")
  assert.equal(declared(body, "inset"), "0")
  assert.equal(declared(body, "overflow"), "hidden")
  assert.equal(declared(body, "pointer-events"), "none")
  assert.equal(ruleBody(css, ".stage") && declared(ruleBody(css, ".stage"), "position"), "relative", "the stage is the placeholder's containing block")
  assert.doesNotMatch(body, /display:\s*none/, "the placeholder has to be measurable while the timeline is hidden")
  const app = await loadApp()
  watchWrites("stage", ["children"])
  const { timeline, host } = stage()
  timeline.clientHeight = 0
  resetWrites()
  app.mountBootSkeleton()
  assert.equal(host.children.length, 2, "the placeholder is the timeline's next sibling, not its child")
  assert.equal(timeline.children.length, 0, "a placeholder inside the scroller scrolls away with the pin")
  const box = host.children[1] as FakeElement
  assert.equal(box.className, "boot-skeleton")
  app.clearBootSkeleton()
  assert.equal(timeline.parentElement, host, "the timeline stays where it was")
  assert.equal(host.children.length, 1, "the reveal takes the placeholder out of the stage")
  assert.deepEqual(watchLog().map((entry) => entry.property), ["children"], "the placeholder leaves by being removed from its host")
})

test("the boot skeleton is visible only while the timeline is booting", () => {
  assert.equal(declared(ruleBody(css, ".boot-skeleton"), "visibility"), "hidden")
  assert.equal(declared(ruleBody(css, ".timeline.is-booting + .boot-skeleton"), "visibility"), "visible")
  const booting = declared(ruleBody(css, ".timeline.is-booting"), "visibility")
  assert.equal(booting, "hidden", "is-booting keeps hiding the half-built rows")
})

test("a boot row reuses the timeline row rhythm through the spacing tokens", () => {
  const row = ruleBody(css, ".row")
  const bootRow = ruleBody(css, ".boot-row")
  assert.equal(firstPixels(declared(row, "padding")), tokenPixels("space-2"), ".row padding must be the space token the skeleton uses")
  assert.equal(firstPixels(declared(row, "gap")), tokenPixels("space-1"), ".row gap must be the space token the skeleton uses")
  assert.equal(declared(bootRow, "padding"), "var(--space-2) 0")
  assert.equal(declared(bootRow, "row-gap"), "var(--space-1)")
  assert.equal(declared(bootRow, "grid-template-columns"), "minmax(0, 1fr)")
  assert.equal(declared(ruleBody(skeletonCss, ".boot-row .boot-time"), "width"), "var(--space-6)")
  assert.equal(declared(ruleBody(skeletonCss, ".boot-row .boot-time"), "margin-left"), "auto")
  assert.equal(declared(ruleBody(css, ".skeleton-line"), "height"), "var(--space-2)")
})

test("no boot skeleton length is a raw pixel", () => {
  const offenders: string[] = []
  for (const rule of bootRules(bootCss)) {
    for (const declaration of declarations(rule.body)) {
      if (RAW_PIXEL.test(declaration.value)) offenders.push(`${rule.selector} { ${declaration.property}: ${declaration.value} }`)
    }
  }
  assert.deepEqual(offenders, [], "every boot skeleton length is a --space-* token or zero")
})

test("the boot skeleton adds no motion of its own, so the reduce block reaches it", () => {
  for (const rule of bootRules(bootCss)) {
    for (const declaration of declarations(rule.body)) {
      assert.doesNotMatch(
        declaration.property,
        /^(?:-webkit-)?(?:transition|animation)/,
        `${rule.selector} must borrow the .skeleton-line pulse instead of animating on its own`,
      )
    }
  }
  assert.equal(
    declared(ruleBody(css, ".skeleton-line"), "animation"),
    "skeleton-pulse var(--motion-pulse) ease-in-out infinite",
    "the placeholder breathes at the ambient token, never at a duration of its own",
  )
  const reduce = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"))
  assert.match(reduce, /\.skeleton-line \{\s*animation: none;/, "the bars the boot skeleton is built from must stand still")
})

test("every bar in the boot skeleton is a skeleton line with a spoken label", async () => {
  const app = await loadApp()
  const user = app.bootRow(1)
  assert.equal(user.className, "boot-row")
  assert.equal(user.dataset.kind, "user")
  assert.equal(user.children.length, 1)
  assert.equal(user.children[0].className, "boot-bubble")
  assert.equal(user.children[0].dataset.size, "short")
  const agent = app.bootRow(2)
  assert.equal(agent.dataset.kind, "agent")
  assert.equal(agent.children[0].className, "boot-msg")
  assert.equal(agent.children[0].children[0].className, "boot-msg-head")
  assert.equal(agent.children[0].children[1].className, "boot-copy")
  assert.equal(agent.children[0].children[1].children.length, 3)
  assert.equal(agent.children[0].children[0].children[3].className, "skeleton-line boot-time")
  assert.equal(app.bootRow(3).children[0].className, "boot-code")
  const tool = app.bootRow(4)
  assert.equal(tool.children[0].className, "boot-tool")
  assert.equal(tool.querySelectorAll(".boot-field").length, 2)
  assert.equal(app.bootRow(7).children[0].className, "boot-attach")
  assert.equal(app.bootRow(8).children[0].className, "boot-notice")
  for (const index of [1, 2, 3, 4, 7, 8]) {
    const lines = app.bootRow(index).querySelectorAll(".skeleton-line")
    assert.ok(lines.length > 0)
    for (const line of lines) assert.match(String((line as FakeElement).className), /\bskeleton-line\b/)
  }
  const { timeline, host } = stage()
  timeline.clientHeight = 0
  app.mountBootSkeleton()
  const box = host.children[1] as FakeElement
  const rows = box.children[0] as FakeElement
  assert.equal(rows.className, "boot-skeleton-rows")
  assert.equal(rows.getAttribute("aria-hidden"), "true")
  assert.ok(rows.children.length >= 3)
  for (const placeholder of rows.children) assert.equal((placeholder as FakeElement).className, "boot-row")
  const label = box.children[1] as FakeElement
  assert.equal(label.className, "skeleton-label")
  assert.equal(label.textContent, "正在连接会话", "the placeholder says what the wait is about")
})

test("the boot skeleton fills the first screen and stops at a bounded row count", async () => {
  const app = await loadApp()
  const rows = fakeElement("measure-rows")
  rows.getBoundingClientRect = () => {
    const height = 38 * rows.childElementCount
    return { top: 0, bottom: height, height, width: 0, left: 0, right: 0 }
  }
  app.fillBootRows(rows, 0)
  assert.equal(rows.childElementCount, 0, "nothing to measure is nothing to fill")
  rows.append(app.bootRow(0), app.bootRow(1), app.bootRow(2))
  app.fillBootRows(rows, 39)
  assert.equal(rows.childElementCount, 3, "one measured row already covers the screen, and the floor is three")
  app.fillBootRows(rows, 100_000)
  assert.equal(rows.childElementCount, 28, "the placeholder is sized to the screen, not to a hundred rows")
  app.fillBootRows(rows, 114)
  assert.equal(rows.childElementCount, 3, "a shorter screen trims the extra rows back to the floor")
  app.fillBootRows(rows, 380)
  assert.equal(rows.childElementCount, 10, "the row count follows the measured height")
  const { timeline, host } = stage()
  timeline.clientHeight = 114
  app.mountBootSkeleton()
  const rowsBox = (host.children[1] as FakeElement).children[0] as FakeElement
  assert.equal(rowsBox.className, "boot-skeleton-rows")
})

test("the reveal drops the placeholder before it drops the booting class", async () => {
  const app = await loadApp()
  resetWrites()
  watchWrites("stage", ["children"])
  watchWrites("timeline", ["className"])
  const { timeline, host } = stage()
  timeline.classList.add("is-booting")
  timeline.clientHeight = 0
  resetWrites()
  app.mountBootSkeleton()
  assert.equal(host.children.length, 2, "boot mounts the placeholder")
  app.revealTimeline()
  assert.equal(timeline.classList.contains("is-booting"), false, "the reveal drops the booting class")
  const order = watchLog().map((entry) => `${entry.id}.${entry.property}`)
  assert.deepEqual(order, ["stage.children", "timeline.className"], "the placeholder must be gone before the timeline turns visible, so no frame shows both")
  assert.equal(host.children.length, 1)
})
