import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { SETTING_SPECS } from "../../src/settings/registry.ts"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "")
const themeSource = read("theme.js")
const appSource = appSources()

const THEME_KEY = "ctrl-theme"

function runTheme(saved: string | null, blocked = false): Record<string, string> {
  const attrs: Record<string, string> = {}
  const store = new Map<string, string>()
  if (saved !== null) store.set(THEME_KEY, saved)
  const sandbox = {
    window: {
      localStorage: {
        getItem: (key: string) => {
          if (blocked) throw new Error("storage blocked")
          return store.get(key) ?? null
        },
      },
    },
    document: {
      documentElement: {
        setAttribute: (name: string, value: string) => {
          attrs[name] = value
        },
        removeAttribute: (name: string) => {
          delete attrs[name]
        },
      },
    },
  }
  vm.runInNewContext(themeSource, sandbox)
  return attrs
}

function blockAfter(source: string, opener: string): string {
  const start = source.indexOf(opener)
  assert.ok(start >= 0, `missing ${opener}`)
  let depth = 0
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(start + opener.length, index)
    }
  }
  throw new Error(`unbalanced ${opener}`)
}

function tokensOf(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) found.set(match[1], match[2].trim())
  return found
}

const media = blockAfter(css, "@media (prefers-color-scheme: dark) {")
const systemDark = tokensOf(blockAfter(media, ':root:not([data-theme="light"]) {'))
const pinnedDark = tokensOf(blockAfter(css, ':root[data-theme="dark"] {'))

test("the head pins the saved theme before the stylesheet paints", () => {
  const script = html.indexOf('src="/theme.js"')
  const styles = html.indexOf('href="/styles.css"')
  assert.ok(script >= 0, "index.html no longer loads theme.js")
  assert.ok(styles >= 0, "index.html no longer loads styles.css")
  assert.ok(script < styles, "theme.js must run before styles.css or the first frame flashes the wrong palette")
})

test("auto defers to the system instead of pinning a palette", () => {
  const attrs = runTheme(null)
  assert.equal(attrs["data-theme-mode"], "auto")
  assert.equal(attrs["data-theme"], undefined, "auto must leave the attribute off so the media query decides")
})

test("an explicit choice pins the palette whatever the system does", () => {
  assert.equal(runTheme("dark")["data-theme"], "dark")
  assert.equal(runTheme("light")["data-theme"], "light")
  assert.equal(runTheme("dark")["data-theme-mode"], "dark")
})

test("an unknown stored value falls back to auto", () => {
  const attrs = runTheme("purple")
  assert.equal(attrs["data-theme-mode"], "auto")
  assert.equal(attrs["data-theme"], undefined)
})

test("blocked storage still boots, without throwing", () => {
  const attrs = runTheme("dark", true)
  assert.equal(attrs["data-theme-mode"], "auto")
  assert.equal(attrs["data-theme"], undefined)
})

test("the system palette yields to an explicit light choice", () => {
  assert.match(
    media,
    /:root:not\(\[data-theme="light"\]\)/,
    "the dark media block must exclude an explicit light choice, otherwise the system overrides the switch",
  )
})

test("the pinned dark palette is the same palette the system uses", () => {
  assert.ok(systemDark.size > 10, "the system dark block declares no tokens")
  assert.deepEqual(
    [...pinnedDark.entries()].sort(),
    [...systemDark.entries()].sort(),
    ":root[data-theme=dark] drifted from the media block; both must carry the identical dark tokens",
  )
})

test("the stored pin keeps one key in both scripts and auto clears it", () => {
  assert.match(appSource, /const THEME_MODES = \["auto", "light", "dark"\]/)
  assert.match(appSource, new RegExp(`const THEME_KEY = "${THEME_KEY}"`))
  assert.match(themeSource, new RegExp(`var key = "${THEME_KEY}"`), "theme.js and app.js must agree on the storage key")
  assert.match(appSource, /localStorage\.removeItem\(THEME_KEY\)/, "auto must clear the stored pin")
  assert.match(appSource, /localStorage\.setItem\(THEME_KEY, next\)/, "an explicit choice must persist")
})

test("the client accepts exactly the modes the setting offers", () => {
  const spec = SETTING_SPECS.find((entry) => entry.key === "theme")
  assert.ok(spec !== undefined, "the registry must describe the theme setting")
  assert.equal(spec.block, "appearance")
  assert.deepEqual(
    [...(spec.options ?? [])],
    ["auto", "light", "dark"],
    "app.js can only pin a mode the server accepts",
  )
  assert.equal(spec.fallback(), "auto", "an untouched install follows the system")
  assert.ok(spec.notes.includes("跟随系统"), "the notes must say what auto does")
  assert.match(appSource, /const THEME_MODES = \["auto", "light", "dark"\]/)
})

test("the server setting reaches the palette through the settings hook", () => {
  assert.equal(html.includes('id="theme-toggle"'), false, "the rail must not carry a second theme control")
  assert.match(appSource, /const settingsAppliedHooks = \[\]/, "settings need an apply hook the drawer does not know about")
  assert.match(appSource, /function onSettingsApplied\(hook\) \{/)
  assert.match(appSource, /onSettingsApplied\(\(settings\) => \{/, "the theme must subscribe to the settings payload")
  assert.match(appSource, /applyThemeMode\(setting\.value\)/, "the applied mode must come from the payload, not a literal")
  assert.match(appSource, /void loadSettings\(\)/, "boot must fetch settings once so the server value lands after the first paint")
})
