import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const css = readFileSync(path.join(webDir, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const chartSource = readFileSync(path.join(webDir, "charts.js"), "utf8")

const GRAPHIC_CONTRAST = 3

function blockAfter(source: string, opener: string): string {
  const start = source.indexOf(opener)
  assert.ok(start >= 0, `missing ${opener}`)
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(start + opener.length, index)
    }
  }
  throw new Error(`unbalanced ${opener}`)
}

function tokensOf(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) found.set(match[1] as string, (match[2] as string).trim())
  return found
}

const media = blockAfter(css, "@media (prefers-color-scheme: dark) {")
const light = tokensOf(blockAfter(css, ":root {"))
const systemDark = tokensOf(blockAfter(media, ':root:not([data-theme="light"]) {'))
const pinnedDark = tokensOf(blockAfter(css, ':root[data-theme="dark"] {'))

const THEMES: Array<[string, Map<string, string>]> = [
  ["light", light],
  ["dark (system)", systemDark],
  ["dark (pinned)", pinnedDark],
]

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

const CHART_INKS = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"]

for (const [theme, tokens] of THEMES) {
  test(`every chart ink in the ${theme} palette is readable against the card it is drawn on`, () => {
    const surface = resolve(tokens, "--surface")
    const panel = resolve(tokens, "--panel")
    for (const name of CHART_INKS) {
      const ink = resolve(tokens, name)
      assert.ok(
        contrast(ink, surface) >= GRAPHIC_CONTRAST,
        `${name} ${ink} on --surface ${surface} in the ${theme} theme is ${contrast(ink, surface).toFixed(2)}:1, below the ${GRAPHIC_CONTRAST}:1 a graphic needs`,
      )
      assert.ok(
        contrast(ink, panel) >= GRAPHIC_CONTRAST,
        `${name} ${ink} on --panel ${panel} in the ${theme} theme is ${contrast(ink, panel).toFixed(2)}:1, below the ${GRAPHIC_CONTRAST}:1 a graphic needs`,
      )
    }
  })

  test(`the ${theme} palette has exactly five chart inks and no stroke colour posing as data`, () => {
    const declared = [...tokens.keys()].filter((name) => /^--chart-\d+$/u.test(name)).sort()
    assert.deepEqual(declared, CHART_INKS, "a sixth ink would be a colour nobody can read against a card")
    for (const stroke of ["--line", "--line-strong"]) {
      assert.ok(!declared.includes(stroke), `${stroke} is a stroke, not a series colour`)
    }
  })
}

test("the chart module asks for exactly the five inks the stylesheet defines", () => {
  const found = /const CHART_INK = \[([^\]]+)\]/u.exec(chartSource)
  assert.ok(found !== null, "charts.js no longer declares CHART_INK")
  const names = [...(found[1] as string).matchAll(/"(--[a-z0-9-]+)"/gu)].map((match) => match[1])
  assert.deepEqual(names, CHART_INKS, "the ink list and the stylesheet must name the same five colours")
})
