import assert from "node:assert/strict"
import { test } from "node:test"
import { parseNameStatus } from "../../src/selfedit/apply.ts"
import { UI_ONLY_PREFIXES, uiOnlyScope, withinUiOnly } from "../../src/server/ui-only-scope.ts"

function scope(text: string): ReturnType<typeof uiOnlyScope> {
  return uiOnlyScope(parseNameStatus(text))
}

test("a diff that only touches the public web files is ui-only", () => {
  assert.deepEqual(scope("M\tsrc/web/public/app.js\nA\tsrc/web/public/badge.css\n"), { ok: true })
  assert.equal(UI_ONLY_PREFIXES.includes("src/web/public/"), true)
  assert.equal(withinUiOnly("src/web/public/app.js"), true)
})

test("a diff that only touches tests is ui-only", () => {
  assert.deepEqual(scope("M\ttests/unit/markdown.test.ts\n"), { ok: true })
  assert.equal(withinUiOnly("tests/unit/markdown.test.ts"), true)
})

test("a diff that mixes the public web files and tests is ui-only", () => {
  assert.deepEqual(scope("M\tsrc/web/public/app.js\nM\ttests/unit/markdown.test.ts\n"), { ok: true })
})

test("a server file breaks the ui-only scope and the reason names it", () => {
  const checked = scope("M\tsrc/web/public/app.js\nM\tsrc/server/foo.ts\n")
  assert.equal(checked.ok, false)
  assert.equal(checked.reason, "touches src/server/foo.ts outside src/web/public/** and tests/**")
})

test("an engine file breaks the ui-only scope", () => {
  const checked = scope("M\tsrc/engine/log.ts\n")
  assert.equal(checked.ok, false)
  assert.match(String(checked.reason), /src\/engine\/log\.ts/)
})

test("an empty diff is not ui-only", () => {
  assert.deepEqual(uiOnlyScope([]), { ok: false, reason: "no changes" })
  assert.deepEqual(scope(""), { ok: false, reason: "no changes" })
})

test("a prefix lookalike next to the public dir is not ui-only", () => {
  assert.equal(withinUiOnly("src/web/publicx/foo.ts"), false)
  const checked = scope("M\tsrc/web/publicx/foo.ts\n")
  assert.equal(checked.ok, false)
  assert.equal(checked.reason, "touches src/web/publicx/foo.ts outside src/web/public/** and tests/**")
  assert.equal(withinUiOnly("testsuite/x.ts"), false)
})

test("deleting a test file stays inside the ui-only scope", () => {
  assert.deepEqual(scope("D\ttests/unit/x.test.ts\n"), { ok: true })
})

test("renaming a public asset to another public path stays inside the scope", () => {
  assert.deepEqual(scope("R100\tsrc/web/public/a.js\tsrc/web/public/b.js\n"), { ok: true })
})

test("renaming a public asset into the server breaks the scope", () => {
  const checked = scope("R100\tsrc/web/public/a.js\tsrc/server/b.ts\n")
  assert.equal(checked.ok, false)
  assert.equal(checked.reason, "touches src/server/b.ts outside src/web/public/** and tests/**")
})
