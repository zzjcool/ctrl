import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadApp, type FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const styles = readFileSync(path.join(webDir, "styles.css"), "utf8")
const ui = readFileSync(path.join(webDir, "ui.css"), "utf8")
const revamp = readFileSync(path.join(webDir, "revamp.css"), "utf8")

function ruleBody(source: string, selector: string): string {
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const head = (match[1] ?? "").trim()
    if (head === selector) return match[2] as string
  }
  assert.fail(`missing rule ${selector}`)
}

function has(rule: string, property: string, value: string): boolean {
  const flat = rule.replace(/\s+/g, " ").trim()
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`).test(flat)
}

function click(node: FakeElement): void {
  for (const handler of node.handlers.get("click") ?? []) handler({ target: node })
}

const app = await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

type Card = {
  root: FakeElement
  argsEl: FakeElement
  argsWrap: FakeElement
  argsToggle: FakeElement
  argsFull: FakeElement
  argsExpanded: boolean
  details: FakeElement
  summary: FakeElement
  pre: FakeElement
}

function toolCard(name: string, args: Record<string, unknown>): Card {
  const card = cards.createCard(name) as Card
  cards.fillCall(card, { name, args }, "2026-01-01T00:00:00.000Z")
  return card
}

test("the output row is flat inside the card and never round a second time", () => {
  const toolOut = ruleBody(styles, ".tool-out")
  assert.ok(has(toolOut, "border-radius", "0"), `the inner output row must be square, got ${toolOut}`)
  assert.ok(has(toolOut, "border-top", "0"), `the output row drops its hairline for a stepped fill, got ${toolOut}`)
  assert.ok(has(toolOut, "background", "var\\(--card-bg-hover\\)"), `the output row deepens the card fill, got ${toolOut}`)
  assert.equal(/border-radius:\s*var\(--radius/.test(toolOut), false, "no radius token may round the inner row")
  assert.equal(/\.tool-pre\s*\{[^}]*border-radius/.test(styles), false, "the output pre carries no radius of its own")
  assert.equal(/\.tool-pre\s*\{[^}]*border-radius/.test(ui), false, "the later sheet adds no radius to the output pre")
})

test("the tool card drops its outline and paints the card fill", () => {
  const tool = ruleBody(styles, ".tool")
  assert.ok(has(tool, "border", "0"), `the card shell carries no outline, got ${tool}`)
  assert.ok(has(tool, "background", "var\\(--card-bg\\)"), `the card face carries the card fill, got ${tool}`)
  assert.doesNotMatch(tool, /box-shadow/, "the card casts no shadow")
  assert.ok(has(ruleBody(styles, ".tool-pre"), "background", "transparent"), "the output pre inherits the stepped row fill")
})

test("the output disclosure animates its track and honors reduced motion", () => {
  const track = ruleBody(ui, ".tool-out > .disclosure-track")
  assert.ok(has(track, "transition", "grid-template-rows var\\(--motion-slow\\) ease"), `output track animation got ${track}`)
  const clip = ruleBody(ui, ".tool-out[data-disclosure-open=\"true\"] > .disclosure-track > .disclosure-clip")
  assert.ok(has(clip, "opacity", "1"), `the opened output fades its clip in, got ${clip}`)
  const calm = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/.exec(ui)
  assert.ok(calm !== null, "ui.css keeps a reduced motion block")
  assert.match(calm[1] as string, /\.tool-out > \.disclosure-track[\s\S]*transition: none/)
})

test("the output row is a real button with an animated track and aria state", () => {
  const card = toolCard("recall", { mode: "ls" })
  assert.equal(card.summary.tagName, "BUTTON")
  assert.ok(card.summary.className.split(/\s+/).includes("disclosure-head"), "the head is the shared disclosure head")
  assert.equal(card.summary.getAttribute("aria-expanded"), "false")
  assert.ok(card.details.querySelector(".disclosure-track"), "the output body rides the shared track")
  assert.ok(card.details.querySelector(".disclosure-clip"), "the track clips the output while it grows")

  click(card.summary)
  assert.equal(card.summary.getAttribute("aria-expanded"), "true")
  assert.equal(card.details.getAttribute("data-disclosure-open"), "true")
  click(card.summary)
  assert.equal(card.summary.getAttribute("aria-expanded"), "false")
  assert.equal(card.details.getAttribute("data-disclosure-open"), "false")
})

test("a long argument call offers an expand toggle that reveals every field", () => {
  const longGoal = "查清界面里工具卡片的输出行、参数截断和展开动画三件事。".repeat(9)
  const args = {
    checks: [{ cwd: "/root", kind: "command", run: "curl -s http://127.0.0.1:7333/api/health" }],
    cwd: "/root",
    goal: longGoal,
    note: "line one\nline two",
    zeta: "last field",
  }
  const card = toolCard("focus_open", args)
  assert.equal(card.argsToggle.hidden, false, "a long call shows the expand control")
  assert.equal(card.argsToggle.getAttribute("aria-expanded"), "false")
  assert.equal(card.argsToggle.textContent, "展开全部参数")
  assert.equal(card.argsWrap.hidden, false)
  assert.equal(card.argsWrap.getAttribute("data-disclosure-open") ?? "false", "false")

  const keys = card.argsFull.querySelectorAll(".tool-arg-full-key").map((node) => node.textContent)
  assert.deepEqual(keys, ["checks", "cwd", "goal", "note", "zeta"], "every argument key reaches the expanded view")
  const values = card.argsFull.querySelectorAll(".tool-arg-full-val").map((node) => node.textContent)
  assert.match(values[0] as string, /"run": "curl -s http:\/\/127\.0\.0\.1:7333\/api\/health"/, "nested json is pretty printed")
  assert.match(values[0] as string, /\n/, "nested json keeps its line breaks")
  assert.equal(values[2], longGoal, "a long string is shown whole, not sliced at 220 chars")
  assert.equal(values[3], "line one\nline two", "a multiline value keeps its newlines")

  click(card.argsToggle)
  assert.equal(card.argsToggle.getAttribute("aria-expanded"), "true")
  assert.equal(card.argsWrap.getAttribute("data-disclosure-open"), "true")
  assert.equal(card.argsToggle.textContent, "收起参数")
  assert.equal(card.argsExpanded, true)

  click(card.argsToggle)
  assert.equal(card.argsToggle.getAttribute("aria-expanded"), "false")
  assert.equal(card.argsWrap.getAttribute("data-disclosure-open"), "false")
  assert.equal(card.argsToggle.textContent, "展开全部参数")
  assert.equal(card.argsExpanded, false)
})

test("short arguments keep no extra toggle button", () => {
  const card = toolCard("recall", { mode: "ls" })
  assert.equal(card.argsToggle.hidden, true, "mode ls stays a one line preview with no control")
  assert.equal(card.argsToggle.getAttribute("aria-expanded"), "false")
  assert.equal(card.argsEl.hidden, false)
  assert.equal(card.argsEl.title, "mode: ls")
  assert.deepEqual(
    card.argsEl.querySelectorAll(".tool-arg-key").map((node) => node.textContent),
    ["mode"],
  )
  assert.equal(app.createCard("bash").argsToggle.hidden, true)
})

test("more than three keys or a multiline value triggers the expand control", () => {
  const four = toolCard("bash", { cmd: "ls", path: "/tmp", id: "a", url: "https://example.test" })
  assert.equal(four.argsToggle.hidden, false, "a fourth key cannot hide behind a counter")
  const multiline = toolCard("bash", { cmd: "echo one\necho two" })
  assert.equal(multiline.argsToggle.hidden, false, "a multiline command offers the full view")
  const nested = toolCard("bash", { cmd: "ls", options: { all: true, depth: 2 } })
  assert.equal(nested.argsToggle.hidden, false, "a nested object can be expanded as json")
})

test("tool card rows hover without a halo or lift", () => {
  assert.doesNotMatch(revamp, /\.row:hover\s*\{/, "the row halo never wraps a tool card")
  assert.match(revamp, /\.row:not\(\.row-tool\):hover\s*\{/)
  assert.match(revamp, /@media \(hover: hover\)[\s\S]*?\.tool:hover\s*\{\s*background: var\(--card-bg-hover\);\s*\}/)
  assert.doesNotMatch(revamp, /\.tool:hover\s*\{[^}]*(?:transform|box-shadow|translate|scale)/)
})
