import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const read = (name: string): string => readFileSync(path.join(webDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const chartSource = readFileSync(path.join(webDir, "charts.js"), "utf8")

const GRAPHIC_CONTRAST = 3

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

function tokensOf(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) found.set(match[1] as string, (match[2] as string).trim())
  return found
}

const DARK_MEDIA = "@media (prefers-color-scheme: dark)"

const TOKEN_BLOCK = /^:root(?:\[data-palette="([a-z]+)"\])?(?:\[data-theme="dark"\])?(?::not\(\[data-theme="light"\]\))?$/

type Shape = "base" | "system" | "pinned"

type Block = { palette: string; shape: Shape; tokens: Map<string, string> }

function tokenBlocks(source: string): Block[] {
  const found: Block[] = []
  const take = (prelude: string, body: string, media: string): void => {
    const selector = prelude.replace(/\s+/g, "")
    const match = TOKEN_BLOCK.exec(selector)
    if (match === null) return
    const system = selector.includes(':not([data-theme="light"])')
    if (system && media !== DARK_MEDIA) return
    const pinned = selector.includes('[data-theme="dark"]')
    if (!system && !pinned && media !== "") return
    found.push({ palette: match[1] ?? "candy", shape: system ? "system" : pinned ? "pinned" : "base", tokens: tokensOf(body) })
  }
  for (const rule of topRules(source)) {
    if (rule.prelude.startsWith("@media")) {
      for (const inner of topRules(rule.body)) take(inner.prelude, inner.body, rule.prelude)
      continue
    }
    take(rule.prelude, rule.body, "")
  }
  return found
}

const sheets = ["styles.css", "palettes.css"].map((name) => ({ name, blocks: tokenBlocks(read(name)) }))

const groups = new Map<string, Map<string, string>>()
for (const block of sheets.flatMap((sheet) => sheet.blocks)) {
  const key = `${block.palette}/${block.shape}`
  assert.equal(groups.has(key), false, `the ${key} palette is declared twice, so one block silently overrides the other`)
  groups.set(key, block.tokens)
}

function tokensFor(palette: string, shape: Shape): Map<string, string> {
  const found = groups.get(`${palette}/${shape}`)
  assert.ok(found !== undefined, `no ${shape} block carries the ${palette} palette`)
  return found
}

const PALETTES = [...new Set(sheets.flatMap((sheet) => sheet.blocks).map((block) => block.palette))]
  .filter((palette) => palette !== "candy")
  .sort()

function layered(palette: string, shape: Shape): Map<string, string> {
  return new Map([...tokensFor("candy", shape), ...tokensFor(palette, shape)])
}

const THEMES: Array<[string, Map<string, string>]> = [
  ["light", tokensFor("candy", "base")],
  ["dark (system)", tokensFor("candy", "system")],
  ["dark (pinned)", tokensFor("candy", "pinned")],
]
for (const palette of PALETTES) {
  THEMES.push([`${palette} (light)`, layered(palette, "base")])
  THEMES.push([`${palette} (dark, system)`, layered(palette, "system")])
  THEMES.push([`${palette} (dark, pinned)`, layered(palette, "pinned")])
}

test("the palette axis is exactly the three colour systems DESIGN.md names, and candy is the default", () => {
  assert.deepEqual(PALETTES, ["dusk", "forest", "terracotta"], "palettes.css declares the three non-default colour systems")
  const defined = sheets.find((sheet) => sheet.name === "palettes.css")?.blocks ?? []
  assert.deepEqual(
    defined.filter((block) => block.palette === "candy"),
    [],
    "candy is what :root already carries, so palettes.css must not restate it as a second source of the same values",
  )
})

test("a colour system's pinned dark block repeats its system dark block verbatim", () => {
  for (const palette of PALETTES) {
    assert.deepEqual(
      [...tokensFor(palette, "pinned").entries()].sort(),
      [...tokensFor(palette, "system").entries()].sort(),
      `${palette}'s pinned dark palette drifted from its media block; both must carry the identical tokens`,
    )
  }
})

test("a colour system declares the same tokens in both themes", () => {
  for (const palette of PALETTES) {
    assert.deepEqual(
      [...tokensFor(palette, "base").keys()].sort(),
      [...tokensFor(palette, "pinned").keys()].sort(),
      `${palette} must name the same tokens in light and dark, or one theme silently inherits candy's value`,
    )
  }
})

function resolve(tokens: Map<string, string>, name: string, depth = 0): string {
  assert.ok(depth < 8, `${name} resolves through more than eight var() hops`)
  const value = tokens.get(name)
  assert.ok(value !== undefined, `${name} is not declared in this theme block`)
  const inner = /^var\((--[a-z0-9-]+)\)$/u.exec(value)
  if (inner === null) return value
  return resolve(tokens, inner[1] as string, depth + 1)
}

function channels(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/iu.exec(hex.trim())
  assert.ok(match !== null, `${hex} is not a plain six digit hex colour, so a chart cannot be checked against it`)
  const digits = match[1] as string
  return [0, 2, 4].map((offset) => Number.parseInt(digits.slice(offset, offset + 2), 16)) as [number, number, number]
}

function relativeLuminance(hex: string): number {
  const [red, green, blue] = channels(hex).map((value) => {
    const channel = value / 255
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(foreground: string, background: string): number {
  const near = relativeLuminance(foreground)
  const far = relativeLuminance(background)
  const lightest = Math.max(near, far)
  const darkest = Math.min(near, far)
  return (lightest + 0.05) / (darkest + 0.05)
}

const CHART_BARS = ["--chart-bar", "--chart-bar-strong"]
const CHART_SERIES = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5", "--series-6"]
const SERIES_DISTANCE = 25
const SERIES_CHROMA = 20
const BAR_DISTANCE = 25
const TEXT_DISTANCE = 25

function lab(hex: string): [number, number, number] {
  const [red, green, blue] = channels(hex).map((value) => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  const white = 0.95047
  const pivot = (value: number): number => (value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116)
  const fx = pivot((0.4124564 * red + 0.3575761 * green + 0.1804375 * blue) / white)
  const fy = pivot(0.2126729 * red + 0.7151522 * green + 0.072175 * blue)
  const fz = pivot((0.0193339 * red + 0.119192 * green + 0.9503041 * blue) / 1.08883)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}

function chroma(hex: string): number {
  const [, a, b] = lab(hex)
  return Math.hypot(a, b)
}

function distance(left: string, right: string): number {
  const [a, b] = [lab(left), lab(right)]
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

for (const [theme, tokens] of THEMES) {
  test(`every bar colour in the ${theme} palette is readable against the card it is drawn on`, () => {
    const surface = resolve(tokens, "--surface")
    const panel = resolve(tokens, "--panel")
    for (const name of CHART_BARS) {
      const bar = resolve(tokens, name)
      assert.ok(
        contrast(bar, surface) >= GRAPHIC_CONTRAST,
        `${name} ${bar} on --surface ${surface} in the ${theme} theme is ${contrast(bar, surface).toFixed(2)}:1, below the ${GRAPHIC_CONTRAST}:1 a graphic needs`,
      )
      assert.ok(
        contrast(bar, panel) >= GRAPHIC_CONTRAST,
        `${name} ${bar} on --panel ${panel} in the ${theme} theme is ${contrast(bar, panel).toFixed(2)}:1, below the ${GRAPHIC_CONTRAST}:1 a graphic needs`,
      )
    }
  })

  test(`the two bar levels in the ${theme} palette are far enough apart for today to stand out`, () => {
    const quiet = resolve(tokens, "--chart-bar")
    const strong = resolve(tokens, "--chart-bar-strong")
    const apart = distance(quiet, strong)
    assert.ok(
      apart >= BAR_DISTANCE,
      `--chart-bar ${quiet} and --chart-bar-strong ${strong} in the ${theme} theme are only ${apart.toFixed(1)} CIE76 ΔE apart, below the ${BAR_DISTANCE} a reader needs to see the one bar that matters as a second weight`,
    )
  })

  test(`neither bar colour in the ${theme} palette is the body text colour`, () => {
    const text = resolve(tokens, "--fg")
    for (const name of CHART_BARS) {
      const bar = resolve(tokens, name)
      const apart = distance(bar, text)
      assert.ok(
        apart >= TEXT_DISTANCE,
        `${name} ${bar} and --fg ${text} in the ${theme} theme are only ${apart.toFixed(1)} CIE76 ΔE apart: a data mark may never wear the colour of the sentence beside it`,
      )
    }
  })

  test(`the ${theme} palette carries the two bar levels and no ink ladder posing as data`, () => {
    const declared = [...tokens.keys()].filter((name) => /^--chart-[a-z-]+$/u.test(name)).sort()
    for (const name of CHART_BARS) assert.ok(declared.includes(name), `${name} is not declared in the ${theme} palette`)
    const ladder = [...tokens.keys()].filter((name) => /^--chart-\d+$/u.test(name)).sort()
    assert.deepEqual(ladder, [], `an ink ladder (${ladder.join(", ")}) is text weight pretending to be a colour a chart may wear`)
    for (const stroke of ["--line", "--line-strong"]) {
      assert.ok(!declared.includes(stroke), `${stroke} is a stroke, not a series colour`)
    }
  })

  test(`every categorical series colour in the ${theme} palette is readable against the card it is drawn on`, () => {
    const surface = resolve(tokens, "--surface")
    const panel = resolve(tokens, "--panel")
    for (const name of CHART_SERIES) {
      const series = resolve(tokens, name)
      for (const [background, value] of [
        ["--surface", surface],
        ["--panel", panel],
      ] as Array<[string, string]>) {
        assert.ok(
          contrast(series, value) >= GRAPHIC_CONTRAST,
          `${name} ${series} on ${background} ${value} in the ${theme} theme is ${contrast(series, value).toFixed(2)}:1, below the ${GRAPHIC_CONTRAST}:1 a graphic needs`,
        )
      }
    }
  })

  test(`the six series colours in the ${theme} palette are far enough apart to tell apart on a phone`, () => {
    const series = CHART_SERIES.map((name) => resolve(tokens, name))
    let closest = { left: "", right: "", distance: Number.POSITIVE_INFINITY }
    for (let left = 0; left < series.length; left += 1) {
      for (let right = left + 1; right < series.length; right += 1) {
        const apart = distance(series[left] as string, series[right] as string)
        if (apart < closest.distance) closest = { left: CHART_SERIES[left] as string, right: CHART_SERIES[right] as string, distance: apart }
      }
    }
    assert.equal((series.length * (series.length - 1)) / 2, 15, "six series colours are fifteen pairs, and every pair has to be measured")
    assert.ok(
      closest.distance >= SERIES_DISTANCE,
      `${closest.left} and ${closest.right} in the ${theme} theme are only ${closest.distance.toFixed(1)} CIE76 ΔE apart, below the ${SERIES_DISTANCE} a reader needs to tell two series apart`,
    )
  })

  test(`the ${theme} palette declares exactly six series colours, no more and no fewer`, () => {
    const declared = [...tokens.keys()].filter((name) => /^--series-\d+$/u.test(name)).sort()
    assert.deepEqual(declared, CHART_SERIES, "charts.js asks for six series slots, so the stylesheet has to carry six")
  })
}

test("the series colours are hues, not the two bar levels the single-series charts wear", () => {
  for (const [theme, tokens] of THEMES) {
    const series = CHART_SERIES.map((name) => resolve(tokens, name))
    const bars = CHART_BARS.map((name) => resolve(tokens, name))
    for (const colour of series) {
      assert.ok(!bars.includes(colour), `${colour} in the ${theme} theme is one of the two bar levels, so a multi series chart would repeat one chart's colour as two labels`)
      assert.ok(
        chroma(colour) > SERIES_CHROMA,
        `${colour} in the ${theme} theme carries ${chroma(colour).toFixed(1)} of Lab chroma, under the ${SERIES_CHROMA} that separates a hue from a grey`,
      )
    }
  }
})

test("the chart module names exactly the two bar tokens the stylesheet defines", () => {
  const quiet = /const CHART_BAR = "(--[a-z0-9-]+)"/u.exec(chartSource)
  const strong = /const CHART_BAR_STRONG = "(--[a-z0-9-]+)"/u.exec(chartSource)
  assert.ok(quiet !== null, "charts.js no longer declares CHART_BAR")
  assert.ok(strong !== null, "charts.js no longer declares CHART_BAR_STRONG")
  assert.deepEqual([quiet[1], strong[1]], CHART_BARS, "the bar tokens and the stylesheet must name the same two colours")
  assert.equal(/--chart-\d/u.test(chartSource), false, "charts.js still reaches for an ink step, and an ink step is a text weight, not a data colour")
})

test("the chart module asks for exactly the six series colours the stylesheet defines", () => {
  const found = /const CHART_SERIES = \[([^\]]+)\]/u.exec(chartSource)
  assert.ok(found !== null, "charts.js no longer declares CHART_SERIES")
  const names = [...(found[1] as string).matchAll(/"(--[a-z0-9-]+)"/gu)].map((match) => match[1])
  assert.deepEqual(names, CHART_SERIES, "a multi series chart reads its colours from these six names, not from a literal")
})
