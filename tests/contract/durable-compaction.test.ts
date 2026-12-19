import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { EntryRecord } from "@earendil-works/pi-durable"
import { createSession, isSessionEvent, resolvePaths } from "../../src/engine/durable.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { compactionPolicyFor, runDurableAgent } from "../../src/engine/durable/engine.ts"
import { openDurableHost } from "../../src/engine/durable/host.ts"
import { projectEntries } from "../../src/engine/durable/project.ts"
import type { EventDraft } from "../../src/engine/log.ts"
import type { CompactionRecord } from "../../src/engine/agent-types.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { rmTree } from "../support/scratch.ts"

const SUMMARY = "earlier context, summarized"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
})

function response(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    finishReason: "stop",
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
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-durable-compaction-"))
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

async function seedCompaction(home: string, summary: string): Promise<void> {
  const host = await openDurableHost({
    home,
    llm: scriptedLlm([]).llm,
    model: "fake-model",
    contextWindow: 32_000,
    maxTokens: 1_024,
  })
  try {
    const [user] = await host.append([
      {
        kind: "ctrl.user",
        model: [{ role: "user", content: "the earlier question", timestamp: 1 }],
        data: { text: "the earlier question" },
      },
    ])
    assert.ok(user !== undefined)
    const [compaction] = await host.append([
      {
        kind: "pi.compaction",
        head: user.id,
        model: [{ role: "user", content: [{ type: "text", text: summary }], timestamp: 2 }],
        data: { summary, firstKeptSeq: 0 },
      },
    ])
    assert.ok(compaction !== undefined, "the compaction entry is written")
  } finally {
    await host.close()
  }
}

function turn(
  home: string,
  session: Session,
  scripted: Scripted,
  input: string,
  tools: ToolSpec[],
  onCompaction: (record: CompactionRecord) => void,
) {
  return runDurableAgent({
    sessionId: "main",
    input,
    session,
    llm: scripted.llm,
    tools,
    cwd: home,
    agentDir: home,
    allowBash: false,
    onCompaction,
  })
}

function compactionsOf(events: readonly SessionEvent[]): SessionEvent[] {
  return events.filter((event) => event.type === "compaction")
}

function dataOf(event: SessionEvent): Record<string, unknown> {
  return event.data as Record<string, unknown>
}

function isSummarizationRequest(request: LlmCompleteRequest): boolean {
  return JSON.stringify(request.messages[0]?.content ?? "").includes("context summarization assistant")
}

interface BackgroundLlm {
  llm: LlmClient
  summaryStarted: Promise<void>
}

function backgroundCompactionLlm(answer: string): BackgroundLlm {
  let markStarted: () => void = () => {}
  const summaryStarted = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const finish = (text: string): LlmResponse => response(text)
  const summary = async (request: LlmCompleteRequest): Promise<LlmResponse> => {
    markStarted()
    const signal = request.signal
    await new Promise<void>((resolve, reject) => {
      const stop = (): void => {
        reject(new Error("aborted"))
      }
      if (signal?.aborted === true) {
        stop()
        return
      }
      signal?.addEventListener("abort", stop, { once: true })
    })
    return finish("")
  }
  const answerCall = async (): Promise<LlmResponse> => {
    await summaryStarted
    return finish(answer)
  }
  return {
    summaryStarted,
    llm: {
      model: "gpt-4o",
      async complete(request) {
        return isSummarizationRequest(request) ? await summary(request) : await answerCall()
      },
      async completeStream(request, onDelta) {
        const result = isSummarizationRequest(request) ? await summary(request) : await answerCall()
        if (result.text !== "") onDelta(result.text)
        return result
      },
    },
  }
}

test("a background compaction left pending by a turn close is aborted when the store opens again", async () => {
  const home = await newHome()
  const session = openLog(home)
  session.appendUserMessage("the old conversation ".repeat(800))
  const policy = { enabled: true, reserveTokens: 120_000, keepRecentTokens: 0, backgroundTokens: 4_000 }
  const background = backgroundCompactionLlm("the answer")

  const result = await runDurableAgent({
    sessionId: "main",
    input: "the question",
    session,
    llm: background.llm,
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    compaction: policy,
  })

  assert.equal(result.reply, "the answer")
  await background.summaryStarted

  const host = await openDurableHost({
    home,
    llm: scriptedLlm([]).llm,
    model: "gpt-4o",
    contextWindow: 128_000,
    maxTokens: 1_024,
  })
  try {
    const before = await host.inspect()
    const stale = before.tasks.find((task) => task.record.kind === "pi.compaction")
    assert.ok(stale !== undefined, "the background compaction task survived the close")
    assert.equal(stale.record.background, true)
    assert.equal(stale.record.abortRequested, true, "the store open marks the stale background compaction for abort")
    host.resume()
    const deadline = Date.now() + 5_000
    for (;;) {
      const after = await host.inspect()
      if (!after.tasks.some((task) => task.record.kind === "pi.compaction")) break
      if (Date.now() > deadline) throw new Error("the stale background compaction never ended")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const entries = await host.entries()
    assert.equal(entries.some((entry) => entry.kind === "pi.compaction"), false, "no compaction entry was committed")
  } finally {
    await host.close()
  }
})

test("a failed blocking compaction fails the turn and clears before the next attempt succeeds", async () => {
  const home = await newHome()
  const session = openLog(home)
  const summarized = "the summarized earlier conversation ".repeat(3500)
  const kept = "the kept recent conversation ".repeat(3500)
  session.appendUserMessage(summarized)
  session.appendUserMessage(kept)
  const policy = compactionPolicyFor(128_000)
  const failing = scriptedLlm([])
  failing.llm.complete = async (request) => {
    failing.requests.push(request)
    if (isSummarizationRequest(request)) throw new Error("summary endpoint broken")
    return response("never")
  }
  failing.llm.completeStream = async (request, onDelta) => {
    failing.requests.push(request)
    if (isSummarizationRequest(request)) throw new Error("summary endpoint broken")
    return response("never")
  }

  await assert.rejects(async () => {
    await runDurableAgent({
      sessionId: "main",
      input: "the first question",
      session,
      llm: { ...failing.llm, model: "gpt-4o" },
      tools: [],
      cwd: home,
      agentDir: home,
      allowBash: false,
      compaction: policy,
    })
  })

  const inspectHost = await openDurableHost({
    home,
    llm: scriptedLlm([]).llm,
    model: "gpt-4o",
    contextWindow: 128_000,
    maxTokens: 1_024,
  })
  try {
    const inspection = await inspectHost.inspect()
    assert.equal(
      inspection.tasks.some((task) => task.record.kind === "pi.compaction"),
      false,
      "the failed compaction is not left running or pending",
    )
    const entries = await inspectHost.entries()
    assert.equal(entries.some((entry) => entry.kind === "pi.compaction"), false)
  } finally {
    await inspectHost.close()
  }

  const recovery = scriptedLlm([response(SUMMARY), response("the recovered answer")])
  const result = await runDurableAgent({
    sessionId: "main",
    input: "the first question",
    session,
    llm: { ...recovery.llm, model: "gpt-4o" },
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    compaction: policy,
  })
  assert.equal(result.reply, "the recovered answer")
  assert.equal(result.compacted, true, "the next attempt compacts and answers")
})

test("a threshold compaction commits in its turn and the next turn sends the summary instead of the old history", async () => {
  const home = await newHome()
  const session = openLog(home)
  const summarized = "the summarized earlier conversation ".repeat(3500)
  const kept = "the kept recent conversation ".repeat(3500)
  session.appendUserMessage(summarized)
  session.appendUserMessage(kept)
  const policy = compactionPolicyFor(128_000)

  const firstScript = scriptedLlm([response(SUMMARY), response("the first answer")])
  const first = await runDurableAgent({
    sessionId: "main",
    input: "the first question",
    session,
    llm: { ...firstScript.llm, model: "gpt-4o" },
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    compaction: policy,
  })

  assert.equal(first.reply, "the first answer")
  assert.equal(first.compacted, true)
  assert.equal(firstScript.requests.length, 2, "one blocking summary request and one answer request")
  const summaryWire = JSON.stringify(firstScript.requests[0]?.messages ?? [])
  const answerWire = JSON.stringify(firstScript.requests[1]?.messages ?? [])
  assert.ok(summaryWire.includes("the summarized earlier conversation"), "the summary request reads the old history")
  assert.ok(answerWire.includes(SUMMARY), "the answer request carries the summary")
  assert.ok(answerWire.includes("the kept recent conversation"), "the answer request keeps the recent history")
  assert.equal(answerWire.includes("the summarized earlier conversation"), false, "the summarized history is not sent again")

  const inspectHost = await openDurableHost({
    home,
    llm: scriptedLlm([]).llm,
    model: "fake-model",
    contextWindow: 128_000,
    maxTokens: 1_024,
  })
  try {
    const inspection = await inspectHost.inspect()
    assert.equal(
      inspection.tasks.some((task) => task.record.kind === "pi.compaction" && task.record.state.status !== "terminal"),
      false,
      "no compaction task is left pending after the turn",
    )
    const entries = await inspectHost.entries()
    assert.equal(entries.filter((entry) => entry.kind === "pi.compaction").length, 1, "the compaction entry is committed")
  } finally {
    await inspectHost.close()
  }

  const secondScript = scriptedLlm([response("the second answer")])
  const second = await runDurableAgent({
    sessionId: "main",
    input: "the second question",
    session,
    llm: { ...secondScript.llm, model: "gpt-4o" },
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    compaction: policy,
  })

  assert.equal(second.reply, "the second answer")
  assert.equal(second.compacted, false, "the next turn compacts nothing")
  assert.equal(secondScript.requests.length, 1, "the next turn does not summarize again")
  const nextWire = JSON.stringify(secondScript.requests[0]?.messages ?? [])
  assert.ok(nextWire.includes(SUMMARY), "the next turn starts from the summary")
  assert.equal(nextWire.includes("the summarized earlier conversation"), false, "the old history stays out")
})

test("a durable compaction is projected once, reported to onCompaction and reported as compacted", async () => {
  const home = await newHome()
  await seedCompaction(home, SUMMARY)
  const session = openLog(home)
  const records: CompactionRecord[] = []

  const first = await turn(home, session, scriptedLlm([response("the answer")]), "the next question", [], (record) =>
    records.push(record),
  )

  assert.equal(first.compacted, true, "a projected compaction is reported as compacted")
  const events = loggedEvents(home)
  const projected = compactionsOf(events)
  assert.equal(projected.length, 1, "the compaction entry reaches the log exactly once")
  const keptUser = events.find((event) => event.type === "user_message" && dataOf(event).text === "the earlier question")
  assert.ok(keptUser !== undefined, "the kept user message is projected")
  assert.deepEqual(dataOf(projected[0]!), { summary: SUMMARY, firstKeptSeq: keptUser.seq })

  assert.equal(records.length, 1, "onCompaction fires once per projected compaction")
  assert.deepEqual(records[0], {
    summary: SUMMARY,
    firstKeptSeq: keptUser.seq,
    fromSeq: 0,
    toSeq: keptUser.seq - 1,
  })

  const second = await turn(home, session, scriptedLlm([response("the second answer")]), "another question", [], (record) =>
    records.push(record),
  )

  assert.equal(second.compacted, false, "a later turn that compacts nothing reports false")
  assert.equal(records.length, 1, "re-projection does not call onCompaction again")
  assert.equal(compactionsOf(loggedEvents(home)).length, 1, "re-projection does not repeat the event")
})

function sinkOf(): { events: () => SessionEvent[]; append: (event: EventDraft) => SessionEvent } {
  let seq = -1
  const events: SessionEvent[] = []
  return {
    events: () => events,
    append: (event) => {
      seq += 1
      const full = { ...event, id: event.id ?? `evt-${seq}`, seq, at: new Date(0).toISOString(), sessionId: "unit" }
      events.push(full as unknown as SessionEvent)
      return full as unknown as SessionEvent
    },
  }
}

function durableEntry(id: number, kind: string, input: { data?: unknown; head?: number }): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind,
    ...(input.head === undefined ? {} : { head: input.head }),
    ...(input.data === undefined ? {} : { data: input.data }),
  } as unknown as EntryRecord
}

test("compaction bounds come from the entry data and a re-projection reports nothing", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-durable-compaction-"))
  dirs.push(home)
  const sink = sinkOf()
  const entries = [
    durableEntry(1, "ctrl.user", { data: { text: "summarized away" } }),
    durableEntry(2, "ctrl.user", { data: { text: "kept verbatim" } }),
    durableEntry(3, "pi.compaction", {
      head: 2,
      data: { summary: "measured summary", firstKeptSeq: 0, tokensBefore: 9_000, tokensAfter: 250 },
    }),
  ]

  const result = projectEntries({ home, entries, target: sink })

  assert.equal(result.appended, 3)
  assert.deepEqual(result.compactions, [
    { summary: "measured summary", firstKeptSeq: 1, fromSeq: 0, toSeq: 0, tokensBefore: 9_000, tokensAfter: 250 },
  ])

  const again = projectEntries({ home, entries, target: sink })

  assert.equal(again.appended, 0, "the compaction event is idempotent")
  assert.deepEqual(again.compactions, [], "a re-projection reports no compaction")
  assert.equal(compactionsOf(sink.events()).length, 1)
})
