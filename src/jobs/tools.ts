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

export const JOB_STATUS_TIMEOUT_MS = 130_000

export const RUNNING_TAIL_LINES = 12

export interface JobToolsOptions {
  runner: JobRunner
  agentHome: string
  db?: DatabaseSync
}

export interface JobFocusLine {
  id: string
  title?: string
}

export interface FocusAttribution {
  focusId?: string
  note?: string
  error?: string
}

export type FocusTool = "self_edit"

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

export function isAutoDispatchTicketSource(source: string | undefined): boolean {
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

export function formatExit(job: JobView): string | undefined {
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

export function createJobTools(opts: JobToolsOptions): ToolSpec[] {
  const { runner, agentHome, db } = opts

  return [
    {
      name: "job_status",
      timeoutMs: JOB_STATUS_TIMEOUT_MS,
      hidden: false,
      parallel: true,
      truncateMode: "head-tail",
      description:
        "Read a worker job: its state (running/exited/failed/killed/lost), elapsed time, exit code " +
        "and the tail of its output. Without an id it lists the recent jobs. " +
        "It returns at once: a finished job wakes you by itself, so this is for a quick look mid-flight. " +
        "While the job runs you get a short status with the last lines; the full log is only returned once it exits.",
      parameters: schema({
        id: { type: "string", description: "The job id from a focus worker. Omit to list the recent jobs." },
        lines: {
          type: "integer",
          minimum: 1,
          description: `How many trailing output lines to return. Default ${DEFAULT_TAIL_LINES}.`,
        },
        full: { type: "boolean", description: `Return the whole log instead of the tail (capped at ${MAX_OUTPUT_CHARS} characters).` },
      }),
      async execute(args) {
        return await guard(async () => {
          const lines =
            typeof args.lines === "number" && Number.isFinite(args.lines) ? Math.floor(args.lines) : undefined
          const full = args.full === true
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") {
            const jobs = listJobs(agentHome, { limit: DEFAULT_STATUS_LIST })
            if (jobs.length === 0) return { ok: true, output: "no jobs yet — start one with dispatch_workers" }
            const total = runner.queueSize()
            return {
              ok: true,
              output: jobs
                .map((job) => {
                  const position = job.state === "queued" ? runner.queuePosition(job.id) : undefined
                  const queue = position === undefined ? "" : `  queue #${position}/${total}`
                  return `${job.id}  ${job.state.padEnd(7)}  ${formatElapsed(job.elapsedMs).padStart(8)}${queue}  ${oneLine(job.task, 60)}`
                })
                .join("\n"),
            }
          }
          const job = readJob(agentHome, id)
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          const position = job.state === "queued" ? runner.queuePosition(job.id) : undefined
          const queue = position === undefined ? {} : { queue: { position, total: runner.queueSize() } }
          const focusId = readJobMeta(agentHome, job.id)?.focusId
          const focusItem = focusId === undefined || db === undefined ? undefined : getFocus(db, focusId)
          const focus =
            focusId === undefined
              ? {}
              : { focus: { id: focusId, ...(focusItem?.title === undefined ? {} : { title: focusItem.title }) } }
          if (job.state === "running") {
            return { ok: true, output: renderJobStatus(agentHome, job, { lines: RUNNING_TAIL_LINES, ...queue, ...focus }) }
          }
          return {
            ok: true,
            output: renderJobStatus(agentHome, job, { ...(lines !== undefined ? { lines } : {}), full, ...queue, ...focus }),
          }
        })
      },
    },
    {
      name: "job_stop",
      description:
        "Stop a running worker, or drop a queued job before it starts. Returns once the job is gone.",
      parameters: schema({ id: { type: "string", description: "The job id from a focus worker." } }, ["id"]),
      async execute(args) {
        return await guard(async () => {
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") return { ok: false, output: "job_stop requires an id" }
          return await runner.stop(id)
        })
      },
    },
  ]
}
