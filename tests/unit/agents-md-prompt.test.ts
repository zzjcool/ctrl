import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent, ToolSpec } from "../../src/engine/durable.ts"
import { createSession, type Session } from "../../src/engine/durable.ts"
import { ImageAttachments } from "../../src/media/attachments.ts"
import { AGENTS_MD_FILE, agentsMdPath, readAgentsMd } from "../../src/memory/agents-md.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { memoryCatalogueLine } from "../../src/memory/recall.ts"
import { writeProfile } from "../../src/memory/profile.ts"
import { focusPromptBlockWithIds, upsertFocus } from "../../src/memory/focus.ts"
import { FOCUS_PROMPT_HEADING } from "../../src/memory/focus-prompt.ts"
import {
  PROFILE_PROMPT_HEADING,
  PROMPT_TAIL_AGENTS_MD_HEADING,
  PROMPT_TAIL_AGENTS_MD_MAX_CHARS,
  PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK,
  composePromptTail,
  renderAgentsMdPromptBlock,
  renderProfilePromptBlock,
  stripPromptTail,
} from "../../src/memory/prompt-tail.ts"
import { runTurn, turnPromptTail } from "../../src/server/agent-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { rmTree } from "../support/scratch.ts"

const PROFILE = "# 用户\n- 只说中文\n"

const AGENTS_MD = [
  "## 把东西给用户看",
  "",
  "用围栏 ```preview 贴一份 HTML，站内直接渲染。",
  "图片一律写成 `image: /绝对路径.png`，缩写会退化成 chip。",
  "落盘到 ~/.ctrl/preview/<名>.html，再把文件贴进围栏。",
].join("\n")

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-agents-md-"))
  dirs.push(home)
  return home
}

function zero() {
  return { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
}

function reply(text: string): LlmResponse {
  return { text, toolCalls: [], usage: zero(), finishReason: "stop" }
}

function textOf(message: { content: unknown } | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  const parts = Array.isArray(message.content) ? message.content : []
  return parts.map((part) => (part as { text?: string }).text ?? "").join("")
}

function capture(): { llm: LlmClient; requests: LlmCompleteRequest[] } {
  const requests: LlmCompleteRequest[] = []
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
        requests.push(req)
        return reply("好的")
      },
    },
  }
}

function lastUserOf(req: LlmCompleteRequest | undefined): string {
  assert.ok(req !== undefined, "the turn must reach the model")
  return textOf(req.messages.filter((message) => message.role === "user").at(-1))
}

function fakeContext(home: string, llm: LlmClient, db?: DatabaseSync): AppContext {
  return {
    root: home,
    agent: "scout",
    agentHome: home,
    workspace: "/w",
    defaultModel: "fake-model",
    tools: [] as ToolSpec[],
    turns: new TurnRegistry(),
    agentMemory: {
      remember: (input: { kind: string; text: string }) => ({ id: "m1", seq: 0, ts: "", ...input, tags: [], salience: 1 }),
    },
    attachments: new ImageAttachments(),
    memory: { handle: () => db, importEvents: () => undefined },
    createLlm: () => llm,
  } as unknown as AppContext
}

function userEvents(session: Session): Extract<SessionEvent, { type: "user_message" }>[] {
  return session
    .events()
    .filter((event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message")
}

function expectedTail(home: string, db: DatabaseSync | undefined, session: Session, before: number): string {
  return turnPromptTail(home, db, db === undefined ? "" : focusPromptBlockWithIds(db).block, session, before)
}

test("AGENTS.md is read from the agent home, and an absent or empty file renders nothing", async () => {
  const home = await newHome()
  assert.equal(agentsMdPath(home), path.join(home, AGENTS_MD_FILE))
  assert.equal(readAgentsMd(home), undefined, "a home without AGENTS.md has nothing to say")
  assert.equal(renderAgentsMdPromptBlock(readAgentsMd(home) ?? ""), "", "an absent file leaves no empty block")
  await writeFile(agentsMdPath(home), AGENTS_MD, "utf8")
  assert.equal(readAgentsMd(home), AGENTS_MD)
  await writeFile(agentsMdPath(home), "  \n\n", "utf8")
  assert.equal(readAgentsMd(home), undefined, "a blank file is nothing to say")
  assert.equal(renderAgentsMdPromptBlock(""), "")
})

test("a turn no longer injects AGENTS.md or profile.md, and the tail ends with focus then catalogue", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  await writeFile(agentsMdPath(home), AGENTS_MD, "utf8")
  const db = openMemoryDb(path.join(home, "memory.db"))
  try {
    upsertFocus(db, { text: "让 agent 看见自己的能力", state: "doing", evidence: ["unit"] })
    const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
    const before = session.lastSeq()
    const captured = capture()
    await runTurn(fakeContext(home, captured.llm, db), session, "现在呢", new AbortController().signal)

    const injected = lastUserOf(captured.requests[0])
    const tail = expectedTail(home, db, session, before)
    assert.equal(tail.split("\n").at(-1), memoryCatalogueLine(db), "the catalogue line closes the tail")
    assert.equal(injected, `现在呢\n\n${tail}`)
    assert.equal(tail.includes(PROFILE_PROMPT_HEADING), false, "profile.md is not injected")
    assert.equal(tail.includes("只说中文"), false)
    assert.equal(tail.includes(PROMPT_TAIL_AGENTS_MD_HEADING), false, "AGENTS.md is not injected")
    assert.ok(tail.includes(FOCUS_PROMPT_HEADING))
    assert.equal(tail.includes("```preview"), false, "the preview fence stays out of the turn tail")
    assert.equal(tail.includes("image: /绝对路径.png"), false)
    assert.equal(tail.includes("~/.ctrl/preview/<名>.html"), false)
    const rendered = renderAgentsMdPromptBlock(AGENTS_MD)
    assert.ok(rendered.includes(PROMPT_TAIL_AGENTS_MD_HEADING), "the module still renders AGENTS.md when asked")
    assert.ok(rendered.includes("```preview"))
    assert.ok(rendered.includes("image: /绝对路径.png"))
    assert.ok(rendered.includes("~/.ctrl/preview/<名>.html"))
    const note = userEvents(session).at(-1)?.data.promptTail
    assert.ok(note !== undefined)
    assert.equal(note.bytes, Buffer.byteLength(tail))
  } finally {
    db.close()
  }
})

test("a home without AGENTS.md injects no tail at all when only the profile exists", async () => {
  const home = await newHome()
  writeProfile(home, PROFILE)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const before = session.lastSeq()
  const captured = capture()
  await runTurn(fakeContext(home, captured.llm), session, "没有说明文件", new AbortController().signal)

  const injected = lastUserOf(captured.requests[0])
  assert.equal(expectedTail(home, undefined, session, before), "", "profile.md alone produces no tail")
  assert.equal(injected, "没有说明文件")
  assert.equal(injected.includes(PROMPT_TAIL_AGENTS_MD_HEADING), false)
})

test("AGENTS.md over its own budget is cut at the budget and marked, never dropped", async () => {
  const body = `${"能力说明一行\n".repeat(Math.ceil(PROMPT_TAIL_AGENTS_MD_MAX_CHARS / 6) + 100)}尾巴`
  const block = renderAgentsMdPromptBlock(body)
  const inner = block.slice(block.indexOf(PROMPT_TAIL_AGENTS_MD_HEADING) + PROMPT_TAIL_AGENTS_MD_HEADING.length + 1, -4)
  assert.ok(inner.length <= PROMPT_TAIL_AGENTS_MD_MAX_CHARS, `the block keeps ${inner.length} chars, over budget`)
  assert.ok(block.endsWith(`${PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK}\n---`), "the cut is marked")
  assert.ok(block.startsWith(`---\n${PROMPT_TAIL_AGENTS_MD_HEADING}\n`), "the heading survives the cut")
  assert.equal(block.includes("尾巴"), false, "what fell outside the budget is gone")
})

test("a tight total budget clips the AGENTS.md block and keeps the profile intact", () => {
  const agents = renderAgentsMdPromptBlock(AGENTS_MD.repeat(20))
  const profile = renderProfilePromptBlock(PROFILE)
  const tail = composePromptTail([profile, agents], profile.length + 400)
  assert.ok(tail.length <= profile.length + 400, "the tail fits the budget")
  assert.ok(tail.includes(PROMPT_TAIL_AGENTS_MD_TRUNCATION_MARK), "the clipped block carries its mark")
  assert.ok(tail.includes("```preview"), "the head of AGENTS.md survives")
})

test("stripping the tail removes every block and leaves the words the person typed", () => {
  const agents = renderAgentsMdPromptBlock(AGENTS_MD)
  const profile = renderProfilePromptBlock(PROFILE)
  const focus = `---\n${FOCUS_PROMPT_HEADING}\n- [doing] f1 一件正在做的事（0-1d, no evidence）`
  for (const blocks of [[profile, agents], [profile, focus, agents], [agents], [focus, agents]]) {
    const tail = composePromptTail(blocks)
    assert.equal(stripPromptTail(`你的原话\n\n${tail}`), "你的原话", `round trip failed for ${blocks.length} blocks`)
  }
})
