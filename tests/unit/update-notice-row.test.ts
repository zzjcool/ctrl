import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workStyles = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")
const store = readFileSync(path.join(repoRoot, "src/web/public/store.js"), "utf8")

function mediaBody(query: string, source: string = styles): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of source.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(start, index - 1)
  }
  return out
}

function declarations(source: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim())
    if (!selectors.includes(selector)) continue
    for (const chunk of match[2].split(";")) {
      const colon = chunk.indexOf(":")
      if (colon <= 0) continue
      found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
    }
  }
  return found
}

test("the rail carries no update notice; the version sits at the bottom of the settings page", () => {
  const asideStart = html.indexOf("<aside")
  const asideEnd = html.indexOf("</aside>", asideStart)
  const aside = html.slice(asideStart, asideEnd)
  assert.equal(aside.includes("side-update"), false, "the rail no longer ships a notice block")
  assert.equal(aside.includes('id="update-row"'), false, "the version is not a rail row under any name")
  const panel = html.indexOf('<section class="settings-panel"')
  const body = html.indexOf('<div class="settings-body" id="settings-body">')
  const about = html.indexOf('<section class="settings-about" id="settings-version"')
  assert.ok(panel > 0 && body > panel, "the settings page keeps its rows")
  assert.ok(about > body, "版本 reads under the rows, the way an about block does in the settings of any other app")
  assert.ok(about > 0 && about < html.indexOf("</aside>", about), "the block ships inside the settings page")
  assert.equal(html.includes('<div class="aside-foot">'), false, "the rail ships no footer: the settings page holds the two switches now")
  assert.equal(
    (aside.match(/class="side-row/g) ?? []).length,
    0,
    "the rail is six navigation rows and nothing under them",
  )
  const block = html.slice(about, html.indexOf("</section>", about))
  assert.match(block, /id="settings-version-line"/, "the status line moves with the block")
  assert.match(block, /id="settings-version-install"[^>]*hidden/, "安装更新 stays hidden until a release is there to install")
})

test("the settings sheet keeps the 关于 block on the same 16px inset as the rows", () => {
  assert.equal(styles.includes(".side-update"), false, "the rail's notice rules left with the notice")
  assert.equal(workStyles.includes(".side-update"), false, "the phone's rail rules no longer name a notice either")
  const page = declarations(mediaBody("(max-width: 919px)", workStyles), '.aside[data-view="work"] .work-body')
  assert.equal(
    page.get("padding"),
    "var(--space-2) var(--space-4) var(--space-4)",
    "the block lands on the same 16px inset the rows use",
  )
  const about = declarations(styles, ".settings-about")
  assert.equal(
    about.get("padding"),
    "var(--space-4) var(--space-4) var(--space-6)",
    "the block spends the page's own 16px inset, the same one the row list spends",
  )
  assert.equal(
    mediaBody("(max-width: 900px)", styles).includes(".aside-scroll .settings-about"),
    false,
    "no phone rule takes that inset back off: the sheet's scroll area no longer pads the page",
  )
})

test("update.js keeps its renderer and only the mount point moved into the settings page", () => {
  assert.match(
    store,
    /updateLine: document\.getElementById\("settings-version-line"\)/,
    "the status line is the settings block's own node",
  )
  assert.match(
    store,
    /updateInstall: document\.getElementById\("settings-version-install"\)/,
    "安装更新 is the settings block's own button",
  )
  assert.match(
    store,
    /updateRow: document\.getElementById\("settings-version"\)/,
    "the block itself is what the status hides when there is nothing to say",
  )
})
