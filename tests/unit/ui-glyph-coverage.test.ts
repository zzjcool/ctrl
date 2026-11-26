import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = "src/web/public"
const scannedExtensions = [".html", ".js", ".css"]

interface Span {
  from: number
  to: number
  why: string
}

const unreliable: Span[] = [
  { from: 0x1f000, to: 0x10ffff, why: "pictographs and every plane above them" },
  { from: 0x2300, to: 0x23ff, why: "miscellaneous technical, the block the square-box ctrl mark came from" },
  { from: 0xe000, to: 0xf8ff, why: "private use area, no shipped font covers it" },
]

const alwaysFine: Span[] = [
  { from: 0x4e00, to: 0x9fff, why: "cjk ideographs" },
  { from: 0x3000, to: 0x303f, why: "cjk punctuation" },
  { from: 0xff00, to: 0xffef, why: "fullwidth forms" },
]

const generalPunctuation: Span = { from: 0x2000, to: 0x206f, why: "general punctuation outside the per-code-point whitelist" }

const punctuationWhitelist = new Set([
  0x2013, 0x2014, 0x2018, 0x2019, 0x201a, 0x201c, 0x201d, 0x201e, 0x2022, 0x2026, 0x2039, 0x203a,
])

interface Acceptance {
  file: string
  code: number
  why: string
}

const accepted: Acceptance[] = [
  { file: "src/web/public/app.js", code: 0x1f512, why: "the system emoji font covers it on every target we ship to" },
]

const glyphNames: Record<number, string> = {
  0x2303: "UP ARROWHEAD",
  0x2304: "DOWN ARROWHEAD",
  0x230b: "RIGHT FLOOR",
  0x2318: "PLACE OF INTEREST SIGN",
  0x2325: "OPTION KEY",
  0x2326: "ERASE TO THE RIGHT",
  0x2327: "X IN A RECTANGLE BOX",
  0x2328: "KEYBOARD",
  0x232b: "ERASE TO THE LEFT",
  0x238b: "BROKEN CIRCLE WITH NORTHWEST ARROW",
  0x21e7: "UPWARDS WHITE ARROW",
  0x21ea: "UPWARDS WHITE ARROW FROM BAR",
  0x1f512: "LOCK",
  0x1f513: "OPEN LOCK",
}

interface Finding {
  file: string
  line: number
  column: number
  code: number
  char: string
  why: string
  written?: string
}

interface Escape {
  raw: string
  code: number
}

function within(code: number, span: Span): boolean {
  return code >= span.from && code <= span.to
}

function acceptancesFor(file: string, code: number): Acceptance | undefined {
  return accepted.find((entry) => entry.file === file && entry.code === code)
}

function rejectGlyph(file: string, code: number): string | undefined {
  if (code < 0x80) return undefined
  if (alwaysFine.some((span) => within(code, span))) return undefined
  const broken = unreliable.find((span) => within(code, span))
  if (broken && !acceptancesFor(file, code)) return broken.why
  if (within(code, generalPunctuation) && !punctuationWhitelist.has(code)) return generalPunctuation.why
  return undefined
}

function scan(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  text.split("\n").forEach((line, index) => {
    let column = 0
    for (const char of line) {
      column += 1
      const code = char.codePointAt(0) ?? 0
      const why = rejectGlyph(file, code)
      if (why) findings.push({ file, line: index + 1, column, code, char, why })
    }
  })
  return findings
}

const hexDigits = "0123456789abcdefABCDEF"

function isHexDigit(char: string): boolean {
  return hexDigits.includes(char)
}

function hexRun(chars: string[], from: number, most: number): number {
  let length = 0
  while (length < most && from + length < chars.length && isHexDigit(chars[from + length])) length += 1
  return length
}

function afterAnOddNumber(chars: string[], at: number): boolean {
  let run = 0
  for (let index = at - 1; index >= 0 && chars[index] === "\\"; index -= 1) run += 1
  return run % 2 === 1
}

function readEscape(chars: string[], at: number): Escape | undefined {
  if (chars[at] !== "\\") return undefined
  if (chars[at + 1] === "u" && chars[at + 2] === "{") {
    const run = hexRun(chars, at + 3, 6)
    if (run > 0 && chars[at + 3 + run] === "}") {
      const digits = chars.slice(at + 3, at + 3 + run).join("")
      return { raw: chars.slice(at, at + 4 + run).join(""), code: Number.parseInt(digits, 16) }
    }
    return undefined
  }
  if (chars[at + 1] === "u" && hexRun(chars, at + 2, 4) === 4) {
    const digits = chars.slice(at + 2, at + 6).join("")
    return { raw: chars.slice(at, at + 6).join(""), code: Number.parseInt(digits, 16) }
  }
  const run = hexRun(chars, at + 1, 6)
  if (run === 0) return undefined
  const digits = chars.slice(at + 1, at + 1 + run).join("")
  return { raw: chars.slice(at, at + 1 + run).join(""), code: Number.parseInt(digits, 16) }
}

function scanEscapes(file: string, text: string): Finding[] {
  const findings: Finding[] = []
  text.split("\n").forEach((line, index) => {
    const chars = Array.from(line)
    chars.forEach((char, at) => {
      if (char !== "\\") return
      if (afterAnOddNumber(chars, at)) return
      const escape = readEscape(chars, at)
      if (!escape) return
      if (escape.code > 0x10ffff) return
      const why = rejectGlyph(file, escape.code)
      if (!why) return
      findings.push({ file, line: index + 1, column: at + 1, code: escape.code, char: String.fromCodePoint(escape.code), why, written: escape.raw })
    })
  })
  return findings
}

function publicFiles(): string[] {
  const entries = readdirSync(path.join(repoRoot, publicDir), { recursive: true, encoding: "utf8" })
  return entries
    .filter((relative) => scannedExtensions.includes(path.extname(relative)))
    .map((relative) => `${publicDir}/${relative.split(path.sep).join("/")}`)
    .sort()
}

function glyphName(code: number): string {
  return glyphNames[code] ?? "<no name in the glyph table>"
}

function describe(finding: Finding): string {
  const hex = `U+${finding.code.toString(16).toUpperCase().padStart(4, "0")}`
  const spelling = finding.written === undefined ? ` ${JSON.stringify(finding.char)}` : `, written as the escape ${JSON.stringify(finding.written)}`
  return `${finding.file}:${finding.line}:${finding.column}: ${hex} ${glyphName(finding.code)}${spelling}, ${finding.why}`
}

test("the public web tree is scanned end to end", () => {
  const files = publicFiles()
  assert.ok(files.includes("src/web/public/index.html"), files.join(", "))
  assert.ok(files.includes("src/web/public/app.js"), files.join(", "))
  assert.ok(files.includes("src/web/public/styles.css"), files.join(", "))
})

test("every glyph shipped in the public web files is covered by the fonts we can rely on", () => {
  const findings = publicFiles().flatMap((file) => scan(file, readFileSync(path.join(repoRoot, file), "utf8")))
  assert.deepEqual(findings.map(describe), [])
})

test("no glyph sneaks in through an escape spelled out of ascii", () => {
  const findings = publicFiles().flatMap((file) => scanEscapes(file, readFileSync(path.join(repoRoot, file), "utf8")))
  assert.deepEqual(findings.map(describe), [])
})

test("an escape is read back into the code point it stands for", () => {
  const findings = scanEscapes(
    "src/web/public/sample.css",
    ['<p>', '.a::before { content: "\\2303" }', '.b::before { content: "\\002303" }', '.c::before { content: "\\230B" }', 'const plain = "\\u2303"', 'const braced = "\\u{2303}"', 'const mixed = "\\u230b"'].join("\n"),
  )
  assert.deepEqual(findings.map(describe), [
    'src/web/public/sample.css:2:24: U+2303 UP ARROWHEAD, written as the escape "\\\\2303", miscellaneous technical, the block the square-box ctrl mark came from',
    'src/web/public/sample.css:3:24: U+2303 UP ARROWHEAD, written as the escape "\\\\002303", miscellaneous technical, the block the square-box ctrl mark came from',
    'src/web/public/sample.css:4:24: U+230B RIGHT FLOOR, written as the escape "\\\\230B", miscellaneous technical, the block the square-box ctrl mark came from',
    'src/web/public/sample.css:5:16: U+2303 UP ARROWHEAD, written as the escape "\\\\u2303", miscellaneous technical, the block the square-box ctrl mark came from',
    'src/web/public/sample.css:6:17: U+2303 UP ARROWHEAD, written as the escape "\\\\u{2303}", miscellaneous technical, the block the square-box ctrl mark came from',
    'src/web/public/sample.css:7:16: U+230B RIGHT FLOOR, written as the escape "\\\\u230b", miscellaneous technical, the block the square-box ctrl mark came from',
  ])
})

test("a doubled backslash and an allowed escape stay quiet", () => {
  assert.deepEqual(
    scanEscapes(
      "src/web/public/sample.js",
      ['const shown = "\\\\u2303"', 'const pattern = /\\\\2303/', 'const allowed = "\\u005E"', 'const css = ".x::before { content: \\"\\\\2303\\" }"', 'const caret = "\\u{5E}"'].join("\n"),
    ),
    [],
  )
})

test("an escaped glyph obeys the same rules and the same per file acceptance", () => {
  assert.equal(scanEscapes("src/web/public/app.js", 'const lock = "\\u{1f512}"').length, 0)
  assert.equal(scanEscapes("src/web/public/app.js", 'const lock = "\\1f512"').length, 0)
  const blocked = scanEscapes("src/web/public/index.html", '.a::before { content: "\\2303" }')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0]?.written, "\\2303")
  assert.equal(blocked[0]?.code, 0x2303)
  assert.equal(blocked[0]?.why, rejectGlyph("src/web/public/index.html", 0x2303))
})

test("the guard sends ascii and the allowed blocks through untouched", () => {
  assert.equal(rejectGlyph("src/web/public/index.html", 0x005e), undefined)
  assert.equal(rejectGlyph("src/web/public/index.html", 0x0041), undefined)
  assert.equal(rejectGlyph("src/web/public/index.html", 0x4e2d), undefined)
  assert.equal(rejectGlyph("src/web/public/index.html", 0x3002), undefined)
  assert.equal(rejectGlyph("src/web/public/index.html", 0xff0c), undefined)
  for (const code of punctuationWhitelist) assert.equal(rejectGlyph("src/web/public/index.html", code), undefined, glyphName(code))
})

test("the guard names the technical symbols, the private use area and the pictographs", () => {
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x2303)), /miscellaneous technical/)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x2304)), /miscellaneous technical/)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0xe123)), /private use area/)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x1f512)), /pictographs/)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x1fae7)), /pictographs/)
})

test("general punctuation only gets through the per-code-point whitelist", () => {
  assert.equal(rejectGlyph("src/web/public/index.html", 0x2014), undefined)
  assert.equal(rejectGlyph("src/web/public/index.html", 0x2026), undefined)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x2011)), /general punctuation outside the per-code-point whitelist/)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x2065)), /general punctuation outside the per-code-point whitelist/)
})

test("an acceptance is pinned to one file and one code point", () => {
  assert.equal(rejectGlyph("src/web/public/app.js", 0x1f512), undefined)
  assert.match(String(rejectGlyph("src/web/public/index.html", 0x1f512)), /pictographs/)
})

test("a finding carries the path, the line, the code point and the name", () => {
  const findings = scan("src/web/public/sample.html", ['<p>plain</p>', '  <span class="mark">\u2303</span>', "<p>\u4e2d\u6587\u3002</p>"].join("\n"))
  assert.deepEqual(findings.map(describe), [
    'src/web/public/sample.html:2:22: U+2303 UP ARROWHEAD "\u2303", miscellaneous technical, the block the square-box ctrl mark came from',
  ])
})
