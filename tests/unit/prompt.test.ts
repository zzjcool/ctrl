import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { buildSystemPrompt } from "../../src/server/routes.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { focusPromptBlock, upsertFocus } from "../../src/memory/focus.ts"

const homes: string[] = []
after(() => {

  homes.length = 0
})

async function agentHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-prompt-"))
  homes.push(home)
  return home
}

test("the prompt keeps the profile and the focus out of it", async () => {
  const home = await agentHome()
  await writeFile(path.join(home, "profile.md"), "# 用户\n- 只说中文\n- 在做一个叫 ctrl 的 agent\n", "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  const shipping = upsertFocus(db, { text: "把记忆层收尾", state: "doing", evidence: ["tsc"] })
  const readme = upsertFocus(db, { text: "写 README", state: "open", accept: "段落齐全" })
  upsertFocus(db, { text: "已经做完的事", state: "done" })
  const long = "y".repeat(60)
  const opened = upsertFocus(db, { text: "补一条 contract", state: "open", evidence: [long] })

  const prompt = buildSystemPrompt({ name: "scout", cwd: "/tmp/work" })
  assert.match(prompt, /You are scout, a persistent agent/)
  assert.match(prompt, /Your workspace is \/tmp\/work/)
  assert.doesNotMatch(prompt, /src\/web\/public follows DESIGN\.md/, "the prompt no longer hardcodes the web contract")
  assert.doesNotMatch(prompt, /# What you know about this person/, "a dream rewrite must not move the cached prefix")
  assert.doesNotMatch(prompt, /只说中文/)
  assert.doesNotMatch(prompt, /# Focus/)
  assert.doesNotMatch(prompt, new RegExp(shipping.id))

  const block = focusPromptBlock(db)
  assert.ok(block.includes(`- [doing] ${shipping.id} 把记忆层收尾（0-1d, evidence: tsc）`), block)
  assert.ok(block.includes(`- [open] ${readme.id} 写 README（0-1d, no evidence）`), block)
  assert.ok(block.includes(`- [open] ${opened.id} 补一条 contract（0-1d, evidence: ${"y".repeat(40)}…）`), block)
  assert.doesNotMatch(block, /已经做完的事/, "done items stay out of the prompt")
  db.close()
})

test("an absent profile and an absent focus leave just the identity", async () => {
  const prompt = buildSystemPrompt({ name: "scout", cwd: "/tmp" })
  assert.match(prompt, /You are scout/)
  assert.doesNotMatch(prompt, /# What you know about this person/)
  assert.doesNotMatch(prompt, /# Focus/)
  assert.doesNotMatch(prompt, /以下是你当前的 focus 列表/)
})
