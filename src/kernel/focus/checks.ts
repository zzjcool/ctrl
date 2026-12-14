export const FOCUS_CHECK_KINDS = ["command", "file", "url", "git", "deploy"] as const

export type FocusCheckKind = (typeof FOCUS_CHECK_KINDS)[number]

export const FOCUS_CHECK_LABELS: Record<FocusCheckKind, string> = {
  command: "命令",
  file: "文件",
  url: "线上响应",
  git: "提交",
  deploy: "线上自证",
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
}

export const MAX_FOCUS_CHECKS = 12

export const MAX_FOCUS_CHECK_TEXT = 400

export const DEPLOY_EVIDENCE_PREFIX = "deploy:"

export const NO_DEPLOY_CHECK = "验收里没有线上自证检查（kind=deploy），不能标 done"

export const NO_DEPLOY_PROOF = "线上自证还没跑过：证据里没有 deploy: 开头的行，不能标 done"

export const NO_EXECUTABLE_CHECKS = "accept 里没有可机器执行的检查（command/file/url/git/deploy），不能直接标 done"

export const REVIEW_ACCEPT_HINT = "等你确认后用 ctrl focus done <id> 或面板的「完成」收下；要让系统自己验收，就把 accept 写成 checks"

export const HUMAN_REVIEW_EVIDENCE = "review:human"

export function hasHumanReviewEvidence(evidence: readonly unknown[] | undefined): boolean {
  return (evidence ?? []).some((entry) => entry === HUMAN_REVIEW_EVIDENCE)
}

export function checksVerificationNote(checks: readonly FocusCheck[]): string {
  return `收到 done：accept 的 ${checks.length} 条检查（${[...new Set(checks.map((check) => check.kind))].join("/")}）由系统自动验收，全过才标 done`
}

export interface DoneReviewLanding {
  missingChecks: boolean
  why: string
}

export function doneReviewLanding(checks: readonly FocusCheck[]): DoneReviewLanding {
  const missingChecks = checks.length === 0
  return {
    missingChecks,
    why: missingChecks ? `${NO_EXECUTABLE_CHECKS}；${REVIEW_ACCEPT_HINT}` : checksVerificationNote(checks),
  }
}

export function isFocusCheckKind(value: unknown): value is FocusCheckKind {
  return typeof value === "string" && (FOCUS_CHECK_KINDS as readonly string[]).includes(value)
}

function clip(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed.slice(0, MAX_FOCUS_CHECK_TEXT)
}

function checkTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return undefined
  if (value < MIN_FOCUS_CHECK_TIMEOUT_MS || value > MAX_FOCUS_CHECK_TIMEOUT_MS) return undefined
  return value
}

export function focusCheckProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "检查项必须是一个对象"
  const check = value as Record<string, unknown>
  if (!isFocusCheckKind(check.kind)) return `kind 必须是 ${FOCUS_CHECK_KINDS.join("/")}`
  if (check.kind === "command" && clip(check.run) === undefined) return "command 需要 run"
  if (check.kind === "file" && clip(check.path) === undefined) return "file 需要 path"
  if (check.kind === "url" && clip(check.url) === undefined) return "url 需要 url"
  if (check.kind === "git" && clip(check.sha) === undefined) return "git 需要 sha"
  if (check.kind === "deploy" && clip(check.url) === undefined && clip(check.sha) === undefined) {
    return "deploy 需要 url 或 sha（线上 curl 或 dist 里的 commit）"
  }
  if (check.kind === "deploy" && clip(check.sha) !== undefined && clip(check.path) === undefined) {
    return "deploy 的 sha 需要 path 指明被检查的仓库或 dist 目录"
  }
  if (check.timeoutMs !== undefined && checkTimeout(check.timeoutMs) === undefined) {
    return `timeoutMs 必须是 ${MIN_FOCUS_CHECK_TIMEOUT_MS} 到 ${MAX_FOCUS_CHECK_TIMEOUT_MS} 之间的整数毫秒`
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
  }
}

export function normalizeFocusChecks(value: unknown): FocusCheck[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return undefined
  const checks: FocusCheck[] = []
  for (const entry of value.slice(0, MAX_FOCUS_CHECKS)) {
    const check = normalizeFocusCheck(entry)
    if (check !== undefined) checks.push(check)
  }
  return checks
}

export function focusChecksRefusal(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return "检查项必须是一个数组"
  if (value.length > MAX_FOCUS_CHECKS) return `检查项最多 ${MAX_FOCUS_CHECKS} 条`
  for (const [index, entry] of value.entries()) {
    const problem = focusCheckProblem(entry)
    if (problem !== undefined) return `检查项 accept[${index}]：${problem}`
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

export function focusChecksOf(item: { checks?: readonly FocusCheck[] } | undefined): FocusCheck[] {
  return item?.checks === undefined ? [] : [...item.checks]
}

export function hasDeployCheck(checks: readonly FocusCheck[]): boolean {
  return checks.some((check) => check.kind === "deploy")
}

export function hasDeployEvidence(evidence: readonly unknown[] | undefined): boolean {
  return (evidence ?? []).some((entry) => typeof entry === "string" && entry.startsWith(DEPLOY_EVIDENCE_PREFIX))
}

export interface DeployGateOptions {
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

export function focusCheckTarget(check: FocusCheck): string {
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
