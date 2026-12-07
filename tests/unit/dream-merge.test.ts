import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  DREAM_INSTRUCTIONS,
  DREAM_MAX_TOKENS,
  DREAM_PAYLOAD_KEYS,
  lastDreamSeq,
  listDreamRuns,
  parseDreamPayload,
  readProfile,
  runDream,
  writeProfile,
  type DreamLlm,
} from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { edgesFor } from "../../src/memory/edges.ts"
import { addMemory, getMemory, listMemories } from "../../src/memory/memories.ts"
import { RETRO_MAX_LESSON_CHARS, RETRO_MAX_LESSONS } from "../../src/memory/retro.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const EVENTS: LogEvent[] = [
  { seq: 0, ts: "2026-11-20T07:50:00.000Z", type: "user_message", data: { text: "先补 typecheck 再改代码" } },
  { seq: 1, ts: "2026-11-20T07:51:00.000Z", type: "tool_result", data: { output: "tsc: error TS2322" } },
]

async function tempHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-dream-merge-"))
  dirs.push(home)
  return home
}

function clock(): () => Date {
  let at = Date.parse("2026-11-20T08:00:00.000Z")
  return () => new Date((at += 1_000))
}

interface Recorder {
  llm: DreamLlm
  readonly prompts: string[]
  readonly maxTokens: number[]
}

function scripted(reply: string): Recorder {
  const prompts: string[] = []
  const maxTokens: number[] = []
  return {
    prompts,
    maxTokens,
    llm: {
      async complete(request) {
        prompts.push(request.messages.map((message) => message.content).join("\n\n"))
        maxTokens.push(request.maxTokens ?? 0)
        return { text: reply }
      },
    },
  }
}

test("one model call returns memories, lessons, edges and profile patches", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    const at = clock()
    writeProfile(agentHome, `## 用户偏好\n- 喜欢中文回答`, at())
    const existing = addMemory(db, { text: "窗口压缩在每轮开始前做，先补 typecheck 再改代码", kind: "decision", now: at() })
    const peer = addMemory(db, { text: "先补 typecheck 再改代码，遇到 tsc error TS2322 必须先修", kind: "decision", now: at() })

    const reply = JSON.stringify({
      memories: [
        {
          kind: "decision",
          text: "窗口压缩在每轮开始前做，并保留摘要",
          supersedes: [existing.memory.id],
          sourceSeqs: [0, 1],
        },
      ],
      lessons: [{ text: "交活前跑一次 typecheck", scope: "code", confidence: 0.8 }],
      edges: [{ from: existing.memory.id, to: peer.memory.id, kind: "supports" }],
      profilePatches: [{ section: "用户偏好", mode: "append", text: "- 回答先给结论" }],
    })
    const recorder = scripted(reply)
    const warns: string[] = []
    const result = await runDream({
      db,
      agentHome,
      events: EVENTS,
      llm: recorder.llm,
      now: at,
      warn: (message) => warns.push(message),
    })
    assert.deepEqual(warns, [])

    assert.equal(result.error, undefined, `unexpected error: ${result.error}`)
    assert.equal(recorder.prompts.length, 1, "memories, lessons, edges and profile patches share one call")
    assert.equal(recorder.maxTokens[0], DREAM_MAX_TOKENS)
    assert.equal(result.added, 1)
    assert.equal(result.superseded, 1)
    assert.equal(result.lessons, 1, "the lesson count is reported from the same payload")

    const lessons = listMemories(db, { kind: "lesson" })
    assert.equal(lessons.length, 1)
    assert.deepEqual(lessons[0]?.tags, ["lesson", "code"])
    assert.equal(lessons[0]?.importance, 0.8)
    assert.equal(lessons[0]?.sourceFrom, 0)
    assert.equal(lessons[0]?.sourceTo, 1)

    const fresh = listMemories(db).find((row) => row.text.includes("保留摘要"))
    assert.ok(fresh, `the new memory landed: ${JSON.stringify(listMemories(db).map((row) => row.text))}`)
    assert.ok(
      edgesFor(db, existing.memory.id).some((edge) => edge.fromId === fresh.id && edge.kind === "refines"),
      "the supersede leaves a refines edge",
    )
    assert.ok(
      edgesFor(db, existing.memory.id).some((edge) => edge.fromId === existing.memory.id && edge.toId === peer.memory.id && edge.kind === "supports"),
      "the payload edge is written in the same transaction",
    )

    assert.match(readProfile(agentHome) ?? "", /## 用户偏好\n- 喜欢中文回答\n- 回答先给结论/)
    assert.equal(result.profileRewritten, true)
    assert.equal(lastDreamSeq(db), 1, "the watermark moved once")

    const runs = listDreamRuns(db)
    assert.equal(runs.length, 1, "one row per dream, not one per pass")
    assert.equal(runs[0]?.lessons, 1)
    assert.deepEqual(Object.keys(runs[0] ?? {}).sort(), [
      "added", "candidates", "endedAt", "filtered", "fromSeq", "id", "lessons",
      "merged", "skippedBudget", "skippedDuplicate", "skippedSemantic", "startedAt", "superseded",
      "supersededDuplicate", "toSeq", "truncated", "written",
    ])
  } finally {
    db.close()
  }
})

test("the dream payload accepts lessons and profile patches beside the old keys", () => {
  assert.deepEqual([...DREAM_PAYLOAD_KEYS].sort(), [
    "edges",
    "focus",
    "lessons",
    "memories",
    "profilePatches",
    "profileRewrite",
  ])

  const payload = parseDreamPayload(
    JSON.stringify({
      lessons: [
        { text: "  keep me  ", scope: "code", confidence: 0.4 },
        { text: "" },
        { text: "second", scope: "NONSENSE", confidence: 9 },
        { text: "third", scope: "memory", confidence: 0.5 },
        { text: "fourth", scope: "code", confidence: 0.5 },
      ],
      profilePatches: [
        { section: " 用户偏好 ", mode: "APPEND", text: "- 只说中文" },
        { section: "", text: "- 没有章节" },
        { section: "用户偏好", text: "   " },
        { section: "其它", text: "- 不认识的章节" },
        "not an object",
      ],
    }),
  )
  assert.ok(payload)
  assert.equal(payload.lessons.length, RETRO_MAX_LESSONS, "the three lesson cap comes from retro.ts")
  assert.equal(payload.lessons[0]?.text, "keep me")
  assert.equal(payload.lessons[0]?.scope, "code")
  assert.equal(payload.lessons[1]?.scope, "other", "an unknown scope is cleaned, not kept")
  assert.equal(payload.lessons[1]?.confidence, 1, "confidence is clamped")
  assert.deepEqual(
    payload.profilePatches?.map((patch) => [patch.section, patch.mode ?? "append", patch.text]),
    [
      ["用户偏好", "append", "- 只说中文"],
      ["其它", "append", "- 不认识的章节"],
    ],
    "an unknown section is kept for applyProfilePatches to reject out loud",
  )
  assert.equal(payload.memories.length, 0)
  assert.equal(payload.profileRewrite, undefined)
})

test("a lesson text longer than the retro cap is clipped, not rejected", () => {
  const payload = parseDreamPayload(JSON.stringify({ lessons: [{ text: "x".repeat(500), scope: "code" }] }))
  assert.equal(Array.from(payload?.lessons[0]?.text ?? "").length, RETRO_MAX_LESSON_CHARS)
})

test("the merged instructions keep the dream contract and ask for lessons", () => {
  assert.equal(/focus/i.test(DREAM_INSTRUCTIONS), false, "no half-promise of a focus slot is left behind")
  assert.match(DREAM_INSTRUCTIONS, /current profile shown below/)
  assert.match(DREAM_INSTRUCTIONS, /keep every long-term preference/)
  assert.match(DREAM_INSTRUCTIONS, /Reply `\{\}` when nothing is worth keeping/)
  assert.match(DREAM_INSTRUCTIONS, /"lessons":\[/)
  assert.match(DREAM_INSTRUCTIONS, /"profilePatches":\[/)
  assert.match(DREAM_INSTRUCTIONS, /"profileRewrite":"\.\.\."/)
  assert.match(DREAM_INSTRUCTIONS, /at most 3/)
})

test("a duplicate lesson merges into the row the earlier dream wrote", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    const at = clock()
    const first = scripted(
      JSON.stringify({ lessons: [{ text: "先跑  typecheck 再改代码。", scope: "code", confidence: 0.4 }] }),
    )
    const one = await runDream({ db, agentHome, events: EVENTS, llm: first.llm, now: at })
    assert.equal(one.lessons, 1)

    const second = scripted(
      JSON.stringify({ lessons: [{ text: "先跑 typecheck 再改代码", scope: "code", confidence: 0.9 }] }),
    )
    const later: LogEvent[] = [
      ...EVENTS,
      { seq: 2, ts: "2026-11-20T07:59:00.000Z", type: "user_message", data: { text: "再复盘一次" } },
    ]
    const two = await runDream({ db, agentHome, events: later, llm: second.llm, now: at })
    assert.equal(two.lessons, 1, "a merged lesson still counts as one")
    assert.equal(two.added, 0, "lessons never inflate the memory counter")
    const lessons = listMemories(db, { kind: "lesson" })
    assert.equal(lessons.length, 1)
    assert.equal(lessons[0]?.importance, 0.9, "the higher confidence wins")
    assert.match(getMemory(db, lessons[0]?.id ?? "")?.text ?? "", /先跑\s+typecheck 再改代码/)
    assert.equal(db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'lesson'").get()?.n, 1)
  } finally {
    db.close()
  }
})

test("a lesson write that the database rejects rolls back memories and lessons together", async () => {
  const db = openMemoryDb(":memory:")
  const agentHome = await tempHome()
  try {
    const reply = JSON.stringify({
      memories: [{ text: "同一次合并调用的记忆" }],
      lessons: [{ text: "第一课：能被写进去", scope: "code", confidence: 0.5 }],
      edges: [],
    })
    db.exec(
      "CREATE TRIGGER merged_boom BEFORE INSERT ON memories WHEN NEW.kind = 'lesson' " +
        "BEGIN SELECT RAISE(ABORT, 'boom'); END",
    )
    const result = await runDream({ db, agentHome, events: EVENTS, llm: scripted(reply).llm, now: clock() })
    assert.match(String(result.error), /dream write failed/)
    assert.equal(listMemories(db, { includeSuperseded: true }).length, 0, "both halves are in one transaction")
    assert.equal(lastDreamSeq(db), -1)
    const runs = listDreamRuns(db)
    assert.equal(runs.length, 1, "the failed attempt is still a run")
    assert.match(String(runs[0]?.error), /dream write failed/)
    assert.equal(runs[0]?.lessons, 0)
  } finally {
    db.close()
  }
})
