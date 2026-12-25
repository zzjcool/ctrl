import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("build-web defers hidden-page CSS into deferred.css and keeps first-screen styles in critical-css", () => {
  const out = mkdtempSync(path.join(tmpdir(), "ctrl-build-web-css-"))
  try {
    const built = spawnSync(process.execPath, ["scripts/build-web.mjs"], {
      cwd: repoRoot,
      env: { ...process.env, CTRL_BUILD_OUTDIR: out },
      encoding: "utf8",
      timeout: 60_000,
    })
    assert.equal(built.status, 0, `build-web failed: ${built.stderr}`)
    const publicDir = path.join(out, "web", "public")
    const html = readFileSync(path.join(publicDir, "index.html"), "utf8")
    const deferred = readFileSync(path.join(publicDir, "deferred.css"), "utf8")
    const criticalMatch = /<style id="critical-css">\n([\s\S]*?)\n<\/style>/.exec(html)
    assert.ok(criticalMatch, "the built page carries one inline critical stylesheet")
    const critical = criticalMatch[1]
    const deferredSheets: Array<[string, string]> = [
      ["settings.css", ".settings-search {"],
      ["model-providers.css", ".settings-providers {"],
      ["triggers.css", ".triggers-toolbar {"],
      ["focus-deck.css", ".focus-deck-headline {"],
    ]
    for (const [file, marker] of deferredSheets) {
      assert.ok(deferred.includes(marker), `${file} must land in deferred.css`)
      assert.equal(critical.includes(marker), false, `${file} must leave critical-css`)
      assert.equal(html.includes(`href="/${file}"`), false, `${file} must not stay a render-blocking stylesheet link`)
    }
    const criticalMarkers = [
      ".timeline.is-booting {",
      ".side-logo {",
      ".jump-pill {",
      ".composer-field {",
      ".load-state {",
      ".boot-skeleton",
      ".row-body {",
      ".page.has-work {",
    ]
    for (const marker of criticalMarkers) {
      assert.ok(critical.includes(marker), `first-screen style ${marker} must stay in critical-css`)
    }
    assert.match(html, /<link rel="stylesheet" href="\/deferred\.css\?v=[0-9a-f]+" media="print" onload="this\.media='all'">/, "deferred CSS loads without blocking first paint")
    assert.match(html, /<noscript><link rel="stylesheet" href="\/deferred\.css\?v=[0-9a-f]+"><\/noscript>/, "deferred CSS still applies without JavaScript")
  } finally {
    rmTreeSync(out)
  }
})
