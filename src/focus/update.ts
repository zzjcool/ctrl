import path from "node:path"
import { validateRemoteDirectory } from "../machines/remote-env.ts"
import { getRemoteMachineFromDb } from "../machines/service-store.ts"
import { validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import { isSettledActorFocusState } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import { REPORT_ONLY_CHECKS_SUMMARY, focusChecksRefusal, focusCheckText, normalizeFocusChecks } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { getActorFocus, updateActorFocusCwd, updateActorFocusSpec } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord, UpdateActorFocusSpecPatch } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusMessageSender } from "../ports/focus-actor.ts"
import { resolveDependsOnRefs } from "./dependencies.ts"
import { applyFocusStage, validateFocusStageList } from "./stage.ts"
import { dependsOnValidationError, fail, focusTitleProblem, trimmed } from "./service-helpers.ts"
import type {
  FocusActionResult,
  FocusNoticeKind,
  FocusSendInput,
  FocusUpdateInput,
  TransitionOptions,
} from "./service-helpers.ts"

type TransitionResult = { ok: true; focus: ActorFocusRecord } | { ok: false; error: string }

interface UpdateFocusDeps {
  db: MemoryDb
  ctrlRoot: string
  applyTransition: (record: ActorFocusRecord, to: ActorFocusState, options: TransitionOptions) => TransitionResult
  deliverMessage: (input: FocusSendInput, emitHumanNotice: boolean) => Promise<FocusActionResult>
  resetNudge: (focusId: string) => void
  notice: (kind: FocusNoticeKind, focusId: string, text: string) => void
  pump?: () => Promise<unknown>
}

interface ParsedSpec {
  title?: string
  goal?: string
  checks?: FocusCheck[]
  deployRequired?: boolean
  repo?: string | null
  tokenBudget?: number | null
  maxSteps?: number | null
  stages?: string[]
  dependsOn?: string[]
  cwd?: string
}

interface ParsedUpdate {
  focusId: string
  spec: ParsedSpec
  reopen?: boolean
  note?: string
  sender?: FocusMessageSender
}

function parseTextOptional(value: unknown, field: string): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true }
  if (typeof value !== "string") return fail(`${field} must be a string`)
  const text = trimmed(value)
  if (text === "") return fail(`${field} must be a non-empty string`)
  if (field === "title") {
    const titleProblem = focusTitleProblem(text)
    if (titleProblem !== undefined) return fail(titleProblem)
  }
  return { ok: true, value: text }
}

function parseRepo(value: unknown): { ok: true; value?: string | null } | { ok: false; error: string } {
  if (value === undefined) return { ok: true }
  if (value === null) return { ok: true, value: null }
  if (typeof value !== "string") return fail("repo must be a non-empty string or null")
  const text = trimmed(value)
  if (text === "") return fail("repo must be a non-empty string or null")
  return { ok: true, value: text }
}

function parseLimit(value: unknown, field: string): { ok: true; value?: number | null } | { ok: false; error: string } {
  if (value === undefined) return { ok: true }
  if (value === null) return { ok: true, value: null }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return fail(`${field} must be a positive integer or null`)
  }
  return { ok: true, value }
}

function parseDependsOn(value: unknown): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true }
  const problem = dependsOnValidationError(value)
  if (problem !== undefined) return fail(problem)
  if (!Array.isArray(value)) return fail("dependsOn must be an array of non-empty strings")
  return { ok: true, value: value.map((entry) => String(entry).trim()) }
}

function parseSpec(input: FocusUpdateInput): { ok: true; spec: ParsedSpec } | { ok: false; error: string } {
  const spec: ParsedSpec = {}
  const title = parseTextOptional(input.title, "title")
  if (!title.ok) return title
  if (title.value !== undefined) spec.title = title.value
  const goal = parseTextOptional(input.goal, "goal")
  if (!goal.ok) return goal
  if (goal.value !== undefined) spec.goal = goal.value
  if (input.checks !== undefined) {
    const refusal = focusChecksRefusal(input.checks)
    if (refusal !== undefined) return fail(refusal)
    spec.checks = normalizeFocusChecks(input.checks) ?? []
  }
  if (input.deployRequired !== undefined) {
    if (typeof input.deployRequired !== "boolean") return fail("deployRequired must be a boolean")
    spec.deployRequired = input.deployRequired
  }
  const repo = parseRepo(input.repo)
  if (!repo.ok) return repo
  if (repo.value !== undefined || input.repo === null) spec.repo = repo.value ?? null
  const tokenBudget = parseLimit(input.tokenBudget, "tokenBudget")
  if (!tokenBudget.ok) return tokenBudget
  if (tokenBudget.value !== undefined || input.tokenBudget === null) spec.tokenBudget = tokenBudget.value ?? null
  const maxSteps = parseLimit(input.maxSteps, "maxSteps")
  if (!maxSteps.ok) return maxSteps
  if (maxSteps.value !== undefined || input.maxSteps === null) spec.maxSteps = maxSteps.value ?? null
  if (input.stages !== undefined) {
    const checked = validateFocusStageList(input.stages)
    if (!checked.ok) return fail(checked.error)
    spec.stages = checked.values
  }
  const dependsOn = parseDependsOn(input.dependsOn)
  if (!dependsOn.ok) return dependsOn
  if (dependsOn.value !== undefined) spec.dependsOn = dependsOn.value
  if (input.cwd !== undefined) {
    const cwd = parseTextOptional(input.cwd, "cwd")
    if (!cwd.ok) return cwd
    if (cwd.value !== undefined) spec.cwd = cwd.value
  }
  if (
    spec.title === undefined &&
    spec.goal === undefined &&
    spec.checks === undefined &&
    spec.deployRequired === undefined &&
    spec.repo === undefined &&
    spec.tokenBudget === undefined &&
    spec.maxSteps === undefined &&
    spec.stages === undefined &&
    spec.dependsOn === undefined &&
    spec.cwd === undefined &&
    input.reopen !== true
  ) {
    return fail("at least one focus field must be provided")
  }
  return { ok: true, spec }
}

function validateFocusUpdate(input: FocusUpdateInput): { ok: true; parsed: ParsedUpdate } | { ok: false; error: string } {
  const focusId = trimmed(input.focusId)
  if (focusId === "") return fail("focusId is required")
  const spec = parseSpec(input)
  if (!spec.ok) return spec
  if (input.reopen !== undefined && typeof input.reopen !== "boolean") return fail("reopen must be a boolean")
  if (input.note !== undefined && typeof input.note !== "string") return fail("note must be a string")
  const note = input.note === undefined ? undefined : trimmed(input.note)
  return {
    ok: true,
    parsed: {
      focusId,
      spec: spec.spec,
      ...(input.reopen === undefined ? {} : { reopen: input.reopen }),
      ...(note === undefined || note === "" ? {} : { note }),
      ...(input.sender === undefined ? {} : { sender: input.sender }),
    },
  }
}

function specPatch(spec: ParsedSpec): UpdateActorFocusSpecPatch {
  return {
    ...(spec.title === undefined ? {} : { title: spec.title }),
    ...(spec.goal === undefined ? {} : { goal: spec.goal }),
    ...(spec.checks === undefined ? {} : { checks: spec.checks }),
    ...(spec.deployRequired === undefined ? {} : { deployRequired: spec.deployRequired }),
    ...(spec.repo === undefined ? {} : { repo: spec.repo }),
    ...(spec.tokenBudget === undefined ? {} : { tokenBudget: spec.tokenBudget }),
    ...(spec.maxSteps === undefined ? {} : { maxSteps: spec.maxSteps }),
    ...(spec.dependsOn === undefined ? {} : { dependsOn: spec.dependsOn }),
  }
}

function checksText(record: ActorFocusRecord): string {
  if (record.checks.length === 0) return `验收检查已清空（${REPORT_ONLY_CHECKS_SUMMARY}）`
  return `验收检查更新为：${record.checks.map((check) => focusCheckText(check)).join("；")}`
}

function composeUpdateNote(record: ActorFocusRecord, spec: ParsedSpec, note?: string): string {
  const parts: string[] = []
  if (spec.title !== undefined) parts.push(`标题更新为：${record.title}`)
  if (spec.goal !== undefined) parts.push(`目标更新为：${record.goal}`)
  if (spec.checks !== undefined) parts.push(checksText(record))
  if (spec.deployRequired !== undefined) parts.push(`deployRequired 更新为 ${String(record.deployRequired)}`)
  if (spec.repo !== undefined) parts.push(record.repo === undefined ? "仓库已清空" : `仓库更新为：${record.repo}`)
  if (spec.tokenBudget !== undefined) parts.push(`tokenBudget 更新为 ${record.tokenBudget ?? "不限"}`)
  if (spec.maxSteps !== undefined) parts.push(`maxSteps 更新为 ${record.maxSteps ?? "不限"}`)
  if (spec.stages !== undefined) {
    parts.push(`阶段更新为：${(record.stages ?? []).join(" → ")}（当前 ${record.stageCurrent ?? ""}）`)
  }
  if (spec.dependsOn !== undefined) {
    parts.push(spec.dependsOn.length === 0 ? "前置依赖已清空" : `前置依赖更新为：${spec.dependsOn.join(", ")}`)
  }
  if (spec.cwd !== undefined) parts.push(`工作目录更新为：${record.cwd}`)
  const prefix = parts.length === 0 ? "" : `需求已更新：${parts.join("；")}。`
  if (note === undefined || note === "") return prefix
  return prefix === "" ? note : `${prefix}\n${note}`
}

export function reopenSettledFocus(
  record: ActorFocusRecord,
  actor: "human" | "system",
  applyTransition: UpdateFocusDeps["applyTransition"],
): TransitionResult {
  if (!isSettledActorFocusState(record.actorState)) return { ok: true, focus: record }
  return applyTransition(record, "active", { actor, reason: null, why: null, blockedBy: null })
}

async function validateUpdatedCwd(
  deps: UpdateFocusDeps,
  record: ActorFocusRecord,
  raw: string,
): Promise<{ ok: true; cwd: string } | { ok: false; error: string }> {
  const remote = record.machineId !== undefined && record.machineId !== "" && record.machineId !== "local"
  if (!remote) {
    if (!path.isAbsolute(raw)) return fail("cwd must be an absolute path")
    return { ok: true, cwd: path.resolve(raw) }
  }
  const problem = validateRemoteAbsolutePath(raw)
  if (problem !== undefined) return fail(`invalid remote cwd: ${problem}`)
  const machine = getRemoteMachineFromDb(deps.db, record.machineId ?? "")
  if (machine === undefined) return fail(`machine not found: ${record.machineId}`)
  try {
    const resolved = await validateRemoteDirectory(machine, deps.ctrlRoot, raw)
    return { ok: true, cwd: resolved }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

export async function updateFocusWith(deps: UpdateFocusDeps, input: FocusUpdateInput): Promise<FocusActionResult> {
  const raw = input as unknown as Record<string, unknown>
  if (raw.machine !== undefined || raw.machineId !== undefined || raw.machine_id !== undefined) {
    return fail("machine is fixed for the Focus lifecycle and cannot be changed; create a new Focus to use another machine")
  }
  const validated = validateFocusUpdate(input)
  if (!validated.ok) return validated
  const parsed = validated.parsed
  const existing = getActorFocus(deps.db, parsed.focusId)
  if (existing === undefined) return fail(`focus ${parsed.focusId} not found`)
  if (parsed.spec.cwd !== undefined) {
    const checked = await validateUpdatedCwd(deps, existing, parsed.spec.cwd)
    if (!checked.ok) return checked
    parsed.spec.cwd = checked.cwd
  }
  if (parsed.spec.dependsOn !== undefined) {
    const resolved = resolveDependsOnRefs(deps.db, parsed.spec.dependsOn, parsed.focusId)
    if (!resolved.ok) return fail(resolved.error)
    parsed.spec.dependsOn = resolved.ids
  }
  const settled = isSettledActorFocusState(existing.actorState)
  if (parsed.note !== undefined && settled && parsed.reopen !== true) {
    return fail(`focus ${parsed.focusId} is ${existing.actorState}; pass reopen: true to reuse the original focus`)
  }
  const patch = specPatch(parsed.spec)
  if (parsed.reopen === true) {
    if (parsed.spec.stages !== undefined) {
      patch.stages = parsed.spec.stages
      patch.stageCurrent = parsed.spec.stages[0] ?? null
    } else if (existing.stages !== undefined && existing.stages.length > 0) {
      patch.stageCurrent = existing.stages[0] ?? existing.stageCurrent ?? null
    }
  } else if (parsed.spec.stages !== undefined) {
    const outcome = applyFocusStage(
      {
        ...(existing.stages === undefined ? {} : { stages: existing.stages }),
        ...(existing.stageCurrent === undefined ? {} : { stageCurrent: existing.stageCurrent }),
      },
      { stages: parsed.spec.stages },
    )
    if (!outcome.ok) return fail(outcome.error)
    patch.stages = outcome.stages
    patch.stageCurrent = outcome.current
  }
  let updated = updateActorFocusSpec(deps.db, parsed.focusId, patch)
  if (updated === undefined) return fail(`focus ${parsed.focusId} disappeared`)
  if (parsed.spec.cwd !== undefined) {
    const moved = updateActorFocusCwd(deps.db, parsed.focusId, parsed.spec.cwd)
    if (moved === undefined) return fail(`focus ${parsed.focusId} disappeared`)
    updated = moved
  }
  if (parsed.spec.dependsOn !== undefined) await deps.pump?.()
  deps.resetNudge(parsed.focusId)
  let current = updated
  if (parsed.reopen === true && settled) {
    const transitioned = reopenSettledFocus(updated, parsed.sender === "human" ? "human" : "system", deps.applyTransition)
    if (!transitioned.ok) return transitioned
    current = transitioned.focus
    deps.notice("reopened", parsed.focusId, `focus ${parsed.focusId} reopened by update`)
  }
  const changedChecksOrGoal = parsed.spec.checks !== undefined || parsed.spec.goal !== undefined
  const wake = parsed.note !== undefined || (changedChecksOrGoal && current.actorState === "waiting_human")
  if (!wake) return { ok: true, focus: getActorFocus(deps.db, parsed.focusId) ?? current }
  return await deps.deliverMessage(
    {
      focusId: parsed.focusId,
      sender: parsed.sender ?? "system",
      text: composeUpdateNote(current, parsed.spec, parsed.note),
      mode: "normal",
    },
    false,
  )
}
