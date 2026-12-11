import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, detectResumePoint, resolvePaths, storeFile } from "../../src/engine/durable.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { closeStore } from "../../src/engine/log.ts"
import type { EventDraft } from "../../src/engine/log.ts"
import { charLength, sessionChars } from "../../src/memory/events.ts"
import { windowInfo, windowStart } from "../../src/memory/window.ts"
import { openSnapshotDb, readAgentSnapshot, readAgentSnapshotAt, readAgentSnapshotFromLog } from "../../src/server/agent-snapshot.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(prefix: string): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(home)
  return home
}

async function newSession(): Promise<{ home: string; session: Session }> {
  const home = await newHome("ctrl-snapshot-")
  const session = createSession({ sessionId: "main", home, cwd: "/work/项目 dir", model: "fake-model" })
  return { home, session }
}

function seedMultiByteTurn(session: Session): void {
  session.appendUserMessage("你好，世界 🌍🚀 请看看这个")
  session.appendAssistantMessage({ text: "好的 — 中文、絵文字与 emoji: 🧠💡✨ 都在" })
  session.appendToolCall({ callId: "call-一", name: "delegate", args: { task: "跑 🏃 一次", 次数: 3 } })
  session.appendToolResult({ callId: "call-一", name: "delegate", ok: true, output: "完成 ✅ 输出 🎉" })
  session.appendMemoryWrite({ memoryId: "mem-一", kind: "fact", text: "喜欢 🔥 辣" })
  session.append({
    id: "evt-memory-recall",
    ts: new Date().toISOString(),
    type: "memory_recall",
    data: { memoryIds: ["mem-一"], query: "查询 ❓ 辣" },
  } as EventDraft<"memory_recall">)
  session.appendError({ message: "失败 ❌ 了一次", fatal: false })
  session.appendAssistantPending({ model: "fake-model", step: 1 })
  session.appendAssistantMessage({ text: "收尾 ✨ 完成" })
}

function windowOf(events: SessionEvent[]): SessionEvent[] {
  return events.filter((event) => event.seq >= windowStart(events))
}

test("the snapshot reads the same window and chars as windowInfo on a multi-byte log", async () => {
  const { home, session } = await newSession()
  seedMultiByteTurn(session)
  session.appendCompaction({ summary: "总结 📝 前面说了很多中文和 emoji 🧾", firstKeptSeq: 5 })
  session.appendUserMessage("之后 🌈 继续")
  session.appendAssistantMessage({ text: "继续 ✅" })

  const events = session.events()
  const info = windowInfo(events)
  const snapshot = readAgentSnapshotAt(home, "main")
  assert.ok(snapshot !== undefined, "store.sqlite answers")
  assert.equal(snapshot.context.windowStart, windowStart(events))
  assert.equal(snapshot.context.windowStart, info.windowStart)
  assert.equal(snapshot.context.chars, info.chars)
  assert.equal(snapshot.context.chars, sessionChars(windowOf(events)))
  assert.ok(info.windowStart > 0, "the fixture really compacts")

  const sample = "中文 🌍🚀🧠"
  assert.notEqual(sample.length, charLength(sample), "the fixture would expose a code unit versus code point mixup")
  assert.equal(charLength(sample), 6)
})

test("a log without compaction opens the window at zero", async () => {
  const { home, session } = await newSession()
  seedMultiByteTurn(session)
  const events = session.events()
  const snapshot = readAgentSnapshotAt(home, "main")
  assert.ok(snapshot !== undefined)
  assert.equal(windowStart(events), 0)
  assert.equal(snapshot.context.windowStart, 0)
  assert.equal(snapshot.context.chars, sessionChars(events))
})

test("the resume point matches detectResumePoint for a clean, a dangling and an interrupted turn", async () => {
  const clean = await newSession()
  seedMultiByteTurn(clean.session)
  const cleanEvents = clean.session.events()
  assert.deepEqual(detectResumePoint(cleanEvents), { kind: "clean" })
  assert.deepEqual(readAgentSnapshotAt(clean.home, "main")?.resumePoint, { kind: "clean" })

  const dangling = await newSession()
  seedMultiByteTurn(dangling.session)
  dangling.session.appendToolCall({ callId: "call-悬挂", name: "delegate", args: { task: "悬着 🪝" } })
  const danglingEvents = dangling.session.events()
  const danglingPoint = readAgentSnapshotAt(dangling.home, "main")?.resumePoint
  assert.deepEqual(danglingPoint, detectResumePoint(danglingEvents))
  assert.equal(danglingPoint?.kind, "dangling_tool_call")

  const interrupted = await newSession()
  seedMultiByteTurn(interrupted.session)
  interrupted.session.appendAssistantPending({ model: "fake-model", step: 2 })
  const interruptedEvents = interrupted.session.events()
  const interruptedPoint = readAgentSnapshotAt(interrupted.home, "main")?.resumePoint
  assert.deepEqual(interruptedPoint, detectResumePoint(interruptedEvents))
  assert.equal(interruptedPoint?.kind, "interrupted_turn")
})

test("an unknown session is undefined instead of a throw", async () => {
  const { home } = await newSession()
  const db = openSnapshotDb(storeFile(resolvePaths(home)))
  assert.ok(db !== undefined)
  try {
    assert.equal(readAgentSnapshot(db, "not-a-session"), undefined)
  } finally {
    db.close()
  }
  assert.equal(readAgentSnapshotAt(home, "not-a-session"), undefined)
})

test("a missing store.sqlite is undefined and the log fallback answers instead", async () => {
  const home = await newHome("ctrl-snapshot-log-")
  const paths = resolvePaths(home)
  const session = createSession({ sessionId: "main", home, cwd: "/work/项目 dir", model: "fake-model" })
  seedMultiByteTurn(session)
  session.appendCompaction({ summary: "总结 📝 中文", firstKeptSeq: 4 })
  const events = session.events()
  closeStore(paths)
  rmSync(storeFile(paths), { force: true })
  rmSync(`${storeFile(paths)}-wal`, { force: true })
  rmSync(`${storeFile(paths)}-shm`, { force: true })

  assert.equal(readAgentSnapshotAt(home, "main"), undefined, "no store, no snapshot")
  const fallback = readAgentSnapshotFromLog(home, "main")
  assert.ok(fallback !== undefined)
  const info = windowInfo(events)
  assert.equal(fallback.session.eventCount, events.length)
  assert.equal(fallback.session.lastSeq, events.length - 1)
  assert.equal(fallback.session.cwd, "/work/项目 dir")
  assert.equal(fallback.session.model, "fake-model")
  assert.equal(fallback.context.windowStart, info.windowStart)
  assert.equal(fallback.context.chars, info.chars)
  assert.deepEqual(fallback.resumePoint, detectResumePoint(events))

  const missing = readAgentSnapshotFromLog(await newHome("ctrl-snapshot-empty-"), "main")
  assert.equal(missing, undefined)
})

test("eventCount and lastSeq come from the sessions row and match the events table", async () => {
  const { home, session } = await newSession()
  seedMultiByteTurn(session)
  const events = session.events()
  const snapshot = readAgentSnapshotAt(home, "main")
  assert.ok(snapshot !== undefined)
  const db = openSnapshotDb(storeFile(resolvePaths(home)))
  assert.ok(db !== undefined)
  try {
    const count = db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ?").get("main") as { n: number }
    const max = db.prepare("SELECT MAX(seq) AS s FROM events WHERE session_id = ?").get("main") as { s: number }
    assert.equal(snapshot.session.eventCount, Number(count.n))
    assert.equal(snapshot.session.lastSeq, Number(max.s))
    assert.equal(snapshot.session.eventCount, events.length)
    assert.equal(snapshot.session.lastSeq, events.length - 1)
    assert.equal(snapshot.session.sessionId, "main")
    assert.equal(snapshot.session.createdAt, events[0]?.ts)
    assert.equal(snapshot.session.updatedAt, events.at(-1)?.ts)
  } finally {
    db.close()
  }
})

test("a log with trailing garbage still answers without rewriting the file", async () => {
  const home = await newHome("ctrl-snapshot-garbage-")
  const paths = resolvePaths(home)
  await mkdir(paths.sessionDir("main"), { recursive: true })
  const lines = [
    JSON.stringify({ id: "e0", seq: 0, ts: "2026-11-20T00:00:00.000Z", type: "session_created", data: { cwd: "/w", model: "m" } }),
    JSON.stringify({ id: "e1", seq: 1, ts: "2026-11-20T00:00:01.000Z", type: "user_message", data: { text: "半行 ✂️" } }),
  ].join("\n")
  await writeFile(paths.eventsFile("main"), `${lines}\n{"id":"half`)
  const fallback = readAgentSnapshotFromLog(home, "main")
  assert.ok(fallback !== undefined)
  assert.equal(fallback.session.eventCount, 2)
  assert.equal(fallback.context.chars, charLength("半行 ✂️"))
  assert.equal(await readFile(paths.eventsFile("main"), "utf8"), `${lines}\n{"id":"half`, "the reader never rewrites the log")
})
