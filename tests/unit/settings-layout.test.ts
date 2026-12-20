import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function mediaBodies(query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of styles.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < styles.length && depth > 0) {
      if (styles[index] === "{") depth += 1
      else if (styles[index] === "}") depth -= 1
      index += 1
    }
    out += styles.slice(start, index - 1)
  }
  return out
}

function withoutMedia(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    const at = source.indexOf("@media", index)
    if (at < 0) {
      out += source.slice(index)
      break
    }
    out += source.slice(index, at)
    let depth = 0
    let cursor = source.indexOf("{", at)
    while (cursor < source.length) {
      if (source[cursor] === "{") depth += 1
      else if (source[cursor] === "}") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
}

function declarationsIn(source: string, selector: string): Map<string, string> {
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

const base = (selector: string): Map<string, string> => declarationsIn(withoutMedia(styles), selector)
const narrow = (selector: string): Map<string, string> => declarationsIn(mediaBodies("(max-width: 620px)"), selector)

function tokenPx(name: string): number {
  const match = new RegExp(`\\${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(styles)
  assert.ok(match !== null, `styles.css must declare ${name}`)
  return Number(match[1])
}

function selectorsOf(query: string): Set<string> {
  const found = new Set<string>()
  for (const match of mediaBodies(query).matchAll(/([^{}]+)\{/g)) {
    for (const part of match[1].split(",")) found.add(part.trim())
  }
  return found
}

test("no hover media query is what puts a row action on screen", () => {
  const hover = selectorsOf("(hover: hover)")
  for (const selector of [".btn-setting-reset", ".btn-setting-save", ".setting-more", ".setting-row .btn-setting-reset"]) {
    assert.equal(hover.has(selector), false, `${selector} may not live inside @media (hover: hover): a touch screen has no hover to give`)
  }
  assert.equal(hover.has(".btn-setting-reset.is-idle"), true, "the one reset that a value cannot explain is still hover-revealed")
  assert.equal(hover.has(".setting-row:hover .btn-setting-reset.is-idle"), true, "the reveal itself has to exist")
  const idle = declarationsIn(mediaBodies("(hover: hover)"), ".btn-setting-reset.is-idle")
  assert.equal(idle.get("opacity"), "0", "the idle reset fades out only where a hover can bring it back")
  const drawn = base(".btn-setting-reset")
  assert.equal(drawn.get("opacity"), undefined, "the drawn reset is opaque at every width")
  assert.match(
    appSources(),
    /reset\.classList\.toggle\("is-idle", dirty && atFallback\)/,
    "the idle reset exists for one case only: edited back to the default before saving",
  )
})

test("an inline row action draws an 8px box inside a 44px hit area", () => {
  assert.equal(tokenPx("--radius-xs"), 8, "the control radius is the 8px rung")
  for (const selector of [".btn-setting-save", ".btn-setting-reset"]) {
    const box = base(selector)
    assert.equal(box.get("border-radius"), "var(--radius-xs)", `${selector} is a control, so it takes 8 — 12 on a 24px box is a pill`)
    assert.equal(box.get("min-height"), "24px", `${selector} draws a 24px box`)
    assert.equal(box.get("flex"), "0 0 auto", `${selector} may not be squeezed by the meta line beside it`)
    assert.equal(box.get("position"), "relative", `${selector} anchors its own hit area`)
  }
  const more = base(".setting-more")
  assert.equal(more.get("border"), "0", "说明 is an icon on the label line, not a third box")
  assert.equal(more.get("min-height"), "24px", "说明 keeps the 24px line")
  const fold = base(".settings-group-fold")
  assert.equal(fold.get("border"), "0", "收起 is a word too")
  assert.equal(fold.get("min-height"), "24px")

  const hit = base(".btn-setting-reset::after")
  assert.equal(hit.get("content"), '""', "the hit area is a pseudo element, so the drawn box stays 24px")
  assert.equal(hit.get("inset"), "-12px 0", "the hit area reaches 12px above and below the drawn box")
  const reach = 24 + 2 * 12
  assert.ok(reach >= 44, `the reset hit area is ${reach}px tall and the phone floor is 44`)
  assert.equal(base(".settings-group-fold::after").get("inset"), "-12px 0", "收起 owes the same hit area as the row actions")
  assert.equal(base(".setting-bar").get("min-height"), "44px", "the band is the target, so the band is 44 even where the boxes draw 24")
})

test("the row anchors its actions right and the tooltip meta wraps on its own line", () => {
  const bar = base(".setting-bar")
  assert.equal(bar.get("justify-content"), "flex-end", "every 恢复默认 in the table starts at the same x")
  assert.equal(bar.get("align-items"), "center")
  const meta = base(".setting-notes-meta")
  assert.equal(meta.get("display"), "flex", "the merged range and default share one inline summary inside the layer")
  assert.equal(meta.get("flex-wrap"), "wrap", "a long range and status wrap instead of clipping")
  assert.equal(meta.get("min-width"), "0")
  assert.equal(base(".btn-setting-save").get("width"), undefined, "a fixed save width would reserve a slot the row does not need when clean")
  assert.equal(base(".setting-meta").size, 0, "the standalone meta line left the action band")
})

test("a wide drawer keeps the label beside its control, and a narrow host stacks them", () => {
  const desktop = base(".setting-main")
  assert.equal(
    desktop.get("grid-template-columns"),
    "200px minmax(0, 1fr)",
    "every row shares one 200px label column, so the control starts on the same x across the drawer",
  )
  assert.equal(desktop.get("gap"), "var(--space-2)")
  assert.ok(tokenPx("--space-2") <= 80, "the label's right edge to the control's left edge stays inside 80px")
  assert.equal(desktop.get("align-items"), "center", "the control is centred against the label it shares the line with")

  const stacked = narrow(".setting-main")
  assert.equal(stacked.get("grid-template-columns"), "minmax(0, 1fr)", "a phone gives the label the whole line instead of a 128px sliver")
  assert.equal(stacked.get("align-items"), "start", "stacked bands align to the top, not against each other")
  assert.equal(stacked.get("gap"), "var(--space-1)")
  const sheet = declarationsIn(mediaBodies("(max-width: 900px)"), ".settings-body .setting-main")
  assert.equal(sheet.get("grid-template-columns"), "minmax(0, 1fr)", "the sheet keeps one track, because a select's widest option beside the label collapsed that column to 0px")
  assert.equal(base(".setting-head").get("display"), "flex", "the label, status chips and help mark share one line")
  assert.equal(base(".setting-main .setting-head").get("display"), undefined, "the row does not turn that line back into a block")
})

test("the hint keeps one voice inside the layer and the label is a quiet text trigger", () => {
  const badge = base(".setting-badge")
  assert.equal(badge.get("border"), "0", "a state chip is a word; an outlined chip would be a second control shape")
  assert.equal(badge.get("padding"), "0")
  assert.equal(badge.get("background"), undefined, "no fill either")
  assert.equal(badge.get("font-family"), "var(--font-sans)", "the meta line is prose about the row, not a log")
  assert.equal(badge.get("color"), "var(--fg-muted)")
  const meta = base(".setting-notes-meta")
  assert.equal(meta.get("font-family"), "var(--font-sans)", "one family on the line")
  assert.equal(meta.get("color"), "var(--fg-muted)")
  assert.equal(base(".setting-bounds").get("font-family"), "inherit", "the bounds inherit the line instead of restyling it")
  assert.equal(base(".setting-default").get("font-family"), "inherit")
  const label = base(".setting-label")
  assert.equal(label.get("border"), "0", "the field name trigger keeps no button frame")
  assert.equal(label.get("background"), "none", "and no fill")
  assert.equal(label.get("padding"), "0")
  assert.equal(label.get("font-family"), "inherit")
  assert.equal(label.get("cursor"), "help", "the name reads as the help target it is")
  assert.equal(base(".setting-more").get("color"), "var(--fg-muted)", "说明 is a tertiary action, so it is not the accent")
  assert.equal(base(".setting-more").get("font-family"), "inherit")
})

test("every row on a phone is one full-width column, so the control and its actions stack under the label", () => {
  const phone = mediaBodies("(max-width: 900px)")
  const row = declarationsIn(phone, ".settings-body .setting-row")
  assert.equal(
    row.get("grid-template-columns"),
    "minmax(0, 1fr)",
    "one track: the label, control and action band each take the whole width instead of the left half",
  )
  assert.equal(declarationsIn(phone, ".settings-body .setting-main").get("grid-column"), "1 / -1")
  assert.equal(declarationsIn(phone, ".settings-body .setting-bar").get("grid-column"), "1 / -1")
  const perRow = [...selectorsOf("(max-width: 900px)")].filter((selector) => selector.startsWith(".settings-body .setting-row"))
  assert.deepEqual(perRow, [".settings-body .setting-row"], "one rule sizes every row's tracks: a :has() variant would let one row's meta line resize the column its neighbours share")
  assert.equal(declarationsIn(phone, ".settings-body .setting-input").size, 0, "the phone block stops stripping the input's border and fill")
  assert.equal(declarationsIn(phone, ".settings-body .setting-select").get("border"), undefined, "the select keeps the control frame it shares with the input")
})
