import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"

const publicDir = path.join(process.cwd(), "src", "web", "public")

const STATE_MARKER = /:hover|:active|:focus-visible|aria-current|aria-selected|aria-pressed|is-active|is-open|\[open\]/

const PAGE_GROUNDS = ["--bg", "--surface", "--panel"]

const STEPPED_GROUNDS = ["--surface-soft", "--panel-2", "--bg-soft"]

type Declaration = { sheet: string; selector: string; property: string; value: string }

function sheets(): Array<{ name: string; css: string }> {
  return readdirSync(publicDir)
    .filter((name) => name.endsWith(".css"))
    .map((name) => ({ name, css: readFileSync(path.join(publicDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "") }))
}

function stateBackgrounds(): Declaration[] {
  const found: Declaration[] = []
  for (const { name, css } of sheets()) {
    const rule = /([^{}]+)\{([^{}]*)\}/g
    let match: RegExpExecArray | null
    while ((match = rule.exec(css)) !== null) {
      const selector = (match[1] ?? "").trim().replace(/\s+/g, " ")
      if (!STATE_MARKER.test(selector)) continue
      for (const declaration of (match[2] ?? "").split(";")) {
        const [rawProperty, ...rest] = declaration.split(":")
        const property = (rawProperty ?? "").trim()
        if (property !== "background" && property !== "background-color") continue
        found.push({ sheet: name, selector, property, value: rest.join(":").trim() })
      }
    }
  }
  return found
}

function groundToken(value: string): string | null {
  const match = /var\(\s*(--[a-z0-9-]+)\s*\)/.exec(value)
  return match === null ? null : (match[1] ?? null)
}

test("a state that paints a ground must paint one that differs from the page in every theme", () => {
  const pageGroundRules = stateBackgrounds().filter((declaration) => {
    const token = groundToken(declaration.value)
    return token !== null && PAGE_GROUNDS.includes(token)
  })
  assert.deepEqual(
    pageGroundRules.map((declaration) => `${declaration.sheet} ${declaration.selector} { ${declaration.property}: ${declaration.value} }`),
    [],
    "--bg, --surface and --panel are the page itself: a light theme has no room above its page surface, so " +
      "painting one of them on a state changes nothing there and the state reads as absent. " +
      `Use ${STEPPED_GROUNDS.join(" or ")}, which is a real step in every theme, or a border.`,
  )
})

test("the stepped grounds really are a step away from the page in every theme", () => {
  const themes: Array<[string, string, RegExp]> = [
    ["candy light", "styles.css", /:root \{([\s\S]*?)\n\}/],
    ["candy dark", "styles.css", /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/],
  ]
  for (const palette of ["terracotta", "forest", "dusk"]) {
    themes.push([`${palette} light`, "palettes.css", new RegExp(`:root\\[data-palette="${palette}"\\] \\{([\\s\\S]*?)\\n\\}`)])
    themes.push([`${palette} dark`, "palettes.css", new RegExp(`:root\\[data-palette="${palette}"\\]\\[data-theme="dark"\\] \\{([\\s\\S]*?)\\n\\}`)])
  }
  for (const [label, sheet, pattern] of themes) {
    const css = readFileSync(path.join(publicDir, sheet), "utf8")
    const body = pattern.exec(css)?.[1]
    assert.ok(body, `${label} is missing from ${sheet}`)
    const tokens = new Map<string, string>()
    for (const declaration of (body ?? "").matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) tokens.set(declaration[1] ?? "", (declaration[2] ?? "").trim())
    const page = tokens.get("--bg")
    assert.ok(page, `${label} declares no --bg`)
    for (const token of STEPPED_GROUNDS) {
      const value = tokens.get(token)
      if (value === undefined) continue
      assert.notEqual(value, page, `${label}: ${token} is ${value}, the same as --bg, so it cannot carry a state`)
    }
  }
})
