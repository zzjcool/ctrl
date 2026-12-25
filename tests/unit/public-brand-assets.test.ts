import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { isPublicPath } from "../../src/server/auth.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webRoot = path.join(repoRoot, "src/web/public")
const html = readFileSync(path.join(webRoot, "index.html"), "utf8")
const styles = readFileSync(path.join(webRoot, "styles.css"), "utf8")

const BRAND_ASSETS = ["/icon.svg", "/favicon.ico", "/favicon-32.png", "/apple-touch-icon.png", "/logo.svg", "/logo-dark.svg"]

function brandStyles(): string {
  const start = styles.indexOf(".side-brand {")
  assert.ok(start >= 0, "styles.css no longer carries the rail's brand block")
  const end = styles.indexOf(".bar-items {", start)
  assert.ok(end > start, "the rail's brand block no longer ends before .bar-items")
  return styles.slice(start, end)
}

test("the favicon and the rail's lockup answer before a session exists", () => {
  for (const href of BRAND_ASSETS) {
    assert.equal(
      isPublicPath(href),
      true,
      `${href} answers 401 without a session, so the unlock screen paints a broken image`,
    )
    assert.ok(existsSync(path.join(webRoot, href)), `${href} is listed in PUBLIC_PATHS but no file answers it`)
  }
})

test("the .ico favicon wraps the shipped 32px png for browsers that ask for /favicon.ico", () => {
  const ico = readFileSync(path.join(webRoot, "favicon.ico"))
  const png = readFileSync(path.join(webRoot, "favicon-32.png"))
  assert.equal(ico.readUInt16LE(0), 0, "the icon directory starts with its reserved field")
  assert.equal(ico.readUInt16LE(2), 1, "the file carries one icon")
  assert.equal(ico.readUInt16LE(4), 1)
  assert.equal(ico[6], 32, "the icon declares its 32px width")
  assert.equal(ico[7], 32, "and its 32px height")
  assert.equal(ico[8], 0)
  assert.equal(ico[9], 0)
  assert.equal(ico.readUInt16LE(10), 1)
  assert.equal(ico.readUInt16LE(12), 32, "the entry carries a 32-bit raster")
  assert.equal(ico.readUInt32LE(14), png.length, "the directory records the PNG payload size")
  assert.equal(ico.readUInt32LE(18), 22, "the payload follows the 6-byte header and 16-byte entry")
  assert.equal(ico.subarray(22).equals(png), true, "the ICO payload is the shipped favicon-32.png")
})

test("index.html links the icon set and carries both lockups inline for status colouring", () => {
  for (const href of ["/icon.svg", "/favicon-32.png", "/apple-touch-icon.png"]) {
    assert.ok(html.includes(`href="${href}"`), `index.html links no icon at ${href}`)
  }
  assert.equal(html.includes('<img class="side-logo'), false, "the lockups are inline so the face mouth can take the status token")
  assert.match(html, /<svg class="side-logo" viewBox="0 0 1220 512" width="1220" height="512" aria-hidden="true" focusable="false">/)
  assert.match(html, /<svg class="side-logo side-logo-night" viewBox="0 0 1220 512" width="1220" height="512" aria-hidden="true" focusable="false">/)
  assert.match(html, /<svg class="side-logo-mark" viewBox="0 0 512 512" width="512" height="512" aria-hidden="true" focusable="false">/)
  for (const svg of html.matchAll(/<svg class="side-logo[^>]*>([\s\S]*?)<\/svg>/g)) {
    assert.match(svg[0], /class="face-mouth-glow"/, "every inline face carries the token-coloured mouth")
    assert.match(svg[0], /class="face-mouth"/, "every inline face carries the token-coloured mouth")
  }
  assert.match(
    html,
    /<p class="side-brand" role="img" aria-label="ctrl">/,
    "the brand carries its name once, on the wrapper, so a hidden swap image cannot leave it unnamed",
  )
})

test("the two lockups are one drawing with two wordmark inks", () => {
  const day = readFileSync(path.join(webRoot, "logo.svg"), "utf8")
  const night = readFileSync(path.join(webRoot, "logo-dark.svg"), "utf8")
  assert.notEqual(day, night, "the dark lockup is the day one, so its wordmark disappears on a dark rail")
  assert.equal(
    day.split("#1E2327").join("#EAEEF1"),
    night,
    "the lockups drifted apart beyond the wordmark's ink, so the two themes paint two different marks",
  )
})

test("exactly one lockup paints in each of the four theme paths", () => {
  const brand = brandStyles()
  assert.match(brand, /\.side-logo \{[^}]*height: 32px;/)
  assert.match(brand, /\.side-logo-night \{[^}]*display: none;/, "a light theme must hide the dark lockup")
  assert.match(
    brand,
    /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \.side-logo \{\s*display: none;\s*\}\s*:root:not\(\[data-theme="light"\]\) \.side-logo-night \{\s*display: block;\s*\}\s*\}/,
    "with no explicit theme, hiding the day lockup and painting the night one are one rule: hide only one and both paint",
  )
  assert.match(brand, /:root\[data-theme="dark"\] \.side-logo \{\s*display: none;\s*\}/)
  assert.match(brand, /:root\[data-theme="dark"\] \.side-logo-night \{\s*display: block;\s*\}/)
  assert.ok(
    !brand.includes(':root[data-theme="light"]'),
    "a pinned light theme is the base block, so it needs no rule of its own",
  )
})
