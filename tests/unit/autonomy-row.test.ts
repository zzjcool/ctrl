import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = appSources()

function buttonAt(source: string, id: string): { start: number; end: number; markup: string } {
  const at = source.indexOf(`id="${id}"`)
  assert.ok(at >= 0, `index.html has no #${id}`)
  const start = source.lastIndexOf("<button", at)
  const close = source.indexOf("</button>", at)
  assert.ok(start >= 0 && start < at, `#${id} sits inside a <button>`)
  assert.ok(close > at, `the <button> around #${id} closes`)
  const end = close + "</button>".length
  return { start, end, markup: source.slice(start, end) }
}

test("the freeze switch is the system row under dev, and the bar keeps no room for a chip", () => {
  const systemStart = html.indexOf('<section class="settings-system"')
  const systemEnd = html.indexOf("</section>", systemStart)
  const barStart = html.indexOf('<header class="bar">')
  const barEnd = html.indexOf("</header>", barStart)
  assert.ok(systemStart >= 0 && systemEnd > systemStart, "the settings page ships its system block")
  assert.ok(barStart >= 0 && barEnd > barStart, "the stage ships its header")
  const system = html.slice(systemStart, systemEnd)
  const bar = html.slice(barStart, barEnd)
  assert.equal(html.includes('<div class="aside-foot">'), false, "the rail ships no footer rows at all")
  assert.equal((html.match(/id="autonomy-toggle"/g) ?? []).length, 1, "one freeze switch, never two")
  assert.ok(system.includes('id="autonomy-toggle"'), "the freeze switch lives in the settings page's system block")
  assert.ok(systemStart > html.indexOf('<div class="settings-body" id="settings-body">'), "the switches ride under the rows")
  assert.ok(systemStart < html.indexOf('<section class="settings-about" id="settings-version"'), "and above the 关于 block")
  assert.equal(bar.includes("autonomy"), false, "the header keeps no chip and no empty wrapper for it")
  const dev = buttonAt(system, "dev-mode-toggle")
  const autonomy = buttonAt(system, "autonomy-toggle")
  assert.ok(autonomy.start > dev.end, "the freeze row follows dev")
  assert.equal(
    system.slice(dev.end, autonomy.start).trim(),
    "",
    "no other row sits between dev and the freeze switch",
  )
  assert.match(autonomy.markup, /class="side-row side-autonomy"/, "the switch takes the row shape the settings page keeps")
  assert.match(autonomy.markup, /aria-label="冻结自治"/, "the row keeps its name")
  assert.match(autonomy.markup, /id="autonomy-label"/, "the label app.js writes to is still there")
  assert.match(autonomy.markup, /class="autonomy-mark" aria-hidden="true"/, "the state mark stays decorative")
  assert.match(bar, /<span class="bar-spacer"><\/span>/, "the bar still lets its one spacer take the slack")
})

test("the moved row still posts the same switch to /api/autonomy", () => {
  assert.match(appJs, /const AUTONOMY_API = "\/api\/v1\/autonomy"/, "the endpoint is unchanged")
  assert.match(
    appJs,
    /autonomyToggle: document\.getElementById\("autonomy-toggle"\)/,
    "app.js reaches the row by the id it kept",
  )
  assert.ok(
    appJs.includes('els.autonomyToggle?.addEventListener("click", () => {'),
    "the row still owns the click handler; the bar held no second copy of it",
  )
  assert.match(
    appJs,
    /request\(AUTONOMY_API, \{ method: "POST", body: \{ paused: !state\.autonomyPaused \} \}\)/,
    "a click still posts the inverted state",
  )
})

test("both states of the row are words plus weight, never a hue of their own", () => {
  const mark = /\.side-autonomy \.autonomy-mark \{([^}]*)\}/.exec(styles)
  const pausedMark = /\.side-autonomy\[data-paused="true"\] \.autonomy-mark \{([^}]*)\}/.exec(styles)
  const pausedLabel = /\.side-autonomy\[data-paused="true"\] \.autonomy-label \{([^}]*)\}/.exec(styles)
  assert.ok(mark, "styles.css draws the row's calm mark")
  assert.ok(pausedMark, "styles.css draws the row's frozen mark")
  assert.ok(pausedLabel, "styles.css gives the frozen word its own weight")
  assert.match(mark[1], /background: var\(--fg-faint\)/, "unfrozen is the faint grey the rail already uses")
  assert.match(pausedMark[1], /background: var\(--warn\)/, "frozen steps to the neutral warn grey")
  assert.match(pausedLabel[1], /font-weight: 500/, "the frozen word carries weight instead of a new colour")
  assert.equal(
    /--(ok|fail|danger|error)\b/.test(pausedMark[1] + pausedLabel[1]),
    false,
    "the frozen state spends no second semantic hue",
  )
  assert.equal(styles.includes(".autonomy-toggle"), false, "the header chip's rules left with the chip")
  assert.match(
    appJs,
    /els\.autonomyToggle\.dataset\.paused = paused \? "true" : "false"/,
    "renderAutonomy drives the state hook the two rules hang off",
  )
  assert.match(
    appJs,
    /els\.autonomyLabel\.textContent = paused \? t\("app\.frozen"\) : t\("app\.freeze-autonomy"\)/,
    "the row prints both states",
  )
  assert.match(
    appJs,
    /els\.autonomyToggle\.setAttribute\("aria-pressed", paused \? "true" : "false"\)/,
    "the row's pressed state follows the same boolean",
  )
  assert.match(
    appJs,
    /els\.autonomyToggle\.hidden = paused === null/,
    "the row stays hidden until the server reports the state, so the menu draws no dead switch",
  )
})
