import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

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

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `missing ${until} after ${marker}`)
  return source.slice(start, end)
}

const revealSource = sliceFrom(appJs, "function revealTimeline()", "\n\nasync function boot()")

const bootSource = sliceFrom(appJs, "async function boot()", "void boot()")

const fillSource = sliceFrom(appJs, "function fillBootRows(", "function mountBootSkeleton(")

const mountSource = sliceFrom(appJs, "function mountBootSkeleton()", "function clearBootSkeleton(")

const clearSource = sliceFrom(appJs, "function clearBootSkeleton()", "function oneLine(")

test("the boot skeleton hangs over the timeline from outside the scroller", () => {
  const body = ruleBody(css, ".boot-skeleton")
  assert.match(declared(body, "position"), /^absolute$/, "an in-flow placeholder would inflate scrollHeight and move the pin")
  assert.equal(declared(body, "grid-row"), "2 / 3", "an open end line spans to the bottom of the stage and paints over the composer")
  assert.equal(declared(body, "grid-column"), "1")
  assert.equal(declared(body, "inset"), "0")
  assert.equal(declared(body, "overflow"), "hidden")
  assert.equal(declared(body, "pointer-events"), "none")
  assert.equal(declared(ruleBody(css, ".stage"), "position"), "relative", "the stage is the placeholder's containing block")
  assert.doesNotMatch(body, /display:\s*none/, "the placeholder has to be measurable while the timeline is hidden")
  assert.ok(!mountSource.includes("els.timeline.insertBefore"), "a placeholder inside the scroller scrolls away with the pin")
  assert.match(mountSource, /host\.insertBefore\(box, els\.timeline\.nextSibling\)/)
  assert.match(clearSource, /els\.timeline\.parentElement/)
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
  assert.equal(firstPixels(declared(row, "gap")), tokenPixels("space-3"), ".row gap must be the space token the skeleton uses")
  assert.equal(declared(bootRow, "padding"), "var(--space-2) 0")
  assert.equal(declared(bootRow, "column-gap"), "var(--space-3)")
  assert.equal(declared(bootRow, "grid-template-columns"), "var(--time-col) minmax(0, 1fr)")
  assert.equal(declared(ruleBody(css, ".boot-row > .skeleton-line"), "width"), "var(--space-6)")
  assert.equal(declared(ruleBody(css, ".skeleton-line"), "height"), "var(--space-2)")
})

test("no boot skeleton length is a raw pixel", () => {
  const offenders: string[] = []
  for (const rule of bootRules(css)) {
    for (const declaration of declarations(rule.body)) {
      if (RAW_PIXEL.test(declaration.value)) offenders.push(`${rule.selector} { ${declaration.property}: ${declaration.value} }`)
    }
  }
  assert.deepEqual(offenders, [], "every boot skeleton length is a --space-* token or zero")
})

test("the boot skeleton adds no motion of its own, so the reduce block reaches it", () => {
  for (const rule of bootRules(css)) {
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

test("every bar in the boot skeleton is a skeleton line with a spoken label", () => {
  const rowSource = sliceFrom(appJs, "function bootRow(index)", "function fillBootRows(")
  assert.match(rowSource, /el\("div", "boot-row"\)/)
  assert.match(rowSource, /el\("div", "skeleton-lines"\)/)
  assert.match(rowSource, /skeletonLine\(\)/)
  const mountSource = sliceFrom(appJs, "function mountBootSkeleton()", "function clearBootSkeleton(")
  assert.match(mountSource, /el\("div", "boot-skeleton"\)/)
  assert.match(mountSource, /el\("div", "boot-skeleton-rows"\)/)
  assert.match(mountSource, /el\("span", "skeleton-label",/)
})

test("the boot skeleton fills the first screen and stops at a bounded row count", () => {
  assert.match(appJs, /const BOOT_ROW_MIN = (\d+)/)
  assert.match(appJs, /const BOOT_ROW_MAX = (\d+)/)
  const max = Number(/const BOOT_ROW_MAX = (\d+)/.exec(appJs)?.[1])
  const min = Number(/const BOOT_ROW_MIN = (\d+)/.exec(appJs)?.[1])
  assert.ok(min >= 1 && max <= 16 && max > min, `the placeholder is sized to the screen, not to a hundred rows: ${min}..${max}`)
  assert.match(fillSource, /Math\.min\(BOOT_ROW_MAX, Math\.max\(BOOT_ROW_MIN,/)
  assert.match(fillSource, /getBoundingClientRect\(\)\.height/, "the row count comes from a measured row, not a guess")
  assert.match(mountSource, /els\.timeline\.clientHeight/)
})

test("the reveal drops the placeholder before it drops the booting class", () => {
  const skeleton = revealSource.indexOf("clearBootSkeleton()")
  const reveal = revealSource.indexOf('classList.remove("is-booting")')
  assert.ok(skeleton >= 0, "revealTimeline must clear the placeholder")
  assert.ok(reveal >= 0, "revealTimeline must drop the booting class")
  assert.ok(skeleton < reveal, "the placeholder must be gone before the timeline turns visible, so no frame shows both")
  assert.ok(bootSource.indexOf("mountBootSkeleton()") >= 0, "boot must mount the placeholder")
  assert.ok(
    bootSource.indexOf("mountBootSkeleton()") < bootSource.indexOf("window.setTimeout(revealTimeline"),
    "the placeholder is mounted before the fallback reveal is armed",
  )
  assert.match(clearSource, /box\.remove\(\)/)
})
