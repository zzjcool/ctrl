import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const jsonTarget = path.join(repoRoot, "apple/Contracts/design-tokens.json")
const swiftTarget = path.join(repoRoot, "apple/Sources/CtrlKit/DesignTokens.swift")
const stylesPath = path.join(repoRoot, "src/web/public/styles.css")
const palettesPath = path.join(repoRoot, "src/web/public/palettes.css")

const { buildDesignTokens } = (await import(
  pathToFileURL(path.join(repoRoot, "apple/tools/export-design-tokens.mjs")).href
)) as {
  buildDesignTokens: () => { jsonText: string; swiftText: string }
}

type Theme = Record<string, string>
type TokensDocument = {
  version: number
  source: { css: string; palettes: string }
  themes: Record<string, { light: Theme; dark: Theme }>
  spacing: Record<string, number>
  radius: Record<string, number>
  typography: Record<string, number>
  motion: Record<string, number>
  easing: Record<string, string>
}

test("generated design tokens match committed files byte for byte", () => {
  const first = buildDesignTokens()
  const second = buildDesignTokens()
  assert.deepEqual(first, second)
  assert.deepEqual(Buffer.from(first.jsonText, "utf8"), readFileSync(jsonTarget))
  assert.deepEqual(Buffer.from(first.swiftText, "utf8"), readFileSync(swiftTarget))
})

test("web CSS source still contains key expected colors and tokens", () => {
  const styles = readFileSync(stylesPath, "utf8")
  const palettes = readFileSync(palettesPath, "utf8")
  const styleNeedles = [
    "--bg: #FFFCF7;",
    "--bg: #0D0A0A;",
    "--accent: #CC4929;",
    "--radius-xs: 8px;",
    "--space-4: 16px;",
    "--series-6: #E0629C;",
    "--series-6: #F07FB4;",
    "--motion-pulse: 1.5s;",
    "--ease-out: cubic-bezier(0.2, 0.7, 0.3, 1);",
    "--ease-soft: cubic-bezier(0.33, 1, 0.68, 1);",
    ':root:not([data-theme="light"])',
    ':root[data-theme="dark"]',
  ]
  for (const needle of styleNeedles) {
    assert.ok(styles.includes(needle), needle)
  }
  const paletteNeedles = [
    ':root[data-palette="terracotta"]',
    ':root[data-palette="forest"]',
    ':root[data-palette="dusk"]',
    "--bg: #0D0A07;",
    "--bg: #0A0E0B;",
    "--bg: #0B0911;",
    "--accent: #BE512C;",
    "--accent: #E8825A;",
    "--accent: #2B7A57;",
    "--accent: #52C08D;",
    "--accent: #5B3DF0;",
    "--accent: #9B85FF;",
  ]
  for (const needle of paletteNeedles) {
    assert.ok(palettes.includes(needle), needle)
  }
})

test("every palette theme has the same token key set and non-empty values", () => {
  const document = JSON.parse(buildDesignTokens().jsonText) as TokensDocument
  const paletteNames = ["candy", "terracotta", "forest", "dusk"]
  assert.deepEqual(Object.keys(document.themes), paletteNames)
  const expectedKeys = Object.keys(document.themes.candy.light).sort()
  assert.equal(expectedKeys.length, 48)
  for (const paletteName of paletteNames) {
    assert.deepEqual(Object.keys(document.themes[paletteName]).sort(), ["dark", "light"])
    for (const mode of ["light", "dark"] as const) {
      const theme = document.themes[paletteName][mode]
      assert.deepEqual(Object.keys(theme).sort(), expectedKeys, `${paletteName}.${mode}`)
      for (const [key, value] of Object.entries(theme)) {
        assert.equal(typeof value, "string", `${paletteName}.${mode}.${key}`)
        assert.ok(value.trim().length > 0, `${paletteName}.${mode}.${key}`)
        assert.equal(value.includes("var("), false, `${paletteName}.${mode}.${key}`)
      }
    }
  }
  assert.equal(document.themes.candy.light.bg, "#FFFCF7")
  assert.equal(document.themes.candy.dark.bg, "#0D0A0A")
  assert.equal(document.themes.candy.light.accent, "#CC4929")
  assert.equal(document.themes.candy.light["bg-soft"], document.themes.candy.light["surface-soft"])
  assert.equal(document.themes.candy.light["chart-accent"], document.themes.candy.light.accent)
  assert.equal(document.themes.candy.light["chart-grid"], document.themes.candy.light.line)
  assert.equal(document.themes.candy.light["chart-axis"], document.themes.candy.light["fg-faint"])
  assert.equal(document.themes.terracotta.light["chart-accent"], document.themes.terracotta.light.accent)
  assert.equal(document.themes.forest.light["chart-grid"], document.themes.forest.light.line)
  assert.equal(document.themes.dusk.dark["chart-axis"], document.themes.dusk.dark["fg-faint"])
  for (const key of [
    "bg",
    "bg-soft",
    "fg",
    "ok-line",
    "fail-line",
    "chart-bar",
    "chart-accent",
    "series-1",
    "series-6",
    "swatch-candy",
    "swatch-dusk",
  ]) {
    assert.ok(expectedKeys.includes(key), key)
  }
})

test("layout, motion and easing tokens match the contract", () => {
  const document = JSON.parse(buildDesignTokens().jsonText) as TokensDocument
  assert.equal(document.version, 1)
  assert.deepEqual(document.source, {
    css: "src/web/public/styles.css",
    palettes: "src/web/public/palettes.css",
  })
  assert.deepEqual(document.spacing, {
    "1": 4,
    "2": 8,
    "3": 12,
    "4": 16,
    "5": 24,
    "6": 32,
    "7": 48,
    "8": 64,
  })
  assert.deepEqual(document.radius, { xs: 8, sm: 12, md: 16, lg: 24, xl: 40, sheet: 20 })
  assert.deepEqual(document.typography, { title: 18, body: 16, read: 16, small: 14, micro: 12 })
  assert.deepEqual(document.motion, {
    fastMs: 120,
    baseMs: 220,
    slowMs: 240,
    pulseMs: 1500,
    spinMs: 900,
    inkMs: 520,
  })
  assert.deepEqual(document.easing, {
    out: "cubic-bezier(0.2, 0.7, 0.3, 1)",
    soft: "cubic-bezier(0.33, 1, 0.68, 1)",
  })
})

test("swift contract exposes palette themes and candy fallback", () => {
  const { swiftText } = buildDesignTokens()
  const required = [
    "import Foundation",
    "public enum CtrlDesignTokens {",
    "public static let light: [String: String] = [",
    "public static let dark: [String: String] = [",
    "public static let paletteThemes: [String: [String: [String: String]]] = [",
    "public static let spacing: [String: Int] = [",
    "public static let radius: [String: Int] = [",
    "public static let typography: [String: Int] = [",
    "public static let motion: [String: Int] = [",
    "public static let easing: [String: String] = [",
    'public static func theme(palette: String = "candy", dark: Bool = false) -> [String: String] {',
    'return dark ? Self.dark : Self.light',
    "if let themes = Self.paletteThemes[palette], let selected = themes[mode] {",
  ]
  for (const needle of required) {
    assert.ok(swiftText.includes(needle), needle)
  }
  for (const paletteName of ["candy", "terracotta", "forest", "dusk"]) {
    assert.ok(swiftText.includes(`"${paletteName}": [`), paletteName)
  }
})

test("generated output contains no timestamps", () => {
  const { jsonText, swiftText } = buildDesignTokens()
  const timestampPattern = /\b(?:19|20)\d{2}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/
  assert.equal(timestampPattern.test(jsonText), false)
  assert.equal(timestampPattern.test(swiftText), false)
  assert.equal(jsonText.toLowerCase().includes("timestamp"), false)
  assert.equal(swiftText.toLowerCase().includes("timestamp"), false)
  assert.equal(jsonText.toLowerCase().includes("generatedat"), false)
  assert.equal(swiftText.toLowerCase().includes("generatedat"), false)
})
