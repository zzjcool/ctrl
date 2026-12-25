import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const markedDir = path.join(repoRoot, "src/web/public/vendor/marked")
const markedFile = path.join(markedDir, "marked.esm.js")
const licenseFile = path.join(markedDir, "marked.LICENSE.txt")

const MARKED_VERSION = "18.4.0"
const MARKED_BYTES = 56542
const MARKED_SHA256 = "6f442739ddfb15f95ff4fa06f5f8f0c771c2955090b9512cd3895415fcb3215e"

function digest(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

test("the vendored marked is the published esm build byte for byte with only the trailing source-map line removed", () => {
  assert.ok(existsSync(markedFile), "src/web/public/vendor/marked/marked.esm.js is missing")
  const source = readFileSync(markedFile, "utf8")
  assert.equal(Buffer.byteLength(source), MARKED_BYTES)
  assert.equal(digest(markedFile), MARKED_SHA256)
  assert.match(source.slice(0, 200), new RegExp(`marked v${MARKED_VERSION.replace(/\./g, "\\.")}`))
  assert.equal(source.includes("sourceMappingURL"), false, "the dangling source-map comment is gone")
})

test("the vendored build imports nothing, so the browser loads it straight from the static server", () => {
  const source = readFileSync(markedFile, "utf8")
  assert.equal((source.match(/^import /gm) ?? []).length, 0)
  assert.equal((source.match(/export\{/g) ?? []).length, 1)
  assert.ok(source.includes(" as Marked"), "the esm build must export the Marked class by name")
})

test("marked is vendored because the server serves src/web/public and nothing bundles or resolves a bare specifier", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(server, /return fileURLToPath\(new URL\("\.\.\/web\/public", import\.meta\.url\)\)/)
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const installed = { ...manifest.dependencies, ...manifest.devDependencies }
  assert.equal(installed.marked, undefined, "marked is a file under src/web/public, never an installed dependency")
  const importer = readFileSync(path.join(repoRoot, "src/web/public/markdown.js"), "utf8")
  assert.match(importer, /from "\.\/vendor\/marked\/marked\.esm\.js"/)
})

test("the license travels with the vendored build", () => {
  const license = readFileSync(licenseFile, "utf8")
  assert.match(license, /MIT license/)
  assert.match(license, /MarkedJS/)
})
