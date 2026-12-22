import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/log.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { PROFILE_MAX_BYTES } from "../../src/memory/profile.ts"
import {
  DEFAULT_PROMPT_TAIL_MAX_CHARS,
  PROFILE_PROMPT_HEADING,
  PROMPT_TAIL_AGENTS_MD_HEADING,
  PROMPT_TAIL_PROFILE_MAX_BYTES,
  PROMPT_TAIL_PROFILE_TRUNCATION_MARK,
  composePromptTail,
  renderProfilePromptBlock,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { writeProfile } from "../../src/memory/profile.ts"
import { memoryCatalogueLine } from "../../src/memory/recall.ts"
import { turnPromptTail } from "../../src/server/agent-routes.ts"
import { rmTree } from "../support/scratch.ts"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-profile-inject-"))
  homes.push(home)
  return home
}

function profileBlockOf(tail: string): string {
  const at = tail.indexOf(`${PROFILE_PROMPT_HEADING}`)
  assert.notEqual(at, -1, `the tail is missing the profile block:\n${tail.slice(0, 200)}`)
  const start = tail.lastIndexOf("---", at)
  const end = tail.indexOf("\n---", start + 3)
  assert.ok(end > start, "the profile block is delimited")
  return tail.slice(start, end + 4)
}

test("renderProfilePromptBlock carries a profile that fits the budget whole, not clipped at 3500 characters", () => {
  const body = `## 系统现状\n${"a".repeat(PROFILE_MAX_BYTES - 17)}`
  assert.equal(Buffer.byteLength(`${body}\n`, "utf8"), PROFILE_MAX_BYTES, "the fixture sits exactly on the budget")
  const block = renderProfilePromptBlock(body)
  assert.equal(block.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), false, "a compliant profile is never truncated")
  assert.equal(block.includes(body), true, "every line of the profile reaches the rendered block")
  const delimited = profileBlockOf(block)
  assert.ok(Buffer.byteLength(delimited, "utf8") <= PROMPT_TAIL_PROFILE_MAX_BYTES + 200)
  assert.equal(stripPromptTail(`问题\n\n${block}`), "问题", "and the whole block still strips")
})

test("the profile cap counts bytes, so a Chinese profile on the budget still arrives in full", () => {
  const line = "- 一条中文偏好"
  const count = Math.floor((PROFILE_MAX_BYTES - 20) / Buffer.byteLength(`${line}\n`, "utf8"))
  const body = `## 用户偏好\n${Array.from({ length: count }, () => line).join("\n")}`
  assert.ok(Buffer.byteLength(`${body}\n`, "utf8") <= PROFILE_MAX_BYTES)
  const block = renderProfilePromptBlock(body)
  assert.equal(block.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), false)
  assert.equal(block.includes(body), true)
})

test("a line that does not fit is clipped, and the lines after it are not silently dropped from the head", () => {
  const head = ["## 系统现状", ...Array.from({ length: 5 }, (_, index) => `- 第 ${index} 行`)].join("\n")
  const long = `- ${"y".repeat(12_000)}`
  const block = renderProfilePromptBlock(`${head}\n${long}`)
  const tail = composePromptTail([block])
  assert.equal(tail.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), true, "the block is clipped")
  assert.equal(tail.includes(head), true, "every line that fits is kept")
  assert.ok(tail.includes("yyyyyyyyyy"), "the long line keeps a clipped prefix instead of vanishing")
  assert.equal(tail.includes("y".repeat(12_000)), false, "and it is not carried whole")
  const kept = profileBlockOf(tail)
  assert.ok(Buffer.byteLength(kept, "utf8") <= PROMPT_TAIL_PROFILE_MAX_BYTES + 200, `the block is ${Buffer.byteLength(kept, "utf8")} bytes`)
})

test("the memory catalogue line closes the tail without injecting an oversized profile or AGENTS.md", async () => {
  const home = await newHome()
  writeProfile(home, `## 系统现状\n${"z".repeat(30_000)}`)
  await writeFile(path.join(home, "AGENTS.md"), `${"w".repeat(20_000)}\n`, "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    addMemory(db, { text: "the catalogue line is the last thing the model reads", kind: "fact" })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const tail = turnPromptTail(home, db, "", session, session.lastSeq())
    assert.equal(tail.split("\n").at(-1), memoryCatalogueLine(db), "the catalogue line is still last")
    assert.ok(tail.length <= DEFAULT_PROMPT_TAIL_MAX_CHARS, `the tail is ${tail.length} chars`)
    assert.equal(tail.includes(PROMPT_TAIL_PROFILE_TRUNCATION_MARK), false)
    assert.equal(tail.includes(PROFILE_PROMPT_HEADING), false, "the profile stays out of the turn tail")
    assert.equal(tail.includes("zzzzzzzzzz"), false)
    assert.equal(tail.includes(PROMPT_TAIL_AGENTS_MD_HEADING), false, "AGENTS.md stays out of the turn tail")
    assert.equal(tail.includes("wwwwwwwwww"), false)
    assert.equal(stripPromptTail(`问题\n\n${tail}`), "问题")
  } finally {
    db.close()
  }
})
