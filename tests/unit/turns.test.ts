import assert from "node:assert/strict"
import { test } from "node:test"
import type { LlmCompleteRequest, LlmDelta, LlmResponse } from "../../src/engine/durable.ts"
import { createAbortableLlm, TurnRegistry } from "../../src/server/turns.ts"

test("state of an unknown session is idle", () => {
  const turns = new TurnRegistry()
  assert.deepEqual(turns.state("nope"), { running: false })
  assert.equal(turns.isRunning("nope"), false)
  assert.equal(turns.abort("nope"), false)
})

test("a second turn on the same session is refused", async () => {
  const turns = new TurnRegistry()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(turns.start("s1", async () => await gate), true)
  assert.equal(turns.start("s1", async () => undefined), false, "the second start must be refused → 409")
  assert.equal(turns.isRunning("s1"), true)
  const state = turns.state("s1")
  assert.equal(state.running, true)
  assert.ok(typeof state.startedAt === "string" && state.startedAt.length > 0)
  release()
  await turns.settled("s1")
  assert.equal(turns.state("s1").running, false)
})

test("two sessions can run at the same time", async () => {
  const turns = new TurnRegistry()
  assert.equal(turns.start("a", async () => undefined), true)
  assert.equal(turns.start("b", async () => undefined), true)
  await Promise.all([turns.settled("a"), turns.settled("b")])
})

test("abort reaches the signal the runner was given", async () => {
  const turns = new TurnRegistry()
  let observed: AbortSignal | undefined
  turns.start("s1", async (signal) => {
    observed = signal
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve())
    })
  })
  assert.equal(observed?.aborted, false)
  assert.equal(turns.abort("s1"), true)
  await turns.settled("s1")
  assert.equal(observed?.aborted, true)
  const aborted = turns.state("s1")
  assert.equal(aborted.running, false)
  assert.equal(aborted.phase, "done")
  assert.equal(aborted.aborted, true)
  assert.equal(typeof aborted.rev, "number")
  assert.equal(typeof aborted.startedAt, "string")

  assert.equal(turns.abort("s1"), false)
})

test("a thrown error is recorded on the turn and the slot is released", async () => {
  const turns = new TurnRegistry()
  assert.equal(turns.start("s1", async () => { throw new Error("boom") }), true)
  await turns.settled("s1")
  const failed = turns.state("s1")
  assert.equal(failed.running, false)
  assert.equal(failed.phase, "done")
  assert.equal(failed.error, "boom")
  assert.equal(typeof failed.rev, "number")
  assert.equal(typeof failed.startedAt, "string")
  assert.equal(turns.isRunning("s1"), false)

  assert.equal(turns.start("s1", async () => undefined), true)
  await turns.settled("s1")

  const idle = turns.state("s1")
  assert.equal(idle.running, false)
  assert.equal(idle.phase, "done")
  assert.equal(typeof idle.rev, "number")
  assert.equal(typeof idle.startedAt, "string")
})

test("shutdown aborts everything that is still running", async () => {
  const turns = new TurnRegistry()
  const aborted: string[] = []
  for (const id of ["a", "b"]) {
    turns.start(id, async (signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted.push(id)
          resolve()
        })
      })
    })
  }
  await turns.shutdown()
  assert.deepEqual(aborted.sort(), ["a", "b"])
  assert.equal(turns.isRunning("a"), false)
  assert.equal(turns.abortReason("a"), "shutdown", "the shutdown is the author of this abort, not the user")
})

test("every abort names its author and a session with no abort on record is credited to the user", async () => {
  const turns = new TurnRegistry()
  assert.equal(turns.abortReason("never-started"), "user", "an unknown session must not be read as a shutdown")

  turns.start("s1", async (signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve())
    })
  })
  assert.equal(turns.abortReason("s1"), "user")
  assert.equal(turns.abort("s1"), true)
  assert.equal(turns.abortReason("s1"), "user", "a plain abort is the user pressing stop")
  await turns.settled("s1")
  assert.equal(turns.abortReason("s1"), "user", "the reason outlives the turn it explains")

  turns.start("s2", async (signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve())
    })
  })
  assert.equal(turns.abort("s2", "timeout"), true)
  assert.equal(turns.abortReason("s2"), "timeout")
  await turns.settled("s2")

  turns.start("s1", async () => undefined)
  assert.equal(turns.abortReason("s1"), "user", "a new turn starts with a clean reason")
  await turns.settled("s1")
})

test("the turn state carries the text of the running turn and drops it on both ends", async () => {
  const turns = new TurnRegistry()
  let delta: (text: string, info?: { reset?: boolean }) => void = () => undefined
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(
    turns.start("s1", async (_signal, onDelta) => {
      delta = onDelta
      await gate
    }),
    true,
  )
  assert.deepEqual(turns.state("s1").partial, undefined, "no text yet means no partial key")

  delta("half ")
  delta("an answer")
  assert.equal(turns.state("s1").partial, "half an answer")

  delta("", { reset: true })
  assert.equal(turns.state("s1").partial, undefined, "a reset empties the partial")

  delta("complete")
  assert.equal(turns.state("s1").partial, "complete")

  release()
  await turns.settled("s1")
  const settled = turns.state("s1")
  assert.equal(settled.running, false)
  assert.equal(settled.phase, "done")
  assert.equal(settled.partial, undefined, "a finished turn has no partial key")
  assert.equal(typeof settled.rev, "number")
})

test("the turn state keeps thinking apart from the partial answer and drops both at the end", async () => {
  const turns = new TurnRegistry()
  let delta: LlmDelta = () => undefined
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(
    turns.start("s1", async (_signal, onDelta) => {
      delta = onDelta
      await gate
    }),
    true,
  )
  assert.equal(turns.state("s1").thinking, undefined, "no thinking yet means no thinking key")

  delta("先想", { kind: "thinking" })
  delta("一想", { kind: "thinking" })
  assert.equal(turns.state("s1").thinking, "先想一想")
  assert.equal(turns.state("s1").partial, undefined, "thinking never lands in partial")

  delta("正文")
  assert.equal(turns.state("s1").partial, "正文")
  assert.equal(turns.state("s1").thinking, "先想一想", "text never lands in thinking")

  delta("", { reset: true })
  assert.equal(turns.state("s1").partial, undefined)
  assert.equal(turns.state("s1").thinking, undefined, "a reset clears the thinking too")

  delta("另一段思考", { kind: "thinking" })
  assert.equal(turns.state("s1").thinking, "另一段思考")

  release()
  await turns.settled("s1")
  const settled = turns.state("s1")
  assert.equal(settled.running, false)
  assert.equal(settled.phase, "done")
  assert.equal(settled.partial, undefined)
  assert.equal(settled.thinking, undefined, "a finished turn keeps neither partial nor thinking")
  assert.equal(typeof settled.rev, "number")
})

test("the turn state tracks request steps, waiting detail and context tokens, then drops them on settle", async () => {
  const turns = new TurnRegistry()
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(turns.start("s1", async () => {
    await gate
  }), true)
  assert.equal(turns.state("s1").step, undefined)
  assert.equal(turns.state("s1").detail, undefined)

  assert.equal(turns.setDetail("s1", "准备上下文"), true)
  assert.equal(turns.setDetail("s1", "准备上下文"), false, "the same detail is not a change")
  assert.equal(turns.state("s1").detail, "准备上下文")

  assert.equal(turns.markRequestStart("s1", "2026-12-12T00:00:05.000Z"), true)
  assert.equal(turns.state("s1").step, 1)
  assert.equal(turns.state("s1").detail, undefined, "a request start clears the waiting detail")
  assert.equal(turns.markRequestStart("s1", "2026-12-12T00:00:06.000Z"), true)
  assert.equal(turns.state("s1").step, 2)

  assert.equal(turns.setContextTokens("s1", 123_456), true)
  assert.equal(turns.state("s1").contextTokens, 123_456)
  assert.equal(turns.setContextTokens("s1", 123_456), false, "the same token count is not a change")
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(turns.setContextTokens("s1", bad), false, `${String(bad)} is not a positive finite integer`)
  }
  assert.equal(turns.state("s1").contextTokens, 123_456, "invalid readings leave the last good value")

  release()
  await turns.settled("s1")
  const settled = turns.state("s1")
  assert.equal(settled.running, false)
  assert.equal(settled.phase, "done")
  assert.equal(settled.step, undefined)
  assert.equal(settled.detail, undefined)
  assert.equal(settled.contextTokens, undefined, "settling clears step, detail and contextTokens")
  assert.equal(typeof settled.rev, "number")
  assert.equal(turns.setDetail("s1", "x"), false)
  assert.equal(turns.setContextTokens("s1", 1), false)
})

test("createAbortableLlm forwards streaming and injects the signal", async () => {
  const controller = new AbortController()
  const seen: LlmCompleteRequest[] = []
  const base = {
    model: "test-model",
    async complete(): Promise<LlmResponse> {
      throw new Error("the streaming path was expected")
    },
    async completeStream(req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
      seen.push(req)
      onDelta("streamed")
      return {
        text: "streamed",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
  const wrapped = createAbortableLlm(base, controller.signal)
  const deltas: string[] = []
  const response = await wrapped.completeStream!({ messages: [{ role: "user", content: "hi" }] }, (text) => {
    deltas.push(text)
  })
  assert.equal(response.text, "streamed")
  assert.deepEqual(deltas, ["streamed"])
  assert.equal(seen[0]?.signal, controller.signal)
})

test("createAbortableLlm injects the signal and keeps the model", async () => {
  const controller = new AbortController()
  const seen: LlmCompleteRequest[] = []
  const base = {
    model: "test-model",
    async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      seen.push(req)
      return { text: "ok", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: "stop" }
    },
  }
  const wrapped = createAbortableLlm(base, controller.signal)
  assert.equal(wrapped.model, "test-model")
  await wrapped.complete({ messages: [{ role: "user", content: "hi" }] })
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.signal, controller.signal)
  assert.deepEqual(seen[0]?.messages, [{ role: "user", content: "hi" }])
})


test("a reset delta carries its reason through the turn sink", async () => {
  const turns = new TurnRegistry()
  const seen: Array<{ text: string; info?: { reset?: boolean; kind?: string; resetReason?: string } }> = []
  turns.setDeltaSink((_sessionId, text, info) => seen.push({ text, info }))
  let delta: LlmDelta = () => undefined
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(
    turns.start("s1", async (_signal, onDelta) => {
      delta = onDelta
      await gate
    }),
    true,
  )
  delta("第一版", { kind: "thinking" })
  delta("", { reset: true, resetReason: "retry" })
  delta("完整版", { kind: "thinking" })
  delta("", { reset: true, resetReason: "step" })
  assert.deepEqual(
    seen.map((entry) => entry.info),
    [
      { kind: "thinking" },
      { reset: true, resetReason: "retry" },
      { kind: "thinking" },
      { reset: true, resetReason: "step" },
    ],
  )
  assert.equal(turns.state("s1").thinking, undefined, "the step reset emptied the turn's thinking")
  release()
  await turns.settled("s1")
})

test("a phase leaving thinking and a new request drop stale thinking", async () => {
  const turns = new TurnRegistry()
  let delta: LlmDelta = () => undefined
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(
    turns.start("s1", async (_signal, onDelta) => {
      delta = onDelta
      await gate
    }),
    true,
  )
  delta("旧思考", { kind: "thinking" })
  assert.equal(turns.state("s1").thinking, "旧思考")
  assert.equal(turns.setPhase("s1", "tool", "read"), true)
  assert.equal(turns.state("s1").thinking, undefined, "a committed tool phase no longer exposes stale thinking")
  delta("工具后的思考", { kind: "thinking" })
  assert.equal(turns.state("s1").thinking, "工具后的思考")
  assert.equal(turns.markRequestStart("s1", new Date().toISOString()), true)
  assert.equal(turns.state("s1").thinking, undefined, "the next request starts without the previous step's thinking")
  release()
  await turns.settled("s1")
})
