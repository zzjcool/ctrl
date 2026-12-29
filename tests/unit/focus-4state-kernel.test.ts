import assert from "node:assert/strict"
import { test } from "node:test"
import {
  ACTOR_FOCUS_STATES,
  evaluateFocusBudget,
  isActorFocusState,
  isSettledActorFocusState,
  mapLegacyFocusState,
  resolveActorFocusState,
  validateActorTransition,
} from "../../src/kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../../src/kernel/focus/actor-state.ts"

test("the six actor focus states and their guards are explicit", () => {
  assert.deepEqual([...ACTOR_FOCUS_STATES], ["active", "queued", "waiting_human", "done", "dropped", "stopped"])
  for (const state of ACTOR_FOCUS_STATES) assert.equal(isActorFocusState(state), true)
  assert.equal(isActorFocusState("open"), false)
  assert.equal(isActorFocusState("doing"), false)
  assert.equal(isActorFocusState("blocked"), false)
  assert.equal(isActorFocusState(undefined), false)
  assert.equal(isActorFocusState(42), false)
  assert.equal(isSettledActorFocusState("active"), false)
  assert.equal(isSettledActorFocusState("queued"), false)
  assert.equal(isSettledActorFocusState("waiting_human"), false)
  assert.equal(isSettledActorFocusState("done"), true)
  assert.equal(isSettledActorFocusState("dropped"), true)
  assert.equal(isSettledActorFocusState("stopped"), true)
})

test("legacy focus states map onto the actor states", () => {
  const cases: Array<[string | undefined, ActorFocusState]> = [
    ["queued", "queued"],
    ["done", "done"],
    ["dropped", "dropped"],
    ["stopped", "stopped"],
    ["blocked", "waiting_human"],
    ["review", "waiting_human"],
    ["open", "active"],
    ["doing", "active"],
    ["weird", "active"],
    [undefined, "active"],
  ]
  for (const [legacy, expected] of cases) assert.equal(mapLegacyFocusState(legacy), expected)
})

test("focus_agent can never mark a focus done directly", () => {
  for (const checksPassed of [undefined, false, true]) {
    const verdict = validateActorTransition({
      from: "active",
      to: "done",
      actor: "focus_agent",
      checksPassed,
    })
    assert.equal(verdict.ok, false)
    if (!verdict.ok) assert.equal(verdict.code, "focus_agent_cannot_done")
  }
  const omitted = validateActorTransition({ from: "active", to: "done" })
  assert.equal(omitted.ok, false)
  assert.equal(omitted.ok === false ? omitted.code : "", "focus_agent_cannot_done")
  const fromWaiting = validateActorTransition({
    from: "waiting_human",
    to: "done",
    actor: "focus_agent",
    checksPassed: true,
  })
  assert.equal(fromWaiting.ok, false)
})

test("system may mark done only with passing checks and human may confirm directly", () => {
  const systemMissing = validateActorTransition({ from: "active", to: "done", actor: "system" })
  assert.equal(systemMissing.ok, false)
  assert.equal(systemMissing.ok === false ? systemMissing.code : "", "checks_not_passed")
  const systemFailed = validateActorTransition({
    from: "active",
    to: "done",
    actor: "system",
    checksPassed: false,
  })
  assert.equal(systemFailed.ok, false)
  assert.equal(systemFailed.ok === false ? systemFailed.code : "", "checks_not_passed")
  assert.deepEqual(
    validateActorTransition({ from: "active", to: "done", actor: "system", checksPassed: true }),
    { ok: true },
  )
  assert.deepEqual(
    validateActorTransition({ from: "waiting_human", to: "done", actor: "human" }),
    { ok: true },
  )
})

test("waiting_human needs a questionId and dropped needs a reason", () => {
  const noQuestion = validateActorTransition({ from: "active", to: "waiting_human", actor: "focus_agent" })
  assert.equal(noQuestion.ok, false)
  assert.equal(noQuestion.ok === false ? noQuestion.code : "", "waiting_requires_question")
  const reasonOnly = validateActorTransition({
    from: "active",
    to: "waiting_human",
    actor: "focus_agent",
    reason: "need a decision",
  })
  assert.equal(reasonOnly.ok, false)
  assert.equal(reasonOnly.ok === false ? reasonOnly.code : "", "waiting_requires_question")
  const blankQuestion = validateActorTransition({
    from: "active",
    to: "waiting_human",
    actor: "focus_agent",
    questionId: "   ",
  })
  assert.equal(blankQuestion.ok, false)
  assert.deepEqual(
    validateActorTransition({
      from: "active",
      to: "waiting_human",
      actor: "focus_agent",
      questionId: "q1",
    }),
    { ok: true },
  )
  const noDropReason = validateActorTransition({ from: "active", to: "dropped", actor: "focus_agent" })
  assert.equal(noDropReason.ok, false)
  assert.equal(noDropReason.ok === false ? noDropReason.code : "", "drop_requires_reason")
  const blankDropReason = validateActorTransition({
    from: "active",
    to: "dropped",
    actor: "focus_agent",
    reason: "  ",
  })
  assert.equal(blankDropReason.ok, false)
  assert.deepEqual(
    validateActorTransition({ from: "active", to: "dropped", actor: "focus_agent", reason: "superseded" }),
    { ok: true },
  )
})

test("stopped is a settled state only system or human can enter with a reason", () => {
  assert.deepEqual(
    validateActorTransition({ from: "active", to: "stopped", actor: "system", reason: "step budget exhausted" }),
    { ok: true },
  )
  assert.deepEqual(
    validateActorTransition({ from: "active", to: "stopped", actor: "human", reason: "manual stop" }),
    { ok: true },
  )
  const noReason = validateActorTransition({ from: "active", to: "stopped", actor: "system" })
  assert.equal(noReason.ok, false)
  assert.equal(noReason.ok === false ? noReason.code : "", "stop_requires_reason")
  const blankReason = validateActorTransition({ from: "active", to: "stopped", actor: "human", reason: "   " })
  assert.equal(blankReason.ok, false)
  assert.equal(blankReason.ok === false ? blankReason.code : "", "stop_requires_reason")
  const byAgent = validateActorTransition({ from: "active", to: "stopped", actor: "focus_agent", reason: "stop" })
  assert.equal(byAgent.ok, false)
  assert.equal(byAgent.ok === false ? byAgent.code : "", "stop_requires_controller")
  const defaulted = validateActorTransition({ from: "active", to: "stopped", reason: "stop" })
  assert.equal(defaulted.ok, false)
  assert.equal(defaulted.ok === false ? defaulted.code : "", "stop_requires_controller")
})

test("resolveActorFocusState turns a waiting_human without a human wait into stopped", () => {
  assert.equal(resolveActorFocusState("waiting_human", true), "waiting_human")
  assert.equal(resolveActorFocusState("waiting_human", false), "stopped")
  for (const state of ["active", "queued", "done", "dropped", "stopped"] as const) {
    assert.equal(resolveActorFocusState(state, false), state)
    assert.equal(resolveActorFocusState(state, true), state)
  }
})

test("settled states only reopen to active via human or system", () => {
  for (const from of ["done", "dropped", "stopped"] as const) {
    assert.deepEqual(validateActorTransition({ from, to: "active", actor: "human" }), { ok: true })
    assert.deepEqual(validateActorTransition({ from, to: "active", actor: "system" }), { ok: true })
    const byAgent = validateActorTransition({ from, to: "active", actor: "focus_agent" })
    assert.equal(byAgent.ok, false)
    assert.equal(byAgent.ok === false ? byAgent.code : "", "settled_locked")
    const toWaiting = validateActorTransition({ from, to: "waiting_human", actor: "human", questionId: "q1" })
    assert.equal(toWaiting.ok, false)
    assert.equal(toWaiting.ok === false ? toWaiting.code : "", "settled_locked")
    const toDropped = validateActorTransition({ from, to: "dropped", actor: "system", reason: "why" })
    assert.equal(toDropped.ok, false)
    assert.equal(toDropped.ok === false ? toDropped.code : "", "settled_locked")
  }
})

test("active and waiting_human move freely in both directions", () => {
  assert.deepEqual(validateActorTransition({ from: "active", to: "active", actor: "focus_agent" }), { ok: true })
  assert.deepEqual(
    validateActorTransition({ from: "waiting_human", to: "active", actor: "focus_agent" }),
    { ok: true },
  )
  assert.deepEqual(
    validateActorTransition({ from: "waiting_human", to: "active", actor: "human" }),
    { ok: true },
  )
})

test("focus budget fuse reports token, step and global scopes", () => {
  assert.deepEqual(evaluateFocusBudget({ usedTokens: 100, usedSteps: 5 }), { exceeded: false })
  assert.deepEqual(
    evaluateFocusBudget({ usedTokens: 100, usedSteps: 5, maxTokens: 0, maxSteps: 0, globalMaxTokens: 0 }),
    { exceeded: false },
  )
  assert.deepEqual(
    evaluateFocusBudget({ usedTokens: 50, usedSteps: 1, maxTokens: 100, maxSteps: 10 }),
    { exceeded: false },
  )
  const tokens = evaluateFocusBudget({ usedTokens: 100, usedSteps: 1, maxTokens: 100, maxSteps: 10 })
  assert.equal(tokens.exceeded, true)
  assert.equal(tokens.scope, "focus_tokens")
  assert.match(tokens.reason ?? "", /focus tokens/)
  const steps = evaluateFocusBudget({ usedTokens: 1, usedSteps: 10, maxTokens: 100, maxSteps: 10 })
  assert.equal(steps.exceeded, true)
  assert.equal(steps.scope, "focus_steps")
  assert.match(steps.reason ?? "", /focus steps/)
  const global = evaluateFocusBudget({
    usedTokens: 1,
    usedSteps: 1,
    maxTokens: 100,
    maxSteps: 10,
    globalUsedTokens: 500,
    globalMaxTokens: 500,
  })
  assert.equal(global.exceeded, true)
  assert.equal(global.scope, "global_tokens")
  assert.match(global.reason ?? "", /global tokens/)
  const globalSafe = evaluateFocusBudget({
    usedTokens: 1,
    usedSteps: 1,
    globalUsedTokens: 499,
    globalMaxTokens: 500,
  })
  assert.deepEqual(globalSafe, { exceeded: false })
})

test("focus scopes fuse before the global scope when both are at their limit", () => {
  const verdict = evaluateFocusBudget({
    usedTokens: 100,
    usedSteps: 10,
    maxTokens: 100,
    maxSteps: 10,
    globalUsedTokens: 500,
    globalMaxTokens: 500,
  })
  assert.equal(verdict.exceeded, true)
  assert.equal(verdict.scope, "focus_tokens")
  const stepFirst = evaluateFocusBudget({
    usedTokens: 1,
    usedSteps: 10,
    maxTokens: 100,
    maxSteps: 10,
    globalUsedTokens: 500,
    globalMaxTokens: 500,
  })
  assert.equal(stepFirst.scope, "focus_steps")
  assert.deepEqual(evaluateFocusBudget({ usedTokens: 0, usedSteps: 0, maxTokens: 1, maxSteps: 1 }), {
    exceeded: false,
  })
})
