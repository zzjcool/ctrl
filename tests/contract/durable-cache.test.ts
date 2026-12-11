import assert from "node:assert/strict"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { EntryRecord } from "@earendil-works/pi-durable"
import { createSession, eventsReadStats, isSessionEvent, resolvePaths } from "../../src/engine/durable.ts"
import { __resetEventsReadStatsForTests } from "../../src/engine/log.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { DURABLE_STORE_VERSION, runDurableAgent } from "../../src/engine/durable/engine.ts"
import { entryText, openDurableHost } from "../../src/engine/durable/host.ts"
import { engineDatabase, enginePaths, engineProjectionFile, engineStampFile } from "../../src/engine/durable/paths.ts"
import { importedSource, readProjectionState } from "../../src/engine/durable/project.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/types.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function response(text: string, calls: { callId: string; name: string; args: Record<string, unknown> }[] = []): LlmResponse {
  return {
    text,
    toolCalls: calls,
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: calls.length === 0 ? "stop" : "toolUse",
  }
}

interface Scripted {
  llm: LlmClient
  requests: LlmCompleteRequest[]
}

function scriptedLlm(script: LlmResponse[]): Scripted {
  const requests: LlmCompleteRequest[] = []
  const next = (request: LlmCompleteRequest): LlmResponse => {
    requests.push(request)
    return script[requests.length - 1] ?? response("")
  }
  return {
    requests,
    llm: {
      model: "fake-model",
      async complete(request) {
        return next(request)
      },
      async completeStream(request, onDelta) {
        const answer = next(request)
        if (answer.text !== "") onDelta(answer.text)
        return answer
      },
    },
  }
}

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-cache-"))
  dirs.push(home)
  return home
}

function openLog(home: string): Session {
  return createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
}

function loggedEvents(home: string): SessionEvent[] {
  const file = resolvePaths(home).eventsFile("main")
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isSessionEvent)
}

function texts(events: readonly SessionEvent[], type: SessionEvent["type"]): string[] {
  return events.filter((event) => event.type === type).map((event) => String((event.data as { text?: string }).text ?? ""))
}

const BOOKKEEPING_KINDS = new Set(["pi.system"])

function conversation(entries: readonly EntryRecord[]): EntryRecord[] {
  return entries.filter((entry) => !BOOKKEEPING_KINDS.has(entry.kind))
}

function entriesShape(entries: readonly EntryRecord[]): string[] {
  return entries.map((entry) => `${entry.kind}:${entryText(entry)}`)
}

async function durableEntries(home: string): Promise<EntryRecord[]> {
  const host = await openDurableHost({
    home,
    llm: scriptedLlm([]).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
  })
  try {
    return await host.entries()
  } finally {
    await host.close()
  }
}

async function importable(home: string): Promise<EntryRecord[]> {
  return conversation(await durableEntries(home)).filter((entry) => importedSource(entry) === undefined)
}

function echoTool(): ToolSpec {
  return {
    name: "echo",
    description: "echo the text back",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(args) {
      return { ok: true, output: `echoed ${String(args.text)}` }
    },
  }
}

function turn(home: string, session: Session, scripted: Scripted, input: string, tools: ToolSpec[] = []) {
  return runDurableAgent({
    sessionId: "main",
    input,
    session,
    llm: scripted.llm,
    tools,
    cwd: home,
    agentDir: home,
    allowBash: false,
  })
}

function cacheEvents(home: string): SessionEvent[] {
  return loggedEvents(home).filter((event) => event.type === "error" && (event.data as { fatal?: boolean }).fatal === false)
}

async function seedHistory(home: string): Promise<void> {
  const session = openLog(home)
  await turn(home, session, scriptedLlm([response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]), response("the echo ran")]), "please echo", [
    echoTool(),
  ])
  await turn(home, session, scriptedLlm([response("the second answer")]), "the second question")
}

test("deleting the durable directory rebuilds the same history from the log", async () => {
  const home = await newHome()
  await seedHistory(home)
  assert.equal(existsSync(engineStampFile(home)), true, "a healthy cache carries its build stamp")
  assert.equal(JSON.parse(readFileSync(engineStampFile(home), "utf8")).version, DURABLE_STORE_VERSION)

  const before = conversation(await durableEntries(home))
  const beforeLog = loggedEvents(home)
  assert.deepEqual(entriesShape(before), [
    "ctrl.user:please echo",
    "pi.assistant:",
    "pi.tool-result:echoed hi",
    "pi.assistant:the echo ran",
    "ctrl.user:the second question",
    "pi.assistant:the second answer",
  ])
  assert.equal(cacheEvents(home).length, 0, "a healthy cache is never rebuilt")

  rmSync(enginePaths(home).dir, { recursive: true, force: true })
  assert.equal(existsSync(engineDatabase(home)), false, "the real directory is gone")

  const session = openLog(home)
  const scripted = scriptedLlm([response("the answer after the rebuild")])
  await turn(home, session, scripted, "the question after the rebuild")

  const after = conversation(await durableEntries(home))
  assert.deepEqual(entriesShape(after.slice(0, before.length)), entriesShape(before), "the rebuilt history matches what the cache held")
  assert.deepEqual(entriesShape(after.slice(before.length)), [
    "ctrl.user:the question after the rebuild",
    "pi.assistant:the answer after the rebuild",
  ])
  assert.equal(after.length, before.length + 2, "nothing is lost and nothing is imported twice")

  const rebuilt = after.slice(0, before.length)
  assert.equal(rebuilt.length, before.length)
  assert.deepEqual(
    rebuilt.map((entry) => importedSource(entry) !== undefined),
    [true, true, true, true, true, true],
    "every rebuilt entry came back through the log importer",
  )
  assert.equal(cacheEvents(home).length, 0, "a deleted cache is not a corrupted one: no error is logged")

  const afterLog = loggedEvents(home)
  assert.deepEqual(afterLog.slice(0, beforeLog.length), beforeLog, "the rebuild writes nothing into the log")
  assert.equal(afterLog.length, beforeLog.length + 2, "only the new turn appends")
  assert.deepEqual(texts(afterLog, "user_message"), ["please echo", "the second question", "the question after the rebuild"])
  assert.deepEqual(texts(afterLog, "assistant_message"), ["", "the echo ran", "the second answer", "the answer after the rebuild"])
  const ids = afterLog.map((event) => event.id)
  assert.equal(new Set(ids).size, ids.length, "no event id is written twice")
  assert.equal(afterLog.filter((event) => event.type === "tool_result").length, 1, "the tool round is not repeated")
  assert.equal(
    after.filter((entry) => entry.kind === "ctrl.user").length,
    texts(afterLog, "user_message").length,
    "every user message in the log is one user entry",
  )
  assert.equal(
    after.filter((entry) => entry.kind === "pi.assistant").length,
    texts(afterLog, "assistant_message").length,
    "every assistant message in the log is one assistant entry",
  )
  assert.equal(
    after.filter((entry) => entry.kind === "pi.tool-result").length,
    afterLog.filter((event) => event.type === "tool_result").length,
    "every tool result in the log is one tool-result entry",
  )

  assert.equal(existsSync(engineStampFile(home)), true, "the rebuilt cache stamps the current build")
  assert.equal(readProjectionState(engineProjectionFile(home)).goodSeq, afterLog[afterLog.length - 1]?.seq)
})

test("a durable store that will not open is dropped and rebuilt from the log", async () => {
  const home = await newHome()
  await seedHistory(home)
  const before = await detached(home)

  rmSync(engineDatabase(home), { force: true })
  writeFileSync(engineDatabase(home), "this is not a sqlite database, not even close")

  const session = openLog(home)
  await turn(home, session, scriptedLlm([response("answered on a rebuilt cache")]), "is the cache gone")

  const rebuilt = cacheEvents(home)
  assert.equal(rebuilt.length, 1, "the rebuild leaves exactly one non-fatal error in the log")
  assert.match(String((rebuilt[0]?.data as { message?: string }).message), /durable cache at .* could not be reused .*rebuilt it from the log/u)
  assert.equal((rebuilt[0]?.data as { fatal?: boolean }).fatal, false)

  const after = conversation(await durableEntries(home))
  const imported = after.filter((entry) => importedSource(entry) !== undefined)
  assert.deepEqual(entriesShape(imported.slice(0, before.length)), entriesShape(before), "the whole log came back")
  assert.deepEqual(entriesShape(after.filter((entry) => importedSource(entry) === undefined)), [
    "ctrl.user:is the cache gone",
    "pi.assistant:answered on a rebuilt cache",
  ])
  assert.equal((await importable(home)).length, 2, "no entry is imported or answered twice")
  assert.equal(JSON.parse(readFileSync(engineStampFile(home), "utf8")).version, DURABLE_STORE_VERSION)
})

test("a cache stamped by another build is dropped instead of trusted", async () => {
  const home = await newHome()
  await seedHistory(home)
  const before = await detached(home)

  writeFileSync(engineStampFile(home), `${JSON.stringify({ version: DURABLE_STORE_VERSION + 1 })}\n`)

  const session = openLog(home)
  await turn(home, session, scriptedLlm([response("answered after the version check")]), "which build wrote that")

  const rebuilt = cacheEvents(home)
  assert.equal(rebuilt.length, 1, "the version mismatch leaves one non-fatal error")
  assert.match(String((rebuilt[0]?.data as { message?: string }).message), new RegExp(`store version \\d+ is not ${String(DURABLE_STORE_VERSION)}`, "u"))

  const imported = conversation(await durableEntries(home)).filter((entry) => importedSource(entry) !== undefined)
  assert.deepEqual(entriesShape(imported.slice(0, before.length)), entriesShape(before), "the log rebuilds the same history")
  assert.equal((await importable(home)).length, 2, "the new turn is answered once")
  assert.equal(JSON.parse(readFileSync(engineStampFile(home), "utf8")).version, DURABLE_STORE_VERSION, "the rebuilt cache is stamped by this build")
})

async function detached(home: string): Promise<EntryRecord[]> {
  return conversation(await durableEntries(home)).filter((entry) => importedSource(entry) === undefined)
}

test("a turn asks the log for the tail it has not de-duplicated yet", async () => {
  const home = await newHome()
  const session = openLog(home)
  for (let index = 0; index < 6; index += 1) {
    await turn(home, session, scriptedLlm([response(`answer ${String(index)}`)]), `question ${String(index)}`)
  }
  const before = loggedEvents(home)
  assert.ok(before.length > 10, `the log has ${String(before.length)} events to re-scan`)
  __resetEventsReadStatsForTests()

  await turn(home, session, scriptedLlm([response("the last answer")]), "the last question")

  const stats = eventsReadStats()
  assert.ok(stats.incr.reads >= 1, "the projection asked for the events past its cursor")
  assert.equal(stats.full.rows, 0, "the log was not read from the top")
  assert.ok(
    stats.incr.rows + stats.full.rows < before.length,
    `the turn read ${String(stats.incr.rows + stats.full.rows)} of ${String(before.length)} events, not the whole log`,
  )
  assert.equal(loggedEvents(home).length, before.length + 2, "the turn is still projected")
})
