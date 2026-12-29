import { spawn } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { resolveRoleRef } from "../focus/roles.ts"
import { getRemoteMachineFromDb } from "../machines/service-store.ts"
import { execSsh, shellQuote } from "../machines/ssh.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { roleMachineCwdCandidate } from "../shared/role-machines.ts"
import { TRIGGER_PRECHECK_TIMEOUT_DEFAULT_MS, TRIGGER_PRECHECK_TIMEOUT_MAX_MS } from "./model.ts"
import type { TriggerPrecheck, TriggerTemplate } from "./types.ts"

const MAX_OUTPUT_BYTES = 64 * 1024

const DETAIL_MAX = 240

const PRECHECK_SKIP_CODE = 10

export interface PrecheckOutcome {
  decision: "run" | "skip" | "error"
  durationMs: number
  reason?: string
  message?: string
  exitCode?: number | null
}

export interface PrecheckContext {
  db: MemoryDb
  ctrlRoot: string
  workspace?: string
  template: TriggerTemplate
  precheck: TriggerPrecheck
  log?: (line: string) => void
}

interface RawExecResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  outputTruncated: boolean
  spawnError?: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

function secretEnvValues(): string[] {
  const values: string[] = []
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string" || value.length < 6) continue
    if (!/(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)/iu.test(key)) continue
    values.push(value)
  }
  return values
}

export function redactPrecheckText(value: string): string {
  let text = value
  for (const secret of secretEnvValues()) {
    text = text.replace(new RegExp(escapeRegExp(secret), "gu"), "[redacted]")
  }
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,})\b/gu, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1[redacted]@")
  return text
}

export function summarizePrecheckText(value: string, max = DETAIL_MAX): string {
  const flat = redactPrecheckText(value).replace(/\s+/gu, " ").trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(1, max - 1))}…`
}

function parseJsonObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const candidates = [raw.trim()]
  const lines = raw.split(/\r?\n/gu).map((line) => line.trim()).filter((line) => line.startsWith("{") && line.endsWith("}"))
  const last = lines.at(-1)
  if (last !== undefined && last !== candidates[0]) candidates.push(last)
  for (const candidate of candidates) {
    if (candidate === "" || !candidate.startsWith("{") || !candidate.endsWith("}")) continue
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return { ok: true, value: parsed as Record<string, unknown> }
    } catch {}
  }
  return { ok: false }
}

function outputDetail(stdout: string, stderr: string): string {
  const preferred = stderr.trim() !== "" ? stderr : stdout
  return summarizePrecheckText(preferred)
}

export function parsePrecheckOutput(input: {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  outputTruncated?: boolean
}): { decision: "run" | "skip" | "error"; reason?: string; message?: string } {
  if (input.timedOut) return { decision: "error", message: "timed out" }
  if (input.exitCode === null) return { decision: "error", message: "terminated by signal" }
  if (input.exitCode === PRECHECK_SKIP_CODE) {
    const parsed = parseJsonObject(input.stdout)
    const jsonReason = parsed.ok && typeof parsed.value.reason === "string" ? summarizePrecheckText(parsed.value.reason) : ""
    const raw = summarizePrecheckText(input.stdout)
    return { decision: "skip", reason: jsonReason || raw || "precheck_skip" }
  }
  if (input.exitCode !== 0) {
    const detail = outputDetail(input.stdout, input.stderr)
    return { decision: "error", message: `exit ${input.exitCode}${detail === "" ? "" : `: ${detail}`}` }
  }
  const trimmed = input.stdout.trim()
  if (trimmed === "") return { decision: "run" }
  const parsed = parseJsonObject(input.stdout)
  if (!parsed.ok) {
    const detail = summarizePrecheckText(trimmed)
    return { decision: "error", message: `invalid precheck output (expected JSON or empty stdout): ${detail || "unreadable"}` }
  }
  const runRaw = parsed.value.run
  const skipRaw = parsed.value.skip
  if (runRaw !== undefined && typeof runRaw !== "boolean") return { decision: "error", message: "invalid precheck output: run must be a boolean" }
  if (skipRaw !== undefined && typeof skipRaw !== "boolean") return { decision: "error", message: "invalid precheck output: skip must be a boolean" }
  if (runRaw === undefined && skipRaw === undefined) {
    return { decision: "error", message: "invalid precheck output: expected run or skip boolean" }
  }
  if (runRaw !== undefined && skipRaw !== undefined && runRaw === skipRaw) {
    return { decision: "error", message: "invalid precheck output: run and skip conflict" }
  }
  const skip = skipRaw === true || runRaw === false
  if (!skip) return { decision: "run" }
  const reasonRaw = parsed.value.reason
  if (reasonRaw !== undefined && typeof reasonRaw !== "string") {
    return { decision: "error", message: "invalid precheck output: reason must be a string" }
  }
  const reason = typeof reasonRaw === "string" ? summarizePrecheckText(reasonRaw) : ""
  return { decision: "skip", reason: reason || "precheck_skip" }
}

function appendCapped(chunks: Buffer[], current: number, chunk: Buffer, cap: number): { size: number; truncated: boolean } {
  const remaining = cap - current
  if (remaining <= 0) return { size: current, truncated: true }
  if (chunk.length > remaining) {
    chunks.push(chunk.subarray(0, remaining))
    return { size: cap, truncated: true }
  }
  chunks.push(chunk)
  return { size: current + chunk.length, truncated: false }
}

function timeoutOf(precheck: TriggerPrecheck): number {
  const raw = precheck.timeoutMs ?? TRIGGER_PRECHECK_TIMEOUT_DEFAULT_MS
  return Math.min(TRIGGER_PRECHECK_TIMEOUT_MAX_MS, Math.max(100, Math.trunc(raw)))
}

function existingDir(candidate: string, workspace: string): string | undefined {
  const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(workspace, candidate)
  try {
    return existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : undefined
  } catch {
    return undefined
  }
}

function localCwdOf(ctx: PrecheckContext): string {
  const workspace = ctx.workspace?.trim() || ctx.ctrlRoot
  const explicit = ctx.template.cwd?.trim()
  if (explicit !== undefined && explicit !== "") return path.isAbsolute(explicit) ? explicit : path.resolve(workspace, explicit)
  const role = ctx.template.role === undefined ? undefined : resolveRoleRef(ctx.db, ctx.template.role)
  const derived = ctx.template.repo?.trim() || role?.workdir?.trim()
  if (derived !== undefined && derived !== "") {
    const found = existingDir(derived, workspace)
    if (found !== undefined) return found
  }
  return workspace
}

function remoteCwdOf(ctx: PrecheckContext): string | undefined {
  const role = ctx.template.role === undefined ? undefined : resolveRoleRef(ctx.db, ctx.template.role)
  return ctx.template.cwd?.trim() || roleMachineCwdCandidate(role?.workdir, ctx.template.repo?.trim())
}

function runLocalExec(command: string, cwd: string, timeoutMs: number): Promise<RawExecResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("bash", ["-lc", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: false, spawnError: error instanceof Error ? error.message : String(error) })
      return
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let settled = false
    const finish = (result: RawExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const killTree = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        try { child.kill("SIGKILL") } catch {}
      }
    }
    const timer = setTimeout(() => {
      killTree()
      finish({ exitCode: null, signal: null, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), timedOut: true, outputTruncated: truncated })
    }, timeoutMs)
    child.stdout?.on("data", (chunk: Buffer) => {
      const kept = appendCapped(stdout, stdoutBytes, chunk, MAX_OUTPUT_BYTES)
      stdoutBytes = kept.size
      if (kept.truncated) truncated = true
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      const kept = appendCapped(stderr, stderrBytes, chunk, MAX_OUTPUT_BYTES)
      stderrBytes = kept.size
      if (kept.truncated) truncated = true
    })
    child.once("error", (error) => {
      finish({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: truncated, spawnError: error.message })
    })
    child.once("close", (code, signal) => {
      finish({ exitCode: code, signal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), timedOut: false, outputTruncated: truncated })
    })
  })
}

async function runRemoteExec(ctx: PrecheckContext, command: string, timeoutMs: number): Promise<RawExecResult> {
  const machineRef = ctx.template.machine
  if (machineRef === undefined || machineRef === "local" || machineRef === "本机") {
    return { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: false, spawnError: "remote machine is missing" }
  }
  const machine = getRemoteMachineFromDb(ctx.db, machineRef)
  if (machine === undefined) {
    return { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: false, spawnError: `machine not found: ${machineRef}` }
  }
  const cwd = remoteCwdOf(ctx)
  if (cwd === undefined || cwd === "") {
    return { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: false, spawnError: "remote precheck requires cwd or role workdir/repo" }
  }
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000))
  const inner = `sh -lc ${shellQuote(command)}`
  const wrapped = `if command -v timeout >/dev/null 2>&1; then timeout -k 1 ${timeoutSec}s ${inner}; else ${inner}; fi`
  const remoteCommand = `cd -- ${shellQuote(cwd)} && exec sh -c ${shellQuote(wrapped)}`
  try {
    const result = await execSsh(machine, ctx.ctrlRoot, remoteCommand, {
      timeoutMs: timeoutMs + 1500,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    })
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
      timedOut: result.timedOut,
      outputTruncated: result.outputTruncated,
    }
  } catch (error) {
    return { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, outputTruncated: false, spawnError: error instanceof Error ? error.message : String(error) }
  }
}

export async function executeTriggerPrecheck(ctx: PrecheckContext): Promise<PrecheckOutcome> {
  const started = Date.now()
  const timeoutMs = timeoutOf(ctx.precheck)
  const remote = ctx.template.machine !== undefined && ctx.template.machine !== "local" && ctx.template.machine !== "本机"
  const raw = remote
    ? await runRemoteExec(ctx, ctx.precheck.command, timeoutMs)
    : await runLocalExec(ctx.precheck.command, localCwdOf(ctx), timeoutMs)
  const durationMs = Math.max(0, Date.now() - started)
  if (raw.spawnError !== undefined) {
    return { decision: "error", durationMs, message: `failed to start: ${summarizePrecheckText(raw.spawnError)}` }
  }
  const parsed = parsePrecheckOutput({
    exitCode: raw.exitCode,
    stdout: raw.stdout,
    stderr: raw.stderr,
    timedOut: raw.timedOut || (raw.exitCode === 124 && durationMs >= timeoutMs - 100),
    outputTruncated: raw.outputTruncated,
  })
  if (parsed.decision === "error") {
    const base = parsed.message === "timed out" ? `timed out after ${timeoutMs}ms` : parsed.message ?? "unknown error"
    return { decision: "error", durationMs, message: base, exitCode: raw.exitCode }
  }
  if (parsed.decision === "skip") {
    return { decision: "skip", durationMs, reason: parsed.reason ?? "precheck_skip", exitCode: raw.exitCode }
  }
  return { decision: "run", durationMs, exitCode: raw.exitCode }
}

export function formatPrecheckSkipReason(reason: string): string {
  const clean = summarizePrecheckText(reason)
  return clean === "" ? "precheck" : `precheck: ${clean}`
}

export function formatPrecheckFailure(message: string): string {
  return `precheck failed: ${summarizePrecheckText(message)}`
}

export function formatPrecheckWarning(message: string): string {
  return `precheck_warning: precheck failed: ${summarizePrecheckText(message)}`
}
