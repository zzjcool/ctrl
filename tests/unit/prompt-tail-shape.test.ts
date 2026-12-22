import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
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
import { rmTree } from "../support/scratch.ts"

const PROFILE = "## 用户偏好\n- 只说中文"

const AGENTS_MD = "## 汇报\n- 先给结论再给理由"

const homes: string[] = []

after(async () => {
  for (const home of homes) await rmTree(home)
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

test("the turn tail is the focus list, the prose question and the memory catalogue line, in that order", async () => {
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
      FOCUS_PROMPT_HEADING,
      PROSE_QUESTION_PROMPT_HEADING,
      MEMORY_CATALOGUE_PREFIX,
    ])
    assert.deepEqual(
      [...order].sort((left, right) => left - right),
      order,
      `the three blocks are out of order:\n${tail}`,
    )
    assert.equal(tail.split("\n").at(-1), memoryCatalogueLine(db), "the catalogue line closes the tail")
    assert.match(tail, /把尾块的最终形态钉住/u)
    assert.match(tail, /要不要顺手把 B 也改掉/u)
    assert.equal(tail.includes(PROFILE_PROMPT_HEADING), false, "no profile block rides in the tail")
    assert.equal(tail.includes("只说中文"), false, "no profile line rides in the tail")
    assert.equal(tail.includes(PROMPT_TAIL_AGENTS_MD_HEADING), false, "no AGENTS.md block rides in the tail")
    assert.equal(tail.includes("先给结论再给理由"), false, "no AGENTS.md line rides in the tail")
    assert.equal(tail.split(FOCUS_PROMPT_HEADING).length - 1, 1, "one focus block")
    assert.equal(tail.split(PROSE_QUESTION_PROMPT_HEADING).length - 1, 1, "one prose-question block")
    assert.equal(tail.split(MEMORY_CATALOGUE_PREFIX).length - 1, 1, "one catalogue line")
    assert.equal(tail.includes("Recalled memory:"), false, "no auto-recall block rides in the tail")
    assert.equal(tail.includes("\n- [fact; "), false, "no recalled rows ride in the tail")
    assert.equal(stripPromptTail(`下一轮的原话\n\n${tail}`), "下一轮的原话", "the whole tail strips like one block")
  } finally {
    db.close()
  }
})

test("a tail with no focused work or prose question is just the memory catalogue line", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  await writeFile(agentsMdPath(home), `${AGENTS_MD}\n`, "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    addMemory(db, { text: "the catalogue line stands alone", kind: "lesson", importance: 0.6 })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const tail = turnPromptTail(home, db, "", session, session.lastSeq())
    assert.equal(tail, memoryCatalogueLine(db))
    assert.equal(tail.includes(PROFILE_PROMPT_HEADING), false)
    assert.equal(tail.includes(PROMPT_TAIL_AGENTS_MD_HEADING), false)
    assert.equal(tail.includes(FOCUS_PROMPT_HEADING), false, "no focus block without focused work")
    assert.equal(tail.includes(PROSE_QUESTION_PROMPT_HEADING), false, "no question note without a prose question")
  } finally {
    db.close()
  }
})

test("turnPromptTail never recalls anything: the tail is three blocks and no memory search", () => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/server/agent-routes.ts")
  const source = readFileSync(file, "utf8")
  const start = source.indexOf("export function turnPromptTail(")
  assert.notEqual(start, -1, "the tail builder is findable in the source")
  const rest = source.slice(start + 1)
  const next = rest.indexOf("\nexport ")
  const body = next < 0 ? rest : rest.slice(0, next)
  assert.match(body, /renderProseQuestionPromptBlock|askGateBlock/u)
  assert.match(body, /memoryCatalogueLine/u)
  assert.doesNotMatch(body, /renderProfilePromptBlock|renderAgentsMdPromptBlock|readProfile|readAgentsMd/u)
  assert.doesNotMatch(body, /recall|Recall|searchMemories/u, "the tail never runs a memory search of its own")
  const blocks = body.split("composePromptTail([")[1]?.split("])")[0] ?? ""
  assert.equal(
    blocks.split("\n").filter((line) => line.trim().endsWith(",")).length,
    3,
    `the tail composes exactly three blocks:\n${blocks}`,
  )
})
