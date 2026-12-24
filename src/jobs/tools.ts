import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { DISPATCH_TICKET_SOURCES, MAX_FOCUS_LIMIT, getFocus, listFocus } from "../memory/focus.ts"
import { formatDuration } from "../util/duration.ts"
import type { JobRunner } from "./runner.ts"
import {
  DEFAULT_STATUS_LIST,
  DEFAULT_TAIL_LINES,
  MAX_OUTPUT_CHARS,
  listJobs,
  readJob,
  readJobLog,
  readJobMeta,
} from "./store.ts"
import type { JobState, JobView } from "./store.ts"
import { formatJobUsage } from "./usage.ts"
import { renderStream } from "./stream.ts"
import { repoAlertText, stripRepoAlertLines } from "./repo-ledger.ts"
import { errorMessage } from "../shared/strings.ts"
import { formatBatchSummary, parseStringBatch, runBoundedBatch } from "../shared/tool-batch.ts"

const JOB_STATUS_TIMEOUT_MS = 130_000

const RUNNING_TAIL_LINES = 12

export const JOB_STATUS_BATCH_LIMIT = 16

export const JOB_STOP_BATCH_LIMIT = 16

interface JobToolsOptions {
  runner: JobRunner
  agentHome: string
  db?: DatabaseSync
}

interface JobFocusLine {
  id: string
  title?: string
}

interface FocusAttribution {
  focusId?: string
  note?: string
  error?: string
}

type FocusTool = "self_edit"

interface FocusWords {
  unknown: (id: string) => string
  noDoing: string
  manyDoing: (count: number, listed: string) => string
}

const FOCUS_WORDS: Record<FocusTool, FocusWords> = {
  self_edit: {
    unknown: (id) => `self_edit focus does not exist: ${id} — check the focus ids on the focus panel`,
    noDoing:
      "self_edit needs a focus: no item is doing right now — open a ticket for this change and set it to " +
      "doing first, then call self_edit again; or pass focus to say which piece of work this edit belongs to",
    manyDoing: (count, listed) =>
      `self_edit needs an explicit focus: ${count} items are doing (${listed}) — ` +
      "pass focus to say which piece of work this edit belongs to",
  },
}

function isAutoDispatchTicketSource(source: string | undefined): boolean {
  if (source === undefined) return false
  return (DISPATCH_TICKET_SOURCES as readonly string[]).includes(source)
}

export const SELF_EDIT_FOCUS_REFUSAL = { refuseAmbiguous: true, tool: "self_edit" } as const

export function resolveDelegateFocus(
  db: DatabaseSync | undefined,
  requested: string,
  opts: { refuseAmbiguous?: boolean; tool?: FocusTool } = {},
): FocusAttribution {
  const words = FOCUS_WORDS[opts.tool ?? "self_edit"]
  if (requested !== "") {
    if (db === undefined) return { error: `cannot check focus ${requested}: the memory database is unavailable` }
    if (getFocus(db, requested) === undefined) {
      return { error: words.unknown(requested) }
    }
    return { focusId: requested }
  }
  if (db === undefined) return {}
  const doing = listFocus(db, { limit: MAX_FOCUS_LIMIT }).filter(
    (item) => item.state === "doing" && !isAutoDispatchTicketSource(item.source),
  )
  if (doing.length === 0) {
    if (opts.refuseAmbiguous !== true) return {}
    return { error: words.noDoing }
  }
  if (doing.length > 1) {
    if (opts.refuseAmbiguous !== true) return {}
    const listed = doing.map((item) => `${item.id} (${oneLine(item.title ?? item.text, 60)})`).join(", ")
    return { error: words.manyDoing(doing.length, listed) }
  }
  const only = doing[0]
  if (only === undefined) return {}
  return { focusId: only.id, note: `按唯一 doing 项归因到 ${only.id}` }
}

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

async function guard(run: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await run()
  } catch (error) {
    return { ok: false, output: errorMessage(error) }
  }
}

export function formatElapsed(ms: number): string {
  return formatDuration(ms, "spaced")
}

function formatExit(job: JobView): string | undefined {
  if (typeof job.code === "number") return `exit: ${job.code}`
  if (typeof job.signal === "string" && job.signal !== "") return `exit: signal ${job.signal}`
  if (job.state === "killed") return "exit: signal"
  return undefined
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function clipChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

const STATE_HINTS: Partial<Record<JobState, string>> = {
  lost: "the worker is gone and never recorded an exit — ctrl restarted while it ran",
  queued: "waiting for a free worker slot — it starts by itself when one exits",
  running: "still working; poll again with job_status",
  killed: "the worker was stopped",
}

export function renderJobStatus(
  agentHome: string,
  job: JobView,
  opts: { lines?: number; full?: boolean; queue?: { position: number; total: number }; focus?: JobFocusLine } = {},
): string {
  const exit = formatExit(job)
  const header = [
    `job ${job.id}`,
    `state: ${job.state}${exit !== undefined ? `  ${exit}` : ""}  elapsed: ${formatElapsed(job.elapsedMs)}`,
    `cwd: ${job.cwd}  model: ${job.model || "inherit"}  thinking: ${job.thinking || "inherit"}`,
    `task: ${oneLine(job.task, 200)}`,
  ]
  const focus = opts.focus
  if (focus !== undefined) {
    const title = focus.title === undefined || focus.title === "" ? "" : ` — ${focus.title}`
    header.push(`focus: ${focus.id}${title}`)
  }
  if (job.state === "queued" && opts.queue !== undefined) {
    header.push(`queue: #${opts.queue.position}/${opts.queue.total}`)
  }
  if (typeof job.branch === "string" && job.branch !== "") header.push(`branch: ${job.branch}`)
  if (typeof job.worktree === "string" && job.worktree !== "") header.push(`worktree: ${job.worktree}`)
  if (typeof job.orphanReason === "string" && job.orphanReason !== "") header.push(`orphan: ${job.orphanReason}`)
  if (job.usage !== undefined) header.push(`usage: ${formatJobUsage(job.usage)}`)
  const hint = STATE_HINTS[job.state]
  if (hint !== undefined) header.push(`note: ${hint}`)
  const alert = repoAlertText(job)
  const heading = alert === "" ? header.join("\n") : `${header.join("\n")}\n${alert}`

  const log = readJobLog(agentHome, job.id, { lines: 0 })
  const full = opts.full === true
  const rendered = stripRepoAlertLines(
    renderStream(log.text, { maxLines: full ? 0 : (opts.lines ?? DEFAULT_TAIL_LINES) }).trimEnd(),
    job,
  ).trimEnd()
  const clipped = full ? clipChars(rendered, MAX_OUTPUT_CHARS) : rendered
  const body = clipped === "" ? "(no output yet)" : clipped
  const truncation = full && clipped.length < rendered.length
    ? `\n(truncated to the last ${MAX_OUTPUT_CHARS} characters — ask for lines=N to page the tail)`
    : ""
  return `${heading}\n\n${body}${truncation}`
}

function listJobLines(deps: JobToolsOptions, jobs: readonly JobView[]): string[] {
  const total = deps.runner.queueSize()
  return jobs.map((job) => {
    const position = job.state === "queued" ? deps.runner.queuePosition(job.id) : undefined
    const queue = position === undefined ? "" : `  queue #${position}/${total}`
    return `${job.id}  ${job.state.padEnd(7)}  ${formatElapsed(job.elapsedMs).padStart(8)}${queue}  ${oneLine(job.task, 60)}`
  })
}

function renderJobStatusById(
  deps: JobToolsOptions,
  id: string,
  opts: { lines?: number; full: boolean },
): string | undefined {
  const job = readJob(deps.agentHome, id)
  if (job === undefined) return undefined
  const { runner, agentHome, db } = deps
  const position = job.state === "queued" ? runner.queuePosition(job.id) : undefined
  const queue = position === undefined ? {} : { queue: { position, total: runner.queueSize() } }
  const focusId = readJobMeta(agentHome, job.id)?.focusId
  const focusItem = focusId === undefined || db === undefined ? undefined : getFocus(db, focusId)
  const focus =
    focusId === undefined
      ? {}
      : { focus: { id: focusId, ...(focusItem?.title === undefined ? {} : { title: focusItem.title }) } }
  if (job.state === "running") {
    return renderJobStatus(agentHome, job, { lines: RUNNING_TAIL_LINES, ...queue, ...focus })
  }
  return renderJobStatus(agentHome, job, {
    ...(opts.lines !== undefined ? { lines: opts.lines } : {}),
    full: opts.full,
    ...queue,
    ...focus,
  })
}

async function executeJobStatusBatch(
  deps: JobToolsOptions,
  ids: readonly string[],
  opts: { lines?: number; full: boolean },
): Promise<ToolResult> {
  const outcomes = await runBoundedBatch(ids, 4, async (id) => {
    const output = renderJobStatusById(deps, id, opts)
    if (output === undefined) throw new Error(`no such job: ${id}`)
    return output
  })
  const lines: string[] = []
  let succeeded = 0
  outcomes.forEach((outcome, index) => {
    const id = ids[index] ?? ""
    if (!outcome.ok) {
      lines.push(`#${index + 1} ${id} failed: ${errorMessage(outcome.error)}`)
      return
    }
    succeeded += 1
    lines.push(`#${index + 1} ${id}\n${outcome.value}`)
  })
  return { ok: succeeded > 0, output: formatBatchSummary("job_status", ids.length, succeeded, lines) }
}

async function executeJobStatus(deps: JobToolsOptions, args: Record<string, unknown>): Promise<ToolResult> {
  if (args.lines !== undefined && args.lines !== null) {
    if (typeof args.lines !== "number" || !Number.isFinite(args.lines) || !Number.isInteger(args.lines) || args.lines < 1) {
      return {
        ok: false,
        output:
          `job_status: lines 当前 ${JSON.stringify(args.lines)}，必须是 ≥1 的整数` +
          `（got ${JSON.stringify(args.lines)}, min 1）；默认 ${DEFAULT_TAIL_LINES}，请传 1 或更大的整数`,
      }
    }
  }
  const lines = typeof args.lines === "number" ? args.lines : undefined
  const full = args.full === true
  const parsed = parseStringBatch(args, {
    singleKey: "id",
    batchKey: "ids",
    maxItems: JOB_STATUS_BATCH_LIMIT,
    rejectOverflow: true,
    allowEmpty: true,
  })
  if (!parsed.ok) return { ok: false, output: parsed.error }
  if (parsed.values.length === 0) {
    const jobs = listJobs(deps.agentHome, { limit: DEFAULT_STATUS_LIST })
    if (jobs.length === 0) return { ok: true, output: "no jobs yet — start one with dispatch_workers" }
    return { ok: true, output: listJobLines(deps, jobs).join("\n") }
  }
  if (!parsed.usedBatch && parsed.values.length === 1) {
    const id = parsed.values[0] ?? ""
    const output = renderJobStatusById(deps, id, { ...(lines !== undefined ? { lines } : {}), full })
    if (output === undefined) return { ok: false, output: `no such job: ${id}` }
    return { ok: true, output }
  }
  return await executeJobStatusBatch(deps, parsed.values, { ...(lines !== undefined ? { lines } : {}), full })
}

async function executeJobStopBatch(deps: JobToolsOptions, ids: readonly string[]): Promise<ToolResult> {
  const outcomes = await runBoundedBatch(ids, 4, (id) => deps.runner.stop(id))
  const lines: string[] = []
  let succeeded = 0
  outcomes.forEach((outcome, index) => {
    const id = ids[index] ?? ""
    if (!outcome.ok) {
      lines.push(`#${index + 1} ${id} failed: ${errorMessage(outcome.error)}`)
      return
    }
    if (!outcome.value.ok) {
      lines.push(`#${index + 1} ${id} failed: ${outcome.value.output}`)
      return
    }
    succeeded += 1
    lines.push(`#${index + 1} ${id} ok: ${outcome.value.output}`)
  })
  return { ok: succeeded > 0, output: formatBatchSummary("job_stop", ids.length, succeeded, lines) }
}

async function executeJobStop(deps: JobToolsOptions, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = parseStringBatch(args, {
    singleKey: "id",
    batchKey: "ids",
    maxItems: JOB_STOP_BATCH_LIMIT,
    rejectOverflow: true,
    emptyError: "job_stop requires an id",
  })
  if (!parsed.ok) return { ok: false, output: parsed.error }
  if (!parsed.usedBatch && parsed.values.length === 1) {
    return await deps.runner.stop(parsed.values[0] ?? "")
  }
  return await executeJobStopBatch(deps, parsed.values)
}

export function createJobTools(opts: JobToolsOptions): ToolSpec[] {
  return [
    {
      name: "job_status",
      timeoutMs: JOB_STATUS_TIMEOUT_MS,
      hidden: false,
      parallel: true,
      truncateMode: "head-tail",
      description:
        "Read a worker job: its state (queued/running/exited/failed/killed/lost), elapsed time, exit code " +
        "and the tail of its output. Without an id it lists the recent jobs; pass ids to inspect up to 16 jobs in one call (more rejected with a fix hint). " +
        "It returns at once: a finished job wakes you by itself, so this is for a quick look mid-flight. " +
        `While the job runs you get a short status with the last ${RUNNING_TAIL_LINES} lines; lines defaults to ${DEFAULT_TAIL_LINES} (integer ≥1), full returns the whole log capped at ${MAX_OUTPUT_CHARS} characters; the full log is only returned once it exits.`,
      parameters: schema({
        id: { type: "string", description: "The job id from a focus worker; non-empty string. Omit to list the recent jobs." },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: JOB_STATUS_BATCH_LIMIT,
          description: `Optional job ids to inspect in one call (1–${JOB_STATUS_BATCH_LIMIT} items; more rejected with a fix hint).`,
        },
        lines: {
          type: "integer",
          minimum: 1,
          description: `How many trailing output lines to return; integer ≥1, default ${DEFAULT_TAIL_LINES}.`,
        },
        full: { type: "boolean", description: `Return the whole log instead of the tail (capped at ${MAX_OUTPUT_CHARS} characters; truncation hint says how to page with lines=N).` },
      }),
      async execute(args) {
        return await guard(async () => await executeJobStatus(opts, args))
      },
    },
    {
      name: "job_stop",
      description:
        "Stop running workers or drop queued jobs (id or ids is required). Pass ids to stop up to 16 jobs in one call (more rejected with a fix hint). Returns once the jobs are gone.",
      parameters: schema({
        id: { type: "string", description: "The job id from a focus worker; non-empty string." },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: JOB_STOP_BATCH_LIMIT,
          description: `Optional job ids to stop in one call (1–${JOB_STOP_BATCH_LIMIT} items; more rejected with a fix hint).`,
        },
      }),
      async execute(args) {
        return await guard(async () => await executeJobStop(opts, args))
      },
    },
  ]
}
