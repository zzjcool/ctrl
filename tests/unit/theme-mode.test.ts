import assert from "node:assert/strict"
import { test } from "node:test"
import { applyPalette, applySettingsTheme, applyThemeMode } from "../../src/web/public/theme-mode.js"

type Write = { kind: "set" | "remove"; key: string; value?: string }

interface Rig {
  attributes: Map<string, string>
  writes: Write[]
  fail: boolean
}

function rig(): Rig {
  const state: Rig = { attributes: new Map(), writes: [], fail: false }
  const root = {
    setAttribute: (name: string, value: string) => {
      state.attributes.set(name, String(value))
    },
    removeAttribute: (name: string) => {
      state.attributes.delete(name)
    },
  }
  const storage = {
    setItem: (key: string, value: string) => {
      if (state.fail) throw new Error("storage blocked")
      state.writes.push({ kind: "set", key, value: String(value) })
    },
    removeItem: (key: string) => {
      if (state.fail) throw new Error("storage blocked")
      state.writes.push({ kind: "remove", key })
    },
  }
  const scope = globalThis as unknown as Record<string, unknown>
  scope.document = { documentElement: root }
  scope.window = { localStorage: storage }
  return state
}

test("a dark mode reaches the root attribute, the mode attribute and localStorage", () => {
  const state = rig()
  assert.equal(applyThemeMode("dark"), "dark")
  assert.equal(state.attributes.get("data-theme"), "dark")
  assert.equal(state.attributes.get("data-theme-mode"), "dark")
  assert.deepEqual(state.writes, [{ kind: "set", key: "ctrl-theme", value: "dark" }])
})

test("auto clears the theme attribute and forgets the stored key", () => {
  const state = rig()
  state.attributes.set("data-theme", "light")
  assert.equal(applyThemeMode("auto"), "auto")
  assert.equal(state.attributes.has("data-theme"), false)
  assert.equal(state.attributes.get("data-theme-mode"), "auto")
  assert.deepEqual(state.writes, [{ kind: "remove", key: "ctrl-theme" }])
})

test("an unknown mode falls back to auto instead of writing it", () => {
  const state = rig()
  assert.equal(applyThemeMode("purple"), "auto")
  assert.equal(state.attributes.has("data-theme"), false)
  assert.equal(state.attributes.get("data-theme-mode"), "auto")
  assert.deepEqual(state.writes, [{ kind: "remove", key: "ctrl-theme" }])
})

test("a named palette reaches the root attribute and localStorage", () => {
  const state = rig()
  assert.equal(applyPalette("forest"), "forest")
  assert.equal(state.attributes.get("data-palette"), "forest")
  assert.deepEqual(state.writes, [{ kind: "set", key: "ctrl-palette", value: "forest" }])
})

test("candy is the default palette, so it clears the attribute and the stored key", () => {
  const state = rig()
  state.attributes.set("data-palette", "dusk")
  assert.equal(applyPalette("candy"), "candy")
  assert.equal(state.attributes.has("data-palette"), false)
  assert.deepEqual(state.writes, [{ kind: "remove", key: "ctrl-palette" }])
})

test("an unknown palette falls back to candy instead of writing it", () => {
  const state = rig()
  assert.equal(applyPalette("neon"), "candy")
  assert.equal(state.attributes.has("data-palette"), false)
  assert.deepEqual(state.writes, [{ kind: "remove", key: "ctrl-palette" }])
})

test("the applied settings payload drives both the theme and the palette", () => {
  const state = rig()
  applySettingsTheme([
    { key: "model", value: "x" },
    { key: "theme", value: "light" },
    { key: "palette", value: "terracotta" },
  ])
  assert.equal(state.attributes.get("data-theme"), "light")
  assert.equal(state.attributes.get("data-theme-mode"), "light")
  assert.equal(state.attributes.get("data-palette"), "terracotta")
  assert.deepEqual(state.writes, [
    { kind: "set", key: "ctrl-theme", value: "light" },
    { kind: "set", key: "ctrl-palette", value: "terracotta" },
  ])
})

test("a payload without appearance keys leaves the root and the storage alone", () => {
  const state = rig()
  applySettingsTheme([{ key: "model", value: "x" }])
  assert.deepEqual([...state.attributes.keys()], [])
  assert.deepEqual(state.writes, [])
})

test("a blocked localStorage never stops the attribute from changing", () => {
  const state = rig()
  state.fail = true
  assert.equal(applyThemeMode("dark"), "dark")
  assert.equal(applyPalette("dusk"), "dusk")
  assert.equal(state.attributes.get("data-theme"), "dark")
  assert.equal(state.attributes.get("data-palette"), "dusk")
  assert.deepEqual(state.writes, [])
})
