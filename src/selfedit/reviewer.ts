import { parseNameStatus } from "./apply.ts"
import { gitDiff, gitDiffNameStatus, gitDiffStat } from "./git.ts"
import { errorMessage } from "../shared/strings.ts"

export const REVIEW_VERDICTS = ["PASS", "REQUEST_CHANGES"] as const

export type ReviewVerdictName = (typeof REVIEW_VERDICTS)[number]

export const REVIEW_TIMEOUT_MS = 180_000

export const MAX_REVIEW_DIFF_CHARS = 12_000

export const MAX_REVIEW_DIFFSTAT_CHARS = 2_000

export const MAX_REVIEW_FILES = 40

export const MAX_REVIEW_BLOCKERS = 20

export const MAX_REVIEW_CANDIDATES = 64

export const MAX_REVIEW_JSON_CHARS = 65_536

export const REVIEWER_ROLE = "reviewer"

export interface ReviewBlocker {
  severity: "P0" | "P1"
  file: string
  reason: string
}

export interface ParsedReview {
  ok: boolean
  verdict?: ReviewVerdictName
  summary?: string
  blockers?: ReviewBlocker[]
  reason?: string
}

export interface ReviewProposal {
  id: string
  branch: string
  base?: string
  tier?: number
}

export interface ReviewerPromptInput {
  proposal: ReviewProposal
  diffstat?: string
  diff?: string
  files?: readonly string[]
}

export interface ReviewerDispatchInput {
  prompt: string
  cwd: string
  role: "reviewer"
}

export interface ReviewerDispatchResult {
  ok: boolean
  output: string
  id?: string
}

export interface ReviewerJobResult {
  ok: boolean
  output: string
  reason?: string
}

export interface ProposalReviewerDeps {
  dispatch: (input: ReviewerDispatchInput) => Promise<ReviewerDispatchResult> | ReviewerDispatchResult
  awaitJob?: (id: string, timeoutMs: number) => Promise<ReviewerJobResult>
  prepareCwd?: (proposal: ReviewProposal) => Promise<{ cwd: string; cleanup: () => Promise<void> | void }>
  cwd?: string
  timeoutMs?: number
}

export interface ProposalDiff {
  ok: boolean
  diffstat: string
  diff: string
  files: string[]
  error?: string
}

export interface ReviewRequest {
  proposal: ReviewProposal
  entries?: ReadonlyArray<{ from: string; to: string }>
  tier?: number
}

export interface ReviewOutcome {
  ok: boolean
  reason?: string
  verdict?: ReviewVerdictName
  blockers?: ReviewBlocker[]
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, Math.max(0, max))
  return `${text.slice(0, max - 1)}…`
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function jsonObjects(text: string): string[] {
  const found: string[] = []
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length && index - start <= MAX_REVIEW_JSON_CHARS; index += 1) {
      const char = text[index]
      if (escaped) {
        escaped = false
        continue
      }
      if (inString) {
        if (char === "\\") escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === "{") depth += 1
      else if (char === "}") {
        depth -= 1
        if (depth === 0) {
          found.push(text.slice(start, index + 1))
          if (found.length > MAX_REVIEW_CANDIDATES) found.shift()
          start = index
          break
        }
      }
    }
  }
  return found
}

function parseBlockers(raw: unknown): ReviewBlocker[] | string {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return "blockers must be an array"
  if (raw.length > MAX_REVIEW_BLOCKERS) return `blockers has ${raw.length} entries (max ${MAX_REVIEW_BLOCKERS})`
  const blockers: ReviewBlocker[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) return "every blocker must be an object"
    const severity = record.severity
    if (severity !== "P0" && severity !== "P1") return `blocker severity must be P0 or P1, got ${String(severity)}`
    const file = typeof record.file === "string" ? record.file.trim() : ""
    if (file === "") return "every blocker needs a file"
    const reason = typeof record.reason === "string" ? record.reason.trim() : ""
    if (reason === "") return "every blocker needs a reason"
    blockers.push({ severity, file, reason })
  }
  return blockers
}

function verdictOf(record: JsonRecord): ParsedReview | string {
  const verdict = record.verdict
  if (verdict !== "PASS" && verdict !== "REQUEST_CHANGES") {
    return `verdict must be PASS or REQUEST_CHANGES, got ${String(verdict)}`
  }
  const summary = typeof record.summary === "string" ? collapse(record.summary) : ""
  const blockers = parseBlockers(record.blockers)
  if (typeof blockers === "string") return blockers
  if (blockers.length > 0) {
    const listed = blockers.map((blocker) => `${blocker.severity} ${blocker.file}: ${blocker.reason}`).join("; ")
    return {
      ok: false,
      verdict: "REQUEST_CHANGES",
      ...(summary === "" ? {} : { summary }),
      blockers,
      reason: clip(`the reviewer listed ${blockers.length} blocker(s): ${listed}`, 1_200),
    }
  }
  if (verdict === "REQUEST_CHANGES") {
    return {
      ok: false,
      verdict,
      ...(summary === "" ? {} : { summary }),
      reason: summary === "" ? "the reviewer requested changes without a summary" : summary,
    }
  }
  return { ok: true, verdict, blockers: [], ...(summary === "" ? {} : { summary }) }
}

export function parseReviewVerdict(raw: string): ParsedReview {
  const text = typeof raw === "string" ? raw : ""
  if (text.trim() === "") return { ok: false, reason: "the reviewer returned no output" }
  let pass: ParsedReview | undefined
  let refusal: ParsedReview | undefined
  let failure: string | undefined
  for (const candidate of jsonObjects(text)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    const record = asRecord(parsed)
    if (record === undefined || !("verdict" in record)) continue
    const verdict = verdictOf(record)
    if (typeof verdict === "string") {
      failure = verdict
      continue
    }
    if (verdict.ok) pass = verdict
    else if (refusal === undefined) refusal = verdict
  }
  if (failure !== undefined) return { ok: false, reason: `malformed reviewer verdict: ${failure}` }
  if (refusal !== undefined) return refusal
  if (pass !== undefined) return pass
  return { ok: false, reason: "the reviewer did not return a structured verdict" }
}

export function buildReviewerPrompt(input: ReviewerPromptInput): string {
  const proposal = input.proposal
  const stat = clip((input.diffstat ?? "").trim(), MAX_REVIEW_DIFFSTAT_CHARS)
  const patch = clip((input.diff ?? "").trim(), MAX_REVIEW_DIFF_CHARS)
  const files = [...(input.files ?? [])].filter((entry) => entry.trim() !== "").slice(0, MAX_REVIEW_FILES)
  const lines = [
    "你是独立 reviewer，只读审查一个待合入的 self-edit 提案，不要修改任何文件。",
    `提案: ${proposal.id}`,
    `分支: ${proposal.branch}`,
    `基线: ${proposal.base ?? "(unknown)"}`,
    `自治档位: tier ${proposal.tier === undefined ? "(unknown)" : proposal.tier}`,
    "",
    "改动文件:",
    ...(files.length === 0 ? ["(no file list)"] : files.map((file) => `- ${file}`)),
    "",
    "diffstat:",
    stat === "" ? "(empty)" : stat,
    "",
    `diff（已截断到 ${MAX_REVIEW_DIFF_CHARS} 字符）:`,
    patch === "" ? "(empty)" : patch,
    "",
    "审查清单:",
    "① 是否删弱、跳过或放宽测试断言来凑绿；",
    "② 是否越界触碰受保护门禁（src/selfedit/**、.pi/**、scripts/experience.mjs、src/jobs/runner.ts 等），" +
      "是否引入 import 循环或注释，是否新增或删除 .md；",
    "③ 是否引入同步阻塞、竞态、句柄泄漏或状态机违背（状态、超时、重试、去重）。",
    "",
    "只输出一个 JSON 对象，前后不要有其他文字：",
    '{"verdict":"PASS"|"REQUEST_CHANGES","summary":"一句话结论",' +
      '"blockers":[{"severity":"P0"|"P1","file":"path/to/file.ts","reason":"为什么阻塞"}]}',
    "PASS 时 blockers 必须是空数组；任何 P0/P1 阻塞项都要写进 blockers 并把 verdict 写成 REQUEST_CHANGES。",
  ]
  return lines.join("\n")
}

export async function collectProposalDiff(repo: string, proposal: ReviewProposal): Promise<ProposalDiff> {
  const base = proposal.base ?? "main"
  const branch = proposal.branch
  const [stat, patch, listing] = await Promise.all([
    gitDiffStat(repo, base, branch),
    gitDiff(repo, base, branch),
    gitDiffNameStatus(repo, base, branch),
  ])
  if (!stat.ok || !patch.ok || !listing.ok) {
    const detail = [!stat.ok ? stat.stderr : "", !patch.ok ? patch.stderr : "", !listing.ok ? listing.stderr : ""]
      .map((item) => item.trim())
      .filter((item) => item !== "")
      .join("; ")
    return { ok: false, diffstat: "", diff: "", files: [], error: detail || `git diff failed for ${branch}` }
  }
  const files = parseNameStatus(listing.stdout).map((entry) => entry.to)
  return {
    ok: true,
    diffstat: stat.stdout.trim(),
    diff: patch.stdout.trim(),
    files,
  }
}

function assistantText(message: JsonRecord): string {
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) {
    const single = asRecord(content)
    return single !== undefined && typeof single.text === "string" ? single.text : ""
  }
  const parts: string[] = []
  for (const part of content) {
    const record = asRecord(part)
    if (record !== undefined && typeof record.text === "string") parts.push(record.text)
    else if (typeof part === "string") parts.push(part)
  }
  return parts.join("\n")
}

export function reviewerTextFromLog(raw: string): string {
  const chunks: string[] = []
  let sawJsonEvent = false
  for (const line of raw.split("\n")) {
    const text = line.trim()
    if (!text.startsWith("{")) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      continue
    }
    const event = asRecord(parsed)
    if (event === undefined) continue
    if (typeof event.type === "string") sawJsonEvent = true
    if (event.type !== "message_end") continue
    const message = asRecord(event.message)
    if (message === undefined || message.role !== "assistant") continue
    const body = assistantText(message).trim()
    if (body !== "") chunks.push(body)
  }
  if (chunks.length === 0) return sawJsonEvent ? "" : raw
  return chunks.join("\n")
}

export function createProposalReviewer(
  deps: ProposalReviewerDeps,
): (input: ReviewRequest) => Promise<ReviewOutcome> {
  const timeoutMs =
    typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : REVIEW_TIMEOUT_MS
  return async (input: ReviewRequest): Promise<ReviewOutcome> => {
    const cwd = deps.cwd
    if (cwd === undefined || cwd.trim() === "") return { ok: false, reason: "no repository to review" }
    if (deps.awaitJob === undefined) {
      return { ok: false, reason: "no reviewer job waiter is wired" }
    }
    let prepared: { cwd: string; cleanup: () => Promise<void> | void } | undefined
    try {
      const diff = await collectProposalDiff(cwd, input.proposal)
      const files = diff.files.length > 0 ? diff.files : (input.entries ?? []).map((entry) => entry.to)
      const tier = input.tier ?? input.proposal.tier
      const prompt = buildReviewerPrompt({
        proposal: { ...input.proposal, ...(tier === undefined ? {} : { tier }) },
        diffstat: diff.diffstat,
        diff: diff.diff,
        files,
      })
      if (deps.prepareCwd !== undefined) prepared = await deps.prepareCwd(input.proposal)
      const workCwd = prepared?.cwd ?? cwd
      const dispatched = await deps.dispatch({ prompt, cwd: workCwd, role: REVIEWER_ROLE })
      if (!dispatched.ok || dispatched.id === undefined) {
        return { ok: false, reason: `the reviewer worker did not start: ${dispatched.output}` }
      }
      const settled = await deps.awaitJob(dispatched.id, timeoutMs)
      if (!settled.ok) {
        return { ok: false, reason: settled.reason ?? `the reviewer job ${dispatched.id} did not finish` }
      }
      const parsed = parseReviewVerdict(reviewerTextFromLog(settled.output))
      const reason = parsed.reason ?? parsed.summary
      return {
        ok: parsed.ok,
        ...(parsed.verdict === undefined ? {} : { verdict: parsed.verdict }),
        ...(parsed.blockers === undefined ? {} : { blockers: parsed.blockers }),
        ...(reason === undefined || reason === "" ? {} : { reason }),
      }
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    } finally {
      if (prepared !== undefined) {
        try {
          await prepared.cleanup()
        } catch {

        }
      }
    }
  }
}

export function blockerText(blockers: readonly ReviewBlocker[]): string {
  return blockers.map((blocker) => `${blocker.severity} ${blocker.file}: ${blocker.reason}`).join("; ")
}
