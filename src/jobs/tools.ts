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
  upsertFocus,
} from "../memory/focus.ts"
import { clipTicketTitle } from "../memory/focus-title.ts"
import type { FocusItem } from "../memory/focus.ts"
import { getIntSetting } from "../settings/settings.ts"
import { appendSopsToTask, matchSopsForTask } from "../memory/sops.ts"
import type { SopRow } from "../memory/sops.ts"
import { delegateInWorktree, discardDelegateWorktree, isDelegateRefusal } from "./delegate-worktree.ts"
import type { DelegateIsolation, WorktreeOptions, WorktreePlan } from "./delegate-worktree.ts"
import { DEFAULT_DIFF_MAX_BYTES, isDirectory, jobCleanupReport, jobDiffReport } from "./git-inspect.ts"
import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "./limits.ts"
import { WORKER_ROLES, isReadOnlyRole, workerRole, type WorkerRole } from "./roles.ts"
import type { JobRunner } from "./runner.ts"
import {
  DEFAULT_STATUS_LIST,
  DEFAULT_TAIL_LINES,
  MAX_OUTPUT_CHARS,
  jobPaths,
  listJobIds,
  listJobs,
  readJob,
  readJobLog,
  readJobLogRaw,
  readJobMeta,
  recordDelegateRefs,
  resolveJobSession,
  waitForJob,
} from "./store.ts"
import { formatJobUsage } from "./usage.ts"
import { renderStream } from "./stream.ts"
import { checkDelegateDeclaration } from "./write-guard.ts"
import { repoAlertText, stripRepoAlertLines } from "./repo-ledger.ts"

export { DEFAULT_WAIT_MS, MAX_WAIT_MS }

export const DELEGATE_WAIT_MS = 0

export const DELEGATE_MAX_WAIT_MS = 0

export const DELEGATE_TIMEOUT_MS = 150_000

export const JOB_STATUS_TIMEOUT_MS = 130_000

export const JOB_CONTINUE_TIMEOUT_MS = 150_000

export const JOB_DIFF_TIMEOUT_MS = 120_000

export const JOB_CLEANUP_TIMEOUT_MS = 150_000

export const RUNNING_TAIL_LINES = 12

const JOB_TOOL = {
  delegate: "delegate",
  status: "job_status",
  resume: "job_continue",
  diff: "job_diff",
  cleanup: "job_cleanup",
  stop: "job_stop",
} as const

export const JOB_TOOL_NAMES: readonly string[] = [
  JOB_TOOL.delegate,
  JOB_TOOL.status,
  JOB_TOOL.resume,
  JOB_TOOL.diff,
  JOB_TOOL.cleanup,
  JOB_TOOL.stop,
]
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

interface OpenedTicket {
  ticket?: FocusItem
  refused?: string
}

function askedTitle(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function retitleInheritedTicket(
  db: DatabaseSync | undefined,
  agentHome: string,
  jobId: string,
  title: string | undefined,
): void {
  if (db === undefined || title === undefined) return
  const focusId = readJobMeta(agentHome, jobId)?.focusId
  const item = focusId === undefined ? undefined : getFocus(db, focusId)
  if (item !== undefined) upsertFocus(db, { id: item.id, title: clipTicketTitle(title) })
}

async function openTicketOrAbandon(
  db: DatabaseSync | undefined,
  attribution: FocusAttribution,
  isolation: DelegateIsolation,
  task: string,
  title: string | undefined,
): Promise<OpenedTicket> {
  if (db === undefined || attribution.focusId !== undefined) return {}
  try {
    return { ticket: openDispatchTicket(db, { task, title, source: "chat" }) }
  } catch (error) {
    const rollback = await abandonDelegate(db, undefined, isolation)
    return { refused: `the ticket for this dispatch could not be opened: ${errorMessage(error)}${rollback}` }
  }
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

function relevantSops(db: DatabaseSync | undefined, task: string): SopRow[] {
  if (db === undefined) return []
  try {
    return matchSopsForTask(db, { task })
  } catch {
    return []
  }
}

function roleNote(role: WorkerRole | undefined): string {
  return role === undefined ? "" : ` (${role} role)`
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
  opts: { lines?: number; full?: boolean; queue?: { position: number; total: number } } = {},
): string {
  const exit = formatExit(job)
  const header = [
    `job ${job.id}`,
    `state: ${job.state}${exit !== undefined ? `  ${exit}` : ""}  elapsed: ${formatElapsed(job.elapsedMs)}`,
    `cwd: ${job.cwd}  model: ${job.model || "inherit"}  thinking: ${job.thinking || "inherit"}`,
    `task: ${oneLine(job.task, 200)}`,
  ]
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

const DELEGATE_TITLE_PARAMETER = {
  type: "string",
  description:
    "The ticket title: one short line naming this job for a human. You decide it when you hand the work out — " +
    "say what the job does, never where it runs: no path, no worktree, no environment note. " +
    "Omit it and the title falls back to the task's first line.",
}

const CONTINUE_TITLE_PARAMETER = {
  type: "string",
  description:
    "The ticket title when the follow-up needs a name of its own: one short line you write, naming the follow-up work. " +
    "Omit it and the continuation keeps the title the parent job's ticket already carries.",
}

export function createJobTools(opts: JobToolsOptions): ToolSpec[] {
  const { runner, agentHome, db } = opts
  const maxWorkers = runner.maxWorkers

  return [
    {
      name: JOB_TOOL.delegate,
      timeoutMs: DELEGATE_TIMEOUT_MS,
      description:
        "Hand a background pi worker a declared task and return immediately with a job id. " +
        "Read a single known file with read yourself and sweep several files for a filter or a count with codemode; " +
        "hand work to the worker when you need a shell, need tests run, or need edits across many files. " +
        "The task text must open by declaring " +
        "either read-only (「只读」 or 「不要修改任何文件」) or a manual merge (「手工合并」); " +
        "a scout or reviewer role is read-only by construction and needs no declaration. " +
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
          role: {
            type: "string",
            enum: [...WORKER_ROLES],
            description:
              "Worker role card: scout (read-only recon), builder (full dev toolset) or reviewer " +
              "(read-only adversarial review that must answer with a structured JSON verdict). " +
              "Omit it and the worker argv stays byte-identical to the frozen contract.",
          },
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
              `Always ${DELEGATE_MAX_WAIT_MS}: delegate never blocks, whatever you pass — ` +
              "the job wakes you with a \"[ctrl] worker <id> finished\" message when it exits.",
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
          title: DELEGATE_TITLE_PARAMETER,
        },
        ["task"],
      ),
      async execute(args, ctx) {
        return await guard(async () => {
          const task = typeof args.task === "string" ? args.task : ""
          const requestedRole = args.role
          const role = requestedRole === undefined ? undefined : workerRole(requestedRole)
          if (requestedRole !== undefined && role === undefined) {
            return { ok: false, output: `unknown worker role: ${String(requestedRole)} (expected ${WORKER_ROLES.join(" / ")})` }
          }
          const declaration = checkDelegateDeclaration(task, role)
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
            mode: args.worktree === undefined && isReadOnlyRole(role) ? "off" : args.worktree,
            agentHome,
            ...(opts.planWorktree === undefined ? {} : { planner: opts.planWorktree }),
          })
          if (isDelegateRefusal(isolation)) return { ok: false, output: isolation.refused }
          const workerTaskText = appendSopsToTask(isolation.task, relevantSops(db, task))
          const knownBefore = new Set(listJobIds(agentHome))
          const opened = await openTicketOrAbandon(db, attribution, isolation, isolation.task, askedTitle(args.title))
          if (opened.refused !== undefined) return { ok: false, output: opened.refused }
          const ticket = opened.ticket
          const ticketFocusId = attribution.focusId ?? ticket?.id
          const reply = runner.delegate(
            {
              task: workerTaskText,
              cwd: isolation.cwd,
              ...(typeof args.model === "string" ? { model: args.model } : {}),
              ...(typeof args.thinking === "string" ? { thinking: args.thinking } : {}),
              ...(role === undefined ? {} : { role }),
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
            isolation.warnings.push(
              ...recordDelegateRefs(agentHome, reply.id, {
                worktree: isolation.worktree,
                branch: isolation.branch,
                repoRoot: isolation.root,
              }),
            )
          }
          const trail = `${note}${worktreeNotes(isolation)}`
          const roleTrail = roleNote(role)
          if (reply.state === "queued") {
            return {
              ok: true,
              output:
                `${reply.output}${roleTrail} — it is queued and starts on its own when your turn comes; ` +
                `you will be woken when it exits. Do not poll.${trail}`,
            }
          }

          const wait = delegateWaitMs(args.wait)
          const job = wait === 0 ? undefined : await waitForJob(agentHome, reply.id, wait)
          if (job === undefined || job.state === "running") {
            return {
              ok: true,
              output: `started job ${reply.id}${roleTrail} — it runs in the background; you will be woken when it exits. Do not poll.${trail}`,
            }
          }
          return { ok: true, output: `${renderJobStatus(agentHome, job)}${trail}` }
        })
      },
    },
    {
      name: JOB_TOOL.status,
      timeoutMs: JOB_STATUS_TIMEOUT_MS,
      hidden: false,
      parallel: true,
      truncateMode: "head-tail",
      description:
        "Read a worker job: its state (running/exited/failed/killed/lost), elapsed time, exit code " +
        "and the tail of its output. Without an id it lists the recent jobs. " +
        "A finished job wakes you by itself, so this is for a quick look mid-flight, or pass wait to block (up to 120s). " +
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
          const job = await waitForJob(agentHome, id, waitMs(args.wait))
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          const position = job.state === "queued" ? runner.queuePosition(job.id) : undefined
          const queue = position === undefined ? {} : { queue: { position, total: runner.queueSize() } }
          if (job.state === "running") {
            return { ok: true, output: renderJobStatus(agentHome, job, { lines: RUNNING_TAIL_LINES, ...queue }) }
          }
          return {
            ok: true,
            output: renderJobStatus(agentHome, job, { ...(lines !== undefined ? { lines } : {}), full, ...queue }),
          }
        })
      },
    },
    {
      name: JOB_TOOL.resume,
      timeoutMs: JOB_CONTINUE_TIMEOUT_MS,
      description:
        "Continue a finished worker in its own pi session: pass the job id and a follow-up message. " +
        "The continuation is a new job that keeps the original model, thinking budget and cwd (the delegate " +
        "worktree while it still exists), so the worker still has everything it did before. " +
        "Only an exited job can be continued; a running or queued one is refused.",
      parameters: schema(
        {
          id: { type: "string", description: "The exited job id from delegate." },
          message: { type: "string", description: "The follow-up message for the same worker session." },
          title: CONTINUE_TITLE_PARAMETER,
          wait: {
            type: "integer",
            minimum: 0,
            maximum: DELEGATE_MAX_WAIT_MS,
            description: `Always ${DELEGATE_MAX_WAIT_MS}: a continuation never blocks — you are woken when it exits.`,
          },
        },
        ["id", "message"],
      ),
      async execute(args) {
        return await guard(async () => {
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") return { ok: false, output: "job_continue requires an id" }
          const message = typeof args.message === "string" ? args.message : ""
          if (message.trim() === "") return { ok: false, output: "job_continue requires a non-empty message" }
          const job = readJob(agentHome, id)
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          if (job.state === "running" || job.state === "queued") {
            return {
              ok: false,
              output:
                `job ${id} is still ${job.state} — wait for it to exit (job_status) or stop it with job_stop, ` +
                "then continue it",
            }
          }
          const sessionPath = resolveJobSession(agentHome, id)
          if (sessionPath === undefined) {
            return {
              ok: false,
              output:
                `job ${id} has no pi session under ${jobPaths(agentHome, id).piDir} — it never wrote one, so there is ` +
                "nothing to continue (delegate a fresh job with delegate instead)",
            }
          }
          const cwd =
            typeof job.worktree === "string" && job.worktree !== "" && isDirectory(job.worktree)
              ? job.worktree
              : job.cwd
          const reply = runner.continueJob({ parent: job, message, sessionPath, cwd })
          if (!reply.ok || reply.id === undefined) return reply
          retitleInheritedTicket(db, agentHome, id, askedTitle(args.title))
          const trail = `\nsession: ${sessionPath}\ncwd: ${cwd}`
          if (reply.state === "queued") {
            return {
              ok: true,
              output: `queued continuation ${reply.id} of job ${id} — it starts by itself when a slot frees up.${trail}`,
            }
          }
          const wait = delegateWaitMs(args.wait)
          const started = wait === 0 ? undefined : await waitForJob(agentHome, reply.id, wait)
          if (started === undefined || started.state === "running") {
            return {
              ok: true,
              output: `continued ${id} as job ${reply.id} in the background — you will be woken when it exits.${trail}`,
            }
          }
          return { ok: true, output: `${renderJobStatus(agentHome, started)}${trail}` }
        })
      },
    },
    {
      name: JOB_TOOL.diff,
      timeoutMs: JOB_DIFF_TIMEOUT_MS,
      description:
        "Show what a worker changed in its delegate worktree: git status --short, the diffstat against the fork " +
        "point, the uncommitted diffstat and the patch (capped, default " +
        `${DEFAULT_DIFF_MAX_BYTES} bytes; pass statOnly to skip the patch). When the worktree is gone but the `+
        "branch still exists, the committed diff of that branch is shown instead. A job that ran in place has no " +
        "worktree and gets a plain note.",
      parameters: schema({
        id: { type: "string", description: "The job id from delegate." },
        maxBytes: {
          type: "integer",
          minimum: 1,
          description: `Patch size cap in bytes. Default ${DEFAULT_DIFF_MAX_BYTES}.`,
        },
        statOnly: { type: "boolean", description: "Only the status and diffstats, no patch." },
      }, ["id"]),
      async execute(args) {
        return await guard(async () => {
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") return { ok: false, output: "job_diff requires an id" }
          const job = readJob(agentHome, id)
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          const output = await jobDiffReport(job, {
            ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
            ...(args.statOnly === true ? { statOnly: true } : {}),
          })
          return { ok: true, output }
        })
      },
    },
    {
      name: JOB_TOOL.cleanup,
      timeoutMs: JOB_CLEANUP_TIMEOUT_MS,
      description:
        "Remove a finished worker's delegate worktree and delete its delegate/* branch. " +
        "Refuses a running or queued job, and refuses any branch that is not delegate/* (a self_edit branch " +
        "belongs to its proposal). Idempotent: an already removed worktree still gets its leftover branch deleted.",
      parameters: schema({ id: { type: "string", description: "The exited job id from delegate." } }, ["id"]),
      async execute(args) {
        return await guard(async () => {
          const id = typeof args.id === "string" ? args.id.trim() : ""
          if (id === "") return { ok: false, output: "job_cleanup requires an id" }
          const job = readJob(agentHome, id)
          if (job === undefined) return { ok: false, output: `no such job: ${id}` }
          if (job.state === "running" || job.state === "queued") {
            return {
              ok: false,
              output: `job ${id} is still ${job.state} — stop it with job_stop before cleaning up its worktree`,
            }
          }
          const report = await jobCleanupReport(agentHome, job)
          return { ok: report.ok, output: report.output }
        })
      },
    },
    {
      name: JOB_TOOL.stop,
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
