import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyLead } from "../../src/web/public/ink-block.js"

test("block classifier defers quote space, thematic breaks, headings, and list markers", () => {
  assert.equal(classifyLead(">", false).kind, "pending")
  assert.equal(classifyLead("> ", true).kind, "quote")
  assert.equal(classifyLead(">引用", true).kind, "quote")
  assert.equal(classifyLead("---", false).kind, "pending")
  assert.equal(classifyLead("---", true).kind, "hr")
  assert.equal(classifyLead("- - -", true).kind, "hr")
  assert.equal(classifyLead("--", true).kind, "paragraph")
  assert.equal(classifyLead("### 标题", true).level, 3)
  assert.equal(classifyLead("####### 标题", true).kind, "paragraph")
})

test("block classifier reports list kinds and ordered starts before content resolves", () => {
  assert.equal(classifyLead("3", false).kind, "pending")
  assert.equal(classifyLead("3.", false).kind, "pending")
  const ordered = classifyLead("3. ", true)
  assert.equal(ordered.kind, "list")
  assert.equal(ordered.ordered, true)
  assert.equal(ordered.start, 3)
  assert.equal(classifyLead("- [ ]", true).kind, "list")
  assert.equal(classifyLead("*", false).kind, "pending")
  assert.equal(classifyLead("**粗体", true).kind, "paragraph")
  assert.equal(classifyLead("| a | b |", true).kind, "table")
})
