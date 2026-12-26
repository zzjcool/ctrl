import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const CSS_SOURCE = "src/web/public/styles.css"
const PALETTES_SOURCE = "src/web/public/palettes.css"
const JSON_TARGET = "apple/Contracts/design-tokens.json"
const SWIFT_TARGET = "apple/Sources/CtrlKit/DesignTokens.swift"

const COLOR_TOKEN_KEYS = [
  "bg",
  "surface",
  "panel",
  "panel-2",
  "surface-soft",
  "card-bg",
  "card-bg-hover",
  "bg-soft",
  "fg",
  "fg-body",
  "fg-dim",
  "fg-muted",
  "fg-mute",
  "fg-faint",
  "line",
  "line-strong",
  "stroke-control",
  "stroke-control-disabled",
  "ok",
  "ok-line",
  "fail",
  "fail-line",
  "danger",
  "warn",
  "conn-ok",
  "conn-warn",
  "conn-down",
  "code-bg",
  "accent",
  "accent-soft",
  "scrim",
  "on-accent",
  "shadow-overlay",
  "chart-bar",
  "chart-bar-strong",
  "chart-accent",
  "chart-grid",
  "chart-axis",
  "series-1",
  "series-2",
  "series-3",
  "series-4",
  "series-5",
  "series-6",
  "swatch-candy",
  "swatch-terracotta",
  "swatch-forest",
  "swatch-dusk",
]

const PALETTE_NAMES = ["terracotta", "forest", "dusk"]
const RADIUS_KEYS = ["xs", "sm", "md", "lg", "xl", "sheet"]
const TYPOGRAPHY_KEYS = ["title", "body", "read", "small", "micro"]
const MOTION_TOKENS = [
  ["fastMs", "--motion-fast"],
  ["baseMs", "--motion-base"],
  ["slowMs", "--motion-slow"],
  ["pulseMs", "--motion-pulse"],
  ["spinMs", "--motion-spin"],
  ["inkMs", "--motion-ink"],
]

function stripCssComments(css) {
  let output = ""
  let index = 0
  while (index < css.length) {
    const char = css[index]
    if (char === '"' || char === "'") {
      const quote = char
      output += char
      index += 1
      while (index < css.length) {
        const inner = css[index]
        output += inner
        index += 1
        if (inner === "\\") {
          if (index < css.length) {
            output += css[index]
            index += 1
          }
        } else if (inner === quote) {
          break
        }
      }
      continue
    }
    if (char === "/" && css[index + 1] === "*") {
      index += 2
      while (index < css.length && !(css[index] === "*" && css[index + 1] === "/")) {
        index += 1
      }
      index += 2
      continue
    }
    output += char
    index += 1
  }
  return output
}

function findMatchingBrace(css, openIndex, endIndex) {
  let depth = 0
  let index = openIndex
  while (index < endIndex) {
    const char = css[index]
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      while (index < endIndex) {
        const inner = css[index]
        index += 1
        if (inner === "\\") {
          index += 1
        } else if (inner === quote) {
          break
        }
      }
      continue
    }
    if (char === "{") {
      depth += 1
    } else if (char === "}") {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  throw new Error(`Unbalanced CSS block near offset ${openIndex}`)
}

function parseCssRules(css) {
  const clean = stripCssComments(css)
  const rules = []

  function parseSegment(start, end, media) {
    let index = start
    while (index < end) {
      while (index < end && /\s/.test(clean[index])) index += 1
      if (index >= end) break
      if (clean[index] === "@") {
        const preludeStart = index
        index += 1
        while (index < end) {
          const char = clean[index]
          if (char === '"' || char === "'") {
            const quote = char
            index += 1
            while (index < end) {
              if (clean[index] === "\\") {
                index += 2
              } else if (clean[index] === quote) {
                index += 1
                break
              } else {
                index += 1
              }
            }
            continue
          }
          if (char === ";" || char === "{") break
          index += 1
        }
        if (index >= end) break
        if (clean[index] === ";") {
          index += 1
          continue
        }
        const prelude = clean.slice(preludeStart, index).trim()
        const close = findMatchingBrace(clean, index, end)
        if (/^@media\b/i.test(prelude)) {
          parseSegment(index + 1, close, [...media, prelude])
        }
        index = close + 1
        continue
      }
      const selectorStart = index
      while (index < end && clean[index] !== "{") {
        const char = clean[index]
        if (char === '"' || char === "'") {
          const quote = char
          index += 1
          while (index < end) {
            if (clean[index] === "\\") {
              index += 2
            } else if (clean[index] === quote) {
              index += 1
              break
            } else {
              index += 1
            }
          }
          continue
        }
        index += 1
      }
      if (index >= end) break
      const selector = clean.slice(selectorStart, index).trim().replace(/\s+/g, " ")
      const close = findMatchingBrace(clean, index, end)
      rules.push({ selector, media, body: clean.slice(index + 1, close) })
      index = close + 1
    }
  }

  parseSegment(0, clean.length, [])
  return rules
}

function parseDeclarations(body) {
  const declarations = []
  let start = 0
  let index = 0
  while (index <= body.length) {
    const char = body[index]
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      while (index < body.length) {
        if (body[index] === "\\") {
          index += 2
        } else if (body[index] === quote) {
          index += 1
          break
        } else {
          index += 1
        }
      }
      continue
    }
    if (index === body.length || char === ";") {
      const chunk = body.slice(start, index).trim()
      if (chunk.includes(":")) {
        const colon = chunk.indexOf(":")
        const name = chunk.slice(0, colon).trim()
        const value = chunk.slice(colon + 1).trim()
        if (name.startsWith("--")) declarations.push([name, value])
      }
      start = index + 1
    }
    index += 1
  }
  return declarations
}

function isDarkPreference(media) {
  return media.some(
    (entry) => /^@media\b/i.test(entry) && /prefers-color-scheme\s*:\s*dark/i.test(entry),
  )
}

function extractStylesTokens(css) {
  const light = {}
  const dark = {}
  for (const rule of parseCssRules(css)) {
    const declarations = parseDeclarations(rule.body)
    if (rule.selector === ":root" && rule.media.length === 0) {
      for (const [name, value] of declarations) light[name] = value
      continue
    }
    if (
      isDarkPreference(rule.media) &&
      rule.selector === ':root:not([data-theme="light"])'
    ) {
      for (const [name, value] of declarations) dark[name] = value
      continue
    }
    if (rule.selector === ':root[data-theme="dark"]' && rule.media.length === 0) {
      for (const [name, value] of declarations) dark[name] = value
    }
  }
  return { light, dark }
}

function extractPaletteTokens(css) {
  const palettes = {}
  for (const rule of parseCssRules(css)) {
    const match = /^:root\[data-palette="([^"]+)"\](.*)$/.exec(rule.selector)
    if (!match) continue
    const [, name, suffix] = match
    const declarations = parseDeclarations(rule.body)
    if (!palettes[name]) palettes[name] = { light: {}, dark: {} }
    if (suffix === "" && rule.media.length === 0) {
      for (const [prop, value] of declarations) palettes[name].light[prop] = value
      continue
    }
    if (
      suffix === ':not([data-theme="light"])' &&
      isDarkPreference(rule.media)
    ) {
      for (const [prop, value] of declarations) palettes[name].dark[prop] = value
      continue
    }
    if (
      suffix === '[data-theme="dark"]' &&
      rule.media.length === 0
    ) {
      for (const [prop, value] of declarations) palettes[name].dark[prop] = value
    }
  }
  return palettes
}

function resolveCssValue(name, props, stack) {
  const raw = props[name]
  if (typeof raw !== "string") throw new Error(`Missing CSS custom property ${name}`)
  if (stack.includes(name) && stack[stack.length - 1] !== name) {
    throw new Error(`Circular CSS variable reference: ${[...stack, name].join(" -> ")}`)
  }
  const resolved = raw.replace(
    /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g,
    (match, reference, fallback) => {
      if (!Object.hasOwn(props, reference)) {
        if (fallback !== undefined) return resolveCssText(fallback.trim(), props, stack)
        throw new Error(`Unresolved CSS variable ${reference} in ${name}`)
      }
      if (stack.includes(reference)) {
        throw new Error(`Circular CSS variable reference: ${[...stack, reference].join(" -> ")}`)
      }
      return resolveCssValue(reference, props, [...stack, reference])
    },
  )
  return resolved.trim()
}

function resolveCssText(value, props, stack) {
  return value
    .replace(
      /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g,
      (match, reference, fallback) => {
        if (!Object.hasOwn(props, reference)) {
          if (fallback !== undefined) return resolveCssText(fallback.trim(), props, stack)
          throw new Error(`Unresolved CSS variable ${reference}`)
        }
        if (stack.includes(reference)) {
          throw new Error(`Circular CSS variable reference: ${[...stack, reference].join(" -> ")}`)
        }
        return resolveCssValue(reference, props, [...stack, reference])
      },
    )
    .trim()
}

function resolveTheme(rawProps) {
  const theme = {}
  for (const key of COLOR_TOKEN_KEYS) {
    const cssName = `--${key}`
    if (!Object.hasOwn(rawProps, cssName)) {
      throw new Error(`Missing color token ${cssName}`)
    }
    const value = resolveCssValue(cssName, rawProps, [cssName])
    if (!value) throw new Error(`Empty color token ${cssName}`)
    if (value.includes("var(")) throw new Error(`Unresolved color token ${cssName}: ${value}`)
    theme[key] = value
  }
  return theme
}

function parsePxToken(value, name) {
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim())
  if (!match) throw new Error(`Expected px value for ${name}, got ${value}`)
  const number = Number(match[1])
  if (!Number.isInteger(number)) throw new Error(`Expected integer px value for ${name}, got ${value}`)
  return number
}

function parseDurationToken(value, name) {
  const match = /^(-?\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim())
  if (!match) throw new Error(`Expected duration for ${name}, got ${value}`)
  const number = Number(match[1])
  const milliseconds = match[2] === "s" ? number * 1000 : number
  if (!Number.isInteger(milliseconds)) {
    throw new Error(`Expected integer millisecond duration for ${name}, got ${value}`)
  }
  return milliseconds
}

function extractLayoutTokens(lightProps) {
  const read = (name) => {
    if (!Object.hasOwn(lightProps, name)) throw new Error(`Missing layout token ${name}`)
    return lightProps[name]
  }
  const spacing = {}
  for (let step = 1; step <= 8; step += 1) {
    spacing[String(step)] = parsePxToken(read(`--space-${step}`), `--space-${step}`)
  }
  const radius = {}
  for (const key of RADIUS_KEYS) {
    radius[key] = parsePxToken(read(`--radius-${key}`), `--radius-${key}`)
  }
  const typography = {}
  for (const key of TYPOGRAPHY_KEYS) {
    typography[key] = parsePxToken(read(`--text-${key}`), `--text-${key}`)
  }
  const motion = {}
  for (const [key, name] of MOTION_TOKENS) {
    motion[key] = parseDurationToken(read(name), name)
  }
  const easing = {
    out: read("--ease-out").trim(),
    soft: read("--ease-soft").trim(),
  }
  return { spacing, radius, typography, motion, easing }
}

function swiftLiteral(value) {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}"`
}

function swiftDictionaryLines(entries, indent, valueFormatter = swiftLiteral) {
  const lines = []
  for (const [key, value] of entries) {
    lines.push(`${indent}${swiftLiteral(key)}: ${valueFormatter(value)}`)
  }
  return lines
}

function swiftStringDictionary(propertyName, entries, indent = "    ") {
  const body = swiftDictionaryLines(entries, `${indent}    `).join(",\n")
  return `${indent}public static let ${propertyName}: [String: String] = [\n${body}\n${indent}]`
}

function swiftIntDictionary(propertyName, entries, indent = "    ") {
  const body = swiftDictionaryLines(entries, `${indent}    `, (value) => String(value)).join(",\n")
  return `${indent}public static let ${propertyName}: [String: Int] = [\n${body}\n${indent}]`
}

function swiftPaletteThemes(themes, indent = "    ") {
  const innerIndent = `${indent}    `
  const modeIndent = `${innerIndent}    `
  const tokenIndent = `${modeIndent}    `
  const paletteLines = []
  for (const paletteName of ["candy", ...PALETTE_NAMES]) {
    const palette = themes[paletteName]
    const modeLines = []
    for (const mode of ["light", "dark"]) {
      const body = swiftDictionaryLines(
        COLOR_TOKEN_KEYS.map((key) => [key, palette[mode][key]]),
        tokenIndent,
      ).join(",\n")
      modeLines.push(`${modeIndent}${swiftLiteral(mode)}: [\n${body}\n${modeIndent}]`)
    }
    paletteLines.push(
      `${innerIndent}${swiftLiteral(paletteName)}: [\n${modeLines.join(",\n")}\n${innerIndent}]`,
    )
  }
  return `${indent}public static let paletteThemes: [String: [String: [String: String]]] = [\n${paletteLines.join(",\n")}\n${indent}]`
}

function buildSwiftText(tokens) {
  const sections = []
  sections.push(swiftStringDictionary("light", COLOR_TOKEN_KEYS.map((key) => [key, tokens.themes.candy.light[key]])))
  sections.push(swiftStringDictionary("dark", COLOR_TOKEN_KEYS.map((key) => [key, tokens.themes.candy.dark[key]])))
  sections.push(swiftPaletteThemes(tokens.themes))
  sections.push(swiftIntDictionary("spacing", Object.entries(tokens.spacing)))
  sections.push(swiftIntDictionary("radius", Object.entries(tokens.radius)))
  sections.push(swiftIntDictionary("typography", Object.entries(tokens.typography)))
  sections.push(swiftIntDictionary("motion", Object.entries(tokens.motion)))
  sections.push(swiftStringDictionary("easing", Object.entries(tokens.easing)))
  sections.push(
    [
      "    public static func theme(palette: String = \"candy\", dark: Bool = false) -> [String: String] {",
      "        let mode = dark ? \"dark\" : \"light\"",
      "        if palette == \"candy\" {",
      "            return dark ? Self.dark : Self.light",
      "        }",
      "        if let themes = Self.paletteThemes[palette], let selected = themes[mode] {",
      "            return selected",
      "        }",
      "        return dark ? Self.dark : Self.light",
      "    }",
    ].join("\n"),
  )
  return `import Foundation\n\npublic enum CtrlDesignTokens {\n${sections.join("\n\n")}\n}\n`
}

export function buildDesignTokens() {
  const stylesCss = readFileSync(path.join(REPO_ROOT, CSS_SOURCE), "utf8")
  const palettesCss = readFileSync(path.join(REPO_ROOT, PALETTES_SOURCE), "utf8")
  const styles = extractStylesTokens(stylesCss)
  const palettes = extractPaletteTokens(palettesCss)
  for (const paletteName of PALETTE_NAMES) {
    if (!palettes[paletteName]) throw new Error(`Missing palette ${paletteName}`)
  }
  const candyLightRaw = { ...styles.light }
  const candyDarkRaw = { ...styles.light, ...styles.dark }
  const themes = {
    candy: {
      light: resolveTheme(candyLightRaw),
      dark: resolveTheme(candyDarkRaw),
    },
  }
  for (const paletteName of PALETTE_NAMES) {
    const palette = palettes[paletteName]
    const lightRaw = { ...candyLightRaw, ...palette.light }
    const darkRaw = { ...candyDarkRaw, ...palette.light, ...palette.dark }
    themes[paletteName] = {
      light: resolveTheme(lightRaw),
      dark: resolveTheme(darkRaw),
    }
  }
  const { spacing, radius, typography, motion, easing } = extractLayoutTokens(styles.light)
  const document = {
    version: 1,
    source: {
      css: CSS_SOURCE,
      palettes: PALETTES_SOURCE,
    },
    themes,
    spacing,
    radius,
    typography,
    motion,
    easing,
  }
  const jsonText = `${JSON.stringify(document, null, 2)}\n`
  const swiftText = buildSwiftText(document)
  return { jsonText, swiftText }
}

function validateCommitted(jsonText, swiftText) {
  const committedJson = readFileSync(path.join(REPO_ROOT, JSON_TARGET), "utf8")
  const committedSwift = readFileSync(path.join(REPO_ROOT, SWIFT_TARGET), "utf8")
  if (committedJson !== jsonText) {
    throw new Error(`${JSON_TARGET} is out of date; run with --write`)
  }
  if (committedSwift !== swiftText) {
    throw new Error(`${SWIFT_TARGET} is out of date; run with --write`)
  }
}

function runCli(args) {
  const { jsonText, swiftText } = buildDesignTokens()
  if (args.includes("--write")) {
    const jsonPath = path.join(REPO_ROOT, JSON_TARGET)
    const swiftPath = path.join(REPO_ROOT, SWIFT_TARGET)
    mkdirSync(path.dirname(jsonPath), { recursive: true })
    mkdirSync(path.dirname(swiftPath), { recursive: true })
    writeFileSync(jsonPath, jsonText)
    writeFileSync(swiftPath, swiftText)
    process.stdout.write(`${JSON_TARGET}\n${SWIFT_TARGET}\n`)
    return
  }
  validateCommitted(jsonText, swiftText)
  process.stdout.write(jsonText)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
