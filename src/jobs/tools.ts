import { resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import {
  DISPATCH_TICKET_SOURCES,
  MAX_FOCUS_LIMIT,
  attachTicketJob,
  closeTicketUnstarted,
  getFocus,
  listFocus,
  openDispatchTicket,
} from "../memory/focus.ts"
import { getIntSetting } from "../settings/settings.ts"
import { delegateInWorktree, discardDelegateWorktree, isDelegateRefusal } from "./delegate-worktree.ts"
import type { DelegateIsolation, WorktreeOptions, WorktreePlan } from "./delegate-worktree.ts"
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "./limits.ts"
import type { JobRunner } from "./runner.ts"
import {
  DEFAULT_STATUS_LIST,
  DEFAULT_TAIL_LINES,
  MAX_OUTPUT_CHARS,
  listJobIds,
  listJobs,
  readJob,
  readJobLog,
  readJobLogRaw,
  readJobMeta,
  recordDelegateWorktree,
  waitForJob,
} from "./store.ts"
import { renderStream } from "./stream.ts"
import { checkDelegateDeclaration } from "./write-guard.ts"
import { repoAlertText, stripRepoAlertLines } from "./repo-ledger.ts"

export { DEFAULT_WAIT_MS, MAX_WAIT_MS }

export const DELEGATE_WAIT_MS = 0

export const DELEGATE_MAX_WAIT_MS = 15_000

export const DELEGATE_TIMEOUT_MS = 150_000

export const JOB_STATUS_TIMEOUT_MS = 130_000

export const RUNNING_TAIL_LINES = 12
import type { JobState, JobView } from "./store.ts"

export interface JobToolsOptions {
  runner: JobRunner

  agentHome: string

  db?: DatabaseSync

  planWorktree?: (options: WorktreeOptions) => Promise<WorktreePlan>
}

function worktreeNotes(isolation: { worktree?: string; branch?: string; warnings: string[] }): string {
  const lines: string[] = []
  if (isolation.worktree !== undefined) {
    lines.push(
      `worktree: ${isolation.worktree}${isolation.branch === undefined ? "" : ` (branch ${isolation.branch})`} — ` +
        "the worker runs there, the worktree is kept after it exits and nothing is merged back",
    )
  }
  for (const warning of isolation.warnings) lines.push(`warning: ${warning}`)
  return lines.length === 0 ? "" : `\n${lines.join("\n")}`
}

export interface FocusAttribution {
  focusId?: string
  note?: string
  error?: string
}

export function isAutoDispatchTicketSource(source: string | undefined): boolean {
  if (source === undefined) return false
  return (DISPATCH_TICKET_SOURCES as readonly string[]).includes(source)
}

export function resolveDelegateFocus(db: DatabaseSync | undefined, requested: string): FocusAttribution {
  if (requested !== "") {
    if (db === undefined) return { error: `cannot check focus ${requested}: the memory database is unavailable` }
    if (getFocus(db, requested) === undefined) {
      return { error: `delegate focus does not exist: ${requested} — check the focus ids on the focus panel` }
    }
    return { focusId: requested }
  }
  if (db === undefined) return {}
  const doing = listFocus(db, { limit: MAX_FOCUS_LIMIT }).filter(
    (item) => item.state === "doing" && !isAutoDispatchTicketSource(item.source),
  )
  if (doing.length !== 1) return {}
  const only = doing[0]
  if (only === undefined) return {}
  return { focusId: only.id, note: `按唯一 doing 项归因到 ${only.id}` }
}

async function abandonDelegate(
  db: DatabaseSync | undefined,
  ticketId: string | undefined,
  isolation: DelegateIsolation,
): Promise<string> {
  const notes: string[] = []
  if (ticketId !== undefined && db !== undefined) {
    const closed = closeTicketUnstarted(db, { focusId: ticketId })
    if (closed !== undefined) notes.push(`the unstarted ticket ${closed.id} was closed again`)
  }
  if (isolation.worktree !== undefined && isolation.root !== undefined) {
    notes.push(...(await discardDelegateWorktree({ root: isolation.root, worktree: isolation.worktree })))
  }
  return notes.length === 0 ? "" : `\n${notes.join("\n")}`
}

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function guard(run: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await run()
  } catch (error) {
    return { ok: false, output: errorMessage(error) }
  }
}

export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0
  if (total < 60_000) return `${(total / 1000).toFixed(1)}s`
  const seconds = Math.floor(total / 1000)
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
  const minutes = Math.floor(seconds / 60)
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`
}

export function formatExit(job: JobView): string | undefined {
  if (typeof job.code === "number") return `exit: ${job.code}`
  if (typeof job.signal === "string" && job.signal !== "") return `exit: signal ${job.signal}`
  if (job.state === "killed") return "exit: signal"
  return undefined
}

function waitMs(value: unknown): number {
  const requested =
    typeof value !== "number" || !Number.isFinite(value) ? getIntSetting("jobStatusWaitMs") : Math.floor(value)
  return Math.max(0, Math.min(getIntSetting("jobStatusMaxWaitMs"), requested))
}

function delegateWaitMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DELEGATE_WAIT_MS
  return Math.min(waitMs(value), DELEGATE_MAX_WAIT_MS)
}

function workerLimitLine(maxWorkers: number): string {
  return (
    `At most ${maxWorkers} ${maxWorkers === 1 ? "worker runs" : "workers run"} at once; past that the task waits ` +
    "in a queue and starts by itself when a slot frees up."
  )
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function clipChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

const STATE_HINTS: Partial<Record<JobState, string>> = {
  lost: "the worker process is gone and never recorded an exit — ctrl restarted while it ran",
  queued: "waiting for a free worker slot — it starts by itself when one exits",
  running: "still working; poll again with job_status",
  killed: "the worker was stopped",
}

export function renderJobStatus(
  agentHome: string,
  job: JobView,
  opts: { lines?: number; full?: boolean } = {},
): string {
  const exit = formatExit(job)
  const header = [
    `job ${job.id}`,
    `state: ${job.state}${exit !== undefined ? `  ${exit}` : ""}  elapsed: ${formatElapsed(job.elapsedMs)}`,
    `cwd: ${job.cwd}  model: ${job.model || "inherit"}  thinking: ${job.thinking || "inherit"}`,
    `task: ${oneLine(job.task, 200)}`,
  ]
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
  const maxWorkers = runner.maxWorkers

  return [
    {
      name: "delegate",
      timeoutMs: DELEGATE_TIMEOUT_MS,
      description:
        "Hand a background pi worker a declared task and return immediately with a job id. " +
        "Reading, searching and running tests happen in the worker. The task text must open by declaring " +
        "either read-only (「只读」 or 「不要修改任何文件」) or a manual merge (「手工合并」); " +
        "writing code belongs to self_edit. " +
        "The job runs in the background: you are woken with a " +
        "\"[ctrl] worker <id> finished\" message (with the tail of its output) when it exits, so do not poll — " +
        `tell the user it is running and end your turn. ${workerLimitLine(maxWorkers)}`,
      parameters: schema(
        {
          task: {
            type: "string",
            description: "The task, in full sentences. The worker sees only this text, so name files, commands and expected results.",
          },
          cwd: { type: "string", description: "Working directory for the worker. Default: the agent's workspace." },
          model: { type: "string", description: "Model for the worker. Default: this agent's model." },
          thinking: { type: "string", description: "Thinking budget for the worker: off|low|medium|high|max." },
          focus: {
            type: "string",
            description:
              "Focus id this job works on. Default: the focus in doing, when exactly one is doing. " +
              "An unknown id is refused.",
          },
          wait: {
            type: "integer",
            minimum: 0,
            maximum: DELEGATE_MAX_WAIT_MS,
            description:
              `Block this many ms (max ${DELEGATE_MAX_WAIT_MS}) for a fast job to finish before returning. ` +
              `Default ${DELEGATE_WAIT_MS}: return at once with the job id.`,
          },
          worktree: {
            type: "string",
            enum: ["auto", "on", "off"],
            description:
              "Run the worker in a fresh git worktree instead of the live checkout. " +
              "auto (default): open one when cwd is a git work tree, otherwise run in place; " +
              "on: always open one and refuse the job when cwd is not a git work tree; " +
              "off: run in place. The worktree is kept after the worker exits and is never merged back.",
          },
        },
        ["task"],
      ),
      async execute(args, ctx) {
        return await guard(async () => {
          const task = typeof args.task === "string" ? args.task : ""
          const declaration = checkDelegateDeclaration(task)
          if (!declaration.ok) {
            return { ok: false, output: declaration.reason }
          }
          const requested = typeof args.focus === "string" ? args.focus.trim() : ""
          const attribution = resolveDelegateFocus(db, requested)
          if (attribution.error !== undefined) return { ok: false, output: attribution.error }
          const note = attribution.note === undefined ? "" : ` ${attribution.note}`
          const asked = typeof args.cwd === "string" ? args.cwd.trim() : ""
          const isolation = await delegateInWorktree({
            cwd: resolve(ctx.cwd, asked === "" ? "." : asked),
            task,
            mode: args.worktree,
            agentHome,
            ...(opts.planWorktree === undefined ? {} : { planner: opts.planWorktree }),
          })
          if (isDelegateRefusal(isolation)) return { ok: false, output: isolation.refused }
          const knownBefore = new Set(listJobIds(agentHome))
          const ticket =
            attribution.focusId !== undefined || db === undefined
              ? undefined
              : openDispatchTicket(db, { task: isolation.task, source: "chat" })
          const ticketFocusId = attribution.focusId ?? ticket?.id
          const reply = runner.delegate(
            {
              task: isolation.task,
              cwd: isolation.cwd,
              ...(typeof args.model === "string" ? { model: args.model } : {}),
              ...(typeof args.thinking === "string" ? { thinking: args.thinking } : {}),
              ...(ticketFocusId === undefined ? {} : { focusId: ticketFocusId }),
            },
            ctx.cwd,
          )
          if (!reply.ok || reply.id === undefined) {
            const rollback = await abandonDelegate(db, ticket?.id, isolation)
            return { ok: false, output: `${reply.output}${rollback}` }
          }
          if (knownBefore.has(reply.id)) {
            const rollback = await abandonDelegate(db, ticket?.id, isolation)
            return { ok: true, output: `${reply.output}${rollback}` }
          }
          if (ticket !== undefined && db !== undefined) attachTicketJob(db, { focusId: ticket.id, jobId: reply.id })
          const existingMeta = readJobMeta(agentHome, reply.id)
          if (existingMeta?.worktree !== undefined && existingMeta.worktree !== isolation.worktree) {
            isolation.warnings.push(
              `the job ${reply.id} already carries the worktree ${existingMeta.worktree}; left it untouched`,
            )
          } else {
            isolation.warnings.push(...recordDelegateWorktree(agentHome, reply.id, isolation.worktree))
          }
          const trail = `${note}${worktreeNotes(isolation)}`
          if (reply.state === "queued") {
            return {
              ok: true,
              output:
                `${reply.output} — it is queued and starts on its own when your turn comes; ` +
                `you will be woken when it exits. Do not poll.${trail}`,
            }
          }

          const wait = delegateWaitMs(args.wait)
          const job = wait === 0 ? undefined : await waitForJob(agentHome, reply.id, wait)
          if (job === undefined || job.state === "running") {
            return {
              ok: true,
              output: `started job ${reply.id} — it runs in the background; you will be woken when it exits. Do not poll.${trail}`,
            }
          }
          return { ok: true, output: `${renderJobStatus(agentHome, job)}${trail}` }
        })
      },
    },
    {
      name: "job_status",
      timeoutMs: JOB_STATUS_TIMEOUT_MS,
      hidden: false,
      parallel: true,
      truncateMode: "head-tail",
      description:
        "Read a worker job: its state (running/exited/failed/killed/lost), elapsed time, exit code " +
        "and the tail of its output. Without an id it lists the recent jobs. " +
        "You normally do not need this: a finished job wakes you by itself. Use it for a quick look, or pass wait to block (up to 120s). " +
        "While the job runs you get a short status with the last lines; the full log is only returned once it exits.",
      parameters: schema({
        id: { type: "string", description: "The job id from delegate. Omit to list the recent jobs." },
        lines: {
          type: "integer",
          minimum: 1,
          description: `How many trailing output lines to return. Default ${DEFAULT_TAIL_LINES}.`,
        },
        full: { type: "boolean", description: `Return the whole log instead of the tail (capped at ${MAX_OUTPUT_CHARS} characters).` },
        wait: {
          type: "integer",
          minimum: 0,
          maximum: MAX_WAIT_MS,
          description: `Wait this many milliseconds for a running job to finish before returning (max ${MAX_WAIT_MS}). Default ${DEFAULT_WAIT_MS}.`,
        },
      }),
      async execute(args) {
        return await guard(async () => {
          const lines =
            typeof args.lines === "number" && Number.isFinite(args.lines) ? Math.floor(args.lines) : undefined
          const full = args.full === true
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") {
            const jobs = listJobs(agentHome, { limit: DEFAULT_STATUS_LIST })
            if (jobs.length === 0) return { ok: true, output: "no jobs yet — start one with delegate" }
            return {
              ok: true,
              output: jobs
                .map((job) => `${job.id}  ${job.state.padEnd(7)}  ${formatElapsed(job.elapsedMs).padStart(8)}  ${oneLine(job.task, 60)}`)
                .join("\n"),
            }
          }
          const job = await waitForJob(agentHome, id, waitMs(args.wait))
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          if (job.state === "running") {
            return { ok: true, output: renderJobStatus(agentHome, job, { lines: RUNNING_TAIL_LINES }) }
          }
          return { ok: true, output: renderJobStatus(agentHome, job, { ...(lines !== undefined ? { lines } : {}), full }) }
        })
      },
    },
    {
      name: "job_stop",
      description:
        "Stop a running worker with SIGTERM, or drop a queued job before it starts. " +
        "Returns once the job is gone.",
      parameters: schema({ id: { type: "string", description: "The job id from delegate." } }, ["id"]),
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
