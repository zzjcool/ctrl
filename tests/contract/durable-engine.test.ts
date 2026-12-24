import assert from "node:assert/strict"
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { EntryRecord } from "@earendil-works/pi-durable"
import { existsSync } from "node:fs"
import { createSession, isSessionEvent, resolvePaths } from "../../src/engine/durable.ts"
import type { Session, SessionEvent } from "../../src/engine/durable.ts"
import { DurableEngineError, runDurableAgent } from "../../src/engine/durable/engine.ts"
import { entryText, openDurableHost } from "../../src/engine/durable/host.ts"
import { importedSource, readProjectionState } from "../../src/engine/durable/project.ts"
import { engineDatabase, engineJsonFile, engineProjectionFile } from "../../src/engine/durable/paths.ts"
import type { SessionSink } from "../../src/engine/agent-types.ts"
import type { LlmClient, LlmCompleteRequest, LlmContentPart, LlmResponse, ToolSpec } from "../../src/engine/types.ts"
import { EMPTY_RESPONSE_NOTE, MAX_EMPTY_ATTEMPTS } from "../../src/engine/agent-types.ts"
import { sdkUsage } from "../../src/engine/stream-usage.ts"
import { ImageAttachments, attachmentSink } from "../../src/media/attachments.ts"
import { createAttachmentLlm } from "../../src/media/files.ts"
import { createViewImageTool } from "../../src/media/tool.ts"
import { VIEW_IMAGE_KIND, VIEW_IMAGE_LEAD, viewImageNote } from "../../src/shared/media-markers.ts"
import { runTurnAgent } from "../../src/server/turn-engine.ts"
import {
  __resetSlowOpForTests,
  __setSlowThresholdForTests,
  flushSlowOps,
  setSlowOpEnabled,
  setSlowOpSink,
} from "../../src/shared/slow-op.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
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

async function newHome(prefix = "ctrl-durable-engine-"): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), prefix))
  dirs.push(home)
  return home
}

function openLog(home: string): Session {
  return createSession({ sessionId: "main", home, cwd: home, model: "fake-model" })
}

function reopenLog(home: string): Session {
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

async function durableEntries(home: string): Promise<EntryRecord[]> {
  const host = await openDurableHost({ home, llm: scriptedLlm([]).llm, model: "fake-model", contextWindow: 32_000, maxTokens: 1_024 })
  try {
    return await host.entries()
  } finally {
    await host.close()
  }
}

function turn(home: string, session: SessionSink, scripted: Scripted, input: string, tools: ToolSpec[] = []) {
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

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

function imagesOf(request: LlmCompleteRequest): LlmContentPart[] {
  const parts: LlmContentPart[] = []
  for (const message of request.messages) {
    if (typeof message.content === "string") continue
    for (const part of message.content) {
      if (part.type === "image") parts.push(part)
    }
  }
  return parts
}

function texts(events: readonly SessionEvent[], type: SessionEvent["type"]): string[] {
  return events.filter((event) => event.type === type).map((event) => String((event.data as { text?: string }).text ?? ""))
}

function textsOf(request: LlmCompleteRequest): string[] {
  const found: string[] = []
  for (const message of request.messages) {
    if (typeof message.content === "string") found.push(message.content)
    else for (const part of message.content) if (part.type === "text") found.push(part.text)
  }
  return found
}

function assertStrictSeqs(events: readonly SessionEvent[]): void {
  const ids = new Set<string>()
  let previous = -1
  for (const event of events) {
    assert.equal(ids.has(event.id), false, `event id ${event.id} repeats`)
    ids.add(event.id)
    assert.ok(event.seq > previous, `seq ${event.seq} must follow ${previous}`)
    previous = event.seq
  }
}

function visible(entries: readonly EntryRecord[]): EntryRecord[] {
  return entries.filter((entry) => importedSource(entry) === undefined)
}

test("a first boot with no durable store imports the log it finds and answers on the default engine", async () => {
  const home = await newHome()
  const session = openLog(home)
  session.appendUserMessage("spoken before durable")
  session.appendAssistantMessage({ text: "answered before durable" })
  const seeded = loggedEvents(home)
  assert.equal(existsSync(engineDatabase(home)), false, "the home starts without a durable store")
  const scripted = scriptedLlm([response("answered on the default engine")])
  await runTurnAgent({
    runOptions: { sessionId: "main", input: "spoken under durable", session, llm: scripted.llm, tools: [], cwd: home, agentDir: home },
    agentHome: home,
    memoryDb: undefined,
  })

  assert.deepEqual(loggedEvents(home).filter((event) => event.type === "error"), [], "the first boot needs no fallback")
  assert.equal(existsSync(engineDatabase(home)), true, "the default engine opened its store")
  assert.equal(JSON.parse(readFileSync(engineJsonFile(home), "utf8")).importedThroughSeq, seeded.length - 1)
  const after = loggedEvents(home)
  assert.deepEqual(after.slice(0, seeded.length), seeded, "the import writes nothing into the log")
  assert.equal(after.length, seeded.length + 2, "only the turn appends")
  assert.deepEqual(texts(after, "user_message"), ["spoken before durable", "spoken under durable"])
  const prompt = JSON.stringify(scripted.requests[0]?.messages)
  assert.ok(prompt.includes("spoken before durable"), "the imported history reached the prompt")
  assert.ok(prompt.includes("answered before durable"))
})

test("a durable engine that cannot open its store ends the turn with one fatal error", async () => {
  const home = await newHome()
  const blocked = path.join(home, "blocked")
  writeFileSync(blocked, "a file, not a directory\n")
  const session = openLog(home)
  const scripted = scriptedLlm([response("answered by nobody")])
  await runTurnAgent({
    runOptions: { sessionId: "main", input: "still answered", session, llm: scripted.llm, tools: [], cwd: blocked, agentDir: blocked },
    agentHome: home,
    memoryDb: undefined,
  })

  const events = loggedEvents(home)
  const errors = events.filter((event) => event.type === "error")
  assert.equal(errors.length, 1, "the failure is logged once")
  assert.equal(errors[0]?.data.fatal, true, "a turn that could not run is fatal, not a quiet fallback")
  assert.match(String((errors[0]?.data as { message?: string } | undefined)?.message), /^durable engine unavailable, this turn could not run/u)
  assert.deepEqual(texts(events, "assistant_message"), [], "no engine answered the turn")
  assert.deepEqual(texts(events, "user_message"), ["still answered"], "the question is still on the record")
  assert.equal(scripted.requests.length, 0, "nothing was asked of the model")
})

test("a durable turn writes the log and the durable entries agree with it", async () => {
  const home = await newHome()
  const session = openLog(home)
  const scripted = scriptedLlm([response("hello from durable")])

  const result = await turn(home, session, scripted, "ping")

  assert.equal(result.reply, "hello from durable")
  assert.equal(result.steps, 1)
  assert.equal(result.toolCalls, 0)
  assert.equal(result.usage.totalTokens, 18)

  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), ["session_created", "user_message", "assistant_message"])
  assert.deepEqual(texts(events, "user_message"), ["ping"])
  assert.deepEqual(texts(events, "assistant_message"), ["hello from durable"])
  assertStrictSeqs(events)

  const entries = visible(await durableEntries(home))
  assert.deepEqual(entries.map((entry) => entry.kind), ["ctrl.user", "pi.assistant"])
  assert.deepEqual(entries.map((entry) => entryText(entry)), ["ping", "hello from durable"])

  const state = readProjectionState(engineProjectionFile(home))
  assert.equal(state.durableSeq, entries[entries.length - 1]?.id)
  assert.equal(state.entrySeq, 2)
})

test("a durable turn reports the tool it runs and the retry it survives", async () => {
  const home = await newHome()
  const session = openLog(home)
  const phases: Array<[string, string]> = []
  const echo: ToolSpec = {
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
  let step = 0
  const answerOf = (): LlmResponse => {
    step += 1
    return step === 1 ? response("", [{ callId: "call-echo", name: "echo", args: { text: "hi" } }]) : response("done")
  }
  const llm: LlmClient = {
    model: "fake-model",
    async complete() {
      return answerOf()
    },
    async completeStream(_request, onDelta) {
      onDelta("", { reset: true })
      const answer = answerOf()
      if (answer.text !== "") onDelta(answer.text)
      return answer
    },
  }

  await runDurableAgent({
    sessionId: "main",
    input: "echo then answer",
    session,
    llm,
    tools: [echo],
    cwd: home,
    agentDir: home,
    allowBash: false,
    onPhase: (phase, tool) => phases.push([phase, tool ?? ""]),
  })

  const names = phases.map(([phase]) => phase)
  assert.ok(names.includes("retrying"), names.join(","))
  assert.deepEqual(phases.filter(([phase]) => phase === "tool"), [["tool", "echo"]])
  assert.equal(phases.at(-1)?.[0], "writing", "the last phase before the answer lands is writing")
})

test("a provider that stays down fails on one extra attempt, not a second ladder", async () => {
  const home = await newHome()
  const session = openLog(home)
  const requests: LlmCompleteRequest[] = []
  const llm: LlmClient = {
    model: "fake-model",
    async complete(request) {
      requests.push(request)
      throw new Error("LLM request failed: 503 Service Unavailable")
    },
  }

  const startedAt = Date.now()
  await assert.rejects(
    runDurableAgent({
      sessionId: "main",
      input: "answer please",
      session,
      llm,
      tools: [],
      cwd: home,
      agentDir: home,
      allowBash: false,
    }),
    /durable run ended without an answer/u,
  )
  const elapsed = Date.now() - startedAt

  assert.equal(requests.length, 2, "the durable ladder adds one attempt over the client's own retries")
  assert.equal(requests[0]?.attempts, 3, "the client's own ladder is shorter, so the two do not multiply")
  assert.ok(elapsed < 5_000, `the failing turn took ${elapsed}ms`)
  const fatal = loggedEvents(home).filter((event) => event.type === "error" && event.data.fatal === true)
  assert.equal(fatal.length, 1, "one failure is reported, once")
})

test("a view_image attachment rides on the next request and lands after its tool result", async () => {
  const home = await newHome()
  const session = openLog(home)
  const attachments = new ImageAttachments()
  const sink = attachmentSink(session, attachments)
  const file = path.join(home, "shot.png")
  const view: ToolSpec = {
    name: "view_image",
    description: "look at an image",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    async execute(args) {
      attachments.queue("main", String(args.path))
      return { ok: true, output: `attached ${String(args.path)} — you will see it on the next step` }
    },
  }
  const scripted = scriptedLlm([
    response("", [{ callId: "call-view", name: "view_image", args: { path: file } }]),
    response("seen"),
  ])

  await runDurableAgent({
    sessionId: "main",
    input: "look at it",
    session: sink,
    llm: scripted.llm,
    tools: [view],
    cwd: home,
    agentDir: home,
    allowBash: false,
  })

  const marker = viewImageNote(file)
  const asked = (request: LlmCompleteRequest): string[] =>
    request.messages
      .filter((message) => message.role === "user")
      .map((message) => (typeof message.content === "string" ? message.content : ""))
  assert.deepEqual(asked(scripted.requests[0]!), ["look at it"], "the first step carries no attachment")
  assert.deepEqual(
    asked(scripted.requests[1]!),
    ["look at it", marker],
    "the next step sees the image under its own name, never as a user message",
  )

  const events = loggedEvents(home)
  const markers = events.filter((event) => event.type === "user_message" && event.data.text === marker)
  assert.equal(markers.length, 1, "the tool appends exactly one note message")
  assert.equal(
    (markers[0]?.data as { kind?: unknown } | undefined)?.kind,
    VIEW_IMAGE_KIND,
    "the note carries its own kind, so nothing reads it as a message the human sent",
  )
  const result = events.find((event) => event.type === "tool_result" && event.data.name === "view_image")
  assert.ok(result !== undefined, "the tool result reached the log")
  assert.ok((markers[0]?.seq ?? 0) > result.seq, "the attachment lands after the tool result")
  assert.equal(attachments.queued("main"), 0, "the queue is drained once")
})

test("a view_image picture rides the request right after its tool result, once", async () => {
  const home = await newHome("ctrl-durable-picture-")
  const file = path.join(home, "shot.png")
  writeFileSync(file, PNG_1X1)
  const marker = viewImageNote(file)
  const attachments = new ImageAttachments()
  const session = openLog(home)
  const sink = attachmentSink(session, attachments)
  const tools = [createViewImageTool({ agentHome: home, sessionId: "main", attachments })]
  const scripted = scriptedLlm([
    response("", [{ callId: "call-view", name: "view_image", args: { path: file } }]),
    response("a white pixel"),
    response("still a white pixel"),
    response("", [{ callId: "call-again", name: "view_image", args: { path: file } }]),
    response("the same white pixel"),
    response("", [{ callId: "call-gone", name: "view_image", args: { path: file } }]),
    response("that one is gone"),
  ])
  const llm = createAttachmentLlm(scripted.llm)
  const ask = (input: string) =>
    runDurableAgent({ sessionId: "main", input, session: sink, llm, tools, cwd: home, agentDir: home, allowBash: false })

  await ask("look at it")
  assert.deepEqual(imagesOf(scripted.requests[0]!), [], "the step that asks for the tool carries no picture")
  assert.deepEqual(
    imagesOf(scripted.requests[1]!),
    [{ type: "image", mimeType: "image/png", dataBase64: PNG_1X1.toString("base64") }],
    "the very next request of the same turn carries the picture",
  )
  const carried = scripted.requests[1]!.messages
  const pictureAt = carried.findIndex(
    (message) => typeof message.content !== "string" && message.content.some((part) => part.type === "image"),
  )
  assert.equal(carried[pictureAt - 1]?.role, "tool", "the picture follows its own tool result")
  assert.equal(carried[pictureAt]?.role, "user", "the picture rides a user message")
  const named = carried[pictureAt]
  assert.equal(
    typeof named?.content === "string" ? "" : (named?.content[0] as { text?: string } | undefined)?.text,
    VIEW_IMAGE_LEAD,
    "the message beside the picture says the agent looked at it itself, not the user",
  )

  await ask("what was it")
  assert.equal(scripted.requests.length, 3, "the second turn asks once")
  assert.equal(imagesOf(scripted.requests[2]!).length, 1, "the history carries the picture once, not twice")
  assert.equal(
    textsOf(scripted.requests[2]!).filter((text) => text.includes(VIEW_IMAGE_LEAD)).length,
    1,
    "a later turn still reads the picture under its own name",
  )

  await ask("show me again")
  assert.equal(scripted.requests.length, 5, "the third turn asks after its tool result")
  assert.equal(imagesOf(scripted.requests[4]!).length, 1, "a second look does not stack another picture")

  rmSync(file, { force: true })
  await ask("look once more")
  const failed = scripted.requests[5]!
  assert.deepEqual(imagesOf(failed), [], "a picture that vanished is not sent into the request")
  assert.equal(imagesOf(scripted.requests[6]!).length, 0, "the answered step holds no picture either")
  const note = `[image missing: ${file}]`
  assert.ok(
    failed.messages.some(
      (message) =>
        typeof message.content !== "string" &&
        message.content.some((part) => part.type === "text" && part.text.includes(note)),
    ),
    "the marker degrades to a note that names the file",
  )
  const refusal = session.events().filter((event) => event.type === "tool_result").at(-1)
  assert.equal(refusal?.data.ok, false, "the second look is refused instead of thrown")
  assert.match(String(refusal?.data.output), /no such file/)

  assert.deepEqual(
    texts(session.events(), "user_message").filter((text) => text === marker),
    [marker],
    "the log keeps exactly one attachment message for the file",
  )
})

async function midTurnImageMessage() {
  const home = await newHome("ctrl-durable-mid-image-")
  const session = openLog(home)
  const sink = attachmentSink(session, new ImageAttachments())
  const file = path.join(home, "human.png")
  writeFileSync(file, PNG_1X1)
  const text = `看图 [image:${file}]`
  let arrival: SessionEvent | undefined
  const capture: ToolSpec = {
    name: "capture",
    description: "logs a human message while the turn runs",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      arrival = session.appendUserMessage(text)
      return { ok: true, output: "logged" }
    },
  }
  const scripted = scriptedLlm([
    response("", [{ callId: "call-capture", name: "capture", args: {} }]),
    response("the first turn finished"),
  ])
  await turn(home, sink, { llm: createAttachmentLlm(scripted.llm), requests: scripted.requests }, "answer while I wait", [capture])
  assert.ok(arrival !== undefined, "the tool logged the mid-turn message")
  return { home, sink, file, text, arrival, scripted }
}

test("a human image message that lands mid-turn stays out of the running turn", async () => {
  const { home, file, text, arrival, scripted } = await midTurnImageMessage()

  assert.equal(scripted.requests.length, 2, "the turn asks once before and once after its tool result")
  for (const request of scripted.requests) {
    assert.deepEqual(imagesOf(request), [], "no picture is injected into the running turn")
    assert.equal(
      textsOf(request).some((part) => part.includes(`[image:${file}]`)),
      false,
      "no bare image marker is injected into the running turn",
    )
  }

  const events = loggedEvents(home)
  assert.deepEqual(texts(events, "user_message"), ["answer while I wait", text], "the human message stays one row")
  const logged = events.find((event) => event.id === arrival.id)
  assert.equal((logged?.data as { text?: string } | undefined)?.text, text, "the message keeps its prose and marker")
  assert.equal(events.filter((event) => event.type === "user_message" && event.data.text === text).length, 1)
})

test("the next turn consumes a mid-turn human image message once with its prose", async () => {
  const { home, sink, text, arrival, scripted: first } = await midTurnImageMessage()
  assert.equal(first.requests.length, 2)
  const scripted = scriptedLlm([response("the second turn finished")])
  await runDurableAgent({
    sessionId: "main",
    input: text,
    session: sink,
    llm: createAttachmentLlm(scripted.llm),
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    adoptUserMessageIds: [arrival.id],
  })

  const request = scripted.requests[0]!
  const withImage = request.messages.filter(
    (message) => typeof message.content !== "string" && message.content.some((part) => part.type === "image"),
  )
  assert.equal(withImage.length, 1, "exactly one user message carries the picture")
  const parts = typeof withImage[0]?.content === "string" ? [] : (withImage[0]?.content ?? [])
  const prose = parts.filter((part) => part.type === "text").map((part) => (part as { text: string }).text)
  assert.equal(prose.length, 1, "the picture carries prose in the same message")
  assert.ok(prose[0]?.includes("看图"), "the prose is the human text")
  assert.equal(prose[0]?.includes(VIEW_IMAGE_LEAD), false, "the message is not a view_image note")
  assert.equal(parts.filter((part) => part.type === "image").length, 1, "the image is counted once")
  assert.equal(imagesOf(request).length, 1, "the whole request carries one image")
})

test("a wake turn keeps its job kind in the transcript and in the projected event", async () => {
  const home = await newHome()
  const session = openLog(home)
  const scripted = scriptedLlm([response("the worker finished")])

  await runDurableAgent({
    sessionId: "main",
    input: "[ctrl] worker job-1 finished",
    session,
    llm: scripted.llm,
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    userMessageKind: "job",
  })

  const events = loggedEvents(home)
  const wake = events.find((event) => event.type === "user_message")
  assert.equal((wake?.data as { kind?: unknown } | undefined)?.kind, "job")
  assert.equal((wake?.data as { text?: string } | undefined)?.text, "[ctrl] worker job-1 finished")

  const user = visible(await durableEntries(home)).find((entry) => entry.kind === "ctrl.user")
  assert.equal((user?.data as { kind?: unknown } | undefined)?.kind, "job", "the entry carries the kind too")
})

test("an answer keeps its reasoning in the entry and in the projected event, and nowhere else", async () => {
  const home = await newHome()
  const session = openLog(home)
  const reasoning = "recall the rule, then answer"
  const scripted = scriptedLlm([{ ...response("the answer"), thinking: reasoning }])

  await turn(home, session, scripted, "think first")

  const assistant = visible(await durableEntries(home)).filter((entry) => entry.kind === "pi.assistant").at(-1)
  assert.deepEqual(assistant?.model?.[0]?.content, [
    { type: "thinking", thinking: reasoning },
    { type: "text", text: "the answer" },
  ])

  const events = loggedEvents(home)
  const owners = events.filter((event) => Object.hasOwn(event.data as Record<string, unknown>, "thinking"))
  assert.deepEqual(owners.map((event) => event.type), ["assistant_message"], "only the answer owns its reasoning")
  assert.equal((owners[0]?.data as { thinking?: string }).thinking, reasoning)
  for (const event of events) {
    const data = event.data as Record<string, unknown>
    for (const [key, value] of Object.entries(data)) {
      if (key === "thinking") continue
      assert.equal(JSON.stringify(value).includes(reasoning), false, `the reasoning leaked into ${key}`)
    }
  }
})

test("a second turn neither re-imports nor re-projects", async () => {
  const home = await newHome()
  const session = openLog(home)
  await turn(home, session, scriptedLlm([response("first answer")]), "first question")
  const afterFirst = readProjectionState(engineProjectionFile(home))

  const second = scriptedLlm([response("second answer")])
  await turn(home, session, second, "second question")

  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), [
    "session_created",
    "user_message",
    "assistant_message",
    "user_message",
    "assistant_message",
  ])
  assert.deepEqual(texts(events, "user_message"), ["first question", "second question"])
  assertStrictSeqs(events)

  const entries = await durableEntries(home)
  assert.deepEqual(visible(entries).map((entry) => entryText(entry)), [
    "first question",
    "first answer",
    "second question",
    "second answer",
  ])
  assert.equal(entries.length, 4, "the second turn imports nothing twice")

  const state = readProjectionState(engineProjectionFile(home))
  assert.ok(state.durableSeq > afterFirst.durableSeq, "the high-water mark moved to the new entries")
  assert.equal(state.entrySeq, 4)
  assert.equal(JSON.parse(readFileSync(engineJsonFile(home), "utf8")).importedThroughSeq, 0)
})

test("reopening the same home keeps the history and only appends", async () => {
  const home = await newHome()
  const first = openLog(home)
  await turn(home, first, scriptedLlm([response("the first answer")]), "the first question")
  const before = loggedEvents(home)

  const reopened = reopenLog(home)
  const scripted = scriptedLlm([response("the third answer")])
  await turn(home, reopened, scripted, "the third question")

  const after = loggedEvents(home)
  assert.deepEqual(after.slice(0, before.length), before, "the existing log is untouched")
  assert.equal(after.length, before.length + 2, "the reopened turn only appends")
  assertStrictSeqs(after)

  const prompt = JSON.stringify(scripted.requests[0]?.messages)
  assert.ok(prompt.includes("the first question"), "the reopened run still sees the earlier question")
  assert.ok(prompt.includes("the first answer"), "the reopened run still sees the earlier answer")
  assert.ok(prompt.includes("the third question"))

  const entries = visible(await durableEntries(home))
  assert.deepEqual(entries.map((entry) => entryText(entry)), [
    "the first question",
    "the first answer",
    "the third question",
    "the third answer",
  ])
})

test("a tool round lands tool_call and tool_result events that match the durable tool result", async () => {
  const home = await newHome()
  const session = openLog(home)
  const echo: ToolSpec = {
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
  const scripted = scriptedLlm([
    response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]),
    response("the echo ran"),
  ])

  const result = await turn(home, session, scripted, "please echo", [echo])

  assert.equal(result.reply, "the echo ran")
  assert.equal(result.toolCalls, 1)
  assert.equal(result.steps, 2)

  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), [
    "session_created",
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_result",
    "assistant_message",
  ])
  assertStrictSeqs(events)
  const call = events.find((event) => event.type === "tool_call")
  const result_ = events.find((event) => event.type === "tool_result")
  assert.deepEqual(call?.type === "tool_call" ? call.data : undefined, { callId: "call-1", name: "echo", args: { text: "hi" } })
  const resultData = result_?.type === "tool_result" ? result_.data : undefined
  assert.equal(resultData?.callId, "call-1")
  assert.equal(resultData?.name, "echo")
  assert.equal(resultData?.ok, true)
  assert.equal(resultData?.output, "echoed hi")
  assert.equal(typeof resultData?.durationMs, "number")
  assert.ok((resultData?.durationMs ?? -1) >= 0)
  assert.ok(Number.isFinite(Date.parse(resultData?.startedAt ?? "")))
  assert.ok(Number.isFinite(Date.parse(resultData?.endedAt ?? "")))

  const entries = visible(await durableEntries(home))
  const durableResult = entries.filter((entry) => entry.kind === "pi.tool-result")
  assert.equal(durableResult.length, 1)
  const message = durableResult[0]?.model?.[0]
  assert.equal(message?.role, "toolResult")
  assert.equal(message?.role === "toolResult" ? message.toolCallId : undefined, "call-1")
  assert.equal(entryText(durableResult[0]!), "echoed hi")
})

test("a log written before the durable engine was switched on is imported once", async () => {
  const home = await newHome()
  const session = openLog(home)
  session.appendUserMessage("spoken before durable")
  session.appendAssistantMessage({ text: "answered before durable" })
  const seeded = loggedEvents(home)

  const scripted = scriptedLlm([response("answered by durable")])
  await turn(home, session, scripted, "spoken under durable")

  const events = loggedEvents(home)
  assert.deepEqual(events.slice(0, seeded.length), seeded, "the import writes nothing into the log")
  assert.equal(events.length, seeded.length + 2)

  const entries = await durableEntries(home)
  const imported = entries.filter((entry) => importedSource(entry) !== undefined)
  assert.deepEqual(imported.map((entry) => entryText(entry)), ["spoken before durable", "answered before durable"])
  assert.deepEqual(visible(entries).map((entry) => entryText(entry)), ["spoken under durable", "answered by durable"])
  assert.equal(JSON.parse(readFileSync(engineJsonFile(home), "utf8")).importedThroughSeq, 2)

  const prompt = JSON.stringify(scripted.requests[0]?.messages)
  assert.ok(prompt.includes("spoken before durable"), "durable answers on the imported history")
  assert.ok(prompt.includes("answered before durable"))
})

test("a sink that cannot append a draft refuses the durable engine", async () => {
  const home = await newHome()
  const session = openLog(home)
  const sink: SessionSink = {
    sessionId: session.sessionId,
    events: () => session.events(),
    appendUserMessage: (text, tail) => session.appendUserMessage(text, tail),
    appendAssistantMessage: (input) => session.appendAssistantMessage(input),
    appendAssistantPending: (input) => session.appendAssistantPending(input),
    appendToolCall: (input) => session.appendToolCall(input),
    appendToolResult: (input) => session.appendToolResult(input),
    appendMemoryWrite: (input) => session.appendMemoryWrite(input),
    appendCompaction: (input) => session.appendCompaction(input),
    appendError: (input) => session.appendError(input),
  }

  await assert.rejects(turn(home, sink, scriptedLlm([response("unused")]), "no id"), DurableEngineError)
  assert.deepEqual(loggedEvents(home).map((event) => event.type), ["session_created"])
})

test("a turn runs on the durable engine and a sink that cannot append ends it with a fatal error", async () => {
  const home = await newHome()
  const session = openLog(home)
  const scripted = scriptedLlm([response("answered by durable")])
  await runTurnAgent({
    runOptions: { sessionId: "main", input: "under durable", session, llm: scripted.llm, tools: [], cwd: home, agentDir: home },
    agentHome: home,
    memoryDb: undefined,
  })
  assert.deepEqual(loggedEvents(home).filter((event) => event.type === "error"), [], "a healthy durable turn logs no error")
  assert.equal(existsSync(engineDatabase(home)), true, "the durable engine database is the one that ran")
  const projected = loggedEvents(home).filter((event) => event.type !== "session_created")
  assert.deepEqual(projected.map((event) => event.type), ["user_message", "assistant_message"])
  assert.match(projected[1]?.id ?? "", /^durable-[a-z0-9]+-\d+/u, "the durable engine projected the answer")
  const asked = visible(await durableEntries(home)).find((entry) => entry.kind === "ctrl.user")
  assert.equal((asked?.data as { logged?: string } | undefined)?.logged, projected[0]?.id, "the question row is the one the entry adopted")

  const broken: SessionSink = {
    sessionId: session.sessionId,
    events: () => session.events(),
    appendUserMessage: (text, tail) => session.appendUserMessage(text, tail),
    appendAssistantMessage: (input) => session.appendAssistantMessage(input),
    appendAssistantPending: (input) => session.appendAssistantPending(input),
    appendToolCall: (input) => session.appendToolCall(input),
    appendToolResult: (input) => session.appendToolResult(input),
    appendMemoryWrite: (input) => session.appendMemoryWrite(input),
    appendCompaction: (input) => session.appendCompaction(input),
    appendError: (input) => session.appendError(input),
  }
  const silent = scriptedLlm([response("answered by nobody")])
  await runTurnAgent({
    runOptions: { sessionId: "main", input: "under a broken sink", session: broken, llm: silent.llm, tools: [], cwd: home, agentDir: home },
    agentHome: home,
    memoryDb: undefined,
  })
  const errors = loggedEvents(home).filter((event) => event.type === "error")
  assert.equal(errors.length, 1, "the failure is logged once")
  assert.equal(errors[0]?.data.fatal, true)
  assert.match(String((errors[0]?.data as { message?: string } | undefined)?.message), /^durable engine unavailable, this turn could not run/u)
  assert.deepEqual(texts(loggedEvents(home), "assistant_message"), ["answered by durable"], "no second engine answers the turn")
  assert.equal(silent.requests.length, 0, "the broken sink never reached the model")
})

function stopReasonOf(entry: EntryRecord): string {
  const message = entry.model?.[0]
  return message !== undefined && message.role === "assistant" ? message.stopReason : ""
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

test("a turn writes each entry to the log as it is stored, not only once it ends", async () => {
  const home = await newHome()
  const session = openLog(home)
  const during: string[][] = []
  let step = 0
  const llm: LlmClient = {
    model: "fake-model",
    async complete(): Promise<LlmResponse> {
      throw new Error("the durable model streams")
    },
    async completeStream() {
      step += 1
      during.push(loggedEvents(home).map((event) => event.type))
      return step === 1 ? response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]) : response("the echo ran")
    },
  }

  const result = await runDurableAgent({
    sessionId: "main",
    input: "please echo",
    session,
    llm,
    tools: [echoTool()],
    cwd: home,
    agentDir: home,
    allowBash: false,
  })

  assert.equal(result.reply, "the echo ran")
  assert.deepEqual(during[0], ["session_created", "user_message"], "the question is in the log before the model is asked")
  assert.deepEqual(during[1], ["session_created", "user_message", "assistant_message", "tool_call", "tool_result"])

  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), [
    "session_created",
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_result",
    "assistant_message",
  ])
  assertStrictSeqs(events)
  assert.equal(texts(events, "assistant_message").at(-1), "the echo ran", "the settle pass adds the answer once")
})

test("a failed attempt is not projected as an answer, only the failure is", async () => {
  const home = await newHome()
  const session = openLog(home)
  let step = 0
  const llm: LlmClient = {
    model: "fake-model",
    async complete(): Promise<LlmResponse> {
      step += 1
      if (step === 1) return response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }])
      throw new Error("LLM request failed: 503 Service Unavailable")
    },
  }

  await assert.rejects(
    runDurableAgent({
      sessionId: "main",
      input: "please echo",
      session,
      llm,
      tools: [echoTool()],
      cwd: home,
      agentDir: home,
      allowBash: false,
    }),
    /durable run ended without an answer/u,
  )

  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), [
    "session_created",
    "user_message",
    "assistant_message",
    "tool_call",
    "tool_result",
    "error",
  ])
  const last = events.at(-1)
  assert.equal(last?.type === "error" ? last.data.fatal : undefined, true, "the failure is the last row")
  const stored = visible(await durableEntries(home)).filter((entry) => entry.kind === "pi.assistant")
  assert.ok(stored.some((entry) => stopReasonOf(entry) === "error"), "the store keeps the failed attempt")
  assert.equal(stored.filter((entry) => stopReasonOf(entry) !== "error").length, 1, "only the tool step is an answer")
})

test("an aborted turn leaves the question unanswered instead of a half answer", async () => {
  const home = await newHome()
  const session = openLog(home)
  const controller = new AbortController()
  const llm: LlmClient = {
    model: "fake-model",
    async complete(): Promise<LlmResponse> {
      controller.abort()
      throw new Error("aborted by caller")
    },
  }

  await assert.rejects(
    runDurableAgent({
      sessionId: "main",
      input: "half an answer please",
      session,
      llm,
      tools: [],
      cwd: home,
      agentDir: home,
      allowBash: false,
      signal: controller.signal,
    }),
    /durable run ended without an answer/u,
  )

  assert.deepEqual(loggedEvents(home).map((event) => event.type), ["session_created", "user_message"])
})

test("the context the durable request assembles is timed before the request goes out", async () => {
  const home = await newHome()
  const session = openLog(home)
  const lines: string[] = []
  __resetSlowOpForTests()
  setSlowOpSink((line) => {
    lines.push(line)
  })
  __setSlowThresholdForTests(0)
  setSlowOpEnabled(true)
  const scripted = scriptedLlm([
    response("", [{ callId: "call-1", name: "echo", args: { text: "hi" } }]),
    response("the echo ran"),
  ])
  try {
    await turn(home, session, scripted, "please echo", [echoTool()])
    flushSlowOps()
  } finally {
    __resetSlowOpForTests()
  }

  const context = lines.filter((line) => line.startsWith("slow: turn.context "))
  assert.equal(context.length, 1, `one context span per turn: ${lines.join(" | ")}`)
  const request = scripted.requests[0]
  assert.ok(request !== undefined)
  const asked = request.messages.reduce(
    (sum, message) =>
      sum +
      (typeof message.content === "string"
        ? message.content.length
        : message.content.reduce((chars, part) => chars + (part.type === "text" ? part.text.length : 0), 0)),
    0,
  )
  assert.match(context[0] ?? "", new RegExp(`^slow: turn\\.context [\\d.]+ms events=${String(request.messages.length)} chars=${String(asked)}$`, "u"))
})

test("an empty answer is retried like the sdk engine and then noted", async () => {
  const home = await newHome()
  const session = openLog(home)
  const scripted = scriptedLlm([])

  const result = await turn(home, session, scripted, "say something")

  assert.equal(scripted.requests.length, MAX_EMPTY_ATTEMPTS, "the empty answer is asked for again")
  assert.equal(result.reply, "")
  const events = loggedEvents(home)
  assert.deepEqual(events.map((event) => event.type), ["session_created", "user_message", "error", "assistant_message"])
  const error = events.find((event) => event.type === "error")
  assert.deepEqual(error?.type === "error" ? error.data : undefined, { message: EMPTY_RESPONSE_NOTE, fatal: false })
  assert.equal(texts(events, "assistant_message").length, 1, "one empty answer is kept, not three")
})

interface Gated {
  llm: LlmClient
  requests: LlmCompleteRequest[]
  release(): void
}

function gatedLlm(answers: LlmResponse[]): Gated {
  const requests: LlmCompleteRequest[] = []
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let holding = true
  const next = async (request: LlmCompleteRequest): Promise<LlmResponse> => {
    requests.push(request)
    if (holding) {
      holding = false
      await held
    }
    return answers[requests.length - 1] ?? response("")
  }
  return {
    requests,
    release,
    llm: {
      model: "fake-model",
      async complete(request) {
        return await next(request)
      },
      async completeStream(request, onDelta) {
        const answer = await next(request)
        if (answer.text !== "") onDelta(answer.text)
        return answer
      },
    },
  }
}

async function pollPhases(phases: readonly string[], want: string): Promise<boolean> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (phases.includes(want)) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return phases.includes(want)
}

test("a compaction during a turn publishes the compacting phase once and clears it when it ends", async () => {
  const home = await newHome()
  const session = openLog(home)
  const seed = "the earlier conversation ".repeat(200)
  session.appendUserMessage(seed)
  session.appendUserMessage(`${seed} again`)
  const gated = gatedLlm([response("a summary of the earlier conversation"), response("the answer")])
  const phases: string[] = []
  const deltas: string[] = []

  const run = runDurableAgent({
    sessionId: "main",
    input: "the question",
    session,
    llm: gated.llm,
    tools: [],
    cwd: home,
    agentDir: home,
    allowBash: false,
    compaction: { enabled: true, reserveTokens: 999_000, keepRecentTokens: 0, backgroundTokens: 0 },
    onPhase: (phase) => phases.push(phase),
    onDelta: (text) => {
      if (text !== "") deltas.push(text)
    },
  })

  assert.equal(await pollPhases(phases, "compacting"), true, "the turn reports the compaction it waits for")
  assert.equal(phases.at(-1), "compacting", "the phase stays compacting while the summary request is in flight")
  gated.release()
  const result = await run

  assert.equal(result.reply, "the answer", "the turn answers once the compaction ends")
  assert.equal(gated.requests.length, 2, "one summary request and one answer request")
  assert.deepEqual(deltas, ["the answer"], "the summary text never streams into the conversation partial")
  assert.equal(phases.filter((phase) => phase === "compacting").length, 1, "the compacting phase is published once")
  const after = phases.slice(phases.indexOf("compacting") + 1)
  assert.equal(after.includes("compacting"), false, "the phase is cleared once the compaction ends")
  assert.equal(after[0], "waiting", "the cleared phase is the one the turn was in before the compaction")
})

function assistantEntry(text: string, stopReason: AssistantMessage["stopReason"], timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "ctrl",
    provider: "ctrl",
    model: "ctrl",
    usage: sdkUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    stopReason,
    timestamp,
  }
}

test("a failed attempt in the store stays out of the next turn's request context", async () => {
  const home = await newHome()
  const seed = await openDurableHost({ home, llm: scriptedLlm([]).llm, model: "fake-model", contextWindow: 32_000, maxTokens: 1_024 })
  try {
    await seed.append([
      { kind: "ctrl.user", model: [{ role: "user", content: "the earlier question", timestamp: 1 }], data: { text: "the earlier question" } },
      { kind: "pi.assistant", model: [assistantEntry("a discarded half answer", "aborted", 2)] },
      { kind: "pi.assistant", model: [assistantEntry("the kept answer", "stop", 3)] },
      { kind: "pi.assistant", model: [assistantEntry("a deferred answer", "deferred", 4)] },
    ])
  } finally {
    await seed.close()
  }
  const session = openLog(home)
  const scripted = scriptedLlm([response("the answer")])

  await turn(home, session, scripted, "the next question")

  const asked = JSON.stringify(scripted.requests[0]?.messages ?? [])
  assert.ok(asked.includes("the kept answer"), "an answered entry is in the context")
  assert.equal(asked.includes("a discarded half answer"), false, "the aborted attempt is excluded")
  assert.equal(asked.includes("a deferred answer"), false, "the deferred attempt is excluded")
})
