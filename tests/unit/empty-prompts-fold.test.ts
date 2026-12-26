import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const html = readFileSync(path.join(publicDir, "index.html"), "utf8")
const app = readFileSync(path.join(publicDir, "app.js"), "utf8")

const SUMMARY_WORD = "试试这些"

function emptyState(): string {
  const start = html.indexOf('<section class="empty"')
  assert.ok(start >= 0, "index.html has no empty state")
  const end = html.indexOf("</section>", start)
  assert.ok(end > start, "the empty state section is not closed")
  return html.slice(start, end)
}

function foldOf(empty: string): string {
  const start = empty.indexOf("<details")
  assert.ok(start >= 0, "the empty state hands its prompts over unfolded")
  const end = empty.indexOf("</details>", start)
  assert.ok(end > start, "the empty state fold is not closed")
  return empty.slice(start, end)
}

test("the empty state is one sentence and one fold, not the sentence plus four prompts", () => {
  const empty = emptyState()
  assert.equal(
    (empty.match(/<details\b/g) ?? []).length,
    1,
    "DESIGN.md §14.2: one fold per block, and the empty state is one block",
  )
  const opening = /<details([^>]*)>/.exec(empty)
  assert.ok(opening !== null, "the fold has no opening tag")
  assert.equal(
    /\bopen\b/.test(opening[1]),
    false,
    "the fold starts closed: the first screen is the explanation and one tappable title",
  )
  const first = empty.slice(0, empty.indexOf("<details"))
  assert.match(first, /<p class="empty-line" id="empty-line"><\/p>/, "the explanation line stays on the first screen")
  assert.equal(/<button\b/.test(first), false, "no prompt reaches the reader before they ask for it")
})

test("the fold is titled 试试这些, in words and with no icon standing beside them", () => {
  const fold = foldOf(emptyState())
  const summary = /<summary([^>]*)>([\s\S]*?)<\/summary>/.exec(fold)
  assert.ok(summary !== null, "the empty state fold has no summary")
  assert.equal(summary[2].trim(), SUMMARY_WORD)
  assert.equal(summary[1].includes("data-icon"), false, "DESIGN.md §14.2: the browser's own triangle is the whole affordance")
  assert.equal(/<svg|<span|&#/.test(summary[2]), false, "the title is a word, not a drawable that says it twice")
})

test("the fold wears the disclosure classes the sheets already style", () => {
  const names = [...foldOf(emptyState()).matchAll(/class="([^"]*)"/g)].flatMap((match) =>
    (match[1] ?? "").trim().split(/\s+/).filter((name) => name !== ""),
  )
  const unique = [...new Set(names)]
  assert.deepEqual(
    unique,
    ["ui-fold", "ui-fold-label", "ui-fold-body", "prompts", "prompt"],
    "the fold reuses ui.css's disclosure primitive and the existing prompt list; a new class would be a new rule to keep alive",
  )
})

test("all four prompts survive the fold whole, and each button still hands back its own sentence", () => {
  const buttons = [...foldOf(emptyState()).matchAll(/<button\s([\s\S]*?)>([^<]*)<\/button>/g)]
  assert.equal(buttons.length, 4, "the empty state offers four prompts")
  const prompts = buttons.map(([, attributes, label]) => {
    const value = /data-prompt="([^"]+)"/.exec(attributes ?? "")?.[1]
    assert.equal(value, (label ?? "").trim(), "a prompt is a whole sentence: what is printed is what the button sends")
    return value
  })
  assert.equal(new Set(prompts).size, 4, "four prompts are four different things to try")
  for (const prompt of prompts) {
    assert.ok((prompt ?? "").length > 10, `a folded prompt is still a sentence, not a stub: ${prompt}`)
  }
})

test("the sentence the fold stands beside is still the one app.js paints", () => {
  assert.match(
    app,
    /els\.emptyLine\.textContent = t\("app\.this-is-0-an-always-on-agent-that-doesn-t-ac", \[name\]\)/,
    "app.js:404 is the explanation the fold sits under; folding the prompts must not cost it",
  )
})
