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
