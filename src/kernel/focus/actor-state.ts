export const ACTOR_FOCUS_STATES = ["active", "queued", "waiting_human", "done", "dropped", "stopped"] as const

export type ActorFocusState = (typeof ACTOR_FOCUS_STATES)[number]

export type ActorTransitionActor = "focus_agent" | "system" | "human"

interface ActorTransitionInput {
  from: ActorFocusState
  to: ActorFocusState
  actor?: ActorTransitionActor
  checksPassed?: boolean
  questionId?: string
  reason?: string
}

type ActorTransitionVerdict = { ok: true } | { ok: false; code: string; message: string }

export interface FocusBudgetInput {
  usedTokens: number
  usedSteps: number
  maxTokens?: number
  maxSteps?: number
  globalUsedTokens?: number
  globalMaxTokens?: number
}

type FocusBudgetScope = "focus_tokens" | "focus_steps" | "global_tokens"

export interface FocusBudgetVerdict {
  exceeded: boolean
  scope?: FocusBudgetScope
  reason?: string
}

export function isActorFocusState(value: unknown): value is ActorFocusState {
  return typeof value === "string" && (ACTOR_FOCUS_STATES as readonly string[]).includes(value)
}

export function isSettledActorFocusState(state: ActorFocusState): boolean {
  return state === "done" || state === "dropped" || state === "stopped"
}

export function actorFocusViewState(state: ActorFocusState, status: string): string {
  if (state === "active") return status === "running" ? "doing" : "waiting"
  if (state === "waiting_human") return "blocked"
  if (state === "queued") return "queued"
  return state
}

export function mapLegacyFocusState(state: string | undefined): ActorFocusState {
  if (state === "done") return "done"
  if (state === "dropped") return "dropped"
  if (state === "stopped") return "stopped"
  if (state === "blocked" || state === "review") return "waiting_human"
  if (state === "queued") return "queued"
  return "active"
}

export function resolveActorFocusState(state: ActorFocusState, hasHumanWait: boolean): ActorFocusState {
  if (state === "waiting_human" && !hasHumanWait) return "stopped"
  return state
}

export function validateActorTransition(input: ActorTransitionInput): ActorTransitionVerdict {
  const actor = input.actor ?? "focus_agent"
  if (isSettledActorFocusState(input.from)) {
    if ((input.to === "active" || input.to === "queued") && (actor === "human" || actor === "system")) return { ok: true }
    return fail(
      "settled_locked",
      `settled focus cannot leave ${input.from} for ${input.to} without human or system reopen`,
    )
  }
  if (input.to === "queued") {
    if (actor === "focus_agent") return fail("queue_requires_controller", "focus_agent cannot queue a focus by itself")
    return { ok: true }
  }
  if (input.to === "done") {
    if (actor === "focus_agent") {
      return fail("focus_agent_cannot_done", "focus_agent cannot mark a focus done; system checks or human confirm required")
    }
    if (actor === "system" && input.checksPassed !== true) {
      return fail("checks_not_passed", "system can only mark done when checksPassed is true")
    }
    return { ok: true }
  }
  if (input.to === "waiting_human") {
    if (nonEmpty(input.questionId)) return { ok: true }
    return fail("waiting_requires_question", "waiting_human requires a non-empty questionId")
  }
  if (input.to === "stopped") {
    if (!nonEmpty(input.reason)) return fail("stop_requires_reason", "stopped requires a non-empty reason")
    if (actor !== "system" && actor !== "human") return fail("stop_requires_controller", "only system or human can stop a focus")
    return { ok: true }
  }
  if (input.to === "dropped") {
    if (nonEmpty(input.reason)) return { ok: true }
    return fail("drop_requires_reason", "dropped requires a non-empty reason")
  }
  return { ok: true }
}

export function evaluateFocusBudget(input: FocusBudgetInput): FocusBudgetVerdict {
  if (isLimited(input.maxTokens) && input.usedTokens >= (input.maxTokens as number)) {
    return {
      exceeded: true,
      scope: "focus_tokens",
      reason: `focus tokens ${input.usedTokens} reached limit ${input.maxTokens}`,
    }
  }
  if (isLimited(input.maxSteps) && input.usedSteps >= (input.maxSteps as number)) {
    return {
      exceeded: true,
      scope: "focus_steps",
      reason: `focus steps ${input.usedSteps} reached limit ${input.maxSteps}`,
    }
  }
  const globalUsed = input.globalUsedTokens ?? 0
  if (isLimited(input.globalMaxTokens) && globalUsed >= (input.globalMaxTokens as number)) {
    return {
      exceeded: true,
      scope: "global_tokens",
      reason: `global tokens ${globalUsed} reached limit ${input.globalMaxTokens}`,
    }
  }
  return { exceeded: false }
}

function fail(code: string, message: string): ActorTransitionVerdict {
  return { ok: false, code, message }
}

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim() !== ""
}

function isLimited(limit: number | undefined): boolean {
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0
}
