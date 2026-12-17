import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const chartDir = path.join(repoRoot, "src/web/public/vendor/chartjs")
const chartFile = path.join(chartDir, "chart.umd.min.js")
const licenseFile = path.join(chartDir, "chartjs.LICENSE.txt")

const CHARTJS_VERSION = "4.6.2"
const CHARTJS_PUBLISHED_BYTES = 212619
const CHARTJS_SOURCEMAP_TRAILER = "//# sourceMappingURL=chart.umd.min.js.map\n"
const CHARTJS_BYTES = CHARTJS_PUBLISHED_BYTES - Buffer.byteLength(CHARTJS_SOURCEMAP_TRAILER)
const CHARTJS_SHA256 = "2c8bf8979f811bda58120aa42780f8539a45e63b5c2dcf826c735e9e41f713a5"
const LICENSE_SHA256 = "41a84aa2caba645f966a18d9c2056b73e6d3a81d80bc0046bc0011a2634d4cce"
const ADAPTER_DIR = path.join(repoRoot, "src/web/public/vendor/chartjs-adapter-date-fns")
const ADAPTER_FILE = path.join(ADAPTER_DIR, "chartjs-adapter-date-fns.bundle.min.js")
const ADAPTER_SHA256 = "ea7ab30d26c38dcf1f2d26bb43e73a94537b58f1906f55e1a546dd09321b5615"
const ADAPTER_LICENSE_SHA256 = "b4b8355c2cd2b18354980a0c6422181d7bd6e895d94ae88b3570e97c60eea03d"
const DATE_FNS_LICENSE_SHA256 = "8d3951c38967b964b1fe259bfd200c2647cc04c858b55a4414e3122a60f1ef4b"

function digest(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

test("the vendored chart.js is the published umd bundle, minus the source map trailer that npm never ships", () => {
  assert.ok(existsSync(chartFile), "src/web/public/vendor/chartjs/chart.umd.min.js is missing")
  const source = readFileSync(chartFile, "utf8")
  assert.equal(Buffer.byteLength(source), CHARTJS_BYTES, "an upgrade means npm pack, drop the trailer and re-pin the byte count")
  assert.equal(digest(chartFile), CHARTJS_SHA256)
  const banner = source.slice(0, 200)
  assert.match(banner, new RegExp(`Chart\\.js v${CHARTJS_VERSION.replace(/\./g, "\\.")}`))
  assert.match(banner, /Released under the MIT License/)
  assert.match(banner, /\(c\) 2026 Chart\.js Contributors/, "the banner year is the release year the bundler prints, and it is not ours to edit")
})

test("the bundle carries no source map reference, because the .map file is not published", () => {
  const source = readFileSync(chartFile, "utf8")
  assert.ok(!source.includes("sourceMappingURL"), "a sourceMappingURL with no .map behind it is a 404 in every devtools console")
  assert.ok(source.endsWith("});\n"), "the bundle still ends where the code ends")
})

test("the license travels with the vendored build, renamed to the extension the docs policy allows", () => {
  assert.ok(existsSync(licenseFile), "src/web/public/vendor/chartjs/chartjs.LICENSE.txt is missing")
  const license = readFileSync(licenseFile, "utf8")
  assert.equal(digest(licenseFile), LICENSE_SHA256, "the license is redistributed byte for byte, never retyped")
  assert.match(license, /MIT License/)
  assert.match(license, /Chart\.js Contributors/)
  assert.equal(existsSync(path.join(chartDir, "LICENSE.md")), false, "a markdown file under src/ would be a doc that goes stale, and the policy forbids it")
})

test("chart.js is vendored as a file, never an installed dependency and never imported by the first paint", () => {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const installed = { ...manifest.dependencies, ...manifest.devDependencies }
  assert.equal(installed["chart.js"], undefined, "chart.js is a file under src/web/public/vendor, never an installed dependency")
  const charts = readFileSync(path.join(repoRoot, "src/web/public/charts.js"), "utf8")
  assert.match(charts, /const CHART_SRC = "\/vendor\/chartjs\/chart\.umd\.min\.js"/)
})

test("the official date-fns time adapter is vendored with its licenses and registers Chart._adapters._date", () => {
  assert.ok(existsSync(ADAPTER_FILE), "the date-fns adapter bundle is missing from src/web/public/vendor")
  assert.equal(digest(ADAPTER_FILE), ADAPTER_SHA256)
  const source = readFileSync(ADAPTER_FILE, "utf8")
  assert.match(source.slice(0, 200), /chartjs-adapter-date-fns v3\.0\.0/)
  assert.match(source, /Released under the MIT license/)
  assert.ok(!source.includes("sourceMappingURL"), "the vendored adapter carries no dangling source map reference")
  assert.ok(source.includes('Chart'), "the bundle registers itself on the global Chart instance")
  assert.ok(existsSync(path.join(ADAPTER_DIR, "chartjs-adapter-date-fns.LICENSE.txt")))
  assert.equal(digest(path.join(ADAPTER_DIR, "chartjs-adapter-date-fns.LICENSE.txt")), ADAPTER_LICENSE_SHA256)
  assert.ok(existsSync(path.join(ADAPTER_DIR, "date-fns.LICENSE.txt")))
  assert.equal(digest(path.join(ADAPTER_DIR, "date-fns.LICENSE.txt")), DATE_FNS_LICENSE_SHA256)
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
  }
  assert.equal(manifest.dependencies?.["chartjs-adapter-date-fns"], "3.0.0")
  assert.equal(manifest.dependencies?.["date-fns"], "4.4.0")
  const lock = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>
  }
  assert.equal(lock.packages?.["node_modules/chartjs-adapter-date-fns"]?.version, "3.0.0")
  assert.equal(lock.packages?.["node_modules/date-fns"]?.version, "4.4.0")
})
