import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const cssPath = process.env.CTRL_STYLES_PATH
  ? path.resolve(process.env.CTRL_STYLES_PATH)
  : path.join(repoRoot, "src/web/public/styles.css")
const css = readFileSync(cssPath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

type Rule = { prelude: string; body: string }

function childRules(source: string): Rule[] {
  const rules: Rule[] = []
  let depth = 0
  let start = 0
  let open = -1
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "{") {
      if (depth === 0) open = i
      depth += 1
    } else if (source[i] === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        rules.push({ prelude: source.slice(start, open).trim(), body: source.slice(open + 1, i) })
        start = i + 1
        open = -1
      }
    }
  }
  return rules
}

function squash(selector: string): string {
  return selector.trim().replace(/\s+/g, " ")
}

const rules = childRules(css)

function selectorsOf(rule: Rule): string[] {
  return rule.prelude.startsWith("@") ? [] : rule.prelude.split(",").map(squash).filter(Boolean)
}

function findRule(scope: Rule[], selector: string): Rule | undefined {
  return scope.find((rule) => selectorsOf(rule).includes(selector))
}

function soleRule(scope: Rule[], selector: string): Rule | undefined {
  return scope.find((rule) => {
    const selectors = selectorsOf(rule)
    return selectors.length === 1 && selectors[0] === selector
  })
}

function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon < 0) continue
    const prop = chunk.slice(0, colon).trim().toLowerCase()
    if (!prop) continue
    out.set(prop, chunk.slice(colon + 1).trim().replace(/\s+/g, " "))
  }
  return out
}

function mediaBlock(theme: string): Rule | undefined {
  return rules.find(
    (rule) => rule.prelude.startsWith("@media") && rule.prelude.includes(`prefers-color-scheme: ${theme}`),
  )
}

function paletteFor(theme: "dark" | "light"): Map<string, string> {
  for (const selector of [`[data-theme="${theme}"]`, `:root[data-theme="${theme}"]`, `html[data-theme="${theme}"]`]) {
    const rule = findRule(rules, selector)
    if (rule) return declarations(rule.body)
  }
  const media = mediaBlock(theme)
  if (media) {
    const inner = findRule(childRules(media.body), ":root")
    if (inner) return declarations(inner.body)
  }
  const base = findRule(rules, ":root")
  if (!base) return new Map()
  const tokens = declarations(base.body)
  const opposite = theme === "dark" ? "light" : "dark"
  if (!mediaBlock(opposite) || tokens.get("color-scheme") === theme) return tokens
  return new Map()
}

function token(palette: Map<string, string>, name: string, theme: string): string {
  const value = palette.get(`--${name}`)
  assert.ok(value, `${theme} palette is missing --${name} (looked in ${path.relative(repoRoot, cssPath)})`)
  assert.match(value, /^#[0-9a-f]{6}$/i, `${theme} --${name} must be a plain hex colour, got ${value}`)
  return value
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16)
  return (
    0.2126 * channel((value >> 16) & 0xff) + 0.7152 * channel((value >> 8) & 0xff) + 0.0722 * channel(value & 0xff)
  )
}

function contrast(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const dark = paletteFor("dark")
const light = paletteFor("light")

function bgOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "bg", theme)
}

function strokeOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "stroke-control-disabled", theme)
}

function muteOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "fg-mute", theme)
}

function strokeContrast(palette: Map<string, string>, theme: string): number {
  return contrast(strokeOf(palette, theme), bgOf(palette, theme))
}

function muteContrast(palette: Map<string, string>, theme: string): number {
  return contrast(muteOf(palette, theme), bgOf(palette, theme))
}

function panelOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "panel", theme)
}

function dimOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "fg-dim", theme)
}

function enabledStrokeOf(palette: Map<string, string>, theme: string): string {
  return token(palette, "stroke-control", theme)
}

function onPanel(hex: string, palette: Map<string, string>, theme: string): number {
  return contrast(hex, panelOf(palette, theme))
}

function enabledStrokeContrast(palette: Map<string, string>, theme: string): number {
  return onPanel(enabledStrokeOf(palette, theme), palette, theme)
}

function disabledStrokeContrast(palette: Map<string, string>, theme: string): number {
  return onPanel(strokeOf(palette, theme), palette, theme)
}

function enabledLabelContrast(palette: Map<string, string>, theme: string): number {
  return onPanel(dimOf(palette, theme), palette, theme)
}

function disabledLabelContrast(palette: Map<string, string>, theme: string): number {
  return onPanel(muteOf(palette, theme), palette, theme)
}

function weightOf(state: "enabled" | "disabled"): number {
  const selector = state === "enabled" ? ".btn-discard" : ".btn-discard:disabled"
  const block = rules.filter((rule) => selectorsOf(rule).includes(selector)).at(-1)
  assert.ok(block, `no rule paints ${selector} in ${cssPath}`)
  const raw = declarations(block.body).get("font-weight")
  assert.ok(raw, `${selector} carries no font-weight of its own in ${cssPath}`)
  const weight = Number(raw)
  assert.ok(Number.isFinite(weight), `${selector} font-weight is not a number: ${raw}`)
  return weight
}

function prominence(text: number, border: number, weight: number): number {
  return text + 0.5 * border + (weight - 400) / 400
}

function enabledProminence(palette: Map<string, string>, theme: string): number {
  return prominence(enabledLabelContrast(palette, theme), enabledStrokeContrast(palette, theme), weightOf("enabled"))
}

function disabledProminence(palette: Map<string, string>, theme: string): number {
  return prominence(
    disabledLabelContrast(palette, theme),
    disabledStrokeContrast(palette, theme),
    weightOf("disabled"),
  )
}

const disabledRule = findRule(rules, ".btn-apply:disabled")
const applyRule = soleRule(rules, ".btn-apply")

test("both palettes parse apart, each with its own solid hex tokens", () => {
  assert.ok(dark.size > 0, `dark palette did not parse out of ${cssPath}`)
  assert.ok(light.size > 0, `light palette did not parse out of ${cssPath}`)
  for (const [theme, palette] of [["dark", dark], ["light", light]] as const) {
    for (const name of ["bg", "stroke-control-disabled", "fg-mute"]) token(palette, name, theme)
  }
  assert.notEqual(bgOf(dark, "dark"), bgOf(light, "light"), "dark and light must not resolve to the same --root block")
  assert.notEqual(strokeOf(dark, "dark"), strokeOf(light, "light"), "each theme needs its own stroke value")
  assert.notEqual(dark.size, 0, "dark palette must not be empty")
  assert.notEqual(light.size, 0, "light palette must not be empty")
})

test("the disabled stroke is its own step, not an alias of --line or --line-strong", () => {
  for (const [theme, palette] of [["dark", dark], ["light", light]] as const) {
    const stroke = token(palette, "stroke-control-disabled", theme)
    for (const name of ["line", "line-strong"]) {
      assert.notEqual(
        stroke,
        token(palette, name, theme),
        `${theme} --stroke-control-disabled must be a new token, not --${name}`,
      )
    }
  }
})

test("a disabled stroke clears 3:1 against the dark canvas", () => {
  const c = strokeContrast(dark, "dark")
  assert.ok(c >= 3, `dark disabled stroke vs bg = ${c.toFixed(3)}:1, under the 3:1 non-text floor`)
})

test("a disabled stroke clears 3:1 against the light canvas", () => {
  const c = strokeContrast(light, "light")
  assert.ok(c >= 3, `light disabled stroke vs bg = ${c.toFixed(3)}:1, under the 3:1 non-text floor`)
})

test("a disabled label clears 4.5:1 against the dark canvas", () => {
  const c = muteContrast(dark, "dark")
  assert.ok(c >= 4.5, `dark disabled label vs bg = ${c.toFixed(3)}:1, under the 4.5:1 text floor`)
})

test("a disabled label clears 4.5:1 against the light canvas", () => {
  const c = muteContrast(light, "light")
  assert.ok(c >= 4.5, `light disabled label vs bg = ${c.toFixed(3)}:1, under the 4.5:1 text floor`)
})

test("the disabled stroke stays quieter than the disabled label in both themes", () => {
  for (const [theme, palette] of [["dark", dark], ["light", light]] as const) {
    const stroke = strokeContrast(palette, theme)
    const label = muteContrast(palette, theme)
    assert.ok(
      stroke < label,
      `${theme} disabled stroke ${stroke.toFixed(3)}:1 must sit below the label ${label.toFixed(3)}:1, otherwise the outline shouts louder than the text`,
    )
  }
})

test("the disabled rule wires the new stroke token, not the generic line token", () => {
  assert.ok(disabledRule, `no .btn-apply:disabled rule in ${cssPath}`)
  const border = declarations(disabledRule.body).get("border-color")
  assert.equal(border, "var(--stroke-control-disabled)", `disabled border-color is ${border}`)
  assert.doesNotMatch(disabledRule.body, /border-color:\s*var\(--line\)/, "the disabled outline still points at --line")
  assert.deepEqual(
    selectorsOf(disabledRule),
    [".btn-apply:disabled", ".btn-discard:disabled"],
    "apply and discard disabled states must share one rule",
  )
})

test("the disabled pill is a hollow outline while the enabled pill is filled", () => {
  assert.ok(applyRule, `no standalone .btn-apply rule in ${cssPath}`)
  assert.ok(disabledRule, `no .btn-apply:disabled rule in ${cssPath}`)
  assert.deepEqual(selectorsOf(applyRule), [".btn-apply"], "the enabled fill must stand on its own selector")
  const enabled = declarations(applyRule.body)
  const disabled = declarations(disabledRule.body)
  assert.equal(enabled.get("background"), "var(--accent)", `enabled apply fill is ${enabled.get("background")}`)
  assert.equal(disabled.get("background"), "transparent", `disabled apply fill is ${disabled.get("background")}`)
  assert.notEqual(enabled.get("background"), disabled.get("background"), "the fill must drop away when disabled")
  assert.equal(disabled.get("opacity"), undefined, "the disabled pill must not fade itself, it only swaps paint")
})

test("the enabled discard stroke clears 3:1 against the dark drawer", () => {
  const c = enabledStrokeContrast(dark, "dark")
  assert.ok(c >= 3, `dark enabled stroke vs panel = ${c.toFixed(3)}, under the 3:1 non-text floor`)
})

test("the enabled discard stroke clears 3:1 against the light drawer", () => {
  const c = enabledStrokeContrast(light, "light")
  assert.ok(c >= 3, `light enabled stroke vs panel = ${c.toFixed(3)}, under the 3:1 non-text floor`)
})

test("the enabled stroke stays strictly louder than the disabled stroke in both themes", () => {
  const themes = [["dark", dark], ["light", light]] as const
  const values = themes.flatMap(([theme, palette]) => [enabledStrokeOf(palette, theme), strokeOf(palette, theme)])
  assert.equal(
    new Set(values).size,
    4,
    `the four control strokes collapsed to ${values.join(", ")}, so the two palettes were not parsed apart`,
  )
  for (const [theme, palette] of themes) {
    const enabled = enabledStrokeContrast(palette, theme)
    const disabled = disabledStrokeContrast(palette, theme)
    assert.ok(
      enabled > disabled,
      `${theme} enabled stroke ${enabled.toFixed(3)}:1 vs panel must beat the disabled stroke ${disabled.toFixed(3)}:1`,
    )
  }
})

test("the enabled discard label stays louder than the disabled label in both themes", () => {
  for (const [theme, palette] of [["dark", dark], ["light", light]] as const) {
    const enabled = enabledLabelContrast(palette, theme)
    const disabled = disabledLabelContrast(palette, theme)
    assert.ok(
      enabled > disabled,
      `${theme} enabled label ${enabled.toFixed(3)}:1 vs panel must beat the disabled label ${disabled.toFixed(3)}:1`,
    )
  }
})

test("the enabled discard label outweighs the disabled one", () => {
  const disabled = weightOf("disabled")
  const enabled = weightOf("enabled")
  assert.equal(disabled, 400, `disabled discard font-weight = ${disabled}, expected the plain 400 face`)
  assert.ok(enabled > disabled, `enabled discard font-weight = ${enabled}, disabled = ${disabled}`)
})

test("the enabled discard outranks the disabled one by at least 1.0 prominence", () => {
  for (const [theme, palette] of [["dark", dark], ["light", light]] as const) {
    const enabled = enabledProminence(palette, theme)
    const disabled = disabledProminence(palette, theme)
    const gap = enabled - disabled
    assert.ok(
      gap >= 1,
      `${theme} enabled prominence ${enabled.toFixed(3)} vs disabled ${disabled.toFixed(3)} leaves a gap of ${gap.toFixed(3)}`,
    )
  }
})
