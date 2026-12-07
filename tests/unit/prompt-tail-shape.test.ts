import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/log.ts"
import { agentsMdPath } from "../../src/memory/agents-md.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { focusPromptBlockWithIds, upsertFocus } from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING } from "../../src/memory/focus-prompt.ts"
import { addMemory } from "../../src/memory/memories.ts"
import { writeProfile } from "../../src/memory/profile.ts"
import {
  MEMORY_CATALOGUE_PREFIX,
  PROFILE_PROMPT_HEADING,
  PROSE_QUESTION_PROMPT_HEADING,
  PROMPT_TAIL_AGENTS_MD_HEADING,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { memoryCatalogueLine } from "../../src/memory/recall.ts"
import { turnPromptTail } from "../../src/server/agent-routes.ts"

const PROFILE = "## 用户偏好\n- 只说中文"

const AGENTS_MD = "## 汇报\n- 先给结论再给理由"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-tail-shape-"))
  homes.push(home)
  return home
}

function positions(tail: string, needles: readonly string[]): number[] {
  return needles.map((needle) => {
    const at = tail.indexOf(needle)
    assert.notEqual(at, -1, `the tail is missing ${needle}:\n${tail}`)
    return at
  })
}

test("the turn tail is profile, focus, AGENTS.md, the prose question and the memory catalogue line, in that order", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  await writeFile(agentsMdPath(home), `${AGENTS_MD}\n`, "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "把尾块的最终形态钉住", state: "doing", evidence: ["v-unit"] })
    addMemory(db, { text: "the tail carries one catalogue line", kind: "fact" })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    session.appendUserMessage("把 B 也一起改掉")
    session.appendAssistantMessage({ text: "A 改完了，测试全绿。要不要顺手把 B 也改掉？" })

    const tail = turnPromptTail(home, db, focusPromptBlockWithIds(db).block, session, session.lastSeq())
    const order = positions(tail, [
      PROFILE_PROMPT_HEADING,
      FOCUS_PROMPT_HEADING,
      PROMPT_TAIL_AGENTS_MD_HEADING,
      PROSE_QUESTION_PROMPT_HEADING,
      MEMORY_CATALOGUE_PREFIX,
    ])
    assert.deepEqual(
      [...order].sort((left, right) => left - right),
      order,
      `the five blocks are out of order:\n${tail}`,
    )
    assert.equal(tail.split("\n").at(-1), memoryCatalogueLine(db), "the catalogue line closes the tail")
    assert.match(tail, /只说中文/u)
    assert.match(tail, /先给结论再给理由/u)
    assert.match(tail, /把尾块的最终形态钉住/u)
    assert.match(tail, /要不要顺手把 B 也改掉/u)
    assert.equal(tail.includes("Recalled memory:"), false, "no auto-recall block rides in the tail")
    assert.equal(tail.includes("\n- [fact; "), false, "no recalled rows ride in the tail")
    assert.equal(stripPromptTail(`下一轮的原话\n\n${tail}`), "下一轮的原话", "the whole tail strips like one block")
  } finally {
    db.close()
  }
})

test("a tail with no focused work still keeps the other four blocks in order", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  await writeFile(agentsMdPath(home), `${AGENTS_MD}\n`, "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    addMemory(db, { text: "the catalogue line stands alone", kind: "lesson", importance: 0.6 })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const tail = turnPromptTail(home, db, "", session, session.lastSeq())
    const order = positions(tail, [PROFILE_PROMPT_HEADING, PROMPT_TAIL_AGENTS_MD_HEADING, MEMORY_CATALOGUE_PREFIX])
    assert.deepEqual([...order].sort((left, right) => left - right), order)
    assert.equal(tail.includes(FOCUS_PROMPT_HEADING), false, "no focus block without focused work")
    assert.equal(tail.includes(PROSE_QUESTION_PROMPT_HEADING), false, "no question note without a prose question")
  } finally {
    db.close()
  }
})
