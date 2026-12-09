import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const read = (name: string): string =>
  readFileSync(path.join(webDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

const TEXT_FLOOR = 4.5
const HINT_FLOOR = 4.6

const GROUNDS = ["--surface", "--surface-soft", "--panel-2"] as const

const INK: Array<[string, number]> = [
  ["--fg", TEXT_FLOOR],
  ["--fg-body", TEXT_FLOOR],
  ["--fg-dim", TEXT_FLOOR],
  ["--fg-muted", TEXT_FLOOR],
  ["--fg-faint", HINT_FLOOR],
]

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
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    found.set(match[1] as string, (match[2] as string).trim())
  }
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
    const shape: Shape = system ? "system" : pinned ? "pinned" : "base"
    found.push({ palette: match[1] ?? "candy", shape, tokens: tokensOf(body) })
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

const SYSTEMS = [...new Set(sheets.flatMap((sheet) => sheet.blocks).map((block) => block.palette))]
  .filter((palette) => palette !== "candy")
  .sort()

function layered(palette: string, shape: Shape): Map<string, string> {
  return new Map([...tokensFor("candy", shape), ...tokensFor(palette, shape)])
}

const THEMES: Array<[string, Map<string, string>]> = [
  ["candy (light)", tokensFor("candy", "base")],
  ["candy (dark, system)", tokensFor("candy", "system")],
  ["candy (dark, pinned)", tokensFor("candy", "pinned")],
]
for (const palette of SYSTEMS) {
  THEMES.push([`${palette} (light)`, layered(palette, "base")])
  THEMES.push([`${palette} (dark, system)`, layered(palette, "system")])
  THEMES.push([`${palette} (dark, pinned)`, layered(palette, "pinned")])
}

function hexOf(tokens: Map<string, string>, name: string, theme: string): string {
  const value = tokens.get(name)
  assert.ok(value, `the ${theme} palette is missing ${name}`)
  assert.match(value, /^#[0-9a-f]{6}$/i, `the ${theme} ${name} must be a plain hex colour, got ${value}`)
  return value
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16)
  return 0.2126 * channel((value >> 16) & 0xff) + 0.7152 * channel((value >> 8) & 0xff) + 0.0722 * channel(value & 0xff)
}

function contrast(left: string, right: string): number {
  const [lighter, darker] = [luminance(left), luminance(right)].sort((a, b) => b - a)
  return (lighter + 0.05) / (darker + 0.05)
}

type Rung = { name: string; floor: number; ratios: number[] }

function ladderOf(tokens: Map<string, string>, theme: string): Rung[] {
  return INK.map(([name, floor]) => {
    const ink = hexOf(tokens, name, theme)
    return { name, floor, ratios: GROUNDS.map((ground) => contrast(ink, hexOf(tokens, ground, theme))) }
  })
}

test("the palette axis is the three colour systems DESIGN.md names, and candy is the default", () => {
  assert.deepEqual(SYSTEMS, ["dusk", "forest", "terracotta"], "the systems measured here are the ones palettes.css declares")
  assert.deepEqual(
    (sheets.find((sheet) => sheet.name === "palettes.css")?.blocks ?? []).filter((block) => block.palette === "candy"),
    [],
    "candy is what :root already carries, so it is measured from styles.css and never restated",
  )
})

for (const [theme, tokens] of THEMES) {
  test(`the ${theme} palette names its three grounds in hex, so none of them can alias another`, () => {
    const page = hexOf(tokens, "--surface", theme)
    const rail = hexOf(tokens, "--surface-soft", theme)
    hexOf(tokens, "--panel-2", theme)
    assert.notEqual(
      rail,
      page,
      `the ${theme} rail is painted with the page colour, so measuring ink against it says nothing new`,
    )
  })

  test(`every ink rung in the ${theme} palette clears its floor on every ground text sits on`, () => {
    for (const rung of ladderOf(tokens, theme)) {
      const weakest = Math.min(...rung.ratios)
      assert.ok(
        weakest >= rung.floor,
        `the ${theme} ${rung.name} reads ${rung.ratios.map((ratio) => ratio.toFixed(2)).join(" / ")}:1 on ` +
          `${GROUNDS.join(" / ")} — the weakest ground is ${weakest.toFixed(2)}:1, under the ${rung.floor}:1 floor`,
      )
    }
  })

  test(`the ${theme} warn ink clears 4.6:1 on the page ground`, () => {
    const warn = hexOf(tokens, "--warn", theme)
    const page = hexOf(tokens, "--bg", theme)
    const ratio = contrast(warn, page)
    assert.ok(ratio >= 4.6, `the ${theme} --warn reads ${ratio.toFixed(2)}:1 on --bg — under the 4.6:1 floor`)
    const soft = hexOf(tokens, "--surface-soft", theme)
    const faintRatio = contrast(hexOf(tokens, "--fg-faint", theme), soft)
    assert.ok(faintRatio >= 4.6, `the ${theme} --fg-faint reads ${faintRatio.toFixed(2)}:1 on --surface-soft — under the 4.6:1 floor`)
  })

  test(`the ${theme} faint rung stays below the muted rung on every ground`, () => {
    const rungs = ladderOf(tokens, theme)
    const muted = rungs.find((rung) => rung.name === "--fg-muted")
    const faint = rungs.find((rung) => rung.name === "--fg-faint")
    assert.ok(muted && faint, `the ${theme} palette must spell both the muted and the faint rung`)
    for (const [index, ground] of GROUNDS.entries()) {
      const mutedRatio = muted.ratios[index] as number
      const faintRatio = faint.ratios[index] as number
      assert.ok(
        faintRatio < mutedRatio,
        `the ${theme} faint rung (${faintRatio.toFixed(2)}:1) must stay under the muted rung ` +
          `(${mutedRatio.toFixed(2)}:1) on ${ground}, or the ladder has two names for one weight`,
      )
    }
  })
}
