import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { DEPLOY_EVIDENCE_PREFIX, NO_DEPLOY_CHECK, focusCheckText, hasDeployCheck } from "../kernel/focus/checks.ts"
import { awaitsCheckVerification } from "../kernel/schedule/readiness.ts"
import { getFocus, listFocus, transitionFocus } from "../memory/focus.ts"
import type { FocusItem } from "../memory/focus.ts"
import type { MemoryDb } from "../memory/store-focus.ts"
import { runCommand, type CommandResult, type RunCommandFn } from "../selfedit/git.ts"
import { errorMessage } from "../shared/strings.ts"

export const DEFAULT_CHECK_TIMEOUT_MS = 30_000

export const DEFAULT_CHECK_HTTP_TIMEOUT_MS = 5_000

export const BUILD_STAMP_FILE = "build-stamp.json"

export interface CheckOutcome {
  check: FocusCheck
  met: boolean
  detail: string
}

export interface CheckRunOptions {
  cwd: string
  timeoutMs?: number
  httpTimeoutMs?: number
  run?: RunCommandFn
  fetchImpl?: typeof fetch
}

export interface ChecksGateVerdict {
  passed: boolean
  outcomes: CheckOutcome[]
  evidence: string[]
  failureSummary?: string
  requiresHumanReview?: boolean
}

export type ChecksGateOptions = CheckRunOptions & { deployRequired?: boolean }

export interface VerifyReviewResult {
  id: string
  state: "done" | "blocked" | "skipped"
  failed: string[]
  detail: string
}

export interface VerifyReviewOptions extends CheckRunOptions {
  now?: () => Date
  log?: (line: string) => void
  timeoutMs?: number
}

function expectRegex(expect: string): RegExp | undefined {
  try {
    return new RegExp(expect, "u")
  } catch {
    return undefined
  }
}

function isTimeout(result: CommandResult): boolean {
  return result.timedOut
}

async function commandOutcome(check: FocusCheck, opts: CheckRunOptions): Promise<CheckOutcome> {
  const cwd = check.cwd === undefined ? opts.cwd : resolve(opts.cwd, check.cwd)
  const timeoutMs = check.timeoutMs ?? opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  const run = opts.run ?? runCommand
  let result: CommandResult
  try {
    result = await run(check.run ?? "", [], { cwd, shell: true, timeoutMs })
  } catch (error) {
    return { check, met: false, detail: `无法执行：${errorMessage(error)}` }
  }
  if (isTimeout(result)) return { check, met: false, detail: `超时 ${timeoutMs}ms` }
  if (check.expect !== undefined) {
    const pattern = expectRegex(check.expect)
    if (pattern === undefined) return { check, met: false, detail: "expect 不是合法正则" }
    const text = `${result.stdout}\n${result.stderr}`
    if (!pattern.test(text)) return { check, met: false, detail: `输出没命中（exit=${String(result.code)}）` }
    return { check, met: true, detail: `输出命中（exit=${String(result.code)}）` }
  }
  if (result.ok) return { check, met: true, detail: `exit=${String(result.code)}` }
  const snippet = commandOutputSnippet(result)
  return { check, met: false, detail: `exit=${String(result.code)}${snippet === "" ? "" : ` ${snippet}`}` }
}

function commandOutputSnippet(result: CommandResult): string {
  const text = `${result.stdout}\n${result.stderr}`.trim()
  if (text === "") return ""
  const flat = text.replace(/\s+/gu, " ")
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat
}

function fileOutcome(check: FocusCheck, opts: CheckRunOptions): CheckOutcome {
  const path = resolve(opts.cwd, check.path ?? "")
  if (!existsSync(path)) return { check, met: false, detail: `缺少 ${path}` }
  if (check.expect === undefined) return { check, met: true, detail: `存在 ${path}` }
  const pattern = expectRegex(check.expect)
  if (pattern === undefined) return { check, met: false, detail: "expect 不是合法正则" }
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    return { check, met: false, detail: `读不了 ${path}：${errorMessage(error)}` }
  }
  if (!pattern.test(text)) return { check, met: false, detail: `${path} 没命中` }
  return { check, met: true, detail: `${path} 命中` }
}

export function httpOutcome(status: number, body: string, expect: string | undefined): { met: boolean; detail: string } {
  if (expect === undefined) {
    return status >= 200 && status < 300 ? { met: true, detail: `HTTP ${status}` } : { met: false, detail: `HTTP ${status}` }
  }
  const statusOnly = /^status:(\d{3})$/u.exec(expect)
  if (statusOnly !== null) {
    const wanted = Number.parseInt(statusOnly[1] ?? "", 10)
    return status === wanted ? { met: true, detail: `HTTP ${status}` } : { met: false, detail: `HTTP ${status}，期望 ${wanted}` }
  }
  const pattern = expectRegex(expect)
  if (pattern === undefined) return { met: false, detail: "expect 不是合法正则" }
  return pattern.test(body) ? { met: true, detail: `HTTP ${status} 命中` } : { met: false, detail: `HTTP ${status} 没命中` }
}

async function urlOutcome(check: FocusCheck, opts: CheckRunOptions): Promise<CheckOutcome> {
  const url = check.url ?? ""
  const timeoutMs = check.timeoutMs ?? opts.httpTimeoutMs ?? DEFAULT_CHECK_HTTP_TIMEOUT_MS
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  try {
    const response = await fetchImpl(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(timeoutMs) })
    const body = await response.text()
    const verdict = httpOutcome(response.status, body, check.expect)
    return { check, met: verdict.met, detail: verdict.detail }
  } catch (error) {
    return { check, met: false, detail: `请求失败：${errorMessage(error)}` }
  }
}

async function gitOutcome(check: FocusCheck, opts: CheckRunOptions): Promise<CheckOutcome> {
  const repo = check.path === undefined ? opts.cwd : resolve(opts.cwd, check.path)
  const run = opts.run ?? runCommand
  const timeoutMs = check.timeoutMs ?? opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  let result: CommandResult
  try {
    result = await run("git", ["-C", repo, "merge-base", "--is-ancestor", check.sha ?? "", "HEAD"], { cwd: repo, timeoutMs })
  } catch (error) {
    return { check, met: false, detail: `无法执行 git：${errorMessage(error)}` }
  }
  if (isTimeout(result)) return { check, met: false, detail: `git 超时 ${timeoutMs}ms` }
  if (!result.ok) return { check, met: false, detail: `commit ${check.sha ?? ""} 不在 ${repo} 的 HEAD 里` }
  return { check, met: true, detail: `commit ${check.sha ?? ""} 在 ${repo} 的 HEAD 里` }
}

function buildStampOutcome(check: FocusCheck, opts: CheckRunOptions): CheckOutcome | undefined {
  if (check.path === undefined) return undefined
  const stampPath = resolve(opts.cwd, check.path, BUILD_STAMP_FILE)
  if (!existsSync(stampPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8")) as { sha?: unknown }
    const sha = typeof parsed.sha === "string" ? parsed.sha : ""
    if (sha === "" || check.sha === undefined) return { check, met: false, detail: `${stampPath} 没有 sha` }
    const met = sha.startsWith(check.sha) || check.sha.startsWith(sha)
    return { check, met, detail: `dist stamp ${sha.slice(0, 12)}${met ? " 就是" : " 不是"} ${check.sha.slice(0, 12)}` }
  } catch (error) {
    return { check, met: false, detail: `读不了 ${stampPath}：${errorMessage(error)}` }
  }
}

async function deployOutcome(check: FocusCheck, opts: CheckRunOptions): Promise<CheckOutcome> {
  const parts: string[] = []
  let met = true
  if (check.sha !== undefined) {
    const stamped = buildStampOutcome(check, opts)
    const proof = stamped ?? (await gitOutcome({ ...check, kind: "git" }, opts))
    parts.push(proof.detail)
    if (!proof.met) met = false
  }
  if (check.url !== undefined) {
    const live = await urlOutcome({ ...check, kind: "url" }, opts)
    parts.push(live.detail)
    if (!live.met) met = false
  }
  return { check, met, detail: parts.join("；") }
}

export async function runFocusCheck(check: FocusCheck, opts: CheckRunOptions): Promise<CheckOutcome> {
  if (check.kind === "command") return commandOutcome(check, opts)
  if (check.kind === "file") return fileOutcome(check, opts)
  if (check.kind === "url") return urlOutcome(check, opts)
  if (check.kind === "git") return gitOutcome(check, opts)
  return deployOutcome(check, opts)
}

export async function runFocusChecks(checks: readonly FocusCheck[], opts: CheckRunOptions): Promise<CheckOutcome[]> {
  const outcomes: CheckOutcome[] = []
  for (const check of checks) outcomes.push(await runFocusCheck(check, opts))
  return outcomes
}

export async function verifyChecksGate(
  checks: readonly FocusCheck[],
  opts: ChecksGateOptions,
): Promise<ChecksGateVerdict> {
  if (checks.length === 0) {
    return { passed: false, outcomes: [], evidence: [], requiresHumanReview: true }
  }
  if (opts.deployRequired === true && !hasDeployCheck(checks)) {
    return { passed: false, outcomes: [], evidence: [], failureSummary: NO_DEPLOY_CHECK }
  }
  const outcomes = await runFocusChecks(checks, opts)
  const evidence = outcomes.map(checkEvidence)
  const failed = outcomes.filter((outcome) => !outcome.met)
  if (failed.length === 0) {
    return { passed: true, outcomes, evidence }
  }
  return {
    passed: false,
    outcomes,
    evidence,
    failureSummary: `验收未通过：${failedCheckText(outcomes)}`,
  }
}

export function checkEvidence(outcome: CheckOutcome): string {
  const mark = outcome.met ? "ok" : "fail"
  if (outcome.check.kind === "deploy") {
    const target = outcome.check.sha ?? outcome.check.url ?? ""
    const line = `${DEPLOY_EVIDENCE_PREFIX}${target} ${mark} ${outcome.detail}`.trim()
    return line.slice(0, 400)
  }
  return `check:${outcome.check.kind}:${mark} ${focusCheckText(outcome.check)} ${outcome.detail}`.slice(0, 400)
}

export function failedCheckText(outcomes: readonly CheckOutcome[]): string {
  return outcomes
    .filter((outcome) => !outcome.met)
    .map((outcome) => `${focusCheckText(outcome.check)} → ${outcome.detail}`)
    .join("；")
}

export async function verifyFocusReview(
  db: MemoryDb,
  item: FocusItem,
  opts: VerifyReviewOptions,
): Promise<VerifyReviewResult> {
  if (!awaitsCheckVerification(item)) return { id: item.id, state: "skipped", failed: [], detail: "不需要校验" }
  const checks = item.checks ?? []
  const outcomes = await runFocusChecks(checks, opts)
  const evidence = outcomes.map(checkEvidence)
  const failed = outcomes.filter((outcome) => !outcome.met)
  const verified = failed.length === 0 && hasDeployCheck(checks)
  if (verified) {
    transitionFocus(db, {
      id: item.id,
      state: "done",
      evidence,
      ...(opts.now === undefined ? {} : { now: opts.now() }),
      system: true,
      systemKind: "worker-settle",
      systemReason: "the accept checks passed",
    })
    return { id: item.id, state: "done", failed: [], detail: `${checks.length} 条检查全过` }
  }
  const why = failed.length === 0 ? NO_DEPLOY_CHECK : `验收未通过：${failedCheckText(outcomes)}`
  transitionFocus(db, {
    id: item.id,
    state: "blocked",
    why,
    evidence,
    clearBlockedBy: true,
    ...(opts.now === undefined ? {} : { now: opts.now() }),
    system: true,
    systemKind: "worker-settle",
    systemReason: "the accept checks did not pass",
  })
  return {
    id: item.id,
    state: "blocked",
    failed: failed.map((outcome) => focusCheckText(outcome.check)),
    detail: why,
  }
}

export async function verifyReviewFocuses(db: MemoryDb, opts: VerifyReviewOptions): Promise<VerifyReviewResult[]> {
  const items = listFocus(db, { limit: "all", states: ["review"] }).filter(awaitsCheckVerification)
  const results: VerifyReviewResult[] = []
  for (const item of items) {
    const fresh = getFocus(db, item.id)
    if (fresh === undefined || !awaitsCheckVerification(fresh)) continue
    try {
      const result = await verifyFocusReview(db, fresh, opts)
      opts.log?.(`scheduler verify ${item.id}: ${result.state} — ${result.detail}`)
      results.push(result)
    } catch (error) {
      opts.log?.(`scheduler verify ${item.id} failed: ${errorMessage(error)}`)
    }
  }
  return results
}

export function reviewVerifier(memory: { handle: () => MemoryDb | undefined }, workspace: string): () => Promise<void> {
  return async () => {
    const db = memory.handle()
    if (db === undefined) return
    await verifyReviewFocuses(db, { cwd: workspace, log: (line) => process.stderr.write(`ctrl: ${line}\n`) })
  }
}
