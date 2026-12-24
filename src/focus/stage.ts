import { charLimit, countLimit, limitExceededMessage } from "../shared/limits.ts"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/types.ts"
import { MAX_FOCUS_STAGE_LABEL } from "../kernel/focus/types.ts"

export const FOCUS_STAGE_TOOL_NAME = "focus_stage"

export const FOCUS_STAGE_MIN_STAGES = 2

export const FOCUS_STAGE_MAX_STAGES = 6

export const FOCUS_STAGE_MAX_STAGES_HARD = countLimit(FOCUS_STAGE_MAX_STAGES).hard

export const FOCUS_STAGE_MAX_NAME_LENGTH = MAX_FOCUS_STAGE_LABEL

export const FOCUS_STAGE_NAME_LIMIT = charLimit(FOCUS_STAGE_MAX_NAME_LENGTH)

export const FOCUS_STAGE_MAX_NAME_HARD = FOCUS_STAGE_NAME_LIMIT.hard

export const FOCUS_OPEN_STAGES_REQUIRED =
  `stages 必填：${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} 个不重复的短名，每个 1–${FOCUS_STAGE_MAX_NAME_LENGTH} 个 Unicode 字符（中文每字算 1，标点也算；建议 2–6 字，不要写长句），最多 ${FOCUS_STAGE_MAX_STAGES} 个阶段、多了合并；示例 调研/实现/验收 或 查现状/改代码/验证上线/回报；无 markdown 符号（* _ \` # [ ] > | ~）`

const MARKDOWN_PATTERN = /[*_`#\[\]>|~]/u

const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F]/u

export const FOCUS_STAGE_GUIDE =
  `${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, each 1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters (≤${FOCUS_STAGE_MAX_NAME_LENGTH}; 中文每字算 1，标点也算，建议 2–6 字，不要写长句), ` +
  "no control characters/newlines and no markdown symbols (* _ ` # [ ] > | ~); " +
  `最多 ${FOCUS_STAGE_MAX_STAGES} 个阶段、多了合并 (merge similar stages when more than ${FOCUS_STAGE_MAX_STAGES}); examples: 调研/实现/验收 or 查现状/改代码/验证上线/回报`

const FOCUS_STAGE_RULES = `stages must be ${FOCUS_STAGE_GUIDE}`

export interface FocusStageInput {
  stages?: string[]
  current?: string
  advance?: boolean
}

interface FocusStageState {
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

type FocusStageParseResult =
  | { ok: true; value: FocusStageInput }
  | { ok: false; error: string }

type FocusStageOutcome =
  | { ok: true; result: FocusStageResult; stages: string[]; current: string }
  | { ok: false; error: string }

export const FOCUS_STAGE_DESCRIPTION =
  "Manage this focus's ordered stage list and current stage as live progress reporting. Call focus_stage " +
  "proactively when starting or entering a stage instead of waiting to be asked: advance:true moves to the " +
  "next stage, current selects an exact stage name, and stages replaces or renames the ordered list " +
  `(${FOCUS_STAGE_GUIDE}). At least one parameter is required; current and advance are ` +
  "mutually exclusive. On success it persists immediately and returns JSON {stages, current, index, total, progress}."

export const FOCUS_STAGE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    stages: {
      type: "array",
      items: { type: "string" },
      description: `Replacement ordered stage list: ${FOCUS_STAGE_GUIDE}; keeps the current stage name or its index when it still exists, otherwise the first stage becomes current.`,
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
      `valid stages: ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, each 1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters (≤${FOCUS_STAGE_MAX_NAME_LENGTH}), no control characters, ` +
      "no markdown symbols (* _ ` # [ ] > | ~), examples: 调研/实现/验收 or 查现状/改代码/验证上线/回报",
  }
}

export function validateFocusStageList(
  raw: unknown,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return stageRulesError(
      `stages must be an array of strings; 请传 ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} 个短名的字符串数组（如 ["调研","实现","验收"]）`,
    )
  }
  if (raw.length < FOCUS_STAGE_MIN_STAGES || raw.length > FOCUS_STAGE_MAX_STAGES_HARD) {
    if (raw.length > FOCUS_STAGE_MAX_STAGES_HARD) {
      return stageRulesError(
        limitExceededMessage({
          label: "stages 收到",
          current: raw.length,
          spec: countLimit(FOCUS_STAGE_MAX_STAGES),
          kind: "count",
          fix: `最多 ${FOCUS_STAGE_MAX_STAGES} 项（容错上限 ${FOCUS_STAGE_MAX_STAGES_HARD} 项），请合并相近阶段（如把「验证上线」「回报」合并，保留 ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} 个短名）`,
        }),
      )
    }
    return stageRulesError(
      `stages 收到 ${raw.length} 项（has ${raw.length} entries, min ${FOCUS_STAGE_MIN_STAGES}）; ` +
        `至少 ${FOCUS_STAGE_MIN_STAGES} 项，请拆成 ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} 个短名（如 调研/实现/验收）`,
    )
  }
  const values: string[] = []
  for (const [index, entry] of raw.entries()) {
    const position = index + 1
    if (typeof entry !== "string") {
      return stageRulesError(
        `stages[${index}]（第 ${position} 项）must be a string (1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters, hard max ${FOCUS_STAGE_MAX_NAME_HARD}); 请传 1–${FOCUS_STAGE_MAX_NAME_LENGTH} 字的字符串`,
      )
    }
    if (CONTROL_PATTERN.test(entry)) {
      return stageRulesError(
        `stages[${index}]（第 ${position} 项）must not contain control characters or newlines; 请去掉换行/控制字符后重试`,
      )
    }
    const trimmed = entry.trim()
    const length = Array.from(trimmed).length
    if (length < 1) {
      return stageRulesError(
        `stages[${index}]（第 ${position} 项）is empty after trim; 请填写 1–${FOCUS_STAGE_MAX_NAME_LENGTH} 字的短名（如 调研）`,
      )
    }
    if (length > FOCUS_STAGE_MAX_NAME_HARD) {
      return stageRulesError(
        limitExceededMessage({
          label: `stages[${index}]（第 ${position} 项）${JSON.stringify(trimmed)}`,
          current: length,
          spec: FOCUS_STAGE_NAME_LIMIT,
          kind: "char",
          fix:
            `请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字（容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字；中文每字算 1，标点也算）或合并相近阶段（缩短示例：「排查APIServer接口与限流配置现状并整理上线报告」→「查接口现状」）`,
        }),
      )
    }
    if (MARKDOWN_PATTERN.test(trimmed)) {
      return stageRulesError(
        `stages[${index}]（第 ${position} 项）${JSON.stringify(trimmed)} must not contain markdown symbols ` +
          "(* _ \` # [ ] > | ~); 请去掉 markdown 符号，只保留纯短名",
      )
    }
    if (values.includes(trimmed)) {
      return stageRulesError(
        `stages[${index}]（第 ${position} 项）duplicates stage name ${JSON.stringify(trimmed)}; 请改成不重复的短名`,
      )
    }
    values.push(trimmed)
  }
  return { ok: true, values }
}

function parseFocusStageArgs(args: Record<string, unknown>): FocusStageParseResult {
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
        `no stages configured; call focus_stage with stages first (${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, e.g. 调研/实现/验收); ` +
        `valid stages: ${FOCUS_STAGE_MIN_STAGES}–${FOCUS_STAGE_MAX_STAGES} unique short names, each 1–${FOCUS_STAGE_MAX_NAME_LENGTH} Unicode characters (≤${FOCUS_STAGE_MAX_NAME_LENGTH}), no markdown symbols`,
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

function stageErrorResult(error: string): ToolResult {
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
