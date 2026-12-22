import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/log.ts"
import { PROFILE_SECTIONS, readProfile, writeProfile } from "../../src/memory/profile.ts"
import { PROFILE_PROMPT_HEADING, renderProfilePromptBlock } from "../../src/memory/prompt-tail.ts"
import { turnPromptTail } from "../../src/server/agent-routes.ts"
import { rmTree } from "../support/scratch.ts"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-profile-empty-"))
  homes.push(home)
  return home
}

function headings(text: string): string[] {
  return PROFILE_SECTIONS.filter((title) => text.includes(`## ${title}`))
}

function emptyProfile(): string {
  return PROFILE_SECTIONS.map((title) => `## ${title}\n`).join("\n")
}

function tailOf(home: string): string {
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  return turnPromptTail(home, undefined, "", session, session.lastSeq())
}

test("a profile whose sections are all empty renders nothing at all", async () => {
  const profile = emptyProfile()
  assert.equal(headings(profile).length, PROFILE_SECTIONS.length, "the fixture really carries the four headings")
  assert.equal(renderProfilePromptBlock(profile), "", "no heading, no body, no delimiter")

  const home = await newHome()
  writeProfile(home, profile)
  const tail = tailOf(home)
  assert.equal(tail.includes(PROFILE_PROMPT_HEADING), false, `the empty profile still reached the tail:\n${tail}`)
  assert.equal(tail.includes("长期档案"), false)
  assert.deepEqual(headings(tail), [], "none of the four headings survives")
  assert.equal(tail.includes("---"), false, "and the delimiter does not arrive without a block")
})

test("only the section that has content is rendered", async () => {
  const profile = ["## 用户偏好", "", "## 长期约定", "- 交活前跑全量测试", "", "## 系统现状", "", "## 进行中主线"].join("\n")
  const block = renderProfilePromptBlock(profile)
  assert.ok(block.includes(PROFILE_PROMPT_HEADING), "one non-empty section is enough for the block")
  assert.deepEqual(headings(block), ["长期约定"])
  assert.ok(block.includes("- 交活前跑全量测试"))

  const home = await newHome()
  writeProfile(home, profile)
  const tail = tailOf(home)
  assert.deepEqual(headings(tail), [], "the turn tail no longer injects the profile file")
  assert.equal(tail.includes("- 交活前跑全量测试"), false)
})

test("two sections with content both render, in the order they hold in the file", () => {
  const profile = ["## 用户偏好", "- 只说中文", "", "## 长期约定", "", "## 系统现状", "- 记忆库是 SQLite", "", "## 进行中主线"].join("\n")
  const block = renderProfilePromptBlock(profile)
  assert.deepEqual(headings(block), ["用户偏好", "系统现状"])
  assert.ok(block.indexOf("## 用户偏好") < block.indexOf("## 系统现状"), "the two surviving sections keep their order")
  assert.ok(block.indexOf("## 系统现状") < block.indexOf("- 记忆库是 SQLite"), "each heading keeps its body")
})

test("the dream note only appears when at least one section carries content", async () => {
  assert.equal(renderProfilePromptBlock(emptyProfile()).includes(PROFILE_PROMPT_HEADING), false)
  const block = renderProfilePromptBlock(`## 用户偏好\n- 只说中文\n\n## 进行中主线`)
  assert.equal(block.split(PROFILE_PROMPT_HEADING).length - 1, 1, "one note, one block")
  assert.match(block, /由 dream 低频重写/u, "the note still explains where the profile comes from")
  assert.doesNotMatch(block, /## 进行中主线/u)
})

test("a missing profile.md renders nothing and never throws", async () => {
  const home = await newHome()
  assert.equal(readProfile(home), undefined, "the fixture has no profile on disk")
  assert.equal(renderProfilePromptBlock(""), "")
  const tail = tailOf(home)
  assert.equal(tail, "", `an absent profile contributes no tail:\n${tail}`)
})

test("a profile without headings still renders, so the filter never eats a legacy body", () => {
  const legacy = "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent"
  const block = renderProfilePromptBlock(legacy)
  assert.ok(block.includes(legacy), `the whole body must survive:\n${block}`)
  assert.equal(block.includes(PROFILE_PROMPT_HEADING), true)
})
