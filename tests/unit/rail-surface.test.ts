import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const cssPath = path.join(repoRoot, "src/web/public/styles.css")
const palettesPath = path.join(repoRoot, "src/web/public/palettes.css")
const css = readFileSync(cssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const palettesCss = readFileSync(palettesPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

type Rule = { prelude: string; body: string }

function topRules(source: string): Rule[] {
  const rules: Rule[] = []
  let depth = 0
  let start = 0
  let open = -1
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (source[index] === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        rules.push({ prelude: source.slice(start, open).trim(), body: source.slice(open + 1, index) })
        start = index + 1
        open = -1
      }
    }
  }
  return rules
}

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim().toLowerCase(), chunk.slice(colon + 1).trim())
  }
  return found
}

const rules = topRules(css)

function ruleFor(selector: string): Map<string, string> | undefined {
  for (const rule of [...rules].reverse()) {
    if (rule.prelude.startsWith("@")) continue
    const selectors = rule.prelude.split(",").map((part) => part.trim())
    if (selectors.includes(selector)) return declarations(rule.body)
  }
  return undefined
}

function mediaTokens(query: string): Map<string, string> {
  const start = css.indexOf(`@media ${query}`)
  assert.ok(start >= 0, `no @media ${query} in styles.css`)
  const open = css.indexOf("{", start)
  let depth = 0
  let end = open
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    else if (css[index] === "}") {
      depth -= 1
      if (depth === 0) {
        end = index
        break
      }
    }
  }
  const inner = css.slice(open + 1, end)
  const root = topRules(inner).find((rule) => rule.prelude.trim().startsWith(":root"))
  assert.ok(root, `no :root inside @media ${query}`)
  return declarations(root.body)
}

function hexOf(map: Map<string, string>, name: string, where: string): string {
  const value = map.get(name)
  assert.ok(value, `${where} is missing ${name}`)
  assert.match(value, /^#[0-9a-f]{6}$/i, `${where} ${name} must be a plain hex, got ${value}`)
  return value
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((left, right) => right - left)
  return (light + 0.05) / (dark + 0.05)
}

const baseLight = declarations(rules.find((rule) => rule.prelude.trim() === ":root")?.body ?? "")
const dark = mediaTokens("(prefers-color-scheme: dark)")

const lightPage = hexOf(baseLight, "--bg", "light :root")
const lightRail = hexOf(baseLight, "--surface-soft", "light :root")
const darkPage = hexOf(dark, "--bg", "dark :root")
const darkRail = hexOf(dark, "--surface-soft", "dark :root")

test("the rail is a different surface than the page in both themes", () => {
  assert.notEqual(lightRail.toLowerCase(), lightPage.toLowerCase(), "the light rail is painted with the page colour")
  assert.notEqual(darkRail.toLowerCase(), darkPage.toLowerCase(), "the dark rail is painted with the page colour")
})

test("the rail steps darker in light and lighter in dark", () => {
  assert.ok(
    luminance(lightRail) < luminance(lightPage),
    `the light rail (${lightRail}) must sit darker than the page (${lightPage})`,
  )
  assert.ok(
    luminance(darkRail) > luminance(darkPage),
    `the dark rail (${darkRail}) must sit lighter than the page (${darkPage})`,
  )
})

test("the step is visible but never becomes a card", () => {
  const light = contrast(lightRail, lightPage)
  const dark = contrast(darkRail, darkPage)
  assert.ok(light >= 1.04, `light rail step is ${light.toFixed(3)}:1 — under 1.04 it reads as the same surface`)
  assert.ok(light <= 1.12, `light rail step is ${light.toFixed(3)}:1 — over 1.12 the rail turns into a card`)
  assert.ok(dark >= 1.08, `dark rail step is ${dark.toFixed(3)}:1 — under 1.08 an OLED shows no seam`)
  assert.ok(dark <= 1.5, `dark rail step is ${dark.toFixed(3)}:1 — over 1.5 the rail turns into a card`)
})

test("the rail carries its own seam", () => {
  const aside = ruleFor(".aside")
  assert.ok(aside, "no .aside rule")
  assert.equal(aside.get("background"), "var(--surface-soft)", "the rail must paint the rail surface")
  assert.equal(aside.get("border-right"), "1px solid var(--line)", "the rail edge needs one hairline")
})

test("fields on the rail keep their own surface", () => {
  const input = ruleFor(".focus-input")
  assert.ok(input, "no .focus-input rule")
  assert.notEqual(input.get("background"), "var(--surface-soft)", "an input painted with the rail colour disappears on the rail")
})

test("the pinned dark palette carries the same rail step as the media block", () => {
  const pinned = declarations(
    (rules.find((rule) => rule.prelude.trim() === ':root[data-theme="dark"]') ?? { prelude: "", body: "" }).body,
  )
  assert.equal(pinned.get("--surface-soft"), dark.get("--surface-soft"), "the pinned dark rail drifted from the media palette")
  assert.equal(pinned.get("--bg"), dark.get("--bg"), "the pinned dark page drifted from the media palette")
})

const PALETTE_STEP_FLOOR = 0.015

function paletteBlock(name: string, shape: "light" | "system" | "pinned"): Map<string, string> {
  const base = `:root[data-palette="${name}"]`
  const wanted = shape === "light" ? base : shape === "system" ? `${base}:not([data-theme="light"])` : `${base}[data-theme="dark"]`
  for (const rule of topRules(palettesCss)) {
    const inside = rule.prelude.startsWith("@media")
    if (shape === "system" && !inside) continue
    if (shape !== "system" && inside) continue
    for (const candidate of inside ? topRules(rule.body) : [rule]) {
      if (candidate.prelude.trim() === wanted) return declarations(candidate.body)
    }
  }
  assert.fail(`palettes.css carries no ${shape} block for ${name}, so nothing states its rail`)
}

const PALETTES = ["terracotta", "forest", "dusk"].map((name) => ({
  name,
  light: paletteBlock(name, "light"),
  system: paletteBlock(name, "system"),
  pinned: paletteBlock(name, "pinned"),
}))

test("every colour system paints its rail as a different surface than its page", () => {
  for (const palette of PALETTES) {
    for (const [theme, tokens] of [
      ["light", palette.light],
      ["dark", palette.system],
    ] as Array<[string, Map<string, string>]>) {
      const page = hexOf(tokens, "--bg", `${palette.name} ${theme}`)
      const rail = hexOf(tokens, "--surface-soft", `${palette.name} ${theme}`)
      assert.notEqual(rail.toLowerCase(), page.toLowerCase(), `the ${palette.name} ${theme} rail is painted with the page colour`)
    }
  }
})

test("every colour system steps its rail darker in light and lighter in dark", () => {
  for (const palette of PALETTES) {
    const lightPage = hexOf(palette.light, "--bg", `${palette.name} light`)
    const lightRail = hexOf(palette.light, "--surface-soft", `${palette.name} light`)
    const darkPage = hexOf(palette.system, "--bg", `${palette.name} dark`)
    const darkRail = hexOf(palette.system, "--surface-soft", `${palette.name} dark`)
    assert.ok(
      luminance(lightRail) < luminance(lightPage),
      `the ${palette.name} light rail (${lightRail}) must sit darker than the page (${lightPage})`,
    )
    assert.ok(
      luminance(darkRail) > luminance(darkPage),
      `the ${palette.name} dark rail (${darkRail}) must sit lighter than the page (${darkPage})`,
    )
    for (const [theme, rail, page] of [
      ["light", lightRail, lightPage],
      ["dark", darkRail, darkPage],
    ] as Array<[string, string, string]>) {
      const step = contrast(rail, page)
      const floor = theme === "light" ? 1.04 : 1.08
      const ceiling = theme === "light" ? 1.12 : 1.5
      assert.ok(step >= floor, `the ${palette.name} ${theme} rail step is ${step.toFixed(3)}:1 — under ${floor} it reads as the same surface`)
      assert.ok(step <= ceiling, `the ${palette.name} ${theme} rail step is ${step.toFixed(3)}:1 — over ${ceiling} the rail turns into a card`)
      const share = Math.abs(luminance(rail) - luminance(page))
      assert.ok(
        share >= PALETTE_STEP_FLOOR,
        `the ${palette.name} ${theme} rail shares ${(share * 100).toFixed(2)}% of the page's relative luminance — a colour system's step has to stay at or above ${PALETTE_STEP_FLOOR * 100}% so a tinted rail never dissolves into a tinted page`,
      )
    }
  }
})

test("every colour system repeats its rail step in the pinned dark block", () => {
  for (const palette of PALETTES) {
    for (const token of ["--bg", "--surface-soft"]) {
      assert.equal(
        palette.pinned.get(token),
        palette.system.get(token),
        `the ${palette.name} pinned dark ${token} drifted from its media block`,
      )
    }
  }
})
