import { MAX_FOCUS_TEXT, MAX_FOCUS_TITLE, isFocusDispatchKind } from "./state.ts"
import { normalizeBlockedRefs } from "./graph.ts"
import type { BlockedRef, FocusDispatchKind } from "./types.ts"
import { oneLine } from "../text.ts"

export const STRUCTURED_FOCUS_OUTCOMES = ["done", "next", "ask_user", "split", "blocked", "dropped", "review"] as const

export type StructuredFocusOutcomeKind = (typeof STRUCTURED_FOCUS_OUTCOMES)[number]

export type FocusOutcomeDone = {
  outcome: "done"
  summary: string
  evidence?: string[]
  commit?: string
}

export type FocusOutcomeNext = {
  outcome: "next"
  completedStage?: string
  nextStage?: string
  checkpoint: string
  nextTask: string
  reuseSession?: boolean
}

export type FocusOutcomeAskUser = {
  outcome: "ask_user"
  question: string
  options?: string[]
  key?: string
}

export type FocusOutcomeSplitChild = {
  key?: string
  title: string
  text: string
  accept: string
  dispatchKind?: FocusDispatchKind
  dependsOn?: string[]
}

export type FocusOutcomeSplit = {
  outcome: "split"
  children: FocusOutcomeSplitChild[]
}

export type FocusOutcomeBlocked = {
  outcome: "blocked"
  why: string
  blockedBy?: BlockedRef[]
}

export type FocusOutcomeDropped = {
  outcome: "dropped"
  reason: string
}

export type FocusOutcomeReview = {
  outcome: "review"
  summary: string
  evidence?: string[]
}

export type StructuredFocusOutcome =
  | FocusOutcomeDone
  | FocusOutcomeNext
  | FocusOutcomeAskUser
  | FocusOutcomeSplit
  | FocusOutcomeBlocked
  | FocusOutcomeDropped
  | FocusOutcomeReview

export const FOCUS_OUTCOME_JSON_MARKER = "FOCUS_OUTCOME_JSON"

export const FOCUS_OUTCOME_FENCE = "focus-outcome"

export const LEGACY_FOCUS_OUTCOME_MARKER = "FOCUS_OUTCOME"

export const LEGACY_FOCUS_OUTCOME_VALUES = ["done", "partial", "dropped"] as const

export type LegacyFocusOutcome = (typeof LEGACY_FOCUS_OUTCOME_VALUES)[number]

export interface LegacyFocusReading {
  outcome: LegacyFocusOutcome
  detail: string
}

export type FocusOutcomeDeclaration =
  | { kind: "structured"; outcome: StructuredFocusOutcome }
  | { kind: "legacy"; reading: LegacyFocusReading }

export const DEFAULT_MAX_SPLIT_FAN_OUT = 6

export const DEFAULT_MAX_GOAL_CHILDREN = 12

export const DEFAULT_MAX_RELAYS_PER_FOCUS = 8

export const FOCUS_OUTCOME_DETAIL_MAX = 160

export const FOCUS_OUTCOME_SUMMARY_MAX = 600

export const FOCUS_OUTCOME_CHECKPOINT_MAX = 200

export const FOCUS_OUTCOME_OPTIONS_MAX = 6

export const FOCUS_OUTCOME_OPTION_MAX = 120

export const FOCUS_OUTCOME_STAGE_MAX = 24

export const FOCUS_OUTCOME_KEY_MAX = 64

export const FOCUS_OUTCOME_EVIDENCE_MAX = 6

export const FOCUS_OUTCOME_EVIDENCE_CHARS = 300

export const FOCUS_OUTCOME_WHY_MAX = 400

export const FOCUS_OUTCOME_JSON_LINES_MAX = 80

export const FOCUS_OUTCOME_BLOCK_MAX = 24_000

export const FOCUS_OUTCOME_TEMPLATE_DETAILS = [
  "一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）",
  "还差什么",
  "为什么做不了",
] as const

const OUTCOME_LINE = new RegExp(
  `${LEGACY_FOCUS_OUTCOME_MARKER}\\s*[:：]?\\s*(done|partial|dropped)\\b(.*)$`,
  "iu",
)

const DETAIL_PREFIX = /^[\s—–\-:：*]+/u

const MARKER_LINE = new RegExp(`(?:^|[\\s*>-])${FOCUS_OUTCOME_JSON_MARKER}\\s*[:：]\\s*`, "u")

const FENCE_OPEN = /^```[ \t]*focus-outcome(?:[ \t]+json)?[ \t]*$/iu

const FENCE_CLOSE = /^```[ \t]*$/u

const COMMIT_PATTERN = /\b[0-9a-f]{7,40}\b/iu

export function isStructuredFocusOutcomeKind(value: unknown): value is StructuredFocusOutcomeKind {
  return typeof value === "string" && (STRUCTURED_FOCUS_OUTCOMES as readonly string[]).includes(value)
}

export function clipOutcomeText(raw: string, max: number): string {
  const flat = oneLine(raw)
  return flat.length > max ? flat.slice(0, max) : flat
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function clip(value: unknown, max: number): string | undefined {
  const flat = clipOutcomeText(text(value), max)
  return flat === "" ? undefined : flat
}

function stringList(value: unknown, max: number, maxChars: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value) {
    const flat = clip(entry, maxChars)
    if (flat === undefined) continue
    if (out.includes(flat)) continue
    out.push(flat)
    if (out.length >= max) break
  }
  return out.length === 0 ? undefined : out
}

function doneOutcome(raw: Record<string, unknown>): FocusOutcomeDone | undefined {
  const summary = clip(raw.summary, FOCUS_OUTCOME_SUMMARY_MAX)
  if (summary === undefined) return undefined
  const evidence = stringList(raw.evidence, FOCUS_OUTCOME_EVIDENCE_MAX, FOCUS_OUTCOME_EVIDENCE_CHARS)
  const commit = COMMIT_PATTERN.exec(text(raw.commit))?.[0]?.toLowerCase()
  return {
    outcome: "done",
    summary,
    ...(evidence === undefined ? {} : { evidence }),
    ...(commit === undefined ? {} : { commit }),
  }
}

function nextOutcome(raw: Record<string, unknown>): FocusOutcomeNext | undefined {
  const checkpoint = clip(raw.checkpoint, FOCUS_OUTCOME_CHECKPOINT_MAX)
  const nextTask = clip(raw.nextTask, FOCUS_OUTCOME_CHECKPOINT_MAX)
  if (checkpoint === undefined || nextTask === undefined) return undefined
  const completedStage = clip(raw.completedStage, FOCUS_OUTCOME_STAGE_MAX)
  const nextStage = clip(raw.nextStage, FOCUS_OUTCOME_STAGE_MAX)
  return {
    outcome: "next",
    checkpoint,
    nextTask,
    ...(completedStage === undefined ? {} : { completedStage }),
    ...(nextStage === undefined ? {} : { nextStage }),
    ...(typeof raw.reuseSession === "boolean" ? { reuseSession: raw.reuseSession } : {}),
  }
}

function askUserOutcome(raw: Record<string, unknown>): FocusOutcomeAskUser | undefined {
  const question = clip(raw.question, FOCUS_OUTCOME_SUMMARY_MAX)
  if (question === undefined) return undefined
  const options = stringList(raw.options, FOCUS_OUTCOME_OPTIONS_MAX, FOCUS_OUTCOME_OPTION_MAX)
  const key = clip(raw.key, FOCUS_OUTCOME_KEY_MAX)
  return {
    outcome: "ask_user",
    question,
    ...(options === undefined ? {} : { options }),
    ...(key === undefined ? {} : { key }),
  }
}

function splitChild(raw: unknown): FocusOutcomeSplitChild | undefined {
  if (raw === null || typeof raw !== "object") return undefined
  const child = raw as Record<string, unknown>
  const title = clip(child.title, MAX_FOCUS_TITLE)
  const body = clip(child.text, MAX_FOCUS_TEXT)
  const accept = clip(child.accept, MAX_FOCUS_TEXT)
  if (title === undefined || body === undefined || accept === undefined) return undefined
  const key = clip(child.key, FOCUS_OUTCOME_KEY_MAX)
  const dependsOn = stringList(child.dependsOn, DEFAULT_MAX_SPLIT_FAN_OUT, FOCUS_OUTCOME_KEY_MAX)
  const dispatchKind = child.dispatchKind
  return {
    title,
    text: body,
    accept,
    ...(key === undefined ? {} : { key }),
    ...(isFocusDispatchKind(dispatchKind) ? { dispatchKind } : {}),
    ...(dependsOn === undefined ? {} : { dependsOn }),
  }
}

function splitOutcome(raw: Record<string, unknown>): FocusOutcomeSplit | undefined {
  if (!Array.isArray(raw.children)) return undefined
  const children: FocusOutcomeSplitChild[] = []
  for (const entry of raw.children) {
    const child = splitChild(entry)
    if (child === undefined) return undefined
    children.push(child)
  }
  if (children.length === 0) return undefined
  return { outcome: "split", children }
}

function blockedOutcome(raw: Record<string, unknown>): FocusOutcomeBlocked | undefined {
  const why = clip(raw.why, FOCUS_OUTCOME_WHY_MAX)
  if (why === undefined) return undefined
  const blockedBy = normalizeBlockedRefs(raw.blockedBy)
  return { outcome: "blocked", why, ...(blockedBy.length === 0 ? {} : { blockedBy }) }
}

function droppedOutcome(raw: Record<string, unknown>): FocusOutcomeDropped | undefined {
  const reason = clip(raw.reason, FOCUS_OUTCOME_WHY_MAX)
  if (reason === undefined) return undefined
  return { outcome: "dropped", reason }
}

function reviewOutcome(raw: Record<string, unknown>): FocusOutcomeReview | undefined {
  const summary = clip(raw.summary, FOCUS_OUTCOME_SUMMARY_MAX)
  if (summary === undefined) return undefined
  const evidence = stringList(raw.evidence, FOCUS_OUTCOME_EVIDENCE_MAX, FOCUS_OUTCOME_EVIDENCE_CHARS)
  return { outcome: "review", summary, ...(evidence === undefined ? {} : { evidence }) }
}

export function toStructuredFocusOutcome(raw: unknown): StructuredFocusOutcome | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const kind = record.outcome
  if (kind === "done") return doneOutcome(record)
  if (kind === "next") return nextOutcome(record)
  if (kind === "ask_user") return askUserOutcome(record)
  if (kind === "split") return splitOutcome(record)
  if (kind === "blocked") return blockedOutcome(record)
  if (kind === "dropped") return droppedOutcome(record)
  if (kind === "review") return reviewOutcome(record)
  return undefined
}

const SAMPLE_INPUTS: readonly unknown[] = [
  {
    outcome: "done",
    summary: "改了什么、跑了什么验证、结果如何",
    evidence: ["npm run typecheck 全绿"],
    commit: "baa0ef1",
  },
  {
    outcome: "next",
    completedStage: "s1",
    nextStage: "s2",
    checkpoint: "这一步做到哪了、下一步凭什么接着做",
    nextTask: "下一步具体要做什么",
    reuseSession: true,
  },
  {
    outcome: "ask_user",
    question: "只有用户能定的岔路是什么",
    options: ["选甲", "选乙"],
    key: "the-decision",
  },
  {
    outcome: "split",
    children: [
      {
        key: "c1",
        title: "子任务标题",
        text: "子任务正文",
        accept: "怎么算做完",
        dispatchKind: "delegate",
        dependsOn: [],
      },
    ],
  },
  {
    outcome: "blocked",
    why: "为什么现在做不了",
    blockedBy: [{ kind: "user", note: "等谁确认什么" }],
  },
  {
    outcome: "dropped",
    reason: "为什么这件事不做了",
  },
  {
    outcome: "review",
    summary: "这活本质上要人看一眼：说明要人判断什么",
    evidence: ["已经做完的机器可查部分"],
  },
]

export const FOCUS_OUTCOME_SAMPLES: readonly StructuredFocusOutcome[] = SAMPLE_INPUTS.map(
  (raw) => toStructuredFocusOutcome(raw),
).filter((outcome): outcome is StructuredFocusOutcome => outcome !== undefined)

export const FOCUS_OUTCOME_JSON_SAMPLE_LINES: readonly string[] = FOCUS_OUTCOME_SAMPLES.map(
  (sample) => `${FOCUS_OUTCOME_JSON_MARKER}: ${JSON.stringify(sample)}`,
)

function stableText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableText).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableText(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

export function isTemplateFocusOutcome(
  outcome: StructuredFocusOutcome,
  templates: readonly StructuredFocusOutcome[] = FOCUS_OUTCOME_SAMPLES,
): boolean {
  const wanted = stableText(outcome)
  return templates.some((template) => stableText(template) === wanted)
}

export function parseLegacyFocusOutcome(text: string): LegacyFocusReading | undefined {
  let reading: LegacyFocusReading | undefined
  for (const line of text.split("\n")) {
    const match = OUTCOME_LINE.exec(line)
    if (match === null) continue
    const candidate = { outcome: match[1].toLowerCase() as LegacyFocusOutcome, detail: outcomeDetail(match[2] ?? "") }
    if ((FOCUS_OUTCOME_TEMPLATE_DETAILS as readonly string[]).includes(candidate.detail)) continue
    reading = candidate
  }
  return reading
}

export interface ParseFocusOutcomeOptions {
  templates?: readonly StructuredFocusOutcome[]
}

export function parseStructuredFocusOutcome(
  block: string,
  opts: ParseFocusOutcomeOptions = {},
): FocusOutcomeDeclaration | undefined {
  const structured = lastStructuredOutcome(block.slice(0, FOCUS_OUTCOME_BLOCK_MAX), opts.templates ?? FOCUS_OUTCOME_SAMPLES)
  if (structured !== undefined) return { kind: "structured", outcome: structured }
  const legacy = parseLegacyFocusOutcome(block)
  return legacy === undefined ? undefined : { kind: "legacy", reading: legacy }
}

function lastStructuredOutcome(
  block: string,
  templates: readonly StructuredFocusOutcome[],
): StructuredFocusOutcome | undefined {
  const lines = block.split("\n")
  let found: StructuredFocusOutcome | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const fence = FENCE_OPEN.exec(lines[index].trim())
    if (fence !== null) {
      const closed = fenceBody(lines, index)
      if (closed !== undefined) {
        const candidate = acceptedOutcome(closed.raw, templates)
        if (candidate !== undefined) found = candidate
        index = closed.end
        continue
      }
    }
    const marker = MARKER_LINE.exec(lines[index])
    if (marker === null) continue
    const inline = lines[index].slice((marker.index ?? 0) + marker[0].length)
    const candidate = acceptedOutcome(inline, templates) ?? continuedOutcome(lines, index, inline, templates)
    if (candidate !== undefined) found = candidate
  }
  return found
}

function continuedOutcome(
  lines: string[],
  open: number,
  inline: string,
  templates: readonly StructuredFocusOutcome[],
): StructuredFocusOutcome | undefined {
  const head = inline.trim()
  if (!head.startsWith("{")) return undefined
  const parts = [inline]
  for (let index = open + 1; index < lines.length; index += 1) {
    if (index - open > FOCUS_OUTCOME_JSON_LINES_MAX) return undefined
    parts.push(lines[index])
    const candidate = acceptedOutcome(parts.join("\n"), templates)
    if (candidate !== undefined) return candidate
  }
  return undefined
}

function fenceBody(lines: string[], open: number): { raw: string; end: number } | undefined {
  for (let index = open + 1; index < lines.length; index += 1) {
    if (FENCE_CLOSE.exec(lines[index].trim()) === null) continue
    return { raw: lines.slice(open + 1, index).join("\n"), end: index }
  }
  return undefined
}

function acceptedOutcome(
  raw: string,
  templates: readonly StructuredFocusOutcome[],
): StructuredFocusOutcome | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{")) return undefined
  const outcome = parseOutcomeJson(trimmed)
  if (outcome === undefined) return undefined
  return isTemplateFocusOutcome(outcome, templates) ? undefined : outcome
}

function parseOutcomeJson(raw: string): StructuredFocusOutcome | undefined {
  try {
    return toStructuredFocusOutcome(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function outcomeDetail(raw: string): string {
  const flat = oneLine(raw.replace(DETAIL_PREFIX, ""))
  return flat.length > FOCUS_OUTCOME_DETAIL_MAX ? `${flat.slice(0, FOCUS_OUTCOME_DETAIL_MAX)}…` : flat
}

export interface SplitChildGuard {
  existingActive: number
  maxFanOut?: number
  maxGoalChildren?: number
}

export type SplitChildValidation =
  | { ok: true; children: FocusOutcomeSplitChild[] }
  | { ok: false; why: string }

export function validateSplitChildren(
  children: readonly FocusOutcomeSplitChild[],
  guard: SplitChildGuard,
): SplitChildValidation {
  const maxFanOut = positive(guard.maxFanOut, DEFAULT_MAX_SPLIT_FAN_OUT)
  const maxGoalChildren = positive(guard.maxGoalChildren, DEFAULT_MAX_GOAL_CHILDREN)
  const existingActive = Math.max(0, Math.trunc(guard.existingActive))
  if (children.length === 0) return { ok: false, why: "拆解至少要给出一个子任务" }
  if (children.length > maxFanOut) {
    return { ok: false, why: `一次拆出 ${children.length} 个子任务，超过单次上限 ${maxFanOut}，请分批拆` }
  }
  if (existingActive + children.length > maxGoalChildren) {
    return {
      ok: false,
      why: `这个目标已经有 ${existingActive} 个没结束的子任务，再加 ${children.length} 个会超过上限 ${maxGoalChildren}`,
    }
  }
  const normalized: FocusOutcomeSplitChild[] = []
  const keys = new Map<string, number>()
  for (const [index, child] of children.entries()) {
    const title = text(child.title)
    const body = text(child.text)
    const accept = text(child.accept)
    const label = `第 ${index + 1} 个子任务`
    if (title === "") return { ok: false, why: `${label}缺标题` }
    if (body === "") return { ok: false, why: `${label}缺正文` }
    if (accept === "") return { ok: false, why: `${label}缺验收标准` }
    const key = text(child.key)
    if (key !== "") {
      if (keys.has(key)) return { ok: false, why: `子任务 key 重复：${key}` }
      keys.set(key, index)
    }
    normalized.push({
      title: clipOutcomeText(title, MAX_FOCUS_TITLE),
      text: clipOutcomeText(body, MAX_FOCUS_TEXT),
      accept: clipOutcomeText(accept, MAX_FOCUS_TEXT),
      ...(key === "" ? {} : { key }),
      ...(isFocusDispatchKind(child.dispatchKind) ? { dispatchKind: child.dispatchKind } : {}),
      ...(child.dependsOn === undefined ? {} : { dependsOn: [...child.dependsOn] }),
    })
  }
  for (const [index, child] of normalized.entries()) {
    for (const dependency of child.dependsOn ?? []) {
      if (dependency === child.key) return { ok: false, why: `子任务 ${child.title} 依赖它自己` }
      if (keys.has(dependency)) continue
      return {
        ok: false,
        why: `第 ${index + 1} 个子任务依赖未知的 key "${dependency}"：dependsOn 只能指向同批子任务的 key`,
      }
    }
  }
  const cycle = dependencyCycle(normalized)
  if (cycle !== undefined) return { ok: false, why: `子任务的 dependsOn 成环：${cycle.join(" → ")}` }
  return { ok: true, children: normalized }
}

function dependencyCycle(children: readonly FocusOutcomeSplitChild[]): string[] | undefined {
  const byKey = new Map<string, FocusOutcomeSplitChild>()
  for (const child of children) {
    if (child.key !== undefined) byKey.set(child.key, child)
  }
  const done = new Set<string>()
  const path: string[] = []
  const visiting = new Set<string>()
  const walk = (key: string): string[] | undefined => {
    if (done.has(key)) return undefined
    if (visiting.has(key)) return [...path.slice(path.indexOf(key)), key]
    const child = byKey.get(key)
    if (child === undefined) return undefined
    visiting.add(key)
    path.push(key)
    for (const dependency of child.dependsOn ?? []) {
      const found = walk(dependency)
      if (found !== undefined) return found
    }
    path.pop()
    visiting.delete(key)
    done.add(key)
    return undefined
  }
  for (const key of byKey.keys()) {
    const found = walk(key)
    if (found !== undefined) return found
  }
  return undefined
}

function positive(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback
  return Math.trunc(value)
}
