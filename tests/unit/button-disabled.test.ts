import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

type Block = { selectors: string[]; body: string }

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function parseBlocks(source: string, out: Block[] = []): Block[] {
  const text = stripComments(source)
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue
    let depth = 0
    let close = i
    for (; close < text.length; close++) {
      if (text[close] === "{") depth += 1
      else if (text[close] === "}") {
        depth -= 1
        if (depth === 0) break
      }
    }
    const head = text.slice(start, i).trim()
    const inner = text.slice(i + 1, close)
    if (head.startsWith("@")) parseBlocks(inner, out)
    else out.push({ selectors: head.split(",").map((part) => part.trim().replace(/\s+/g, " ")).filter(Boolean), body: inner })
    i = close
    start = close + 1
  }
  return out
}

const blocks = parseBlocks(css)

function soleBlock(selector: string): Block {
  const found = blocks.filter((block) => block.selectors.length === 1 && block.selectors[0] === selector)
  assert.equal(found.length, 1, `styles.css must have exactly one ${selector} rule, found ${found.length}`)
  return found[0]
}

function sharedBlock(selector: string): Block {
  const found = blocks.filter((block) => block.selectors.includes(selector))
  assert.equal(found.length, 1, `styles.css must have exactly one rule for ${selector}, found ${found.length}`)
  return found[0]
}

function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon < 0) continue
    const prop = chunk.slice(0, colon).trim().toLowerCase()
    if (!prop) continue
    out.set(prop, chunk.slice(colon + 1).trim().replace(/\s+/g, " "))
  }
  return out
}

function decls(selector: string): Map<string, string> {
  return declarations(sharedBlock(selector).body)
}

function soleDecls(selector: string): Map<string, string> {
  return declarations(soleBlock(selector).body)
}

function enabledFootSpecs(): { selector: string; props: Map<string, string> }[] {
  return DISABLED.map((selector) => {
    const enabled = selector.replace(":disabled", "")
    return { selector: enabled, props: soleDecls(enabled) }
  })
}

const FOOT_BOX_PROPS = ["padding", "border", "border-radius", "font-size", "line-height", "cursor", "white-space"]

test("the enabled apply and discard pills share one box, so neither can drift on its own", () => {
  const [apply, discard] = enabledFootSpecs()
  for (const prop of FOOT_BOX_PROPS) {
    assert.ok(apply.props.has(prop), `the enabled ${apply.selector} must declare ${prop}`)
    assert.ok(discard.props.has(prop), `the enabled ${discard.selector} must declare ${prop}`)
    assert.equal(
      apply.props.get(prop),
      discard.props.get(prop),
      `.btn-apply and .btn-discard must not drift apart on ${prop}: apply has "${apply.props.get(prop)}", discard has "${discard.props.get(prop)}"`,
    )
  }
})

function backgroundOf(props: Map<string, string>): string | undefined {
  return props.get("background") ?? props.get("background-color")
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.replace("#", ""), 16)
  const r = (value >> 16) & 0xff
  const g = (value >> 8) & 0xff
  const b = value & 0xff
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function relativeContrast(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const DISABLED = [".btn-apply:disabled", ".btn-discard:disabled"]

test("a disabled apply pill drops the accent fill and becomes a hollow outline", () => {
  const props = decls(".btn-apply:disabled")
  const background = backgroundOf(props)
  assert.ok(background, "the disabled apply pill must override its background")
  assert.equal(background, "transparent", "the disabled pill must not paint a filled block")
  assert.doesNotMatch(sharedBlock(".btn-apply:disabled").body, /var\(--accent\)/, "accent fill belongs to the enabled state only")
})

test("a disabled pill dims its label instead of fading the whole button", () => {
  const props = decls(".btn-apply:disabled")
  const color = props.get("color")
  assert.ok(color, "the disabled pill must override color")
  assert.notEqual(color, "#0b1017", "the disabled label must not reuse the enabled dark-on-accent ink")
  assert.equal(color, "var(--fg-mute)", "disabled ink is its own step, between the secondary and the faintest text")
  assert.notEqual(color, soleDecls(".btn-apply").get("color"), "enabled and disabled ink have to differ")
  assert.equal(props.get("cursor"), "default", "a disabled pill keeps the default cursor")
  assert.equal(props.get("font-weight"), "400", "a disabled pill must not keep the heavy 560 label")
})

test("apply and discard disabled states live in one rule so they cannot drift apart", () => {
  const shared = sharedBlock(".btn-apply:disabled")
  assert.deepEqual(shared.selectors, DISABLED, "one rule must name both disabled pills and nothing else")
  assert.equal(sharedBlock(".btn-discard:disabled"), shared, "discard must not carry its own private disabled block")
  const disabledRules = blocks.filter((block) =>
    block.selectors.some((selector) => /\.btn-(apply|discard):disabled$/.test(selector)),
  )
  assert.deepEqual(
    disabledRules.map((block) => block.selectors),
    [DISABLED],
    "there must be exactly one :disabled rule for the foot buttons",
  )
})

test("the disabled pill is spelled out, not faked with opacity", () => {
  for (const selector of DISABLED) {
    const props = decls(selector)
    const opacity = props.get("opacity")
    assert.ok(
      opacity === undefined || Number.parseFloat(opacity) === 1,
      `${selector} must not fade the whole button to show it is unusable (opacity: ${opacity})`,
    )
    const cues = ["background", "background-color", "color", "border-color"].filter((prop) => props.has(prop))
    assert.ok(cues.length >= 2, `${selector} needs explicit cues, got ${cues.join(", ") || "none"}`)
  }
})

test("the disabled outline uses its own stroke token while the secondary pill keeps the enabled control stroke", () => {
  assert.equal(decls(".btn-apply:disabled").get("border-color"), "var(--stroke-control-disabled)")
  assert.equal(decls(".btn-discard").get("border"), "1px solid var(--stroke-control)", "the secondary pill keeps its outline")
  assert.notEqual(
    decls(".btn-apply:disabled").get("border-color"),
    soleDecls(".btn-apply").get("border-color"),
    "a disabled fill needs a visible outline even though the enabled fill has none",
  )
})

test("the disabled state only changes paint, never geometry", () => {
  const props = decls(".btn-apply:disabled")
  for (const prop of ["padding", "width", "min-width", "height", "border-width", "border-radius", "font-size"]) {
    assert.equal(props.has(prop), false, `the disabled pill must not resize itself with ${prop}`)
  }
  for (const { selector, props: enabled } of enabledFootSpecs()) {
    assert.equal(enabled.get("cursor"), "pointer", `the enabled ${selector} is still clickable`)
  }
})

test("the muted ink clears AA on the drawer in both themes and stays dimmer than the secondary label", () => {
  const roots = blocks
    .filter(
      (block) =>
        block.selectors.length === 1 &&
        (block.selectors[0] === ":root" || block.selectors[0] === ':root:not([data-theme="light"])'),
    )
    .map((block) => declarations(block.body))
    .filter((tokens) => tokens.has("--panel") && tokens.has("--fg-mute"))
  assert.equal(roots.length, 2, "one palette :root per theme")
  assert.notEqual(roots[0].get("--panel"), roots[1].get("--panel"), "the two palettes must not be the same theme")
  for (const [index, name] of ["dark", "light"].entries()) {
    const tokens = roots[index]
    const mute = tokens.get("--fg-mute")
    const dim = tokens.get("--fg-dim")
    const faint = tokens.get("--fg-faint")
    const drawer = tokens.get("--panel")
    assert.ok(mute && dim && faint && drawer, `${name} :root must spell the ink ramp and the drawer colour`)
    const muted = relativeContrast(mute, drawer)
    const secondary = relativeContrast(dim, drawer)
    assert.ok(
      muted >= 4.5,
      `${name} disabled ink is ${muted.toFixed(2)}:1 on the drawer — under the 4.5:1 floor for 11.5px text`,
    )
    assert.ok(muted < secondary, `${name} disabled ink (${muted.toFixed(2)}:1) must stay under the secondary label (${secondary.toFixed(2)}:1)`)
    assert.ok(
      relativeContrast(faint, drawer) < muted,
      `${name} --fg-faint (${relativeContrast(faint, drawer).toFixed(2)}:1) is the one that fails AA, so mute sits above it`,
    )
  }
})

test("the enabled apply pill keeps its accent fill and dark ink", () => {
  const props = soleDecls(".btn-apply")
  assert.equal(props.get("background"), "var(--accent)")
  assert.equal(props.get("color"), "var(--on-accent)")
  assert.equal(props.get("font-weight"), "var(--weight-semibold)")
  assert.equal(backgroundOf(props), "var(--accent)", "the filled accent pill is the enabled state")
  assert.deepEqual(soleBlock(".btn-apply").selectors, [".btn-apply"], "the accent fill stays on the bare selector")
})

test("hover feedback stays behind a :not(:disabled) guard", () => {
  for (const selector of [".btn-apply:hover:not(:disabled)", ".btn-discard:hover:not(:disabled)"]) {
    assert.deepEqual(sharedBlock(selector).selectors, [selector], `${selector} must exist and stand alone`)
  }
  const bare = blocks.filter((block) => block.selectors.some((selector) => /^\.btn-(apply|discard):hover$/.test(selector)))
  assert.deepEqual(bare, [], "no hover rule may fire on a disabled pill")
  assert.match(sharedBlock(".btn-apply:hover:not(:disabled)").body, /filter:\s*brightness\(1\.08\)/)
})

test("the disabled state is the disabled attribute, not a parallel class", () => {
  for (const source of [css, appJs]) {
    assert.doesNotMatch(source, /\.btn-(?:apply|discard)[\w-]*\.is-[\w-]*disabled/, "no is-disabled companion class")
    assert.doesNotMatch(source, /isDisabled|is-disabled/, "disabled is spelled by the boolean attribute, not a second flag")
  }
})

test("the console only disables apply and discard through the disabled property", () => {
  assert.match(
    appJs,
    /els\.proposalApply\.disabled = !canApply \|\| busy \|\| restarting \|\| applied/,
    "apply is disabled through the attribute",
  )
  assert.match(appJs, /els\.proposalDiscard\.disabled = !canDiscard/, "discard is disabled through the attribute")
  assert.doesNotMatch(appJs, /proposalApply\.classList|proposalDiscard\.classList/, "no class toggling on the foot buttons")
})
