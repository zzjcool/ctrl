import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"

export const FOCUS_STAGE_TOOL_NAME = "focus_stage"

export const FOCUS_STAGE_MIN_STAGES = 2

export const FOCUS_STAGE_MAX_STAGES = 6

export const FOCUS_STAGE_MAX_NAME_LENGTH = 12

export const FOCUS_OPEN_STAGES_REQUIRED =
  "stages 必填：2–6 个短名，每个 1–12 字符、无 markdown，如 调研/实现/验收"

const MARKDOWN_PATTERN = /[*_`#\[\]>|~]/u

const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F]/u

export const FOCUS_STAGE_RULES =
  "stages must be 2–6 unique short names; each name is trimmed to 1–12 Unicode characters (≤12), " +
  "contains no control characters or newlines, and contains no markdown symbols (* _ ` # [ ] > | ~)"

export interface FocusStageInput {
  stages?: string[]
  current?: string
  advance?: boolean
}

export interface FocusStageState {
  stages?: readonly string[]
  stageCurrent?: string
}

export interface FocusStageResult {
  stages: string[]
  current: string
  index: number
  total: number
  progress: string
}

export type FocusStageParseResult =
  | { ok: true; value: FocusStageInput }
  | { ok: false; error: string }

export type FocusStageOutcome =
  | { ok: true; result: FocusStageResult; stages: string[]; current: string }
  | { ok: false; error: string }

export const FOCUS_STAGE_DESCRIPTION =
  "Manage this focus's ordered stage list and current stage as live progress reporting. Call focus_stage " +
  "proactively when starting or entering a stage instead of waiting to be asked: advance:true moves to the " +
  "next stage, current selects an exact stage name, and stages replaces or renames the ordered list " +
  "(2–6 unique short names, each trimmed to 1–12 Unicode characters, no control characters or newlines, " +
  "no markdown symbols * _ ` # [ ] > | ~). At least one parameter is required; current and advance are " +
  "mutually exclusive. On success it persists immediately and returns JSON {stages, current, index, total, progress}."

export const FOCUS_STAGE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    stages: {
      type: "array",
      items: { type: "string" },
      description:
        "Replacement ordered stage list: 2–6 unique short names, each trimmed to 1–12 Unicode characters, " +
        "no control characters/newlines and no markdown symbols.",
    },
    current: { type: "string", description: "Exact name of the stage to set as current." },
    advance: { type: "boolean", description: "Advance to the next stage in the current list." },
  },
  required: [],
  additionalProperties: false,
}

function stageRulesError(detail: string): { ok: false; error: string } {
  return {
    ok: false,
    error:
      `${detail}; ${FOCUS_STAGE_RULES}; ` +
      "valid stages: 2–6 unique short names, each 1–12 Unicode characters (≤12), no control characters, " +
      "no markdown symbols (* _ ` # [ ] > | ~)",
  }
}

export function validateFocusStageList(
  raw: unknown,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return stageRulesError("stages must be an array of strings")
  if (raw.length < FOCUS_STAGE_MIN_STAGES || raw.length > FOCUS_STAGE_MAX_STAGES) {
    return stageRulesError(
      `stages must contain ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} entries, got ${raw.length}`,
    )
  }
  const values: string[] = []
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== "string") return stageRulesError(`stages[${index}] must be a string`)
    if (CONTROL_PATTERN.test(entry)) {
      return stageRulesError(`stages[${index}] must not contain control characters or newlines`)
    }
    const trimmed = entry.trim()
    const length = Array.from(trimmed).length
    if (length < 1) return stageRulesError(`stages[${index}] must not be empty after trim`)
    if (length > FOCUS_STAGE_MAX_NAME_LENGTH) {
      return stageRulesError(
        `stages[${index}] has ${length} characters, each stage must be ≤${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters (1–12)`,
      )
    }
    if (MARKDOWN_PATTERN.test(trimmed)) {
      return stageRulesError(`stages[${index}] must not contain markdown symbols (* _ \` # [ ] > | ~)`)
    }
    if (values.includes(trimmed)) {
      return stageRulesError(`stages[${index}] duplicates stage name "${trimmed}"; stage names must be unique`)
    }
    values.push(trimmed)
  }
  return { ok: true, values }
}

export function parseFocusStageArgs(args: Record<string, unknown>): FocusStageParseResult {
  const extra = Object.keys(args).filter(
    (key) => !["stages", "current", "advance"].includes(key) && args[key] !== undefined,
  )
  if (extra.length > 0) return { ok: false, error: `unexpected parameter(s): ${extra.join(", ")}` }
  const hasStages = args.stages !== undefined
  const hasCurrent = args.current !== undefined
  const hasAdvance = args.advance !== undefined
  if (hasCurrent && typeof args.current !== "string") return { ok: false, error: "current must be a string" }
  if (hasAdvance && typeof args.advance !== "boolean") return { ok: false, error: "advance must be a boolean" }
  if (hasCurrent && hasAdvance) {
    return { ok: false, error: "current and advance are mutually exclusive; pass only one of them" }
  }
  if (!hasStages && !hasCurrent && args.advance !== true) {
    return {
      ok: false,
      error: "at least one of stages (replace/rename list), current (choose a stage) or advance:true (next stage) is required",
    }
  }
  let stages: string[] | undefined
  if (hasStages) {
    const checked = validateFocusStageList(args.stages)
    if (!checked.ok) return checked
    stages = checked.values
  }
  const current = hasCurrent ? (args.current as string) : undefined
  const advance = hasAdvance ? (args.advance as boolean) : undefined
  return {
    ok: true,
    value: {
      ...(stages === undefined ? {} : { stages }),
      ...(current === undefined ? {} : { current }),
      ...(advance === undefined ? {} : { advance }),
    },
  }
}

function replacementCurrent(
  oldStages: readonly string[],
  oldCurrent: string | undefined,
  newStages: readonly string[],
): string {
  if (oldCurrent !== undefined && newStages.includes(oldCurrent)) return oldCurrent
  const oldIndex = oldCurrent === undefined ? -1 : oldStages.indexOf(oldCurrent)
  if (oldIndex >= 0 && oldIndex < newStages.length) return newStages[oldIndex] ?? newStages[0] ?? ""
  return newStages[0] ?? ""
}

export function focusStageResult(stages: readonly string[], current: string): FocusStageResult {
  const position = stages.indexOf(current)
  const safePosition = position >= 0 ? position : 0
  const name = stages[safePosition] ?? ""
  const index = stages.length === 0 ? 0 : safePosition + 1
  return {
    stages: [...stages],
    current: name,
    index,
    total: stages.length,
    progress: `${index}/${stages.length} ${name}`.trim(),
  }
}

export function applyFocusStage(state: FocusStageState, input: FocusStageInput): FocusStageOutcome {
  if (input.current !== undefined && input.advance !== undefined) {
    return { ok: false, error: "current and advance are mutually exclusive; pass only one of them" }
  }
  if (input.stages === undefined && input.current === undefined && input.advance !== true) {
    return {
      ok: false,
      error: "at least one of stages (replace/rename list), current (choose a stage) or advance:true (next stage) is required",
    }
  }
  const existingStages = state.stages === undefined ? [] : [...state.stages]
  let stages = existingStages
  let current = state.stageCurrent
  if (input.stages !== undefined) {
    const checked = validateFocusStageList(input.stages)
    if (!checked.ok) return checked
    stages = checked.values
    current = replacementCurrent(existingStages, state.stageCurrent, stages)
  }
  if (stages.length === 0) {
    return {
      ok: false,
      error:
        "no stages configured; call focus_stage with stages first (2–6 unique short names, e.g. 调研/实现/验收); " +
        "valid stages: 2–6 unique short names, each 1–12 Unicode characters (≤12), no markdown symbols",
    }
  }
  if (input.current !== undefined) {
    if (typeof input.current !== "string" || !stages.includes(input.current)) {
      return {
        ok: false,
        error: `current must be one of the configured stages; valid stages: ${stages.join(", ")}`,
      }
    }
    current = input.current
  } else if (input.advance === true) {
    const found = current === undefined ? -1 : stages.indexOf(current)
    const position = found >= 0 ? found : 0
    if (position >= stages.length - 1) {
      const last = stages[stages.length - 1] ?? ""
      return {
        ok: false,
        error: `already at last stage: ${stages.length}/${stages.length} ${last}; pass stages to replace the list or current to jump`,
      }
    }
    current = stages[position + 1] ?? stages[0]
  }
  if (current === undefined || !stages.includes(current)) {
    current = replacementCurrent(existingStages, state.stageCurrent, stages)
  }
  const result = focusStageResult(stages, current)
  return {
    ok: true,
    result,
    stages: [...stages],
    current: result.current,
  }
}

export function stageErrorResult(error: string): ToolResult {
  return { ok: false, output: error }
}

export function createFocusStageTool(
  onStage: (input: FocusStageInput) => FocusStageResult | void,
): ToolSpec {
  return {
    name: FOCUS_STAGE_TOOL_NAME,
    description: FOCUS_STAGE_DESCRIPTION,
    parameters: FOCUS_STAGE_PARAMETERS,
    async execute(args) {
      const parsed = parseFocusStageArgs(args)
      if (!parsed.ok) return stageErrorResult(parsed.error)
      try {
        const result = onStage(parsed.value)
        if (result === undefined) return stageErrorResult("focus_stage did not return updated stage state")
        return { ok: true, output: JSON.stringify(result) }
      } catch (error) {
        return stageErrorResult(error instanceof Error ? error.message : String(error))
      }
    },
  }
}
