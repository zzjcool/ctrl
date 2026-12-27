import { AsyncLocalStorage } from "node:async_hooks"
import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import { FOCUS_SUBAGENT_BATCH_LIMIT, FOCUS_WORKER_BATCH_LIMIT } from "../focus/tools.ts"
import { FOCUS_WAIT_DEFAULT_MS, FOCUS_WAIT_MAX_MS } from "../focus/tool-limits.ts"
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX, QUESTION_TEXT_MAX } from "../kernel/ask/questions.ts"
import { FOCUS_STAGE_DESCRIPTION, FOCUS_STAGE_PARAMETERS, FOCUS_STAGE_TOOL_NAME } from "../focus/stage.ts"
import {
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_NAME,
  RECALL_TOOL_PARAMETERS,
} from "../memory/recall.ts"
import {
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_PARAMETERS,
  REMEMBER_TOOL_NAME,
} from "../memory/shared-memory.ts"
import {
  SEARCH_CONTEXT_TOOL_DESCRIPTION,
  SEARCH_CONTEXT_TOOL_NAME,
  SEARCH_CONTEXT_TOOL_PARAMETERS,
} from "../memory/search-context-tool.ts"

export interface RemoteToolCallRequest {
  push: "tool_call"
  callId: string
  focusId: string
  name: string
  args: Record<string, unknown>
}

interface RemoteToolResultPayload {
  callId: string
  ok: boolean
  output: string
}

export type RemoteToolExecutor = (
  focusId: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ ok: boolean; output: string }>

type ToolSchema = ToolDefinition["parameters"]

function objectSchema(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = [],
): ToolSchema {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  } as unknown as ToolSchema
}

const DISPATCH_ITEM_PROPERTIES = {
  task: {
    type: "string",
    description:
      "Full task text for the worker; state the deliverable and the expected plain-text report format " +
      "(what changed, what tests ran, evidence, open questions; no HTML report unless the task explicitly needs visualization or long analysis).",
  },
  cwd: { type: "string", description: "Working directory for the worker; defaults to the focus cwd." },
  readOnly: {
    type: "boolean",
    description:
      "true runs a read-only recon/review worker (only read/grep/find/ls + search_context/recall/remember, no file edits).",
  },
  role: { type: "string", description: "Optional legacy role label." },
  model: { type: "string", description: "Optional model override." },
  thinking: { type: "string", description: "Optional thinking level." },
}

const DISPATCH_SCHEMA = objectSchema(DISPATCH_ITEM_PROPERTIES, ["task"])

const DISPATCH_WORKERS_SCHEMA = objectSchema(
  {
    tasks: {
      type: "array",
      minItems: 1,
      maxItems: FOCUS_WORKER_BATCH_LIMIT,
      description: `The workers to start in parallel (1–${FOCUS_WORKER_BATCH_LIMIT} items; more rejected); each item is { task, cwd?, readOnly?, role?, model?, thinking? }.`,
      items: objectSchema(DISPATCH_ITEM_PROPERTIES, ["task"]),
    },
  },
  ["tasks"],
)

const WAIT_SCHEMA = objectSchema({
  jobIds: { type: "array", items: { type: "string" }, description: "Optional specific worker job ids." },
  all: { type: "boolean", description: "Wait for all targets (default true); mutually exclusive with any." },
  any: { type: "boolean", description: "Return as soon as any one target settles; mutually exclusive with all." },
  timeoutMs: {
    type: "integer",
    minimum: 1,
    maximum: FOCUS_WAIT_MAX_MS,
    description: `Maximum wait in integer milliseconds, range 1–${FOCUS_WAIT_MAX_MS}; default ${FOCUS_WAIT_DEFAULT_MS}, max ${FOCUS_WAIT_MAX_MS} (above max rejected with a fix hint).`,
  },
})

const STATUS_SCHEMA = objectSchema({
  jobId: { type: "string", description: "Optional specific subagent job id." },
  jobIds: {
    type: "array",
    items: { type: "string" },
    description: `Optional multiple subagent job ids owned by this focus (up to ${FOCUS_SUBAGENT_BATCH_LIMIT}); inspects them in one call.`,
  },
})

const STOP_SCHEMA = objectSchema({
  jobId: { type: "string", description: "The subagent job id to stop." },
  jobIds: {
    type: "array",
    items: { type: "string" },
    description: `Optional multiple subagent job ids owned by this focus (up to ${FOCUS_SUBAGENT_BATCH_LIMIT}); stops them in one call.`,
  },
  reason: { type: "string", description: "Why the subagent is being stopped." },
})

const PROGRESS_SCHEMA = objectSchema(
  {
    stage: { type: "string", description: "Short stage label." },
    summary: { type: "string", description: "Concise one-line progress summary." },
  },
  ["summary"],
)

const ASK_SCHEMA = objectSchema(
  {
    question: {
      type: "string",
      description: `The question that only the human can decide; required, 1–${QUESTION_TEXT_MAX} Unicode characters (over ${QUESTION_TEXT_MAX} rejected with a fix hint).`,
    },
    options: {
      type: "array",
      maxItems: QUESTION_OPTIONS_MAX,
      items: { type: "string" },
      description: `Optional concise choices: up to ${QUESTION_OPTIONS_MAX} options, each 1–${QUESTION_OPTION_MAX} characters (more or longer rejected with a fix hint).`,
    },
  },
  ["question"],
)

const SUBMIT_SCHEMA = objectSchema(
  {
    summary: { type: "string", description: "Concise evidence-backed summary of what was completed." },
    deliverable: {
      type: "string",
      description: "Final user-facing delivery shown on the focus detail and in main's automatic report: what was done and what was produced (plain text by default: files, paths, commits, ids/links, test numbers, evidence; a .previews/*.html report path only when visualization/long analysis was actually needed or requested). focus_submit_completion settles and hibernates the focus immediately with no later final reply, so include any goal-required content here (for example a complete closed ```intelligent-ui fence requested by the goal).",
    },
    evidence: { type: "array", items: { type: "string" }, description: "Optional evidence lines." },
  },
  ["summary", "deliverable"],
)

const RECALL_SCHEMA = RECALL_TOOL_PARAMETERS as unknown as ToolSchema

const REMEMBER_SCHEMA = REMEMBER_TOOL_PARAMETERS as unknown as ToolSchema

const SEARCH_CONTEXT_SCHEMA = SEARCH_CONTEXT_TOOL_PARAMETERS as unknown as ToolSchema

function remoteTool(
  focusId: string,
  name: string,
  label: string,
  description: string,
  parameters: ToolSchema,
  executeRemote: RemoteToolExecutor,
): ToolDefinition {
  return {
    name,
    label,
    description,
    parameters,
    async execute(_toolCallId, params, signal) {
      const args =
        typeof params === "object" && params !== null && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {}
      const result = await executeRemote(focusId, name, args, signal)
      return {
        content: [{ type: "text", text: result.output }],
        details: { ok: result.ok },
      }
    },
  }
}

const DISPATCH_SUBAGENT_DESCRIPTION =
  "Dispatch ONE worker for this focus: prefer delegating independent or multi-file work instead of doing it yourself. " +
  "It shares the focus cwd (no separate worktree) and starts immediately when a slot is free and returns its job id; assign non-overlapping files for concurrent writers. " +
  "Over the per-focus concurrency limit it queues automatically and starts when a slot frees up. " +
  "Use dispatch_workers instead when you have two or more independent tasks. " +
  "Set readOnly:true for a read-only recon/review worker (only read/grep/find/ls + search_context/recall/remember); " +
  "a normal worker has read/bash/edit/write/grep/find/ls + search_context/recall/remember + codemode. " +
  "Write the task text so it states the deliverable and the plain-text report format " +
  "(what changed, what tests ran, evidence, open questions; no HTML report by default). Budget limits are enforced before dispatch; excess concurrency queues."

const DISPATCH_WORKERS_DESCRIPTION =
  "PREFER this over doing the work yourself whenever you have 2 or more independent tasks: dispatch N workers in ONE call, " +
  "each in its own job dir and pi session, but workers share the focus cwd: give concurrent writers non-overlapping files in their tasks or run them serially. " +
  `Accepts at most ${FOCUS_WORKER_BATCH_LIMIT} tasks per batch (1–${FOCUS_WORKER_BATCH_LIMIT}; more rejected with a fix hint); every valid task is accepted and the batch is atomic, ` +
  "with items beyond the per-focus concurrency limit waiting in a FIFO queue and starting automatically as running " +
  "workers finish (never partially rejected, no retry needed). Every task text must state its deliverable and expected plain-text report " +
  "(what changed, what tests ran, evidence, open questions; no HTML report unless the task explicitly needs visualization or long analysis). Follow with subagent_wait to collect each worker's result summary. " +
  "Use readOnly:true on an item for a read-only recon/review worker."

const WAIT_DESCRIPTION =
  "Wait for this focus's workers and return each worker's result summary (settled/running lists plus per-worker state, " +
  "worktree, branch and output tail). With no jobIds it waits for all active workers of this focus; all:true waits for " +
  `every target and any:true returns as soon as any one settles (all and any are mutually exclusive). Pass integer timeoutMs (default ${FOCUS_WAIT_DEFAULT_MS}, max ${FOCUS_WAIT_MAX_MS}; above max rejected): on timeout the ` +
  "still-running workers keep working and are reported as running — call subagent_status to inspect them instead of " +
  "polling, or subagent_wait again to keep waiting."

const STATUS_DESCRIPTION =
  "Check status of subagent workers belonging to this focus (use it after a wait timeout instead of polling; querying another focus's worker is refused). " +
  "Pass jobIds to inspect multiple subagents of this focus in one call."

const STOP_DESCRIPTION =
  "Stop a subagent worker belonging to this focus. Cross-focus stops are refused. " +
  "Pass jobIds to stop multiple subagents of this focus in one call."

export function createRemoteFocusTools(
  focusId: string,
  executeRemote: RemoteToolExecutor,
): ToolDefinition[] {
  return [
    remoteTool(focusId, "dispatch_subagent", "Dispatch Subagent", DISPATCH_SUBAGENT_DESCRIPTION, DISPATCH_SCHEMA, executeRemote),
    remoteTool(focusId, "dispatch_workers", "Dispatch Workers", DISPATCH_WORKERS_DESCRIPTION, DISPATCH_WORKERS_SCHEMA, executeRemote),
    remoteTool(focusId, "subagent_wait", "Wait Subagents", WAIT_DESCRIPTION, WAIT_SCHEMA, executeRemote),
    remoteTool(focusId, "subagent_status", "Subagent Status", STATUS_DESCRIPTION, STATUS_SCHEMA, executeRemote),
    remoteTool(focusId, "subagent_stop", "Stop Subagent", STOP_DESCRIPTION, STOP_SCHEMA, executeRemote),
    remoteTool(focusId, "focus_report_progress", "Report Progress", "Record a concise stage and progress summary visible to the user and Main.", PROGRESS_SCHEMA, executeRemote),
    remoteTool(focusId, FOCUS_STAGE_TOOL_NAME, "Update Stage", FOCUS_STAGE_DESCRIPTION, FOCUS_STAGE_PARAMETERS as unknown as ToolSchema, executeRemote),
    remoteTool(
      focusId,
      "focus_ask_user",
      "Ask User",
      "Pause this focus in waiting_human when a human decision or missing credential is required. " +
        `Limits are strict: question 1–${QUESTION_TEXT_MAX} Unicode characters; optional options at most ${QUESTION_OPTIONS_MAX} items, each 1–${QUESTION_OPTION_MAX} characters; oversized or malformed arguments are rejected with a fix hint, never truncated.`,
      ASK_SCHEMA,
      executeRemote,
    ),
    remoteTool(focusId, "focus_submit_completion", "Submit Completion", "Submit this focus for deterministic acceptance check verification (summary and deliverable are required; deliverable is the complete final user-facing delivery — plain text by default, HTML report only for visualization/long analysis/explicit request, and any goal-required intelligent-ui fence must be inside deliverable). A report-only focus with no machine checks records done from its deliverable and evidence. Must be called when the goal is finished; it settles and hibernates the focus immediately, so no separate final reply is delivered afterwards.", SUBMIT_SCHEMA, executeRemote),
    remoteTool(focusId, SEARCH_CONTEXT_TOOL_NAME, "Search Context", SEARCH_CONTEXT_TOOL_DESCRIPTION, SEARCH_CONTEXT_SCHEMA, executeRemote),
    remoteTool(focusId, RECALL_TOOL_NAME, "Recall", RECALL_TOOL_DESCRIPTION, RECALL_SCHEMA, executeRemote),
    remoteTool(focusId, REMEMBER_TOOL_NAME, "Remember", REMEMBER_TOOL_DESCRIPTION, REMEMBER_SCHEMA, executeRemote),
  ]
}

interface RemoteToolHubOptions {
  reconnectWaitMs?: number
  callTimeoutMs?: number
}

export interface RemoteToolHub {
  invoke(
    focusId: string,
    name: string,
    args: Record<string, unknown>,
    send: (frame: RemoteToolCallRequest) => boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: string }>
  flushPending(trySend: (frame: RemoteToolCallRequest) => boolean): void
  resolve(payload: RemoteToolResultPayload): void
  failAll(reason: string): void
}

const REMOTE_TOOL_TIMEOUT_MS = 600_000
const REMOTE_TOOL_RECONNECT_WAIT_MS = 20_000

interface PendingToolCall {
  resolve: (value: { ok: boolean; output: string }) => void
  timer: NodeJS.Timeout
  frame: RemoteToolCallRequest
  queued: boolean
  cleanup?: () => void
}

function armTimer(ms: number, run: () => void): NodeJS.Timeout {
  return setTimeout(run, ms)
}

function positiveMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function bindAbortSignal(signal: AbortSignal | undefined, onAbort: () => void): (() => void) | undefined {
  if (signal === undefined) return undefined
  signal.addEventListener("abort", onAbort, { once: true })
  return () => signal.removeEventListener("abort", onAbort)
}

export function createRemoteToolHub(options: RemoteToolHubOptions = {}): RemoteToolHub {
  const reconnectWaitMs = positiveMs(options.reconnectWaitMs, REMOTE_TOOL_RECONNECT_WAIT_MS)
  const callTimeoutMs = positiveMs(options.callTimeoutMs, REMOTE_TOOL_TIMEOUT_MS)
  let seq = 0
  const pending = new Map<string, PendingToolCall>()
  const settle = (callId: string, result: { ok: boolean; output: string }): void => {
    const entry = pending.get(callId)
    if (entry === undefined) return
    pending.delete(callId)
    clearTimeout(entry.timer)
    entry.cleanup?.()
    entry.resolve(result)
  }
  const schedule = (callId: string, entry: PendingToolCall, ms: number, output: string): void => {
    clearTimeout(entry.timer)
    entry.timer = armTimer(ms, () => settle(callId, { ok: false, output }))
  }
  const waitCall = (
    callId: string,
    frame: RemoteToolCallRequest,
    queued: boolean,
    timeoutMs: number,
    timeoutOutput: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: string }> => {
    return new Promise((resolve) => {
      const entry: PendingToolCall = { resolve, frame, queued, timer: armTimer(0, () => undefined) }
      pending.set(callId, entry)
      entry.cleanup = bindAbortSignal(signal, () => settle(callId, { ok: false, output: `focus tool ${frame.name} aborted` }))
      schedule(callId, entry, timeoutMs, timeoutOutput)
    })
  }
  return {
    invoke(focusId, name, args, send, signal) {
      if (signal?.aborted) return Promise.resolve({ ok: false, output: `focus tool ${name} aborted` })
      seq += 1
      const callId = `ftc-${seq}-${Date.now().toString(36)}`
      const frame: RemoteToolCallRequest = { push: "tool_call", callId, focusId, name, args }
      if (send(frame)) return waitCall(callId, frame, false, callTimeoutMs, `focus tool ${name} timed out`, signal)
      return waitCall(callId, frame, true, reconnectWaitMs, `ctrl server client did not reconnect for tool ${name}`, signal)
    },
    flushPending(trySend) {
      for (const [callId, entry] of [...pending.entries()]) {
        if (!entry.queued) continue
        if (!trySend(entry.frame)) continue
        entry.queued = false
        schedule(callId, entry, callTimeoutMs, `focus tool ${entry.frame.name} timed out`)
      }
    },
    resolve(payload) {
      settle(payload.callId, { ok: payload.ok, output: payload.output })
    },
    failAll(reason) {
      for (const callId of [...pending.keys()]) settle(callId, { ok: false, output: reason })
    },
  }
}

export class DeferredHibernateScopes {
  private readonly storage = new AsyncLocalStorage<{ focusId: string; hibernate: boolean }>()
  private readonly active = new Map<string, Set<{ focusId: string; hibernate: boolean }>>()

  async run<T>(focusId: string, fn: () => Promise<T>): Promise<{ value: T; hibernate: boolean }> {
    const scope = { focusId, hibernate: false }
    const group = this.active.get(focusId) ?? new Set<{ focusId: string; hibernate: boolean }>()
    group.add(scope)
    this.active.set(focusId, group)
    try {
      const value = await this.storage.run(scope, fn)
      return { value, hibernate: scope.hibernate }
    } finally {
      group.delete(scope)
      if (group.size === 0) this.active.delete(focusId)
    }
  }

  defer(focusId: string): boolean {
    const scope = this.storage.getStore()
    if (scope === undefined || scope.focusId !== focusId) return false
    scope.hibernate = true
    return true
  }

  clear(focusId?: string): void {
    const groups = focusId === undefined ? [...this.active.values()] : [this.active.get(focusId)]
    for (const group of groups) {
      if (group === undefined) continue
      for (const scope of group) scope.hibernate = false
    }
  }
}
