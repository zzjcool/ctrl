import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

test("build-web splits shell deferred CSS and per-view CSS bundles and keeps first-screen styles in critical-css", () => {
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
    const shellSheets: Array<[string, string]> = [
      ["focus-question.css", ".focus-detail-questions {"],
      ["focus-search.css", ".focus-search {"],
      ["focus-stats.css", ".focus-stats-tip {"],
      ["preview.css", ".preview-panel-body > .is-leaving {"],
      ["revamp.css", "--rv-hover:"],
      ["build-notice.css", ".build-banner {"],
      ["focus-skeleton.css", ".focus-skeleton-workers"],
    ]
    for (const [file, marker] of shellSheets) {
      assert.ok(deferred.includes(marker), `${file} must land in shell deferred.css`)
      assert.equal(critical.includes(marker), false, `${file} must leave critical-css`)
    }
    for (const marker of [".sheet {", ".sheet-grip {"]) assert.equal(deferred.includes(marker), false, `${marker} must not wait in deferred.css`)
    const viewBundles: Array<[string, string, string]> = [
      ["view-work.css", "work.css", ".work {"],
      ["view-work.css", "memory.css", ".memory-note {"],
      ["view-work.css", "settings.css", ".settings-search {"],
      ["view-work.css", "model-providers.css", ".settings-providers {"],
      ["view-work.css", "triggers.css", ".triggers-toolbar {"],
      ["view-focus.css", "focus-deck.css", ".focus-deck-headline {"],
      ["view-focus.css", "focus-agent.css", ".focus-agent {"],
      ["view-focus.css", "role-focuses.css", ".role-recent {"],
      ["view-focus.css", "agent-tree.css", ".worker-branch {"],
      ["view-observe.css", "observe-cost.css", ".observe-cost-chart-host {"],
      ["view-observe.css", "observe-refresh.css", ".observe-refresh-label {"],
    ]
    const bundleSource = new Map<string, string>()
    for (const [bundle, file, marker] of viewBundles) {
      const body = bundleSource.get(bundle) ?? readFileSync(path.join(publicDir, bundle), "utf8")
      bundleSource.set(bundle, body)
      assert.ok(body.includes(marker), `${file} must land in ${bundle}`)
      assert.equal(critical.includes(marker), false, `${file} must leave critical-css`)
      assert.equal(deferred.includes(marker), false, `${file} must leave shell deferred.css`)
      assert.equal(html.includes(`href="/${file}"`), false, `${file} must not stay a render-blocking stylesheet link`)
      assert.equal(html.includes(`href="/${bundle}"`), false, `${bundle} is injected by view-css.js, not linked by index.html`)
    }
    for (const bundle of ["view-focus.css", "view-work.css", "view-observe.css"]) {
      assert.ok(existsSync(path.join(publicDir, `${bundle}.br`)), `${bundle} must pass through brotli compression`)
      assert.ok(existsSync(path.join(publicDir, `${bundle}.gz`)), `${bundle} must pass through gzip compression`)
    }
    const criticalMarkers = [
      ".sheet {", ".sheet-grip {", '.aside[data-view="work"] .work-head {',
      ".timeline.is-booting {", ".side-logo {", ".jump-pill {",
      ".composer-field {", ".load-state {", ".boot-skeleton", ".row-body {",
      ".page.has-work {", ".timeline .sep {", ".rv-hint-btn {",
      ".rv-code-copy {", '.focus-item[data-notice-count][data-card="large"] {',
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

test("build-web ships only the three used font faces and preloads the 400 and 600 sans faces", () => {
  const out = mkdtempSync(path.join(tmpdir(), "ctrl-build-web-fonts-"))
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
    const critical = /<style id="critical-css">\n([\s\S]*?)\n<\/style>/.exec(html)?.[1] ?? ""
    const fontFiles = readdirSync(path.join(publicDir, "vendor", "fonts"))
      .filter((name) => name.endsWith(".woff2"))
      .sort()
    assert.deepEqual(fontFiles, ["geist-mono-400.woff2", "geist-sans-400.woff2", "geist-sans-600.woff2"])
    const sourceStyles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
    assert.equal((sourceStyles.match(/@font-face\s*\{/g) ?? []).length, 3, "only the three shipped faces keep @font-face blocks")
    for (const gone of ["geist-sans-500.woff2", "geist-sans-700.woff2", "geist-mono-500.woff2"]) {
      assert.equal(sourceStyles.includes(gone), false, `${gone} must not stay in styles.css`)
      assert.equal(critical.includes(gone), false, `${gone} must not stay in critical-css`)
    }
    const preloads = [...html.matchAll(/<link rel="preload" as="font" type="font\/woff2" href="([^"]+)" crossorigin>/g)].map((match) => match[1].split("?")[0])
    assert.deepEqual(preloads, ["/vendor/fonts/geist-sans-400.woff2", "/vendor/fonts/geist-sans-600.woff2"], "only the 400 and 600 sans faces preload")
  } finally {
    rmTreeSync(out)
  }
})
