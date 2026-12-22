import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")

await loadApp()

const api = (await import(new URL("../../src/web/public/api.js", import.meta.url).href)) as {
  setConnected: (ok: boolean, live?: boolean) => void
  connectionState: (ok: boolean, live?: boolean) => { mode: string; label: string }
}

function lamp(): {
  text: string
  mode: string
  failing: boolean
  warning: boolean
  ok: boolean
} {
  return {
    text: element("bar-conn")?.textContent ?? "",
    mode: element("body")?.getAttribute("data-conn") ?? "",
    failing: element("body")?.classList.contains("is-conn-fail") ?? false,
    warning: element("body")?.classList.contains("is-conn-warn") ?? false,
    ok: element("body")?.classList.contains("is-conn-ok") ?? false,
  }
}

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

test("the connection lamp distinguishes the push stream from poll-only", () => {
  api.setConnected(true, true)
  assert.equal(lamp().text, "已连接")
  assert.equal(lamp().mode, "live")
  assert.equal(lamp().failing, false)
  assert.equal(lamp().warning, false, "a live stream is not degraded")
  assert.equal(lamp().ok, true)
  api.setConnected(true, false)
  assert.equal(lamp().text, "轮询中", "polls answering while the stream is down reads as poll-only, not as fully connected")
  assert.equal(lamp().mode, "polling")
  assert.equal(lamp().failing, false, "poll-only is degraded, not down")
  assert.equal(lamp().warning, true, "poll-only raises the warn body class beside the warn dot")
  assert.equal(lamp().ok, false)
  api.setConnected(true)
  assert.equal(lamp().text, "轮询中", "a poll success must not upgrade the lamp while the push stream stays down")
  api.setConnected(false)
  assert.equal(lamp().text, "已断开")
  assert.equal(lamp().mode, "down")
  assert.equal(lamp().warning, false, "down is fail, not warn")
  assert.equal(lamp().failing, true)
  assert.equal(lamp().ok, false)
  api.setConnected(true, true)
  assert.equal(lamp().text, "已连接", "the stream returning restores the live reading")
  assert.equal(lamp().mode, "live")
  assert.equal(lamp().failing, false)
  assert.equal(lamp().warning, false)
  assert.equal(lamp().ok, true)
})

test("the face mouth, grip and phone bar share one state table and one token set", () => {
  assert.deepEqual(api.connectionState(true, true), { mode: "live", label: "已连接" })
  assert.deepEqual(api.connectionState(true, false), { mode: "polling", label: "轮询中" })
  assert.deepEqual(api.connectionState(false), { mode: "down", label: "已断开" })
  api.setConnected(true, true)
  const styles = read("styles.css")
  const sheet = read("sheet.css")
  const revamp = read("revamp.css")
  const rail = read("rail.css")
  const work = read("work.css")
  const html = read("index.html")
  const apiSource = read("api.js")
  for (const [selector, token] of [
    [".face-mouth,\n.face-mouth-glow", "--conn-down"],
    ['body[data-conn="live"] .face-mouth,\nbody[data-conn="live"] .face-mouth-glow', "--conn-ok"],
    ['body[data-conn="polling"] .face-mouth,\nbody[data-conn="polling"] .face-mouth-glow', "--conn-warn"],
    ['body[data-conn="down"] .face-mouth,\nbody[data-conn="down"] .face-mouth-glow', "--conn-down"],
    [".bar .agent-name::before", "--conn-down"],
    ['body[data-conn="live"] .bar .agent-name::before', "--conn-ok"],
    ['body[data-conn="polling"] .bar .agent-name::before', "--conn-warn"],
    ['body[data-conn="down"] .bar .agent-name::before', "--conn-down"],
  ] as const) {
    const property = selector.includes("face-mouth") ? "fill" : "background"
    assert.match(rule(styles, selector), new RegExp(`${property}: var\\(${token}\\);`), `${selector} paints ${token}`)
  }
  for (const [selector, token] of [
    [".sheet-grip", "--conn-down"],
    ['body[data-conn="live"] .sheet-grip', "--conn-ok"],
    ['body[data-conn="polling"] .sheet-grip', "--conn-warn"],
    ['body[data-conn="down"] .sheet-grip', "--conn-down"],
  ] as const) {
    assert.match(rule(sheet, selector), new RegExp(`background: var\\(${token}\\);`), `${selector} paints ${token}`)
  }
  assert.equal(html.includes("side-conn"), false, "the phone head and desktop rail carry no separate connection row")
  assert.equal(html.includes("conn-dot"), false, "the separate connection dot is gone")
  assert.equal(html.includes("conn-text"), false, "the separate connection words are gone")
  assert.equal(html.includes('<img class="side-logo'), false, "the lockups are inline so the mouth can take the token")
  assert.equal((html.match(/<rect class="face-mouth" x="190" y="304" width="132" height="32" rx="16" \/>/g) ?? []).length, 3, "every brand face keeps the one mouth geometry")
  assert.equal((html.match(/<rect class="face-mouth-glow" x="190" y="304" width="132" height="32" rx="16" /g) ?? []).length, 3, "the mouth glow shares the geometry and token")
  assert.equal((html.match(/<svg class="side-logo(?: side-logo-night)?"/g) ?? []).length, 2, "both theme lockups are inline")
  assert.equal((html.match(/<svg class="side-logo-mark"/g) ?? []).length, 1, "the collapsed mark is inline")
  assert.equal(html.split('class="sheet-grip"').length - 1, 2, "both sheets keep one shared grip")
  for (const match of html.matchAll(/<div class="sheet-grip"[^>]*>/g)) {
    const tag = match[0]
    assert.match(tag, /role="img"/, "the grip is an accessible status mark")
    assert.match(tag, /aria-label="连接中"/)
    assert.match(tag, /title="连接中"/)
    assert.doesNotMatch(tag, /aria-hidden/, "the status words cannot be hidden from assistive tech")
  }
  assert.match(html, /<p class="side-brand" role="img" aria-label="ctrl">/, "the brand keeps its single name for assistive tech")
  assert.match(apiSource, /document\.querySelectorAll\("\.side-brand"\)/, "the brand words follow the same state table")
  assert.match(apiSource, /ctrl · \$\{conn\.label\}/, "the brand accessible name carries the connection words")
  for (const source of [styles, sheet, revamp, rail, work]) {
    assert.equal(source.includes("side-conn"), false, "no stylesheet keeps a rule for the removed connection row")
  }
  assert.equal(styles.includes(".dot-ok"), false, "the separate dot styles are gone")
  assert.equal(revamp.includes("--rv-ok"), false)
})

test("the connection tokens are declared once per theme for light and both dark blocks", () => {
  const styles = read("styles.css")
  for (const [token, light, dark] of [
    ["--conn-ok", "#23A66B", "#4FC58C"],
    ["--conn-warn", "#BE8A18", "#E0AE3E"],
    ["--conn-down", "#8B8494", "#8E8792"],
  ] as const) {
    const values = [...styles.matchAll(new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6})`, "g"))].map((match) => match[1])
    assert.equal(values.length, 3, `${token} is declared in light and both dark blocks`)
    assert.equal(values.filter((value) => value === light).length, 1, `${token} light value`)
    assert.equal(values.filter((value) => value === dark).length, 2, `${token} dark value repeats in both dark blocks`)
  }
})

test("a stream that never opens announces poll-only instead of pretending live", async () => {
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  const stream = (await import(new URL("../../src/web/public/stream.js", import.meta.url).href)) as Record<string, any>
  api.setConnected(true, true)
  stream.wireStream({ state: store.state, setConnected: api.setConnected })
  const started = stream.startStream()
  assert.equal(started, null, "the fake window has no EventSource, so no client starts")
  assert.equal(lamp().text, "轮询中", "never-opened must read poll-only; a poll success alone used to fake a live lamp")
})
