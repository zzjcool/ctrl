import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

type Rule = { sheet: string; selector: string; body: string }

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")

function rulesOf(sheet: string): Rule[] {
  const source = readFileSync(path.join(webDir, sheet), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
  const found: Rule[] = []
  let depth = 0
  let preludeStart = 0
  let open = -1
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (character === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        const prelude = source.slice(preludeStart, open).replace(/\s+/g, " ").trim()
        if (!prelude.startsWith("@")) found.push({ sheet, selector: prelude, body: source.slice(open + 1, index) })
        preludeStart = index + 1
        open = -1
      }
    }
  }
  return found
}

function declarationsOf(body: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon < 0) continue
    const property = chunk.slice(0, colon).trim().toLowerCase()
    if (property) out.set(property, chunk.slice(colon + 1).trim().replace(/\s+/g, " "))
  }
  return out
}

const sheets = readdirSync(webDir)
  .filter((name) => name.endsWith(".css"))
  .sort()

const rules = sheets.flatMap(rulesOf)

function declarationsFor(selector: string): Map<string, string> {
  const matching = rules.filter((rule) => rule.selector.split(",").map((part) => part.trim()).includes(selector))
  assert.ok(matching.length > 0, `no stylesheet declares ${selector}, so this guard would pass on nothing`)
  const merged = new Map<string, string>()
  for (const rule of matching) {
    for (const [property, value] of declarationsOf(rule.body)) merged.set(property, value)
  }
  return merged
}

const HEIGHT_OWNING = ["min-height", "height", "aspect-ratio", "padding", "padding-top", "padding-bottom"]

test("the picture card adds no height of its own once the picture has landed", () => {
  const props = declarationsFor(".user-image")
  const oversized = HEIGHT_OWNING.filter((property) => props.has(property))
  assert.deepEqual(
    oversized,
    [],
    "a picture card that reserves height paints its own background under the image: a 1206x391 upload is 103px tall at 320px wide, so min-height:120px leaves a 15px white band above the frame's bottom border",
  )
  assert.equal(props.has("min-width"), false, "a narrow upload would keep a white column on its right for the same reason")
})

test("the reservation is dropped when the picture lands", () => {
  const source = readFileSync(path.join(webDir, "cards.js"), "utf8")
  assert.match(
    source,
    /img\.addEventListener\("load", \(\) => link\.classList\.add\("is-loaded"\)/,
    "nothing else stamps the loaded state on the frame, so without this the card keeps its reserved box and the band comes back",
  )
})

test("the picture card keeps its frame while hugging the image", () => {
  const props = declarationsFor(".user-image")
  assert.equal(props.get("border"), "0", "the picture card drops its outline and relies on the card fill")
  assert.equal(props.get("background"), "var(--card-bg)")
  assert.equal(props.get("border-radius"), "var(--radius-sm)")
  assert.equal(props.get("overflow"), "hidden")
  assert.equal(props.get("line-height"), "0", "an inline-level child would otherwise add a baseline gap under the picture")
  assert.equal(declarationsFor(".user-image:hover").get("background"), "var(--card-bg-hover)")
})

test("the image keeps its own proportions inside the frame instead of letterboxing", () => {
  const props = declarationsFor(".user-image img")
  assert.equal(props.get("display"), "block", "a block image sits on the frame's edge with no baseline gap")
  assert.equal(props.get("width"), "auto")
  assert.equal(props.get("height"), "auto")
  assert.equal(props.get("object-fit"), "contain")
  assert.equal(props.get("max-height"), "var(--clamp-media-msg)", "tall uploads still stop at the message clamp")
  assert.equal(props.get("max-width"), "100%")
})
