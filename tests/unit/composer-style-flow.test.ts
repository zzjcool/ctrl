import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const publicFile = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../src/web/public/${name}`, import.meta.url)), "utf8")

test("attachments keep the old in-flow strip style and paste uses the same card", () => {
  const attachCss = publicFile("attach.css")
  const composerCss = publicFile("composer.css")
  const stylesCss = publicFile("styles.css")
  const indexHtml = publicFile("index.html")
  const strip = /\.composer-attach \{([^}]+)\}/.exec(attachCss)?.[1] ?? ""
  for (const rule of ["display: flex", "flex-wrap: wrap", "align-items: stretch", "gap: var(--space-2)", "min-width: 0", "margin: 0 0 var(--space-2)"]) {
    assert.ok(strip.includes(rule), `strip keeps ${rule}`)
  }
  for (const floating of ["position:", "z-index", "max-height", "pointer-events", "background", "border", "box-shadow"]) {
    assert.equal(strip.includes(floating), false, `strip is not a floating tray (${floating})`)
  }
  const mobile = /@media \(max-width: 620px\) \{[\s\S]*?\n\}/.exec(attachCss)?.[0] ?? ""
  for (const rule of ["flex-wrap: nowrap", "overflow-x: auto", "overflow-y: hidden", "padding-bottom: var(--space-1)", "scrollbar-width: none"]) {
    assert.ok(mobile.includes(rule), `phone strip keeps ${rule}`)
  }
  const chip = /\.composer-chip \{([^}]+)\}/.exec(attachCss)?.[1] ?? ""
  for (const rule of ["display: inline-flex", "width: 240px", "max-width: 100%", "border-radius: var(--radius-sm)", "background: var(--card-bg)"]) {
    assert.ok(chip.includes(rule), `chip keeps ${rule}`)
  }
  assert.equal(attachCss.includes(".composer-chip-paste"), false, "paste has no special floating style")
  assert.match(attachCss, /@media \(prefers-reduced-motion: reduce\) \{\s*\.composer-chip \{\s*transition: none;/)
  assert.match(indexHtml, /<div class="composer-attach" id="composer-attach" hidden><\/div>\s*<div class="composer-box" id="composer-box">/)
  assert.equal(/\.composer-paste|\.paste-block/.test(composerCss + stylesCss), false, "old long-text overlay styles are gone")
  assert.equal(composerCss.includes("is-pasted"), false)
})
