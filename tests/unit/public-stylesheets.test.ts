import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { isPublicPath } from "../../src/server/auth.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function linkedStylesheets(): string[] {
  const hrefs: string[] = []
  for (const match of html.matchAll(/<link[^>]+rel="stylesheet"[^>]*>/g)) {
    const href = /href="([^"]+)"/.exec(match[0])?.[1]
    if (href !== undefined && href.startsWith("/")) hrefs.push(href)
  }
  return hrefs
}

test("every stylesheet index.html links is served without a session", () => {
  const hrefs = linkedStylesheets()
  assert.ok(hrefs.length > 0, "index.html links no local stylesheet, so this guard would pass on nothing")
  const gated = hrefs.filter((href) => !isPublicPath(href))
  assert.deepEqual(
    gated,
    [],
    "a stylesheet outside PUBLIC_PATHS answers 401, so the page paints unstyled for anyone without a session",
  )
})

test("a stylesheet nobody links is not left in the public set except the generated view bundles", () => {
  const linked = new Set(linkedStylesheets())
  const generatedViews = new Set(["/view-focus.css", "/view-work.css", "/view-observe.css"])
  const source = readFileSync(path.join(repoRoot, "src/server/auth.ts"), "utf8")
  const declared = [...source.matchAll(/^\s*"(\/[^"]+\.css)",$/gm)].map((match) => match[1])
  assert.deepEqual(
    declared.filter((href) => !linked.has(href) && !generatedViews.has(href)),
    [],
    "PUBLIC_PATHS still serves a stylesheet index.html no longer links",
  )
})
