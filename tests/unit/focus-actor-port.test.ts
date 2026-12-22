import assert from "node:assert/strict"
import { test } from "node:test"
import {
  FOCUS_ACTOR_EVENT_KINDS,
  FOCUS_ACTOR_PROTOCOL_VERSION,
  FOCUS_ACTOR_STATUSES,
  FOCUS_MESSAGE_MODES,
  emptyFocusActorUsage,
  isFocusActorEventKind,
  isFocusActorStatus,
  isFocusMessageMode,
} from "../../src/ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorLimits,
  FocusActorMessage,
  FocusActorSpec,
  FocusMessageMode,
} from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import type { FocusActorEmit } from "../../src/ports/fake-focus-actor.ts"

function spec(focusId: string, limits?: FocusActorLimits): FocusActorSpec {
  return {
    focusId,
    title: `title ${focusId}`,
    goal: `goal ${focusId}`,
    cwd: "/tmp/work",
    sessionDir: `/tmp/sessions/${focusId}`,
    ...(limits === undefined ? {} : { limits }),
  }
}

function message(id: string, mode: FocusMessageMode = "normal", text = id): FocusActorMessage {
  return {
    id,
    sender: "main",
    text,
    mode,
    at: "2026-11-30T00:00:00.000Z",
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test("port constants and type guards expose the protocol surface", () => {
  assert.equal(FOCUS_ACTOR_PROTOCOL_VERSION, 2)
  assert.deepEqual([...FOCUS_ACTOR_STATUSES], ["idle", "running", "hibernated", "dead"])
  assert.deepEqual([...FOCUS_MESSAGE_MODES], ["normal", "steer", "follow_up", "redirect"])
  assert.deepEqual(
    [...FOCUS_ACTOR_EVENT_KINDS],
    [
      "turn_start",
      "turn_end",
      "text",
      "thinking",
      "tool_delta",
      "tool_call",
      "tool_result",
      "subagent_update",
      "progress",
      "usage",
      "hibernated",
      "woken",
      "error",
    ],
  )
  for (const status of FOCUS_ACTOR_STATUSES) assert.equal(isFocusActorStatus(status), true)
  for (const mode of FOCUS_MESSAGE_MODES) assert.equal(isFocusMessageMode(mode), true)
  for (const kind of FOCUS_ACTOR_EVENT_KINDS) assert.equal(isFocusActorEventKind(kind), true)
  assert.equal(isFocusActorStatus("zombie"), false)
  assert.equal(isFocusActorStatus(1), false)
  assert.equal(isFocusMessageMode("shout"), false)
  assert.equal(isFocusActorEventKind("comment"), false)
  assert.equal(isFocusActorEventKind(undefined), false)
  const usage = emptyFocusActorUsage()
  assert.deepEqual(usage, { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, steps: 0 })
  usage.calls = 4
  assert.equal(emptyFocusActorUsage().calls, 0)
})

test("open, attach and listActive track a fake actor", async () => {
  const runtime = new FakeFocusActorRuntime()
  const handle = await runtime.open(spec("f1"))
  assert.equal(handle.focusId, "f1")
  assert.equal(handle.status(), "idle")
  assert.deepEqual(handle.usage(), emptyFocusActorUsage())
  assert.equal(await runtime.attach("f1"), handle)
  assert.equal(await runtime.attach("missing"), undefined)
  const active = await runtime.listActive()
  assert.equal(active.length, 1)
  assert.equal(active[0]?.focusId, "f1")
  assert.equal(active[0]?.status, "idle")
  assert.equal(active[0]?.activeSubagents, 0)
  assert.deepEqual(active[0]?.usage, emptyFocusActorUsage())
  assert.equal(typeof active[0]?.lastActivityAt, "string")
  assert.deepEqual(runtime.messagesOf("f1"), [])
  assert.deepEqual(runtime.eventsOf("f1"), [])
  assert.deepEqual(runtime.messagesOf("missing"), [])
  assert.deepEqual(runtime.eventsOf("missing"), [])
})

test("normal send starts a turn, records messages and accumulates usage", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    emit("text", { text: msg.text })
    emit("usage", { promptTokens: 10, completionTokens: 5, cachedTokens: 2 })
    emit("subagent_update", { activeSubagents: 2 })
    emit("subagent_update", { delta: -1 })
  })
  const handle = await runtime.open(spec("f1"))
  assert.deepEqual(await handle.send(message("m1", "normal", "hello")), { ok: true, disposition: "started" })
  await tick()
  assert.equal(handle.status(), "idle")
  assert.deepEqual(handle.usage(), {
    calls: 1,
    promptTokens: 10,
    completionTokens: 5,
    cachedTokens: 2,
    steps: 1,
  })
  assert.equal(runtime.messagesOf("f1").length, 1)
  assert.equal(runtime.messagesOf("f1")[0]?.text, "hello")
  const events = runtime.eventsOf("f1")
  assert.deepEqual(
    events.map((event) => event.kind),
    ["turn_start", "text", "usage", "subagent_update", "subagent_update", "turn_end"],
  )
  for (const [index, event] of events.entries()) {
    assert.equal(event.focusId, "f1")
    assert.equal(event.seq, index + 1)
    assert.equal(typeof event.at, "string")
  }
  assert.equal(events[1]?.data.text, "hello")
  assert.equal(events[2]?.data.promptTokens, 10)
  const active = await runtime.listActive()
  assert.equal(active[0]?.activeSubagents, 1)
  assert.equal(active[0]?.usage.calls, 1)
})

test("event listeners receive events and unsubscribe cleanly", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("f1", (focusId, msg, emit) => {
    emit("text", { text: `${focusId}:${msg.text}` })
  })
  const handle = await runtime.open(spec("f1"))
  const seen: FocusActorEvent[] = []
  const off = handle.onEvent((event) => seen.push(event))
  await handle.send(message("m1"))
  await tick()
  const firstCount = runtime.eventsOf("f1").length
  assert.equal(seen.length, firstCount)
  assert.ok(seen.some((event) => event.kind === "text"))
  off()
  await handle.send(message("m2"))
  await tick()
  assert.equal(seen.length, firstCount)
  assert.ok(runtime.eventsOf("f1").length > firstCount)
  const afterOff = handle.onEvent((event) => seen.push(event))
  await handle.send(message("m3"))
  await tick()
  assert.equal(seen.length, firstCount + 3)
  afterOff()
})

test("steer while running is acknowledged as steered and runs its callback", async () => {
  const runtime = new FakeFocusActorRuntime()
  const gate = deferred()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    if (msg.text === "first") return gate.promise
    emit("text", { text: msg.text })
    return undefined
  })
  const handle = await runtime.open(spec("f1"))
  assert.deepEqual(await handle.send(message("m1", "normal", "first")), { ok: true, disposition: "started" })
  assert.equal(handle.status(), "running")
  assert.deepEqual(await handle.send(message("m2", "steer", "steer now")), { ok: true, disposition: "steered" })
  assert.ok(runtime.eventsOf("f1").some((event) => event.kind === "text" && event.data.text === "steer now"))
  assert.equal(runtime.messagesOf("f1").length, 2)
  assert.equal(handle.usage().calls, 1)
  gate.resolve()
  await tick()
  assert.equal(handle.status(), "idle")
  assert.equal(handle.usage().calls, 1)
  assert.equal(handle.usage().steps, 1)
})

test("follow_up and normal messages queue while running and pump after turn_end", async () => {
  const runtime = new FakeFocusActorRuntime()
  const gate = deferred()
  const texts: string[] = []
  runtime.setScript("f1", (_focusId, msg, emit) => {
    if (msg.text === "first") return gate.promise
    texts.push(msg.text)
    emit("text", { text: msg.text })
    return undefined
  })
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1", "normal", "first"))
  assert.deepEqual(await handle.send(message("m2", "follow_up", "second")), { ok: true, disposition: "queued" })
  assert.deepEqual(await handle.send(message("m3", "normal", "third")), { ok: true, disposition: "queued" })
  assert.equal(runtime.messagesOf("f1").length, 3)
  assert.equal(handle.usage().calls, 1)
  gate.resolve()
  await tick()
  await tick()
  assert.equal(handle.status(), "idle")
  assert.deepEqual(texts, ["second", "third"])
  assert.equal(handle.usage().calls, 3)
  assert.equal(handle.usage().steps, 3)
  const starts = runtime.eventsOf("f1").filter((event) => event.kind === "turn_start")
  assert.equal(starts.length, 3)
})

test("redirect aborts the active turn and starts the new message immediately", async () => {
  const runtime = new FakeFocusActorRuntime()
  const gate = deferred()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    if (msg.text === "first") return gate.promise
    emit("text", { text: msg.text })
    return undefined
  })
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1", "normal", "first"))
  assert.equal(handle.status(), "running")
  assert.deepEqual(await handle.send(message("m2", "redirect", "fresh")), { ok: true, disposition: "started" })
  const midEvents = runtime.eventsOf("f1")
  const aborted = midEvents.find((event) => event.kind === "turn_end" && event.data.aborted === true)
  assert.equal(aborted?.data.reason, "redirect")
  gate.resolve()
  await tick()
  assert.equal(handle.status(), "idle")
  assert.equal(handle.usage().calls, 2)
  assert.equal(handle.usage().steps, 2)
  const ends = runtime.eventsOf("f1").filter((event) => event.kind === "turn_end")
  assert.equal(ends.filter((event) => event.data.aborted === true).length, 1)
  assert.equal(ends.filter((event) => event.data.aborted !== true).length, 1)
  assert.ok(runtime.eventsOf("f1").some((event) => event.kind === "text" && event.data.text === "fresh"))
})

test("hibernate wakes on the next send with the woken disposition", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    emit("text", { text: msg.text })
  })
  const handle = await runtime.open(spec("f1"))
  await handle.hibernate()
  assert.equal(handle.status(), "hibernated")
  assert.equal(runtime.eventsOf("f1").at(-1)?.kind, "hibernated")
  assert.equal((await runtime.listActive())[0]?.status, "hibernated")
  assert.deepEqual(await handle.send(message("m1", "normal", "wake up")), { ok: true, disposition: "woken" })
  await tick()
  assert.equal(handle.status(), "idle")
  const kinds = runtime.eventsOf("f1").map((event) => event.kind)
  assert.ok(kinds.indexOf("woken") >= 0)
  assert.ok(kinds.indexOf("woken") < kinds.indexOf("turn_start"))
  assert.ok(runtime.eventsOf("f1").some((event) => event.kind === "text" && event.data.text === "wake up"))
  assert.equal(runtime.messagesOf("f1").length, 1)
})

test("hibernate while running aborts the turn and keeps the actor hibernated", async () => {
  const runtime = new FakeFocusActorRuntime()
  const gate = deferred()
  runtime.setScript("f1", () => gate.promise)
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1"))
  assert.equal(handle.status(), "running")
  await handle.hibernate()
  assert.equal(handle.status(), "hibernated")
  const kinds = runtime.eventsOf("f1").map((event) => event.kind)
  assert.deepEqual(kinds, ["turn_start", "turn_end", "hibernated"])
  const turnEnd = runtime.eventsOf("f1")[1]
  assert.equal(turnEnd?.data.aborted, true)
  assert.equal(turnEnd?.data.reason, "hibernated")
  gate.resolve()
  await tick()
  assert.equal(handle.status(), "hibernated")
  assert.equal(handle.usage().calls, 1)
  assert.equal(runtime.eventsOf("f1").filter((event) => event.kind === "turn_end").length, 1)
})

test("abort cancels the active turn and drops queued messages", async () => {
  const runtime = new FakeFocusActorRuntime()
  const gate = deferred()
  runtime.setScript("f1", () => gate.promise)
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1"))
  await handle.send(message("m2", "follow_up"))
  assert.equal(runtime.messagesOf("f1").length, 2)
  await handle.abort("stop now")
  assert.equal(handle.status(), "idle")
  const last = runtime.eventsOf("f1").at(-1)
  assert.equal(last?.kind, "turn_end")
  assert.equal(last?.data.aborted, true)
  assert.equal(last?.data.reason, "stop now")
  const before = runtime.eventsOf("f1").length
  await handle.abort("idle abort")
  assert.equal(runtime.eventsOf("f1").length, before)
  gate.resolve()
  await tick()
  assert.equal(handle.status(), "idle")
  assert.equal(handle.usage().calls, 1)
  assert.equal(runtime.eventsOf("f1").filter((event) => event.kind === "turn_start").length, 1)
})

test("simulateCrash marks the actor dead and rejects further sends", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    emit("text", { text: msg.text })
  })
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1"))
  await tick()
  assert.equal(runtime.simulateCrash("missing"), false)
  assert.equal(runtime.simulateCrash("f1"), true)
  assert.equal(handle.status(), "dead")
  assert.equal(runtime.eventsOf("f1").at(-1)?.kind, "error")
  assert.equal(runtime.eventsOf("f1").at(-1)?.data.reason, "crash")
  assert.deepEqual(await handle.send(message("m2")), { ok: false, reason: "dead" })
  assert.equal(runtime.messagesOf("f1").length, 2)
  assert.equal((await runtime.attach("f1"))?.status(), "dead")
  assert.deepEqual(await runtime.listActive(), [])
})

test("simulateRestart kills handles, clears attach and preserves history and scripts", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("f1", (_focusId, msg, emit) => {
    emit("text", { text: msg.text })
  })
  const handle = await runtime.open(spec("f1"))
  await handle.send(message("m1", "normal", "before"))
  await tick()
  assert.deepEqual(runtime.simulateRestart(), ["f1"])
  assert.equal(handle.status(), "dead")
  assert.equal(await runtime.attach("f1"), undefined)
  assert.deepEqual(await runtime.listActive(), [])
  assert.equal(runtime.messagesOf("f1").length, 1)
  assert.ok(runtime.eventsOf("f1").some((event) => event.kind === "error" && event.data.reason === "restart"))
  const reopened = await runtime.open(spec("f1"))
  assert.deepEqual(await reopened.send(message("m2", "normal", "after")), { ok: true, disposition: "started" })
  await tick()
  assert.ok(runtime.eventsOf("f1").some((event) => event.kind === "text" && event.data.text === "after"))
})

test("budget limits reject new sends with budget_exceeded", async () => {
  const runtime = new FakeFocusActorRuntime()
  runtime.setScript("steps", (_focusId, _msg, emit) => {
    emit("usage", { promptTokens: 1, completionTokens: 1 })
  })
  const stepsHandle = await runtime.open(spec("steps", { maxSteps: 1 }))
  await stepsHandle.send(message("s1"))
  await tick()
  const stepAck = await stepsHandle.send(message("s2"))
  assert.equal(stepAck.ok, false)
  assert.equal(stepAck.ok === false ? stepAck.reason : "", "budget_exceeded")
  assert.match(stepAck.ok === false ? stepAck.error ?? "" : "", /step budget/)
  assert.equal(runtime.messagesOf("steps").length, 2)
  runtime.setScript("tokens", (_focusId, _msg, emit) => {
    emit("usage", { promptTokens: 6, completionTokens: 4 })
  })
  const tokensHandle = await runtime.open(spec("tokens", { maxTokens: 10 }))
  await tokensHandle.send(message("t1"))
  await tick()
  assert.equal(tokensHandle.usage().promptTokens + tokensHandle.usage().completionTokens, 10)
  const tokenAck = await tokensHandle.send(message("t2"))
  assert.equal(tokenAck.ok, false)
  assert.equal(tokenAck.ok === false ? tokenAck.reason : "", "budget_exceeded")
  assert.match(tokenAck.ok === false ? tokenAck.error ?? "" : "", /token budget/)
  assert.equal((await runtime.listActive()).length, 2)
})

test("close marks actors dead and prevents new opens", async () => {
  const runtime = new FakeFocusActorRuntime()
  const handle = await runtime.open(spec("f1"))
  await runtime.close()
  assert.equal(handle.status(), "dead")
  assert.equal(await runtime.attach("f1"), undefined)
  assert.deepEqual(await runtime.listActive(), [])
  assert.deepEqual(await handle.send(message("m1")), { ok: false, reason: "dead" })
  await assert.rejects(() => runtime.open(spec("late")), /closed/)
})

test("default script runs and per focus scripts override it", async () => {
  const runtime = new FakeFocusActorRuntime({
    script: (focusId, msg, emit) => {
      emit("text", { text: `default:${focusId}:${msg.text}` })
    },
  })
  const defaultHandle = await runtime.open(spec("a"))
  await defaultHandle.send(message("m1", "normal", "x"))
  await tick()
  assert.ok(runtime.eventsOf("a").some((event) => event.kind === "text" && event.data.text === "default:a:x"))
  runtime.setScript("b", (focusId, msg, emit: FocusActorEmit) => {
    emit("text", { text: `custom:${focusId}:${msg.text}` })
  })
  const customHandle = await runtime.open(spec("b"))
  await customHandle.send(message("m2", "normal", "y"))
  await tick()
  assert.ok(runtime.eventsOf("b").some((event) => event.kind === "text" && event.data.text === "custom:b:y"))
})
