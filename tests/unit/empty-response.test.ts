import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { EMPTY_RESPONSE_NOTE, MAX_EMPTY_ATTEMPTS, isEmptyAnswer } from "../../src/engine/sdk-agent.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const source = readFileSync(path.join(repoRoot, "src/engine/sdk-agent.ts"), "utf8")

test("a reply with no text and no tool calls counts as empty", () => {
  assert.equal(isEmptyAnswer({ text: "" }), true)
  assert.equal(isEmptyAnswer({ text: "", toolCalls: [] }), true)
  assert.equal(isEmptyAnswer({ text: "   \n\t " }), true)
})

test("a reply carrying text or tool calls is not empty", () => {
  assert.equal(isEmptyAnswer({ text: "ok" }), false)
  assert.equal(isEmptyAnswer({ text: "", toolCalls: [{ name: "bash" }] }), false)
})

test("the turn retries an empty answer before settling", () => {
  const loop = /while \(attempts < MAX_EMPTY_ATTEMPTS - 1 && isEmptyAnswer\(response\)\)/.exec(source)
  assert.ok(loop, "completeTurn must retry while the answer stays empty")
  const retried = source.slice(source.indexOf("while (attempts < MAX_EMPTY_ATTEMPTS - 1"), source.indexOf("pushStreamTextEnd(stream, live)", source.indexOf("while (attempts < MAX_EMPTY_ATTEMPTS - 1")))
  assert.match(retried, /response = await runOnce\(\)/, "every retry must issue a fresh request")
  assert.match(retried, /resetStream\(live\)/, "a retry must reset the streamed answer so the second pass starts clean")
  assert.ok(MAX_EMPTY_ATTEMPTS >= 2, "at least one retry must happen")
})

test("an answer that stays empty is surfaced as a non fatal error", () => {
  assert.ok(source.includes("isEmptyAnswer(response)) session.appendError({ message: EMPTY_RESPONSE_NOTE, fatal: false })"), "the empty reply must be recorded, not swallowed")
  assert.match(EMPTY_RESPONSE_NOTE, /empty/, "the note must name the failure")
})
