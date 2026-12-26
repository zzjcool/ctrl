import type { CheckOutcome, CheckRunOptions, ChecksGateVerdict, FocusCheck } from "../kernel/focus/checks.ts"
import { DEPLOY_EVIDENCE_PREFIX, NO_DEPLOY_CHECK, focusCheckText, hasDeployCheck } from "../kernel/focus/checks.ts"
import { cleanRemotePath, validateRemoteAbsolutePath } from "../shared/machine-types.ts"
import { createRemoteCodingToolDefinitions, type RemoteToolRuntime } from "./remote-tools.ts"
import { shellQuote } from "./ssh.ts"

type PiModule = typeof import("@earendil-works/pi-coding-agent")
type ToolDef = ReturnType<typeof createRemoteCodingToolDefinitions>[number]

interface RemoteRun {
  pi: PiModule
  defs: Map<string, ToolDef>
  runtime: RemoteToolRuntime
}

async function loadTools(runtime: RemoteToolRuntime): Promise<RemoteRun> {
  const pi = await import("@earendil-works/pi-coding-agent")
  const defs = new Map<string, ToolDef>()
  for (const def of createRemoteCodingToolDefinitions(pi, runtime)) defs.set(def.name, def)
  return { pi, defs, runtime }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface ToolRunResult {
  isError: boolean
  text: string
  structured?: Record<string, unknown>
}

async function runTool(run: RemoteRun, name: "bash" | "read", params: Record<string, unknown>, cwd: string): Promise<ToolRunResult> {
  const def = run.defs.get(name)
  if (def === undefined) throw new Error(`PERMISSION_DENIED: role does not allow remote tool ${name}`)
  const raw = await (def.execute as unknown as (
    toolCallId: string,
    params: unknown,
    signal: undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<{ content?: Array<{ type?: string; text?: string }>; isError?: boolean; structuredContent?: unknown }>)(
    `remote-check-${name}`,
    params,
    undefined,
    undefined,
    { cwd },
  )
  const content = Array.isArray(raw.content) ? raw.content : []
  const text = content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text ?? "")
    .join("\n")
  const structured =
    typeof raw.structuredContent === "object" && raw.structuredContent !== null && !Array.isArray(raw.structuredContent)
      ? (raw.structuredContent as Record<string, unknown>)
      : undefined
  return {
    isError: raw.isError === true,
    text,
    ...(structured === undefined ? {} : { structured }),
  }
}

function expectRegex(expect: string): RegExp | undefined {
  try {
    return new RegExp(expect, "u")
  } catch {
    return undefined
  }
}

function snippet(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim()
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat
}

async function remoteCommandOutcome(check: FocusCheck, opts: CheckRunOptions, run: RemoteRun): Promise<CheckOutcome> {
  const cwd = check.cwd === undefined ? opts.cwd : cleanRemotePath(opts.cwd, check.cwd)
  const timeoutMs = check.timeoutMs ?? opts.timeoutMs ?? 30_000
  let result: ToolRunResult
  try {
    result = await runTool(run, "bash", { command: check.run ?? "", timeout: Math.max(1, Math.ceil(timeoutMs / 1000)) }, cwd)
  } catch (error) {
    const message = errorText(error)
    if (/timed out/iu.test(message)) return { check, met: false, detail: `超时 ${timeoutMs}ms` }
    return { check, met: false, detail: `无法执行：${message}` }
  }
  const exitCode = typeof result.structured?.exit_code === "number" ? result.structured.exit_code : result.isError ? 1 : 0
  if (check.expect !== undefined) {
    const pattern = expectRegex(check.expect)
    if (pattern === undefined) return { check, met: false, detail: "expect 不是合法正则" }
    if (!pattern.test(result.text)) return { check, met: false, detail: `输出没命中（exit=${String(exitCode)}）` }
    return { check, met: true, detail: `输出命中（exit=${String(exitCode)}）` }
  }
  if (exitCode === 0 && !result.isError) return { check, met: true, detail: "exit=0" }
  const brief = snippet(result.text)
  return { check, met: false, detail: `exit=${String(exitCode)}${brief === "" ? "" : ` ${brief}`}` }
}

async function remoteFileOutcome(check: FocusCheck, opts: CheckRunOptions, run: RemoteRun): Promise<CheckOutcome> {
  const rawPath = check.path ?? ""
  const problem = validateRemoteAbsolutePath(rawPath.startsWith("/") ? rawPath : cleanRemotePath(opts.cwd, rawPath))
  if (problem !== undefined) return { check, met: false, detail: `无法读取：${problem}` }
  const path = rawPath.startsWith("/") ? cleanRemotePath("/", rawPath) : cleanRemotePath(opts.cwd, rawPath)
  let result: ToolRunResult
  try {
    result = await runTool(run, "read", { path, limit: 20000 }, opts.cwd)
  } catch (error) {
    const message = errorText(error)
    return { check, met: false, detail: `缺少 ${path}：${message}` }
  }
  if (result.isError) {
    return { check, met: false, detail: `缺少 ${path}：${snippet(result.text)}` }
  }
  if (check.expect === undefined) return { check, met: true, detail: `存在 ${path}` }
  const pattern = expectRegex(check.expect)
  if (pattern === undefined) return { check, met: false, detail: "expect 不是合法正则" }
  if (!pattern.test(result.text)) return { check, met: false, detail: `${path} 没命中` }
  return { check, met: true, detail: `${path} 命中` }
}

async function remoteGitOutcome(check: FocusCheck, opts: CheckRunOptions, run: RemoteRun): Promise<CheckOutcome> {
  const repo = check.path === undefined ? opts.cwd : cleanRemotePath(opts.cwd, check.path)
  const timeoutMs = check.timeoutMs ?? opts.timeoutMs ?? 30_000
  const command = `git -C ${shellQuote(repo)} merge-base --is-ancestor ${shellQuote(check.sha ?? "")} HEAD`
  let result: ToolRunResult
  try {
    result = await runTool(run, "bash", { command, timeout: Math.max(1, Math.ceil(timeoutMs / 1000)) }, opts.cwd)
  } catch (error) {
    const message = errorText(error)
    if (/timed out/iu.test(message)) return { check, met: false, detail: `git 超时 ${timeoutMs}ms` }
    return { check, met: false, detail: `无法执行 git：${message}` }
  }
  const exitCode = typeof result.structured?.exit_code === "number" ? result.structured.exit_code : result.isError ? 1 : 0
  if (exitCode !== 0 || result.isError) return { check, met: false, detail: `commit ${check.sha ?? ""} 不在 ${repo} 的 HEAD 里` }
  return { check, met: true, detail: `commit ${check.sha ?? ""} 在 ${repo} 的 HEAD 里` }
}

function httpVerdict(status: number, body: string, expect: string | undefined): { met: boolean; detail: string } {
  if (expect === undefined) return status >= 200 && status < 300 ? { met: true, detail: `HTTP ${status}` } : { met: false, detail: `HTTP ${status}` }
  const statusOnly = /^status:(\d{3})$/u.exec(expect)
  if (statusOnly !== null) {
    const wanted = Number.parseInt(statusOnly[1] ?? "", 10)
    return status === wanted ? { met: true, detail: `HTTP ${status}` } : { met: false, detail: `HTTP ${status}，期望 ${wanted}` }
  }
  const pattern = expectRegex(expect)
  if (pattern === undefined) return { met: false, detail: "expect 不是合法正则" }
  return pattern.test(body) ? { met: true, detail: `HTTP ${status} 命中` } : { met: false, detail: `HTTP ${status} 没命中` }
}

async function remoteUrlOutcome(check: FocusCheck, opts: CheckRunOptions, run: RemoteRun): Promise<CheckOutcome> {
  const timeoutMs = check.timeoutMs ?? opts.httpTimeoutMs ?? 5_000
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000))
  const command = `curl -sS -L --max-time ${maxTime} -w '\\n%{http_code}' -- ${shellQuote(check.url ?? "")}`
  let result: ToolRunResult
  try {
    result = await runTool(run, "bash", { command, timeout: maxTime + 5 }, opts.cwd)
  } catch (error) {
    return { check, met: false, detail: `请求失败：${errorText(error)}` }
  }
  if (result.isError) return { check, met: false, detail: `请求失败：${snippet(result.text)}` }
  const split = result.text.lastIndexOf("\n")
  const body = split < 0 ? "" : result.text.slice(0, split)
  const status = Number.parseInt(split < 0 ? result.text.trim() : result.text.slice(split + 1).trim(), 10)
  if (!Number.isFinite(status)) return { check, met: false, detail: `请求失败：${snippet(result.text)}` }
  const verdict = httpVerdict(status, body, check.expect)
  return { check, met: verdict.met, detail: verdict.detail }
}

function isRemoteCheck(check: FocusCheck): boolean {
  if (check.where === "ctrl") return false
  if (check.kind === "command" || check.kind === "file" || check.kind === "git") return true
  if (check.kind === "url") return check.where === "workspace"
  return false
}

function remoteCheckEvidence(outcome: CheckOutcome, runtime: RemoteToolRuntime): string {
  const mark = outcome.met ? "ok" : "fail"
  if (outcome.check.kind === "deploy") {
    const target = outcome.check.sha ?? outcome.check.url ?? ""
    return `${DEPLOY_EVIDENCE_PREFIX}${target} ${mark} ${outcome.detail}`.trim().slice(0, 400)
  }
  const where = ` [machine:${runtime.machineId} cwd:${runtime.cwd}]`
  return `check:${outcome.check.kind}:${mark} ${focusCheckText(outcome.check)} ${outcome.detail}${where}`.slice(0, 400)
}

export interface RemoteVerifyOptions extends CheckRunOptions {
  deployRequired?: boolean
  runtime: RemoteToolRuntime
  localVerify: (checks: readonly FocusCheck[], opts: { cwd: string; deployRequired: boolean }) => Promise<ChecksGateVerdict>
}

export async function verifyRemoteChecks(checks: readonly FocusCheck[], opts: RemoteVerifyOptions): Promise<ChecksGateVerdict> {
  if (opts.deployRequired === true && !hasDeployCheck(checks)) {
    return { passed: false, outcomes: [], evidence: [], failureSummary: NO_DEPLOY_CHECK }
  }
  const run = await loadTools(opts.runtime)
  const outcomes: CheckOutcome[] = []
  for (const check of checks) {
    if (isRemoteCheck(check)) {
      if (check.kind === "command") outcomes.push(await remoteCommandOutcome(check, opts, run))
      else if (check.kind === "file") outcomes.push(await remoteFileOutcome(check, opts, run))
      else if (check.kind === "git") outcomes.push(await remoteGitOutcome(check, opts, run))
      else outcomes.push(await remoteUrlOutcome(check, opts, run))
      continue
    }
    const local = await opts.localVerify([check], { cwd: opts.cwd, deployRequired: false })
    if (local.outcomes.length > 0) outcomes.push(...local.outcomes)
    else if (local.failureSummary !== undefined) {
      outcomes.push({ check, met: false, detail: local.failureSummary })
    }
  }
  const evidence = outcomes.map((outcome) => remoteCheckEvidence(outcome, opts.runtime))
  const failed = outcomes.filter((outcome) => !outcome.met)
  if (failed.length === 0) return { passed: true, outcomes, evidence }
  const failureSummary = `验收未通过：${failed.map((outcome) => `${focusCheckText(outcome.check)} → ${outcome.detail}`).join("；")}`
  return { passed: false, outcomes, evidence, failureSummary }
}
