import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import {
  closeStore,
  EVENT_VERSION,
  EventVersionError,
  eventVersionOf,
  isSessionEvent,
  readRecords,
  resolvePaths,
  Session,
} from "../../src/engine/durable.ts"
import {
  AGENT_FILENAME,
  AGENT_VERSION,
  AgentVersionError,
  agentVersionOf,
  ensureAgent,
  readAgentMeta,
  writeAgentMeta,
} from "../../src/server/agents.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  closeStore()
  for (const dir of dirs) await rmTree(dir)
})

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-versioning-"))
  dirs.push(home)
  return home
}

function stamp(seq: number): string {
  return `2026-12-01T00:00:${String(seq).padStart(2, "0")}.000Z`
}

async function writeLog(home: string, records: unknown[]): Promise<void> {
  const file = resolvePaths(home).eventsFile("main")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8")
}

test("a new log stamps the current version on every line it writes", async () => {
  const home = await newHome()
  assert.equal(EVENT_VERSION, 1)
  const session = new Session("main", home)
  session.appendUserMessage("hello")
  session.appendAssistantMessage({ text: "hi" })

  const text = await readFile(resolvePaths(home).eventsFile("main"), "utf8")
  const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map((line) => line.v), [EVENT_VERSION, EVENT_VERSION], "every written line names its version")
  assert.deepEqual(session.events().map((event) => event.v), [EVENT_VERSION, EVENT_VERSION], "and the read agrees")
})

test("a legacy line with no version reads as version 1 and keeps its unknown fields", async () => {
  const home = await newHome()
  await writeLog(home, [
    { id: "evt-0", seq: 0, ts: stamp(0), type: "session_created", data: { cwd: "/w", model: "m/one", extra: "kept" }, note: "kept too" },
    { id: "evt-1", seq: 1, ts: stamp(1), type: "user_message", data: { text: "hi", extraField: true } },
  ])

  const session = new Session("main", home)
  const events = session.events()
  assert.equal(events.length, 2)
  assert.deepEqual(events.map((event) => event.v), [1, 1], "a missing version means the first one")
  assert.deepEqual(events[1]?.data, { text: "hi", extraField: true }, "an unknown data field survives the round trip")

  const raw = readRecords<Record<string, unknown>>(resolvePaths(home).eventsFile("main"))
  assert.ok(raw.every((record) => record.v === undefined), "the fixture really carries no version")
  assert.equal(raw[0]?.note, "kept too", "an unknown envelope field survives the log reader")
  assert.equal((raw[0]?.data as Record<string, unknown>).extra, "kept", "and so does an unknown field inside the body")

  const legacyGuard: Record<string, unknown> = { id: "evt-2", seq: 2, ts: stamp(2), type: "user_message", data: { text: "x" } }
  assert.equal(isSessionEvent(legacyGuard), true, "the shape guard accepts a versionless event")
  assert.equal(eventVersionOf(legacyGuard), 1)
})

test("a future or malformed version is refused with an explicit error", async () => {
  const home = await newHome()
  await writeLog(home, [
    { id: "evt-0", seq: 0, ts: stamp(0), type: "session_created", data: { cwd: "/w", model: "m/one" } },
    { id: "evt-1", seq: 1, ts: stamp(1), v: 2, type: "user_message", data: { text: "from the future" } },
  ])
  const session = new Session("main", home)
  assert.throws(
    () => session.events(),
    (error: unknown) => error instanceof EventVersionError && /version: 2/.test(String((error as Error).message)),
    "a log from a newer build stops the read instead of being silently dropped",
  )
  assert.throws(
    () => isSessionEvent({ id: "evt-9", seq: 9, ts: stamp(9), v: "1", type: "user_message", data: { text: "x" } }),
    (error: unknown) => error instanceof EventVersionError,
    "a version that is not a number is a broken line, not version 1",
  )
  for (const bad of [2, 1.5, 0, "1", -1]) {
    assert.throws(() => eventVersionOf({ v: bad }), EventVersionError, `v: ${JSON.stringify(bad)} is refused`)
  }
})

test("agent.json is written with the current version", async () => {
  const home = await newHome()
  const agentDir = path.join(home, "agents", "builder")
  assert.equal(AGENT_VERSION, 1)
  writeAgentMeta(agentDir, { name: "builder", model: "m/one", createdAt: stamp(0) })

  const onDisk = JSON.parse(await readFile(path.join(agentDir, AGENT_FILENAME), "utf8")) as Record<string, unknown>
  assert.equal(onDisk.v, AGENT_VERSION)
  assert.equal(readAgentMeta(agentDir)?.v, AGENT_VERSION)
  assert.equal(ensureAgent({ root: home, name: "builder", cwd: "/w", model: "m/one" }).meta.v, AGENT_VERSION)
})

test("an agent.json without a version still names the first one", async () => {
  const home = await newHome()
  const agentDir = path.join(home, "agents", "builder")
  await mkdir(agentDir, { recursive: true })
  await writeFile(
    path.join(agentDir, AGENT_FILENAME),
    JSON.stringify({ name: "builder", model: "m/one", createdAt: stamp(0) }),
    "utf8",
  )

  const meta = readAgentMeta(agentDir)
  assert.equal(meta?.v, 1)
  assert.equal(meta?.model, "m/one")
  assert.equal(agentVersionOf({ v: undefined }), 1)
  const ensured = ensureAgent({ root: home, name: "builder", cwd: "/w", model: "m/one" })
  assert.equal(ensured.created, false, "the agent is reused, not recreated")
  assert.equal(ensured.meta.v, 1)
})

test("a future or malformed agent.json version is refused with an explicit error", async () => {
  const home = await newHome()
  const agentDir = path.join(home, "agents", "builder")
  await mkdir(agentDir, { recursive: true })
  const cases: unknown[] = [2, 1.5, 0, "1"]
  for (const bad of cases) {
    await writeFile(
      path.join(agentDir, AGENT_FILENAME),
      JSON.stringify({ v: bad, name: "builder", model: "m/one", createdAt: stamp(0) }),
      "utf8",
    )
    assert.throws(
      () => readAgentMeta(agentDir),
      (error: unknown) => error instanceof AgentVersionError && /version: /.test(String((error as Error).message)),
      `v: ${JSON.stringify(bad)} is refused`,
    )
  }
  assert.throws(() => agentVersionOf({ v: 2 }), AgentVersionError)
})
