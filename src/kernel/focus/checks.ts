import { charLimit, countLimit, limitExceededMessage } from "../limits.ts"

type FocusCheckKind = (typeof FOCUS_CHECK_KINDS)[number]


export interface CheckCommandResult {
  ok: boolean
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface CheckCommandOptions {
  cwd: string
  timeoutMs?: number
  shell?: boolean
  env?: NodeJS.ProcessEnv
}

export type CheckRunFn = (command: string, args: string[], opts: CheckCommandOptions) => Promise<CheckCommandResult>

export interface CheckOutcome {
  check: FocusCheck
  met: boolean
  detail: string
}

export interface CheckRunOptions {
  cwd: string
  timeoutMs?: number
  httpTimeoutMs?: number
  run?: CheckRunFn
  fetchImpl?: typeof fetch
}

export interface ChecksGateVerdict {
  passed: boolean
  outcomes: CheckOutcome[]
  evidence: string[]
  failureSummary?: string
}

export const MIN_FOCUS_CHECK_TIMEOUT_MS = 1_000

export const MAX_FOCUS_CHECK_TIMEOUT_MS = 600_000

export interface FocusCheck {
  kind: FocusCheckKind
  label?: string
  run?: string
  cwd?: string
  path?: string
  url?: string
  expect?: string
  sha?: string
  timeoutMs?: number
  where?: "workspace" | "ctrl"
}

export const MAX_FOCUS_CHECKS = 12

export const FOCUS_CHECK_COUNT_LIMIT = countLimit(MAX_FOCUS_CHECKS)

export const MAX_FOCUS_CHECKS_HARD = FOCUS_CHECK_COUNT_LIMIT.hard

export const MAX_FOCUS_CHECK_TEXT = 400

export const FOCUS_CHECK_TEXT_LIMIT = charLimit(MAX_FOCUS_CHECK_TEXT)

export const MAX_FOCUS_CHECK_TEXT_HARD = FOCUS_CHECK_TEXT_LIMIT.hard

export const FOCUS_CHECK_KINDS = ["command", "file", "url", "git", "deploy"] as const

export const FOCUS_CHECK_GUIDE =
  `up to ${MAX_FOCUS_CHECKS} checks (${FOCUS_CHECK_KINDS.join("/")}); ` +
  `each text field (label/run/cwd/path/url/expect/sha) must be ≤${MAX_FOCUS_CHECK_TEXT} Unicode characters; ` +
  `timeoutMs is an integer ${MIN_FOCUS_CHECK_TIMEOUT_MS}–${MAX_FOCUS_CHECK_TIMEOUT_MS} ms; ` +
  "command needs run, file needs path, url needs url, git needs sha, deploy needs url or sha (plus path with sha); " +
  "example {kind:\"command\",run:\"npm test\",timeoutMs:120000}; oversized or malformed checks are rejected, never truncated"

export const DEPLOY_EVIDENCE_PREFIX = "deploy:"

export const NO_DEPLOY_CHECK = "验收里没有线上自证检查（kind=deploy），不能标 done"

const NO_DEPLOY_PROOF = "线上自证还没跑过：证据里没有 deploy: 开头的行，不能标 done"

export const REPORT_ONLY_CHECKS_SUMMARY = "无机器检查（report-only：提交完成时按交付物与证据直接收尾）"

const HUMAN_REVIEW_EVIDENCE = "review:human"

export function hasHumanReviewEvidence(evidence: readonly unknown[] | undefined): boolean {
  return (evidence ?? []).some((entry) => entry === HUMAN_REVIEW_EVIDENCE)
}

function isFocusCheckKind(value: unknown): value is FocusCheckKind {
  return typeof value === "string" && (FOCUS_CHECK_KINDS as readonly string[]).includes(value)
}

const FOCUS_CHECK_TEXT_FIELDS = ["label", "run", "cwd", "path", "url", "expect", "sha"] as const

const FOCUS_CHECK_KEYS = ["kind", ...FOCUS_CHECK_TEXT_FIELDS, "timeoutMs", "where"] as const

function clip(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function checkTextProblem(check: Record<string, unknown>): string | undefined {
  for (const field of FOCUS_CHECK_TEXT_FIELDS) {
    const raw = check[field]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== "string") {
      return `${field} must be a string (hint max ${MAX_FOCUS_CHECK_TEXT}, hard max ${MAX_FOCUS_CHECK_TEXT_HARD} characters); 请传 ≤${MAX_FOCUS_CHECK_TEXT} 字的文本或省略该字段`
    }
    const trimmed = raw.trim()
    const length = Array.from(trimmed).length
    if (length > MAX_FOCUS_CHECK_TEXT_HARD) {
      return limitExceededMessage({
        label: field,
        current: length,
        spec: FOCUS_CHECK_TEXT_LIMIT,
        kind: "char",
        fix: `请缩短 ${field} 到 ≤${MAX_FOCUS_CHECK_TEXT} 字（容错上限 ${MAX_FOCUS_CHECK_TEXT_HARD} 字；长命令/说明可写入文件后在检查里执行或引用）`,
        detail: `当前值 ${JSON.stringify(trimmed)}`,
      })
    }
  }
  return undefined
}

function checkTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return undefined
  if (value < MIN_FOCUS_CHECK_TIMEOUT_MS || value > MAX_FOCUS_CHECK_TIMEOUT_MS) return undefined
  return value
}

export function focusCheckProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `检查项必须是一个对象（如 {kind:"command",run:"npm test",timeoutMs:120000}）`
  }
  const check = value as Record<string, unknown>
  const extra = Object.keys(check).filter(
    (key) => check[key] !== undefined && !(FOCUS_CHECK_KEYS as readonly string[]).includes(key),
  )
  if (extra.length > 0) {
    return `不支持的字段 ${extra.join(", ")}；可用字段: ${FOCUS_CHECK_KEYS.join(", ")}`
  }
  if (!isFocusCheckKind(check.kind)) {
    return `kind 必须是 ${FOCUS_CHECK_KINDS.join("/")}（got ${JSON.stringify(check.kind)}）；示例 {kind:"command",run:"npm test"}`
  }
  const textProblem = checkTextProblem(check)
  if (textProblem !== undefined) return textProblem
  if (check.kind === "command" && clip(check.run) === undefined) {
    return `command 需要 run（非空命令，≤${MAX_FOCUS_CHECK_TEXT} 字；示例 npm test）`
  }
  if (check.kind === "file" && clip(check.path) === undefined) {
    return `file 需要 path（非空文件路径，≤${MAX_FOCUS_CHECK_TEXT} 字）`
  }
  if (check.kind === "url" && clip(check.url) === undefined) {
    return `url 需要 url（非空 http(s) URL，≤${MAX_FOCUS_CHECK_TEXT} 字）`
  }
  if (check.kind === "git" && clip(check.sha) === undefined) {
    return `git 需要 sha（非空 commit id，≤${MAX_FOCUS_CHECK_TEXT} 字）`
  }
  if (check.kind === "deploy" && clip(check.url) === undefined && clip(check.sha) === undefined) {
    return "deploy 需要 url 或 sha（线上 curl 或 dist 里的 commit）"
  }
  if (check.kind === "deploy" && clip(check.sha) !== undefined && clip(check.path) === undefined) {
    return "deploy 的 sha 需要 path 指明被检查的仓库或 dist 目录"
  }
  if (check.where !== undefined && check.where !== "workspace" && check.where !== "ctrl") {
    return `where 必须是 workspace 或 ctrl（got ${JSON.stringify(check.where)}）`
  }
  if (check.timeoutMs !== undefined && checkTimeout(check.timeoutMs) === undefined) {
    return (
      `timeoutMs 当前 ${JSON.stringify(check.timeoutMs)}，必须是 ${MIN_FOCUS_CHECK_TIMEOUT_MS} 到 ` +
      `${MAX_FOCUS_CHECK_TIMEOUT_MS} 之间的整数毫秒（got ${JSON.stringify(check.timeoutMs)}, range ` +
      `${MIN_FOCUS_CHECK_TIMEOUT_MS}–${MAX_FOCUS_CHECK_TIMEOUT_MS}）；请改成范围内的整数，如 120000`
    )
  }
  return undefined
}

export function normalizeFocusCheck(value: unknown): FocusCheck | undefined {
  if (focusCheckProblem(value) !== undefined) return undefined
  const check = value as Record<string, unknown>
  const kind = check.kind as FocusCheckKind
  const label = clip(check.label)
  const run = clip(check.run)
  const cwd = clip(check.cwd)
  const path = clip(check.path)
  const url = clip(check.url)
  const expect = clip(check.expect)
  const sha = clip(check.sha)
  const timeoutMs = checkTimeout(check.timeoutMs)
  const where = check.where === "workspace" || check.where === "ctrl" ? check.where : undefined
  return {
    kind,
    ...(label === undefined ? {} : { label }),
    ...(run === undefined ? {} : { run }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(path === undefined ? {} : { path }),
    ...(url === undefined ? {} : { url }),
    ...(expect === undefined ? {} : { expect }),
    ...(sha === undefined ? {} : { sha }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(where === undefined ? {} : { where }),
  }
}

export function normalizeFocusChecks(value: unknown): FocusCheck[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > MAX_FOCUS_CHECKS_HARD) return undefined
  const checks: FocusCheck[] = []
  for (const entry of value) {
    const check = normalizeFocusCheck(entry)
    if (check === undefined) return undefined
    checks.push(check)
  }
  return checks
}

export function focusChecksRefusal(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    return `checks 必须是数组（提示上限 ${MAX_FOCUS_CHECKS} 条检查，容错上限 ${MAX_FOCUS_CHECKS_HARD} 条；示例 [{kind:"command",run:"npm test"}]）`
  }
  if (value.length > MAX_FOCUS_CHECKS_HARD) {
    return limitExceededMessage({
      label: "checks 收到",
      current: value.length,
      spec: FOCUS_CHECK_COUNT_LIMIT,
      kind: "count",
      fix: `请合并或删除到 ≤${MAX_FOCUS_CHECKS} 条（容错上限 ${MAX_FOCUS_CHECKS_HARD} 条；只保留最关键的验收检查，把说明写进 goal/deliverable）`,
    })
  }
  for (const [index, entry] of value.entries()) {
    const problem = focusCheckProblem(entry)
    if (problem !== undefined) return `checks[${index}]（第 ${index + 1} 项）：${problem}`
  }
  return undefined
}

export function focusChecksJson(checks: readonly FocusCheck[] | undefined): string | null {
  if (checks === undefined || checks.length === 0) return null
  return JSON.stringify(checks)
}

export function parseFocusChecksJson(raw: unknown): FocusCheck[] {
  if (typeof raw !== "string" || raw.trim() === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  return normalizeFocusChecks(parsed) ?? []
}

export function hasDeployCheck(checks: readonly FocusCheck[]): boolean {
  return checks.some((check) => check.kind === "deploy")
}

export function hasMachineChecks(checks: readonly FocusCheck[]): boolean {
  return checks.some((check) => isFocusCheckKind(check.kind))
}

function hasDeployEvidence(evidence: readonly unknown[] | undefined): boolean {
  return (evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith(DEPLOY_EVIDENCE_PREFIX))
}

interface DeployGateOptions {
  deployRequired?: boolean
}

export function deployGateProblem(
  checks: readonly FocusCheck[],
  evidence: readonly unknown[] | undefined,
  opts?: DeployGateOptions,
): string | undefined {
  if (checks.length === 0) return undefined
  if (opts?.deployRequired === false) return undefined
  if (!hasDeployCheck(checks)) return NO_DEPLOY_CHECK
  if (!hasDeployEvidence(evidence)) return NO_DEPLOY_PROOF
  return undefined
}

function focusCheckTarget(check: FocusCheck): string {
  if (check.kind === "command") return check.run ?? ""
  if (check.kind === "file") return check.path ?? ""
  if (check.kind === "url") return check.url ?? ""
  if (check.kind === "git") return check.sha ?? ""
  return check.url ?? check.sha ?? ""
}

export function focusCheckText(check: FocusCheck): string {
  const target = focusCheckTarget(check)
  const expect = check.expect === undefined ? "" : ` ~ ${check.expect}`
  const name = check.label === undefined ? "" : `${check.label} `
  return `${name}${check.kind}: ${target}${expect}`.trim()
}

export function focusChecksSummary(checks: readonly FocusCheck[]): string {
  if (checks.length === 0) return ""
  const kinds = [...new Set(checks.map((check) => check.kind))].join("/")
  return `${checks.length} 条检查（${kinds}）`
}

export function parseAcceptArgument(value: unknown): { text?: string; checks?: FocusCheck[] } {
  if (typeof value === "string") {
    const structured = parseJsonChecks(value)
    if (structured !== undefined) return { checks: structured }
    return { text: value }
  }
  const checks = normalizeFocusChecks(value)
  if (checks !== undefined) return { checks }
  return {}
}

function parseJsonChecks(value: string): FocusCheck[] | undefined {
  const trimmed = value.trim()
  if (!trimmed.startsWith("[")) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const checks = normalizeFocusChecks(parsed)
  if (checks === undefined || checks.length !== parsed.length) return undefined
  return checks
}
