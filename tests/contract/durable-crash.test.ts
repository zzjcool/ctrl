import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { createModels } from "@earendil-works/pi-ai"
import { Harness, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type { Conversation, Cursor, EntryRecord, HarnessInspection, LiveState } from "@earendil-works/pi-durable"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"
import { createChatCompletionsClient, createSession, isSessionEvent, resolvePaths } from "../../src/engine/durable.ts"
import type { ResumePoint, SessionEvent } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import { entryText } from "../../src/engine/durable/host.ts"
import { engineDatabase } from "../../src/engine/durable/paths.ts"
import { createCtrlRegistry } from "../../src/engine/durable/registry.ts"
import type { AgentRunResult } from "../../src/engine/agent-types.ts"
import { rmTree } from "../support/scratch.ts"
import { readAgentSnapshotFromLog, withDurableInterrupt } from "../../src/server/agent-snapshot.ts"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const CHILD = "tests/contract/fixtures/durable-crash-child.mjs"

const INPUT = "hello durable crash"

const RECOVERED = "recovered after crash"

const NEXT_INPUT = "a different question after the crash"

const MARKER_TIMEOUT_MS = 20_000

const REOPEN_BUDGET_MS = 10_000

const TEST_TIMEOUT_MS = 60_000

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

interface FakeModel {
  url: string
  requests: unknown[]
  close(): Promise<void>
}

async function startFakeModel(marker: string): Promise<FakeModel> {
  const requests: unknown[] = []
  const held: ServerResponse[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("error", () => {})
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      if (requests.length === 1) {
        writeFileSync(marker, "1")
        response.on("error", () => {})
        held.push(response)
        return
      }
      const payload = {
        id: `chatcmpl-${requests.length}`,
        object: "chat.completion",
        created: 1_700_000_000,
        model: "fake-model",
        choices: [{ index: 0, message: { role: "assistant", content: RECOVERED }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify(payload))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      for (const response of held) response.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

interface ChildLog {
  stderr: string
  stdout: string
}

function spawnChild(home: string, url: string, log: ChildLog): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", CHILD, home, INPUT], {
    cwd: REPO_ROOT,
    env: { ...process.env, PI_DURABLE_BASE_URL: url },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    log.stderr += String(chunk)
  })
  child.stdout?.on("data", (chunk: Buffer) => {
    log.stdout += String(chunk)
  })
  return child
}

async function pollUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  child.kill("SIGKILL")
  await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 5_000))])
}

interface Stored {
  inspection: HarnessInspection
  run: LiveState["run"]
  entries: EntryRecord[]
}

async function readStored(home: string): Promise<Stored> {
  const storage = await openNodeSqliteStorage(engineDatabase(home))
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry: createCtrlRegistry({ tools: [] }), readOnly: true },
    BACKGROUND_CONTEXT,
  )
  try {
    const inspection = await harness.inspect(BACKGROUND_CONTEXT)
    const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
    const conversation: Conversation | undefined = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
    return {
      inspection,
      run: live?.run,
      entries: conversation === undefined ? [] : await allEntries(conversation),
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT)
  }
}

async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = []
  let cursor: Cursor | undefined
  for (;;) {
    const page = await conversation.entries({ order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT)
    entries.push(...page.items)
    if (page.next === undefined) return entries
    cursor = page.next
  }
}

function loggedEvents(home: string): SessionEvent[] {
  const file = resolvePaths(home).eventsFile("main")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isSessionEvent)
}

function texts(events: readonly SessionEvent[], type: SessionEvent["type"]): string[] {
  return events.filter((event) => event.type === type).map((event) => String((event.data as { text?: string }).text ?? ""))
}

function kindsOf(entries: readonly EntryRecord[]): string[] {
  return entries.map((entry) => entry.kind)
}

function answersPerInput(entries: readonly EntryRecord[]): number[] {
  const answers: number[] = []
  for (const entry of entries) {
    if (entry.kind === "ctrl.user") {
      answers.push(0)
      continue
    }
    if (entry.kind === "pi.assistant" && answers.length > 0) {
      answers[answers.length - 1] = (answers[answers.length - 1] ?? 0) + 1
    }
  }
  return answers
}

interface Scenario {
  home: string
  markerSeen: boolean
  log: ChildLog
  crash: Stored
  crashedPoint: ResumePoint
  recoveredPoint: ResumePoint
  requests: unknown[]
  requestsAtCrash: number
  reopened: AgentRunResult
  reopenMs: number
  events: SessionEvent[]
  final: Stored
}

async function resumePointAt(home: string): Promise<ResumePoint> {
  const snapshot = readAgentSnapshotFromLog(home, "main")
  if (snapshot === undefined) return { kind: "empty" }
  return (await withDurableInterrupt(home, snapshot)).resumePoint
}

async function captureScenario(reopenInput: string): Promise<Scenario> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-crash-"))
  dirs.push(home)
  const marker = path.join(home, "first-request.marker")
  const model = await startFakeModel(marker)
  const log: ChildLog = { stderr: "", stdout: "" }
  try {
    const child = spawnChild(home, model.url, log)
    const markerSeen = await pollUntil(() => existsSync(marker), MARKER_TIMEOUT_MS)
    await killAndWait(child)
    const crash = await readStored(home)
    const crashedPoint = await resumePointAt(home)
    const requestsAtCrash = model.requests.length

    const session = createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
    const llm = createChatCompletionsClient({
      baseUrl: model.url,
      apiKey: "test",
      model: "fake-model",
      attempts: 1,
      baseDelayMs: 0,
    })
    const started = Date.now()
    const reopened = await runDurableAgent({
      sessionId: "main",
      input: reopenInput,
      session,
      llm,
      tools: [],
      cwd: home,
      agentDir: home,
      allowBash: false,
    })
    const reopenMs = Date.now() - started
    return {
      home,
      markerSeen,
      log,
      crash,
      crashedPoint,
      recoveredPoint: await resumePointAt(home),
      requests: model.requests,
      requestsAtCrash,
      reopened,
      reopenMs,
      events: loggedEvents(home),
      final: await readStored(home),
    }
  } finally {
    await model.close()
  }
}

function report(t: { diagnostic: (message: string) => void }, scenario: Scenario | undefined, error: unknown): void {
  t.diagnostic(`failure: ${error instanceof Error ? error.message : String(error)}`)
  if (scenario === undefined) return
  t.diagnostic(`child stderr:\n${scenario.log.stderr.trim()}`)
  t.diagnostic(`child stdout:\n${scenario.log.stdout.trim()}`)
  t.diagnostic(`marker seen: ${scenario.markerSeen}`)
  t.diagnostic(`model requests: ${scenario.requestsAtCrash} before the kill, ${scenario.requests.length} in total`)
  t.diagnostic(`reopen ms: ${scenario.reopenMs}`)
  t.diagnostic(`resume point: ${JSON.stringify(scenario.crashedPoint)} before the reopen, ${JSON.stringify(scenario.recoveredPoint)} after`)
  t.diagnostic(`events:\n${scenario.events.map((event) => `${String(event.seq)}:${event.type}:${JSON.stringify(event.data)}`).join("\n")}`)
  t.diagnostic(
    `durable entries after reopen:\n${scenario.final.entries
      .map((entry) => `${String(entry.id)}:${entry.kind}:${JSON.stringify(entryText(entry))}`)
      .join("\n")}`,
  )
}

test("a kill during a model request is retried on reopen and answered once", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  let scenario: Scenario | undefined
  try {
    scenario = await captureScenario(INPUT)
    assert.equal(scenario.markerSeen, true, "the first model request reached the fake model")
    assert.equal(scenario.requestsAtCrash, 1, "the child sent exactly one model request before it was killed")

    assert.deepEqual(kindsOf(scenario.crash.entries), ["ctrl.user"])
    const crashedUser = scenario.crash.entries[0]
    assert.ok(crashedUser !== undefined)
    assert.equal(entryText(crashedUser), INPUT)
    assert.notEqual(scenario.crash.run, undefined, "the killed process left the run live in pi.live")
    assert.equal(scenario.crash.inspection.tasks.length, 1)
    assert.equal(scenario.crash.inspection.tasks[0]?.record.kind, "pi.generation")

    assert.equal(scenario.reopened.reply, RECOVERED)
    assert.ok(scenario.reopenMs < REOPEN_BUDGET_MS, `reopening took ${scenario.reopenMs}ms, over ${REOPEN_BUDGET_MS}ms`)

    assert.equal(scenario.requests.length, 2, "one killed request and its retry, and no third request for the same input")
    assert.deepEqual(scenario.requests[1], scenario.requests[0], "the reopened process replayed the killed request")

    const entries = scenario.final.entries
    assert.deepEqual(kindsOf(entries), ["ctrl.user", "pi.assistant"])
    assert.equal(entries[0]?.id, crashedUser.id, "the recovered answer answers the entry the dead process committed")
    const recovered = entries[1]
    assert.ok(recovered !== undefined)
    assert.equal(entryText(recovered), RECOVERED)
    assert.ok(recovered.id > (entries[0]?.id ?? 0), "the retried answer landed after the entry it answers")
    assert.deepEqual(answersPerInput(entries), [1], "the input was answered exactly once")

    assert.deepEqual(scenario.events.map((event) => event.type), ["session_created", "user_message", "assistant_message"])
    assert.deepEqual(texts(scenario.events, "user_message"), [INPUT])
    assert.deepEqual(texts(scenario.events, "assistant_message"), [RECOVERED])
    assert.equal(texts(scenario.events, "user_message").length, kindsOf(entries).filter((kind) => kind === "ctrl.user").length)
    assert.equal(
      texts(scenario.events, "assistant_message").length,
      kindsOf(entries).filter((kind) => kind === "pi.assistant").length,
    )
    const seqs = scenario.events.map((event) => event.seq)
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right))

    assert.equal(scenario.final.run, undefined, "no run is left live after the reopen")
    assert.equal(scenario.final.inspection.tasks.length, 0, "no durable task is left live after the reopen")
    t.diagnostic(
      `crash 1 request held, kill, reopen ${String(scenario.reopenMs)}ms, ${String(scenario.requests.length)} requests: ${kindsOf(entries).join(" ")}`,
    )
  } catch (error) {
    report(t, scenario, error)
    throw error
  }
})

test(
  "reopening resumes the interrupted input without submitting it again",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    let scenario: Scenario | undefined
    try {
      scenario = await captureScenario(INPUT)
      const users = scenario.final.entries.filter((entry) => entry.kind === "ctrl.user")
      const assistants = scenario.final.entries.filter((entry) => entry.kind === "pi.assistant")
      assert.equal(users.length, 1, "the interrupted input is not submitted twice")
      assert.equal(assistants.length, 1, "the interrupted input is answered once")
      assert.equal(scenario.requests.length, 2, "one killed request and its retry")
      assert.equal(scenario.reopened.reply, RECOVERED)
      assert.equal(scenario.final.run, undefined)
    } catch (error) {
      report(t, scenario, error)
      throw error
    }
  },
)

test(
  "a different input after the crash waits for the interrupted answer first",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    let scenario: Scenario | undefined
    try {
      scenario = await captureScenario(NEXT_INPUT)
      assert.equal(scenario.requests.length, 3, "one killed request, its retry, and the new turn")
      assert.deepEqual(scenario.requests[1], scenario.requests[0], "the reopened process replayed the killed request")
      const third = scenario.requests[2] as { messages?: unknown[] }
      assert.equal(third.messages?.length, 3, "the new turn asked on top of the recovered history")

      const entries = scenario.final.entries
      assert.deepEqual(kindsOf(entries), ["ctrl.user", "pi.assistant", "ctrl.user", "pi.assistant"])
      assert.equal(entryText(entries[0]!), INPUT)
      assert.equal(entryText(entries[1]!), RECOVERED, "the interrupted input is answered before the new one")
      assert.equal(entryText(entries[2]!), NEXT_INPUT)
      assert.equal(entryText(entries[3]!), RECOVERED)
      assert.ok((entries[1]?.id ?? 0) < (entries[2]?.id ?? 0), "the recovered answer landed before the new input")
      assert.deepEqual(answersPerInput(entries), [1, 1], "each input was answered exactly once")
      assert.equal(scenario.reopened.reply, RECOVERED)

      assert.deepEqual(scenario.events.map((event) => event.type), [
        "session_created",
        "user_message",
        "assistant_message",
        "user_message",
        "assistant_message",
      ])
      assert.deepEqual(texts(scenario.events, "user_message"), [INPUT, NEXT_INPUT])
      assert.deepEqual(texts(scenario.events, "assistant_message"), [RECOVERED, RECOVERED])

      assert.equal(scenario.final.run, undefined, "no run is left live after the reopen")
      assert.equal(scenario.final.inspection.tasks.length, 0, "no durable task is left live after the reopen")
    } catch (error) {
      report(t, scenario, error)
      throw error
    }
  },
)

test(
  "a turn killed mid-request reads as interrupted until the reopened run answers it",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    let scenario: Scenario | undefined
    try {
      scenario = await captureScenario(INPUT)
      assert.equal(scenario.crashedPoint.kind, "interrupted_turn", "the killed turn is reported interrupted")
      assert.equal(scenario.reopened.reply, RECOVERED)
      assert.equal(scenario.recoveredPoint.kind, "clean", "the answered turn reads clean again")
      assert.equal(scenario.final.run, undefined)
    } catch (error) {
      report(t, scenario, error)
      throw error
    }
  },
)
