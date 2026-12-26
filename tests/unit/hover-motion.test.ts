import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const read = (name: string): string => readFileSync(path.join(publicDir, name), "utf8")
const styles = read("styles.css")
const revamp = read("revamp.css")
const focusQuestion = read("focus-question.css")
const compact = read("composer.css")
const attach = read("attach.css")

function splitMedia(source: string): { base: string; media: Array<{ query: string; body: string }> } {
  const media: Array<{ query: string; body: string }> = []
  let base = ""
  let cursor = 0
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const open = source.indexOf("{", match.index)
    let depth = 0
    let index = open
    for (; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1
      if (source[index] === "}") depth -= 1
      if (depth === 0) break
    }
    base += source.slice(cursor, match.index)
    media.push({ query: (match[1] ?? "").replace(/\s+/g, " ").trim(), body: source.slice(open + 1, index) })
    cursor = index + 1
    opener.lastIndex = cursor
  }
  return { base: base + source.slice(cursor), media }
}

function hoverBodies(split: ReturnType<typeof splitMedia>): string {
  return split.media
    .filter((block) => block.query === "(hover: hover)")
    .map((block) => block.body)
    .join("\n")
}

test("the jump pill keeps its anchor transform on hover and press", () => {
  assert.match(styles, /\.jump-pill \{[^}]*transform: translateX\(-50%\);/)
  assert.doesNotMatch(revamp, /\.jump-pill:hover\s*\{[^}]*transform/)
  assert.doesNotMatch(revamp, /\.jump-pill:active\s*\{[^}]*transform/)
  assert.match(styles, /@media \(hover: hover\) \{\s*\.jump-pill:hover\s*\{[^}]*border-color: var\(--accent\);[^}]*background: var\(--panel-2\);/)
})

test("button hover feedback changes color without moving the control", () => {
  assert.match(styles, /@media \(hover: hover\) \{\s*\.btn-send:hover:not\(:disabled\)\s*\{\s*background: var\(--fg-dim\);\s*\}\s*\}/)
  assert.doesNotMatch(styles, /\.btn-send:hover[^{]*\{[^}]*transform/)
  assert.doesNotMatch(revamp, /\.side-title:hover\s+\.icon\s*\{[^}]*transform/)
  assert.doesNotMatch(focusQuestion, /\.focus-stage-seg:hover\s+\.focus-seg-track/)
})

test("the composer controls keep hover on hover devices and paint only the press or open state", () => {
  const styled = splitMedia(styles)
  const attachSheet = splitMedia(attach)
  const compactSheet = splitMedia(compact)
  const hover = hoverBodies(styled)
  assert.match(hover, /\.icon-btn:hover\s*\{\s*color: var\(--fg\);\s*\}/, "icon hover is a hover-device ink shift")
  assert.doesNotMatch(styled.base, /\.icon-btn:hover/, "icon hover never leaks onto a finger")
  assert.doesNotMatch(hover, /\.icon-btn:hover\s*\{[^}]*background/, "hover never paints the same pill as the expanded state")
  assert.match(styled.base, /\.icon-btn:active,\s*\.icon-btn\.is-pressed\s*\{\s*background: var\(--surface-soft\);\s*color: var\(--fg\);\s*\}/, "pointer down keeps a pill of its own until release")
  assert.match(styled.base, /\.stop-button:active:not\(:disabled\),\s*\.stop-button\.is-pressed:not\(:disabled\)\s*\{\s*color: var\(--fail\);\s*background: color-mix\(in srgb, var\(--fail\) 14%, transparent\);\s*\}/, "stop presses red while held")
  assert.match(hover, /\.stop-button:hover:not\(:disabled\)\s*\{\s*color: var\(--fail\);\s*background: color-mix\(in srgb, var\(--fail\) 8%, transparent\);\s*\}/, "stop hover waits for a real pointer")
  assert.doesNotMatch(styled.base, /\.stop-button:hover/, "no sticky stop hover on touch")
  assert.match(hover, /\.queue-item-drop:hover\s*\{\s*color: var\(--fg\);\s*\}/, "queue item hover is gated")
  assert.match(hover, /\.queue-cancel:hover\s*\{\s*color: var\(--fg\);\s*\}/, "queue cancel hover is gated")
  assert.doesNotMatch(styled.base, /\.queue-item-drop:hover|\.queue-cancel:hover/, "no queue hover sits outside the hover gate")
  assert.match(styled.base, /\.queue-item-drop:active,\s*\.queue-item-drop\.is-pressed\s*\{\s*color: var\(--fg\);\s*\}/, "queue item drop has press feedback")
  assert.match(styled.base, /\.queue-cancel:active,\s*\.queue-cancel\.is-pressed\s*\{\s*color: var\(--fg-muted\);\s*\}/, "queue cancel has press feedback")
  assert.match(attachSheet.base, /\.composer-chip:focus-visible\s*\{\s*border-color: var\(--accent\);\s*color: var\(--fg-body\);\s*\}/, "chip focus stays keyboard visible")
  assert.match(attachSheet.base, /\.composer-chip:active,\s*\.composer-chip\.is-pressed\s*\{\s*border-color: var\(--accent\);\s*color: var\(--fg-body\);\s*\}/, "chip press keeps feedback")
  assert.match(hoverBodies(attachSheet), /\.composer-chip:hover\s*\{\s*border-color: var\(--accent\);\s*color: var\(--fg-body\);\s*\}/, "chip hover is gated")
  assert.doesNotMatch(attachSheet.base, /\.composer-chip:hover/, "a chip keeps no hover tint on touch")
  assert.match(compactSheet.base, /\.composer\.is-wide \.btn-expand\s*\{\s*background: var\(--surface-soft\);\s*color: var\(--fg\);\s*\}/, "only the open toggle keeps the pill")
})

test("keyboard focus keeps its visible ring while pointer presses leave no focus chrome", () => {
  const styled = splitMedia(styles)
  assert.match(styled.base, /\.icon-btn:focus-visible\s*\{\s*outline: 2px solid var\(--accent\);\s*outline-offset: 2px;\s*\}/, "tabbing to a toolbar icon shows its ring")
  assert.match(styled.base, /:where\(button, textarea, summary\):focus-visible,\s*\.side-menu-panel:focus-visible\s*\{\s*outline: 2px solid var\(--accent\);\s*outline-offset: 2px;\s*\}/, "buttons keep the shared keyboard ring")
  assert.doesNotMatch(styled.base, /\.(?:icon-btn|btn-send|btn-expand|btn-attach|stop-button|queue-cancel|queue-item-drop):focus\s*\{/, "no tool button paints on plain focus")
  assert.doesNotMatch(splitMedia(attach).base, /\.composer-chip:focus\s*\{/, "no chip paints on plain focus")
})
