import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const railCss = readFileSync(path.join(repoRoot, "src/web/public/rail.css"), "utf8")

function mediaBlock(query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of railCss.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < railCss.length && depth > 0) {
      if (railCss[index] === "{") depth += 1
      else if (railCss[index] === "}") depth -= 1
      index += 1
    }
    out += railCss.slice(start, index - 1)
  }
  return out
}

function rules(body: string): Array<{ selector: string; declarations: string }> {
  const found: Array<{ selector: string; declarations: string }> = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const selector = (match[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim()
    const declarations = (match[2] ?? "").replace(/\s+/g, " ").trim()
    if (!selector.startsWith("@")) found.push({ selector, declarations })
  }
  return found
}

function declarationOf(body: string, selector: string, property: string): string[] {
  return rules(body)
    .filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector))
    .flatMap((rule) =>
      rule.declarations
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${property}:`))
        .map((part) => part.slice(property.length + 1).trim()),
    )
}

const desktop = mediaBlock("(min-width: 920px)")
const reduced = mediaBlock("(prefers-reduced-motion: reduce)")

test("collapsing fades labels out before the rail starts shrinking", () => {
  const pageDelay = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page', "transition-delay")
  assert.deepEqual(pageDelay, ["var(--motion-fast)"], "the 260px grid column waits for the label fade")

  const collapsedLabel = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .side-name', "transition")
  assert.ok(
    collapsedLabel.some(
      (value) =>
        value.includes("max-width var(--motion-base) var(--ease-out) var(--motion-fast)") &&
        value.includes("opacity var(--motion-fast) var(--ease-out)"),
    ),
    `the collapsed label fades in 120ms and only then gives up its width, got ${collapsedLabel.join(" | ")}`,
  )

  const rows = ["focus", "roles", "capabilities", "memory", "observe", "settings"]
  for (const [index, row] of rows.entries()) {
    const selector = `:root[data-rail-open="true"] .page .side-entry[data-work-open="${row}"] .side-name`
    const delays = declarationOf(desktop, selector, "transition-delay")
    assert.equal(delays.length, 1, `${row} has one staggered label delay`)
    const match = /^0s, calc\(var\(--motion-fast\) \* ([0-9.]+)\), calc\(var\(--motion-fast\) \* ([0-9.]+)\)$/.exec(
      delays[0] ?? "",
    )
    assert.ok(match !== null, `${row} label delay uses the motion-fast stagger token, got ${delays[0]}`)
    const first = Number(match[1])
    const second = Number(match[2])
    assert.equal(first, second, `${row} opacity and transform share a stagger`)
    assert.ok(first >= 1.25, `${row} never returns before the first row`)
    if (index > 0) {
      const previous = rows[index - 1] ?? ""
      const previousSelector = `:root[data-rail-open="true"] .page .side-entry[data-work-open="${previous}"] .side-name`
      const previousDelay = declarationOf(desktop, previousSelector, "transition-delay")[0] ?? ""
      const previousMatch = /calc\(var\(--motion-fast\) \* ([0-9.]+)\)/.exec(previousDelay)
      assert.ok(previousMatch !== null)
      assert.ok(first > Number(previousMatch[1]), `${row} starts after ${previous}`)
    }
  }
})

test("arriving icons keep full opacity and only scale while leaving icons fade", () => {
  const keyframes = railCss.slice(railCss.indexOf("@keyframes rail-icon-in"), railCss.indexOf("@keyframes rail-group-in"))
  assert.match(keyframes, /from \{\s*transform: scale\(0\.6\);\s*\}/)
  assert.match(keyframes, /to \{\s*transform: none;\s*\}/)
  assert.equal(/opacity/.test(keyframes), false, "the icon hand-off scales only and never cross-fades")

  assert.deepEqual(declarationOf(desktop, ':root[data-rail-open="true"] .page .side-logo', "animation"), [
    "rail-icon-in var(--motion-fast) var(--ease-out) both",
  ])
  assert.deepEqual(declarationOf(desktop, ':root[data-rail-open="true"] .page .side-logo', "opacity"), ["1"])
  assert.deepEqual(declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .side-logo-mark', "animation"), [
    "rail-icon-in var(--motion-fast) var(--ease-out) both",
  ])
  assert.deepEqual(declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .side-logo-mark', "opacity"), ["1"])

  const collapsedMark = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .side-logo-mark', "transition")
  assert.deepEqual(collapsedMark, ["none"], "the arriving mark gets no opacity transition")
  const openLogo = declarationOf(desktop, ':root[data-rail-open="true"] .page .side-logo', "transition")
  assert.deepEqual(openLogo, ["none"], "the arriving logo gets no opacity transition")

  const leavingLogo = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .side-logo', "transition")
  assert.deepEqual(leavingLogo, ["opacity var(--motion-fast) var(--ease-out)"], "the leaving logo only fades out")
  const leavingMark = declarationOf(desktop, ".page .side-logo-mark", "transition")
  assert.deepEqual(leavingMark, ["opacity var(--motion-fast) var(--ease-out)"], "the leaving mark only fades out")

  const arrivingIcons = rules(desktop).filter(
    (rule) =>
      rule.selector.includes(".rail-expand .icon") || rule.selector.includes(".rail-collapse .icon") || false,
  )
  assert.ok(arrivingIcons.length > 0)
  assert.match(desktop, /:root:not\(\[data-rail-open="true"\]\) \.page \.rail-expand \.icon,\s*:root\[data-rail-open="true"\] \.page \.rail-collapse \.icon \{\s*animation: rail-icon-in var\(--motion-fast\) var\(--ease-out\) both;\s*\}/)

  const leavingCollapse = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .rail-collapse', "transition")
  assert.ok(
    leavingCollapse.some((value) => value.includes("opacity var(--motion-fast) var(--ease-out)")),
    "the leaving collapse chevron fades for one fast beat",
  )
  assert.ok(
    leavingCollapse.some((value) => value.includes("display var(--motion-fast) linear allow-discrete")),
    "the leaving collapse chevron leaves the layer tree once its fade ends",
  )
  const arrivingExpand = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .rail-expand', "transition")
  assert.ok(
    arrivingExpand.some((value) => value.includes("opacity 0s linear")),
    "the arriving expand chevron keeps full opacity",
  )
})

test("the group captions fade with the labels and the rail motion stops for reduced motion", () => {
  assert.match(railCss, /@keyframes rail-group-in \{\s*from \{\s*opacity: 0;\s*\}\s*to \{\s*opacity: 1;\s*\}\s*\}/)
  assert.match(
    desktop,
    /:root\[data-rail-open="true"\] \.page \.nav-group \{\s*opacity: 1;\s*animation: rail-group-in var\(--motion-fast\) var\(--ease-out\) var\(--motion-fast\) backwards;\s*\}/,
  )
  const collapsedGroup = declarationOf(desktop, ':root:not([data-rail-open="true"]) .page .nav-group', "transition")
  assert.ok(collapsedGroup.some((value) => value.includes("opacity var(--motion-fast) var(--ease-out)")))

  assert.ok(reduced.length > 0, "the reduced-motion block is missing")
  for (const selector of [
    ".page",
    ".aside",
    ".side-logo",
    ".side-logo-mark",
    ".nav-group",
    ".side-entry",
    ".side-name",
    ".rail-toggle",
  ]) {
    assert.ok(
      rules(reduced).some(
        (rule) =>
          rule.selector.split(",").map((part) => part.trim()).includes(selector) &&
          rule.declarations.includes("transition: none !important") &&
          rule.declarations.includes("animation: none !important"),
      ),
      `${selector} must stop transitioning and animating under reduced motion`,
    )
  }
})
