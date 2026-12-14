import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NO_CHANGES_ERROR, reasonFor, testsGreen } from "../memory/proposals.ts"
import type { Proposal, ProposalReason, ProposalStatus, ProposalTests } from "../memory/proposals.ts"
import { EXPERIENCE_URL_ENV, readAutoApplyConfig } from "../server/auto-apply.ts"
import { clip, errorMessage } from "../shared/strings.ts"
import { git, gitRevParse, runCommand } from "./git.ts"
import type { ReviewBlocker } from "./reviewer.ts"
import {
  DEFAULT_MAX_DEV_SLOTS,
  EXPERIENCE_SCRIPT,
  EXPERIENCE_TIMEOUT_MS,
  FAILED_TESTS_HEADER,
  FAILED_TESTS_TAIL_HEADER,
  FAILED_TESTS_UNKNOWN,
  MAX_FAILED_TEST_DETAIL_LINES,
  MAX_FAILED_TEST_LINES,
  MAX_TEST_OUTPUT_CHARS,
  TIMEOUT_EXIT_CODES,
  TIMEOUT_SIGNALS,
  VERIFY_SLOTS,
} from "./gate-types.ts"
import type { ExperienceRun, SelfEditExit } from "./gate-types.ts"

export { EXPERIENCE_URL_ENV, readAutoApplyConfig }

const TAP_NOT_OK = /^\s*not ok\b/

const TAP_DETAIL_KEY = /^([A-Za-z_]+):/

const TAP_DETAIL_NAMES = ["error", "expected", "actual", "operator", "code", "name", "failureType", "location", "diff"]

const TAP_FAIL_COUNT = /^# fail \d/

const TS_ERROR = /error TS\d+/

function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return a === b
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function waitedSeconds(ms: number): string {
  return (Math.round(ms / 100) / 10).toFixed(1)
}

function jobFailure(exit: SelfEditExit): string | undefined {
  if (typeof exit.signal === "string" && exit.signal !== "") return `worker exited on signal ${exit.signal}`
  if (typeof exit.code === "number" && exit.code !== 0) return `worker exited with code ${exit.code}`
  return undefined
}

function checkpointSubject(proposal: Proposal): string {
  const summary = (proposal.summary ?? "").split("\n")[0]?.trim() ?? ""
  if (summary !== "") return summary.slice(0, 120)
  const task = proposal.task.split("\n")[0]?.trim() ?? ""
  return task === "" ? proposal.id : task.slice(0, 120)
}

function fourGreen(tests: ProposalTests | undefined): boolean {
  return VERIFY_SLOTS.every((slot) => tests?.[slot]?.ok === true)
}

function killedBySignal(exitCode: number | undefined, exitSignal: string | undefined): boolean {
  if (exitCode !== undefined && TIMEOUT_EXIT_CODES.includes(exitCode)) return true
  const signal = (exitSignal ?? "").trim().toUpperCase()
  return TIMEOUT_SIGNALS.includes(signal)
}

function timedOutGreen(input: {
  tests: ProposalTests | undefined
  changed: boolean
  exitCode: number | undefined
  exitSignal: string | undefined
}): boolean {
  return killedBySignal(input.exitCode, input.exitSignal) && input.changed && fourGreen(input.tests)
}

type TreeState = "identical" | "different" | "unknown"

interface TreeCheck {
  ref: string
  state: TreeState
  sha?: string
  detail?: string
}

interface DuplicateTree {
  ref: string
  sha: string
}

function diffExitState(result: { ok: boolean; code: number | null; timedOut: boolean }): TreeState {
  if (result.ok) return "identical"
  if (!result.timedOut && result.code === 1) return "different"
  return "unknown"
}

async function compareTree(repo: string, ref: string, branch: string): Promise<TreeCheck> {
  const sha = await gitRevParse(repo, ref)
  if (sha === undefined) return { ref, state: "unknown", detail: `cannot resolve ${ref}` }
  const branchSha = await gitRevParse(repo, branch)
  if (branchSha === undefined) return { ref, sha, state: "unknown", detail: `cannot resolve ${branch}` }
  const result = await git(repo, ["diff", "--quiet", sha, branchSha])
  const state = diffExitState(result)
  if (state !== "unknown") return { ref, sha, state }
  const detail = result.stderr.trim() === ""
    ? `git diff --quiet ${ref} ${branch} exited with ${result.code ?? result.signal ?? "unknown"}`
    : clip(result.stderr)
  return { ref, sha, state, detail }
}

interface SettleOutcomeInput {
  tests: ProposalTests | undefined
  changed: boolean
  diffstat?: string
  duplicateTree?: DuplicateTree
  jobError: string | undefined
  branchError: string | undefined
  commitError: string | undefined
  timedOut: boolean
  exitCode: number | undefined
  exitSignal: string | undefined
  manual?: boolean
}

interface SettleOutcome {
  status: ProposalStatus
  reason: ProposalReason
  error: string
  timedOutGreen: boolean
}

function settleOutcome(input: SettleOutcomeInput): SettleOutcome {
  const green = testsGreen(input.tests)
  const noDiff = input.diffstat !== undefined && input.diffstat.trim() === ""
  const duplicate = noDiff ? undefined : input.duplicateTree
  const changed = noDiff || duplicate !== undefined ? false : input.changed
  const greenAfterTimeout = timedOutGreen({
    tests: input.tests,
    changed,
    exitCode: input.exitCode,
    exitSignal: input.exitSignal,
  })
  const jobError = greenAfterTimeout ? undefined : input.jobError
  const noChangeError = noDiff
    ? NO_CHANGES_ERROR
    : duplicate !== undefined
      ? duplicateTreeError(duplicate)
      : changed
        ? undefined
        : NO_CHANGES_ERROR
  const error = [input.branchError, jobError, input.commitError, noChangeError]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("; ")
  if (input.manual === true && green && changed) {
    return { status: "open", reason: "manual", error, timedOutGreen: false }
  }
  if (greenAfterTimeout) return { status: "open", reason: "timeout_green", error, timedOutGreen: true }
  const failure: "ok" | "timeout" | "worker_failed" = input.timedOut
    ? "timeout"
    : input.jobError !== undefined || input.branchError !== undefined || input.commitError !== undefined
      ? "worker_failed"
      : "ok"
  const reason = noDiff || duplicate !== undefined ? "no_changes" : reasonFor({ green, changed, failure })
  const status: ProposalStatus = green && changed && error === "" ? "open" : "failed"
  return { status, reason, error, timedOutGreen: false }
}

function duplicateTreeError(tree: DuplicateTree): string {
  return `duplicate: the branch tree is identical to ${tree.ref} at ${tree.sha} — the change is already there, so nothing would be merged`
}

async function runExperience(repoRoot: string): Promise<ExperienceRun> {
  const url = (process.env[EXPERIENCE_URL_ENV] ?? "").trim()
  if (url === "") return { ok: false, reason: `set ${EXPERIENCE_URL_ENV} to run the experience script before an auto-merge` }
  let out: string
  try {
    out = mkdtempSync(join(tmpdir(), "ctrl-auto-apply-"))
  } catch (error) {
    return { ok: false, reason: `could not create the experience output dir: ${errorMessage(error)}` }
  }
  try {
    const result = await runCommand(process.execPath, [join(repoRoot, EXPERIENCE_SCRIPT), "--url", url, "--out", out], {
      cwd: repoRoot,
      timeoutMs: EXPERIENCE_TIMEOUT_MS,
    })
    const output = [result.stdout, result.stderr]
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join("\n")
    if (!result.ok) {
      const detail = output === "" ? `exit ${result.code ?? result.signal ?? "unknown"}` : output
      return { ok: false, reason: clip(detail, 300) }
    }
    const failing = experienceFailing(output)
    if (failing === undefined) return { ok: false, reason: `no failing count in: ${clip(output, 300)}` }
    if (failing > 0) return { ok: false, reason: `${failing} failing — ${clip(output, 300)}` }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  } finally {
    try {
      rmSync(out, { recursive: true, force: true })
    } catch {}
  }
}

function experienceFailing(output: string): number | undefined {
  const match = /(\d+)\s+failing/.exec(output)
  if (match === null) return undefined
  const value = Number.parseInt(match[1] as string, 10)
  return Number.isFinite(value) ? value : undefined
}

function tailChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

function failureRecord(output: string, max: number = MAX_TEST_OUTPUT_CHARS): string {
  const failed = failedTestLines(output)
  const head = failed.length === 0 ? FAILED_TESTS_UNKNOWN : failed.join("\n")
  return `${FAILED_TESTS_HEADER}\n${head}\n\n${FAILED_TESTS_TAIL_HEADER}\n${tailChars(output, max)}`
}

function failedTestLines(output: string): string[] {
  const lines = output.split("\n")
  const tap = tapFailures(lines)
  if (tap.length > 0) return withFailCount(tap, lines)
  const typecheck = typecheckErrors(lines)
  return typecheck.length === 0 ? [] : withFailCount(typecheck, lines)
}

function tapFailures(lines: string[]): string[] {
  const found: string[] = []
  let seen = 0
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? ""
    if (!TAP_NOT_OK.test(raw)) continue
    if (seen >= MAX_FAILED_TEST_LINES) break
    seen += 1
    found.push(raw.trimEnd())
    found.push(...tapDetail(lines, index + 1, raw.length - raw.trimStart().length))
  }
  return found
}

function tapDetail(lines: string[], start: number, baseIndent: number): string[] {
  const detail: string[] = []
  let keyIndent = -1
  for (let index = start; index < lines.length && detail.length < MAX_FAILED_TEST_DETAIL_LINES; index += 1) {
    const raw = lines[index] ?? ""
    const flat = raw.trim()
    if (flat === "") continue
    const indent = raw.length - raw.trimStart().length
    if (indent <= baseIndent || flat === "...") break
    if (flat === "---") continue
    const key = TAP_DETAIL_KEY.exec(flat)
    if (key !== null && (keyIndent < 0 || indent <= keyIndent)) {
      const name = key[1] as string
      if (!TAP_DETAIL_NAMES.includes(name)) {
        keyIndent = -1
        continue
      }
      detail.push(`  ${flat}`)
      keyIndent = indent
      continue
    }
    if (keyIndent >= 0 && indent > keyIndent) detail.push(`    ${flat}`)
  }
  return detail
}

function typecheckErrors(lines: string[]): string[] {
  return lines
    .filter((line) => TS_ERROR.test(line))
    .slice(0, MAX_FAILED_TEST_LINES)
    .map((line) => line.trimEnd())
}

function withFailCount(found: string[], lines: string[]): string[] {
  let count: string | undefined
  for (const line of lines) {
    const flat = line.trim()
    if (TAP_FAIL_COUNT.test(flat)) count = flat
  }
  if (count === undefined || found.includes(count)) return found
  return [...found, count]
}

function blockerJson(blockers: readonly ReviewBlocker[]): string {
  try {
    return clip(JSON.stringify(blockers), 4_000)
  } catch {
    return "[]"
  }
}

function devSlotCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return DEFAULT_MAX_DEV_SLOTS
  return Math.floor(value)
}

export {
  blockerJson,
  checkpointSubject,
  compareTree,
  devSlotCount,
  diffExitState,
  duplicateTreeError,
  experienceFailing,
  failedTestLines,
  failureRecord,
  fourGreen,
  jobFailure,
  killedBySignal,
  runExperience,
  sameDirectory,
  settleOutcome,
  sleep,
  tailChars,
  timedOutGreen,
  waitedSeconds,
}

export type { DuplicateTree, SettleOutcome, SettleOutcomeInput, TreeCheck, TreeState }
