import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { EMPTY_RESPONSE_NOTE, MAX_EMPTY_ATTEMPTS, isEmptyAnswer } from "../../src/engine/agent-types.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const source = readFileSync(path.join(repoRoot, "src/engine/durable/model.ts"), "utf8")

const turnSource = ["engine.ts", "phase.ts"]
  .map((file) => readFileSync(path.join(repoRoot, "src/engine/durable", file), "utf8"))
  .join("\n")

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
  const loop = /for \(let attempt = 1; attempt < MAX_EMPTY_ATTEMPTS && isEmptyAnswer\(response\); attempt \+= 1\)/.exec(source)
  assert.ok(loop, "the turn must retry while the answer stays empty")
  const retried = source.slice(source.indexOf("for (let attempt = 1; attempt < MAX_EMPTY_ATTEMPTS"), source.indexOf("hooks?.onEmptyAnswer?.()", source.indexOf("for (let attempt = 1")))
  assert.match(retried, /response = await askOnce\(/, "every retry must issue a fresh request")
  assert.match(retried, /delta\("", \{ reset: true(?:, resetReason: "retry")? \}\)/, "a retry must reset the streamed answer so the second pass starts clean")
  assert.ok(MAX_EMPTY_ATTEMPTS >= 2, "at least one retry must happen")
})

test("an answer that stays empty is surfaced as a non fatal error", () => {
  assert.ok(source.includes("if (isEmptyAnswer(response)) hooks?.onEmptyAnswer?.()"), "the empty reply must be reported, not swallowed")
  assert.ok(
    turnSource.includes("appendError({ message: EMPTY_RESPONSE_NOTE, fatal: false })"),
    "the durable turn records it as a non fatal error",
  )
  assert.match(EMPTY_RESPONSE_NOTE, /empty/, "the note must name the failure")
})
